import type { PortListener } from "../os/listener-scan.ts";
import { type Pool, Pools } from "../registry/pools.ts";
import type { ProcessRow } from "../os/process-tree.ts";
import { RangeRegistry, type RangeEntry } from "../registry/range-registry.ts";

export type ListedRange = Omit<RangeEntry, "ports"> & {
    ports: ListedPort[];
};

export type FolderListing = {
    ranges: ListedRange[];
    commands: Record<string, string>;
};

export type Listing = FolderListing & {
    orphans: PortListener[];
};

type ListedPort = {
    name: string;
    port: number;
    pids: (number | null)[];
};

export class RangeListing {
    private static readonly SHORT_COMMAND_LENGTH = 60;

    static collect(entries: RangeEntry[], listeners: PortListener[], pools: Pool[], readProcessRows: () => ProcessRow[]): Listing {
        const ranges = [...entries].sort((left, right) => left.start - right.start).map(entry => listedRange(entry, listeners));
        const orphans = RangeListing.orphans(entries, listeners, pools);
        const commands = commandsOf([...pidsIn(ranges), ...orphans.map(orphan => orphan.pid)], readProcessRows);

        return { ranges, orphans, commands };
    }

    static collectFolder(entry: RangeEntry | undefined, listeners: PortListener[], readProcessRows: () => ProcessRow[]): FolderListing {
        const ranges = entry ? [listedRange(entry, listeners)] : [];

        return { ranges, commands: commandsOf(pidsIn(ranges), readProcessRows) };
    }

    static orphans(entries: RangeEntry[], listeners: PortListener[], pools: Pool[]): PortListener[] {
        return listeners.filter(listener => Pools.holds(pools, listener.port) && !RangeRegistry.entryOfPort(entries, listener.port));
    }

    static render(listing: Listing, pools: Pool[], thisFolder: string | undefined, platform: NodeJS.Platform): string {
        const { ranges, orphans, commands } = listing;

        if (ranges.length === 0 && orphans.length === 0) {
            return `leeway: no ranges are registered and nothing is listening in ${Pools.text(pools)}\n`;
        }

        const blocks = ranges.map(range => {
            const isThisFolder = thisFolder !== undefined && RangeRegistry.isSameFolder(range.folder, thisFolder, platform);

            return RangeListing.renderRange(range, commands, isThisFolder);
        });

        if (orphans.length > 0) {
            blocks.push(
                [
                    "orphans (in a pool, outside every range)",
                    ...orphans.flatMap(orphan => listenerLines(`  ${orphan.port}  `, [orphan.pid], commands)),
                ].join("\n"),
            );
        }

        return `${blocks.join("\n\n")}\n`;
    }

    static renderFolder({ ranges, commands }: FolderListing, folder: string): string {
        if (ranges.length === 0) {
            return `leeway: no range is registered for ${folder} yet; leeway <command> or leeway env claims one\n`;
        }

        return ranges.map(range => `${RangeListing.renderRange(range, commands, false)}\n`).join("");
    }

    static shortCommand(commandLine: string): string {
        const tokens = commandLine.match(/(?:"[^"]*"|[^\s"])+/g) ?? [];
        const short = tokens.map(token => token.replaceAll('"', "").split(/[\\/]/).at(-1)).join(" ");

        return short.length > RangeListing.SHORT_COMMAND_LENGTH ? `${short.slice(0, RangeListing.SHORT_COMMAND_LENGTH - 1)}…` : short;
    }

    private static renderRange(range: ListedRange, commands: Record<string, string>, isThisFolder: boolean): string {
        const nameWidth = Math.max(...range.ports.map(listed => listed.name.length));
        const header = `${range.folder}  ${range.start}-${range.end}${isThisFolder ? "  (this folder)" : ""}`;
        const rows = range.ports.flatMap(listed =>
            listenerLines(`  ${listed.name.padEnd(nameWidth)}  ${listed.port}  `, listed.pids, commands),
        );

        return [header, ...rows].join("\n");
    }
}

function listedRange({ folder, start, end, ports }: RangeEntry, listeners: PortListener[]): ListedRange {
    return {
        folder,
        start,
        end,
        ports: Object.entries(ports)
            .sort(([, left], [, right]) => left - right)
            .map(([name, port]) => ({
                name,
                port,
                pids: listeners.filter(listener => listener.port === port).map(listener => listener.pid),
            })),
    };
}

function pidsIn(ranges: ListedRange[]): (number | null)[] {
    return ranges.flatMap(range => range.ports.flatMap(listed => listed.pids));
}

function commandsOf(pids: (number | null)[], readProcessRows: () => ProcessRow[]): Record<string, string> {
    const visiblePids = new Set(pids.filter(pid => pid !== null));
    const processRows = visiblePids.size > 0 ? readProcessRows() : [];

    return Object.fromEntries(
        processRows.filter(row => visiblePids.has(row.pid) && row.commandLine !== "").map(row => [String(row.pid), row.commandLine]),
    );
}

function listenerLines(prefix: string, pids: (number | null)[], commands: Record<string, string>): string[] {
    if (pids.length === 0) {
        return [`${prefix}-`];
    }

    return pids.map((pid, index) => `${index === 0 ? prefix : " ".repeat(prefix.length)}${listenerCell(pid, commands)}`);
}

function listenerCell(pid: number | null, commands: Record<string, string>): string {
    if (pid === null) {
        return "pid ?";
    }

    const commandLine = commands[pid];

    return commandLine === undefined ? `pid ${pid}` : `pid ${pid}  ${RangeListing.shortCommand(commandLine)}`;
}
