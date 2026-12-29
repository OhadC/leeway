#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { ConfigFile, type FoundConfig } from "./config-file.ts";
import { devPorts } from "./dev-ports.ts";
import { ExecCommand, type ExecMode, type ExecRequest } from "./cli/exec-command.ts";
import { FolderRange } from "./registry/folder-range.ts";
import { ListenerScan, type PortListener } from "./os/listener-scan.ts";
import { type Pool, Pools } from "./registry/pools.ts";
import { ProcessTree } from "./os/process-tree.ts";
import { PortHolders } from "./cli/port-holders.ts";
import { type KillPlan, RangeKill } from "./cli/range-kill.ts";
import { type FolderListing, RangeListing } from "./cli/range-listing.ts";
import { type RangeClaim, type RangeEntry, RangeRegistry } from "./registry/range-registry.ts";
import { RunWithPorts } from "./os/run-with-ports.ts";

const USAGE = [
    "usage: leeway [--default | --inherit] [--] <command>   run <command> with this folder's range as env vars; {{NAME}} in <command> becomes its port, {{LEEWAY_ENV}} every port as JSON",
    "                                                       --default: the default ports; --inherit: the ports in the environment, else the default ports",
    "       leeway env [--export]                           claim this folder's range and print it as dotenv lines, or export lines",
    "       leeway list [--all] [--json]                    show this folder's range and the pids listening in it",
    "                                                       --all: every range on the machine, and orphan listeners in the pools",
    "       leeway kill [<port> | --orphans]                kill what listens in this folder's range, or in the range holding <port>, or on an orphan <port>",
    "                                                       --orphans: every orphan in the pools",
    "       leeway move                                     claim this folder a new range sharing no port with its current one, for when something else holds one of its ports",
    "       leeway release [<folder>]                       release this folder's range, or <folder>'s, so its ports go back to the pools",
    "       leeway pools [set <start-end>... | reset]       show the machine's pools, set them in order of preference, or go back to the default pool",
    "       leeway --help | -h | --version",
].join("\n");

type LeewayCommand =
    | { kind: "help" }
    | { kind: "version" }
    | { kind: "exec"; request: ExecRequest }
    | { kind: "env"; asExports: boolean }
    | { kind: "list"; scope: ListScope; asJson: boolean }
    | { kind: "kill"; scope: KillScope }
    | { kind: "move" }
    | { kind: "release"; folder: string | undefined }
    | { kind: "pools" }
    | { kind: "pools set"; texts: string[] }
    | { kind: "pools reset" };

type ListScope = "folder" | "machine";

type KillScope = "folder" | "orphans" | number;

async function runLeeway(): Promise<void> {
    const command = commandOf(process.argv.slice(2));

    if (!command) {
        failWith(USAGE);
    }

    switch (command.kind) {
        case "help":
            process.stdout.write(`${USAGE}\n`);
            break;
        case "version":
            printVersion();
            break;
        case "exec":
            await execWithPorts(ConfigFile.find(process.cwd()), command.request);
            break;
        case "env":
            await printEnvLines(ConfigFile.find(process.cwd()), command.asExports);
            break;
        case "list":
            process.stdout.write(command.scope === "machine" ? machineListing(command.asJson) : folderListing(command.asJson));
            break;
        case "kill":
            killRange(command.scope);
            break;
        case "move":
            await moveRange(ConfigFile.find(process.cwd()));
            break;
        case "release":
            await releaseRange(command.folder);
            break;
        case "pools":
            printPools();
            break;
        case "pools set":
            await RangeRegistry.setPools(command.texts);
            printPools();
            break;
        case "pools reset":
            await RangeRegistry.resetPools();
            printPools();
            break;
    }
}

function commandOf(args: string[]): LeewayCommand | undefined {
    const [subcommand, ...rest] = args;

    switch (subcommand) {
        case "--help":
        case "-h":
            return { kind: "help" };
        case "--version":
            return { kind: "version" };
        case "env": {
            const flags = flagsOf(rest, ["--export"]);

            return flags && { kind: "env", asExports: flags.has("--export") };
        }
        case "list": {
            const flags = flagsOf(rest, ["--all", "--json"]);

            return flags && { kind: "list", scope: flags.has("--all") ? "machine" : "folder", asJson: flags.has("--json") };
        }
        case "kill": {
            const scope = killScopeOf(rest);

            return scope === undefined ? undefined : { kind: "kill", scope };
        }
        case "move":
            return rest.length === 0 ? { kind: "move" } : undefined;
        case "release":
            return rest.length <= 1 && !rest[0]?.startsWith("-") ? { kind: "release", folder: rest[0] } : undefined;
        case "pools":
            return poolsCommandOf(rest);
        default: {
            const request = ExecCommand.requestOf(args);

            return request && { kind: "exec", request };
        }
    }
}

function flagsOf(rest: string[], known: string[]): Set<string> | undefined {
    const flags = new Set(rest);
    const isRepeated = flags.size < rest.length;

    return isRepeated || rest.some(arg => !known.includes(arg)) ? undefined : flags;
}

function killScopeOf(rest: string[]): KillScope | undefined {
    const [arg, ...extra] = rest;

    if (arg === undefined) {
        return "folder";
    }

    if (extra.length > 0) {
        return undefined;
    }

    if (arg === "--orphans") {
        return "orphans";
    }

    return /^\d+$/.test(arg) ? Number(arg) : undefined;
}

function poolsCommandOf(rest: string[]): LeewayCommand | undefined {
    const [option, ...texts] = rest;

    if (option === "set") {
        return { kind: "pools set", texts };
    }

    if (option === undefined) {
        return { kind: "pools" };
    }

    return option === "reset" && texts.length === 0 ? { kind: "pools reset" } : undefined;
}

function printVersion(): void {
    const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));

    process.stdout.write(`${version}\n`);
}

function folderListing(asJson: boolean): string {
    const folder = ConfigFile.folderOf(process.cwd());

    if (!folder) {
        failWith(`${ConfigFile.missingMessage(process.cwd())}; leeway list --all shows every range on the machine`);
    }

    const entry = RangeRegistry.entryOfFolder(RangeRegistry.livingEntries(), folder, process.platform);
    const listeners = entry ? ListenerScan.listeners() : [];
    const listing = RangeListing.collectFolder(entry, listeners, () => ProcessTree.rows());

    return asJson ? jsonText(listing) : RangeListing.renderFolder(listing, folder);
}

function machineListing(asJson: boolean): string {
    const pools = RangeRegistry.pools();
    const listing = RangeListing.collect(RangeRegistry.livingEntries(), ListenerScan.listeners(), pools, () => ProcessTree.rows());

    return asJson ? jsonText(listing) : RangeListing.render(listing, pools, ConfigFile.folderOf(process.cwd()), process.platform);
}

function jsonText(listing: FolderListing): string {
    return `${JSON.stringify(listing, undefined, 4)}\n`;
}

async function execWithPorts(found: FoundConfig, { mode, command }: ExecRequest): Promise<void> {
    const names = [...Object.keys(found.config.ports), ...Object.keys(found.config.pinned ?? {})];
    const refusal = ExecCommand.refusal(command, names);

    if (refusal) {
        failWith(refusal);
    }

    const ports = await portsOfMode(found, mode);

    RunWithPorts.runAndExit(ExecCommand.commandLine(command, ports), { ...ports, [ConfigFile.FOLDER_VARIABLE]: found.folder });
}

async function portsOfMode(found: FoundConfig, mode: ExecMode): Promise<Record<string, number>> {
    if (mode === "inherit") {
        return devPorts(found.config);
    }

    if (mode === "default") {
        const ports = devPorts(found.config, {});

        process.stderr.write(FolderRange.table(found, ports));

        return ports;
    }

    const inherited = FolderRange.inheritedPorts(found, process.env, process.platform);

    if (inherited) {
        return inherited;
    }

    return printClaim(found, await FolderRange.claim(found));
}

function printClaim(found: FoundConfig, claim: RangeClaim): Record<string, number> {
    const ports = { ...claim.entry.ports, ...FolderRange.pinnedPorts(found.config) };

    process.stderr.write(FolderRange.table(found, ports, claim.entry) + (FolderRange.movedWarning(claim) ?? "") + holdersHint(claim));

    return ports;
}

function holdersHint({ inUse }: RangeClaim): string {
    if (Object.keys(inUse).length === 0) {
        return "";
    }

    try {
        return PortHolders.hint(inUse, ListenerScan.listeners(), ProcessTree.rows());
    } catch {
        return PortHolders.hint(inUse, [], []);
    }
}

async function printEnvLines(found: FoundConfig, asExports: boolean): Promise<void> {
    const ports = await portsOfMode(found, "claim");
    const linePrefix = asExports ? "export " : "";

    process.stdout.write(
        Object.entries(ports)
            .map(([name, port]) => `${linePrefix}${name}=${port}\n`)
            .join(""),
    );
}

function killRange(scope: KillScope): void {
    const entries = RangeRegistry.livingEntries();
    const listeners = ListenerScan.listeners().filter(listener => listener.pid !== process.pid);
    const plan = killPlan(entries, listeners, scope);
    const failures = ProcessTree.killTrees(RangeKill.visiblePids(plan), RangeKill.killsRuns(plan));

    process.stdout.write(RangeKill.render(plan, failures));

    if (RangeKill.failed(plan, failures)) {
        process.exit(1);
    }
}

function killPlan(entries: RangeEntry[], listeners: PortListener[], scope: KillScope): KillPlan {
    if (scope === "folder") {
        return RangeKill.planOfFolder(entries, listeners, ConfigFile.find(process.cwd()).folder, process.platform);
    }

    if (scope === "orphans") {
        return RangeKill.planOfOrphans(entries, listeners, RangeRegistry.pools());
    }

    return RangeKill.planOfPort(entries, listeners, scope, () => RangeRegistry.pools());
}

async function moveRange(found: FoundConfig): Promise<void> {
    const claim = await FolderRange.move(found);

    printClaim(found, claim);

    if (claim.previous) {
        process.stderr.write(
            listenersLeftIn(claim.previous, RangeRegistry.pools())
                .map(
                    ({ pid, port }) =>
                        `  pid ${pid ?? "?"}  ${port}  still listening; if it's this folder's, stop it with leeway kill ${port}\n`,
                )
                .join(""),
        );
    }
}

async function releaseRange(folder: string | undefined): Promise<void> {
    const pools = RangeRegistry.pools();
    const released = await RangeRegistry.release(folder === undefined ? ConfigFile.find(process.cwd()).folder : path.resolve(folder));

    process.stdout.write(`leeway: released ${released.start}-${released.end} for ${released.folder}\n`);
    process.stdout.write(
        listenersLeftIn(released, pools)
            .map(({ pid, port }) => `  pid ${pid ?? "?"}  ${port}  still listening, now an orphan; stop it with leeway kill ${port}\n`)
            .join(""),
    );
}

function listenersLeftIn({ start, end }: RangeEntry, pools: Pool[]): PortListener[] {
    try {
        return ListenerScan.listeners().filter(
            listener => listener.port >= start && listener.port <= end && Pools.holds(pools, listener.port),
        );
    } catch {
        process.stderr.write(`leeway: could not check ${start}-${end} for servers still listening\n`);

        return [];
    }
}

function printPools(): void {
    process.stdout.write(Pools.render(RangeRegistry.pools()));
}

function failWith(message: string): never {
    process.stderr.write(`${message}\n`);
    process.exit(1);
}

try {
    await runLeeway();
} catch (error) {
    failWith(error instanceof Error ? error.message : String(error));
}
