import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { RangeRegistry } from "../src/registry/range-registry.ts";
import { LeewayCli } from "./leeway-cli.ts";
import { Listeners } from "./listeners.ts";

const KEEPER = `import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", ${JSON.stringify(Listeners.serverScript)}, process.argv[2]], { stdio: "inherit" });
setInterval(() => {}, 1000);
`;

const servers: ChildProcess[] = [];

afterEach(async () => {
    await Promise.all(servers.splice(0).map(Listeners.stopTree));
    LeewayCli.removeTemporaryDirs();
});

describe("leeway list and kill", () => {
    it("lists only this folder's range, from a folder inside it, and the whole machine with --all", async () => {
        const { dir, home, pool, ports } = claimedFolder();
        const { dir: other } = LeewayCli.folder();
        const inside = path.join(dir, "src");
        fs.mkdirSync(inside);
        LeewayCli.run(["env"], other, home);
        const server = await startServer(ports.PORT_WEB);
        const orphan = await startServer(pool.end);

        const listed = LeewayCli.run(["list"], inside, home);
        const listedAll = LeewayCli.run(["list", "--all"], inside, home);

        const range = `${shown(dir)}  ${ports.PORT_WEB}-${ports.PORT_API}`;
        const [heading, web, api, ...rest] = listed.stdout.split("\n");

        expect([listed.status, listedAll.status]).toEqual([0, 0]);
        expect(heading).toBe(range);
        expect(web).toMatch(new RegExp(`^  PORT_WEB  ${ports.PORT_WEB}  pid ${server.pid}  node`));
        expect(api).toBe(`  PORT_API  ${ports.PORT_API}  -`);
        expect(rest).toEqual([""]);
        expect(listedAll.stdout).toContain([`${range}  (this folder)`, web, api, "", `${shown(other)}  `].join("\n"));
        expect(listedAll.stdout).toMatch(
            new RegExp(`\\n\\norphans \\(in a pool, outside every range\\)\\n  ${pool.end}  pid ${orphan.pid}  node.*\\n$`),
        );
    }, 60_000);

    it("says this folder has no range yet, without claiming one or needing the scan tools", () => {
        const { dir, home } = LeewayCli.folder();
        LeewayCli.run(["env"], LeewayCli.folder().dir, home);
        const claimedBefore = LeewayCli.claimedFolders(home);
        const pathName = Object.keys(process.env).find(name => name.toUpperCase() === "PATH") ?? "PATH";
        const emptyPath = { [pathName]: LeewayCli.temporaryDir("leeway-path-") };

        const listed = LeewayCli.run(["list"], dir, home, emptyPath);
        const asJson = LeewayCli.run(["list", "--json"], dir, home, emptyPath);

        expect(listed.status).toBe(0);
        expect(listed.stdout).toBe(`leeway: no range is registered for ${dir} yet; leeway <command> or leeway env claims one\n`);
        expect(asJson.status).toBe(0);
        expect(JSON.parse(asJson.stdout)).toEqual({ ranges: [], commands: {} });
        expect(LeewayCli.claimedFolders(home)).toEqual(claimedBefore);
    }, 60_000);

    it("fails outside every configured folder, naming leeway list --all", () => {
        const { home } = claimedFolder();

        const result = LeewayCli.run(["list"], home, home);

        expect(result.status).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toMatch(/^leeway: no leeway\.json in .*; leeway list --all shows every range on the machine\n$/);
    }, 60_000);

    it("lists this folder's range while the pools are unreadable, which fails --all", () => {
        const { dir, home, ports } = claimedFolder();
        const registryPath = RangeRegistry.defaultPath(home);
        fs.writeFileSync(registryPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(registryPath, "utf8")), pools: "41000-41999" }));

        const listed = LeewayCli.run(["list"], dir, home);
        const listedAll = LeewayCli.run(["list", "--all"], dir, home);

        expect(listed.status).toBe(0);
        expect(listed.stdout).toContain(`${shown(dir)}  ${ports.PORT_WEB}-${ports.PORT_API}\n`);
        expect(listedAll.status).toBe(1);
        expect(listedAll.stderr).toMatch(/^leeway: the pools in .*; fix it/);
    }, 60_000);

    it("lists the machine with nothing marked outside every configured folder", () => {
        const { dir, home, ports } = claimedFolder();

        const result = LeewayCli.run(["list", "--all"], home, home);

        expect(result.status).toBe(0);
        expect(result.stdout).toBe(
            `${shown(dir)}  ${ports.PORT_WEB}-${ports.PORT_API}\n  PORT_WEB  ${ports.PORT_WEB}  -\n  PORT_API  ${ports.PORT_API}  -\n`,
        );
    }, 60_000);

    it("maps each listening pid to its full command line in --json", async () => {
        const { dir, home, ports } = claimedFolder();
        const server = await startServer(ports.PORT_WEB);

        const result = LeewayCli.run(["list", "--json"], dir, home);

        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout).commands[String(server.pid)]).toMatch(new RegExp(`node.*createServer.* ${ports.PORT_WEB}$`, "i"));
    }, 60_000);

    it("lists this folder's range as JSON without orphans, and the whole machine with --all in either order", async () => {
        const { dir, home, pool, ports } = claimedFolder();
        const { dir: other } = LeewayCli.folder();
        LeewayCli.run(["env"], other, home);
        const server = await startServer(ports.PORT_WEB);
        const orphan = await startServer(pool.end);

        const listed = JSON.parse(LeewayCli.run(["list", "--json"], dir, home).stdout);
        const allFirst = JSON.parse(LeewayCli.run(["list", "--all", "--json"], dir, home).stdout);
        const jsonFirst = JSON.parse(LeewayCli.run(["list", "--json", "--all"], dir, home).stdout);

        const range = {
            folder: shown(dir),
            start: ports.PORT_WEB,
            end: ports.PORT_API,
            ports: [
                { name: "PORT_WEB", port: ports.PORT_WEB, pids: [server.pid] },
                { name: "PORT_API", port: ports.PORT_API, pids: [] },
            ],
        };

        expect(listed).toEqual({ ranges: [range], commands: { [String(server.pid)]: expect.stringContaining("createServer") } });
        expect(allFirst.ranges).toEqual([range, expect.objectContaining({ folder: shown(other) })]);
        expect(allFirst.orphans).toEqual([{ port: pool.end, pid: orphan.pid }]);
        expect(Object.keys(allFirst.commands).sort()).toEqual([String(server.pid), String(orphan.pid)].sort());
        expect(jsonFirst).toEqual(allFirst);
    }, 60_000);

    it("kills what listens in the current folder's range", async () => {
        const { dir, home, ports } = claimedFolder();
        const server = await startServer(ports.PORT_WEB);

        const result = LeewayCli.run(["kill"], dir, home);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain(`pid ${server.pid}  PORT_WEB ${ports.PORT_WEB}  killed`);
        await expect.poll(() => Listeners.accepts(ports.PORT_WEB)).toBe(false);
    }, 60_000);

    it("kills the leeway run above a listener, so a watcher can't restart it", async () => {
        const { dir, home, ports } = claimedFolder();
        fs.writeFileSync(path.join(dir, "watcher.mjs"), Listeners.watcherScript);
        const leeway = LeewayCli.start(["node", "watcher.mjs"], dir, home);
        const exited = new Promise(resolve => leeway.once("exit", resolve));

        servers.push(leeway);
        await new Promise(resolve => leeway.stdout?.once("data", resolve));

        const result = LeewayCli.run(["kill"], dir, home);

        expect(result.stdout).toContain(`PORT_WEB ${ports.PORT_WEB}  killed`);
        await new Promise(resolve => setTimeout(resolve, 1000));
        expect(await Listeners.accepts(ports.PORT_WEB)).toBe(false);
        await exited;
    }, 60_000);

    it("kills a listener and its watcher under the leeway run that this leeway kill shares, sparing the run", async () => {
        const { dir, home, ports } = claimedFolder();
        fs.writeFileSync(path.join(dir, "watcher.mjs"), Listeners.watcherScript);
        fs.writeFileSync(path.join(dir, "runner.mjs"), killingScript('spawn(process.execPath, ["watcher.mjs"], { stdio: "inherit" })'));
        const leeway = LeewayCli.start(["node", "runner.mjs"], dir, home);

        servers.push(leeway);
        const kill = await killReport(leeway);

        expect(kill.status).toBe(0);
        expect(kill.stdout).toContain(`PORT_WEB ${ports.PORT_WEB}  killed`);
        await new Promise(resolve => setTimeout(resolve, 1000));
        expect(await Listeners.accepts(ports.PORT_WEB)).toBe(false);
        expect(leeway.exitCode).toBeNull();
    }, 60_000);

    it("refuses to kill a listener above this leeway kill, leaving it listening", async () => {
        const { dir, home, ports } = claimedFolder();
        fs.writeFileSync(path.join(dir, "server.mjs"), killingScript("net.createServer().listen(Number(process.env.PORT_WEB))"));
        const leeway = LeewayCli.start(["node", "server.mjs"], dir, home);

        servers.push(leeway);
        const kill = await killReport(leeway);

        expect(kill.status).toBe(1);
        expect(kill.stdout).toContain(`PORT_WEB ${ports.PORT_WEB}  failed: above this leeway kill`);
        expect(await Listeners.accepts(ports.PORT_WEB)).toBe(true);
    }, 60_000);

    it("kills an orphan listening in the pool outside every range", async () => {
        const { home, pool } = claimedFolder();
        const orphanPort = pool.end;
        const server = await startServer(orphanPort);

        const result = LeewayCli.run(["kill", String(orphanPort)], home, home);

        expect(result.status).toBe(0);
        expect(result.stdout).toBe(`leeway: orphan port ${orphanPort}\n  pid ${server.pid}  ${orphanPort}  killed\n`);
        await expect.poll(() => Listeners.accepts(orphanPort)).toBe(false);
    }, 60_000);

    it("lists and kills an orphan listening in a pool the machine's owner set", async () => {
        const { dir, home } = LeewayCli.folder();
        const [orphanPort] = await freePorts(1);
        const server = await startServer(orphanPort);

        LeewayCli.run(["pools", "set", `${orphanPort}-${orphanPort}`], dir, home);
        const listed = LeewayCli.run(["list", "--all"], dir, home);
        const killed = LeewayCli.run(["kill", String(orphanPort)], dir, home);

        expect(listed.stdout).toMatch(
            new RegExp(`^orphans \\(in a pool, outside every range\\)\\n  ${orphanPort}  pid ${server.pid}  node.*\\n$`),
        );
        expect(killed.stdout).toBe(`leeway: orphan port ${orphanPort}\n  pid ${server.pid}  ${orphanPort}  killed\n`);
        await expect.poll(() => Listeners.accepts(orphanPort)).toBe(false);
    }, 60_000);

    it("kills only the listener on an orphan port, leaving the leeway run above it", async () => {
        const { dir, home, pool } = claimedFolder();
        const orphanPort = pool.end;
        fs.writeFileSync(path.join(dir, "keeper.mjs"), KEEPER);
        const leeway = LeewayCli.start(["node", "keeper.mjs", String(orphanPort)], dir, home);

        servers.push(leeway);
        await new Promise(resolve => leeway.stdout?.once("data", resolve));

        const result = LeewayCli.run(["kill", String(orphanPort)], home, home);

        expect(result.stdout).toContain(`${orphanPort}  killed`);
        await new Promise(resolve => setTimeout(resolve, 1000));
        expect(await Listeners.accepts(orphanPort)).toBe(false);
        expect(leeway.exitCode).toBeNull();
    }, 60_000);

    it("kills every orphan with --orphans, leaving what listens in a range", async () => {
        const { dir, home } = LeewayCli.folder();
        fs.writeFileSync(path.join(dir, "leeway.json"), JSON.stringify({ ports: { PORT_WEB: { port: 5173 } } }));
        const [rangePort, firstOrphanPort, secondOrphanPort] = await freePorts(3);
        LeewayCli.run(["pools", "set", ...[rangePort, firstOrphanPort, secondOrphanPort].map(port => `${port}-${port}`)], dir, home);
        LeewayCli.run(["env", "--export"], dir, home);
        const inRange = await startServer(rangePort);
        const firstOrphan = await startServer(firstOrphanPort);
        const secondOrphan = await startServer(secondOrphanPort);

        const result = LeewayCli.run(["kill", "--orphans"], home, home);

        const [heading, ...kills] = result.stdout.trimEnd().split("\n");

        expect(heading).toBe(
            `leeway: ${rangePort}-${rangePort}, ${firstOrphanPort}-${firstOrphanPort}, ${secondOrphanPort}-${secondOrphanPort} outside every range`,
        );
        expect(kills.sort()).toEqual(
            [`  pid ${firstOrphan.pid}  ${firstOrphanPort}  killed`, `  pid ${secondOrphan.pid}  ${secondOrphanPort}  killed`].sort(),
        );
        await expect.poll(() => Listeners.accepts(firstOrphanPort)).toBe(false);
        await expect.poll(() => Listeners.accepts(secondOrphanPort)).toBe(false);
        expect(await Listeners.accepts(rangePort)).toBe(true);
        expect(inRange.exitCode).toBeNull();
    }, 60_000);

    it("treats a folder that lost its leeway.json as holding no range: its listener is an orphan and the next claim takes its ports", async () => {
        const { dir, home, ports } = claimedFolder();
        LeewayCli.run(["pools", "set", `${ports.PORT_WEB}-${ports.PORT_API}`], dir, home);
        const server = await startServer(ports.PORT_WEB);
        fs.mkdirSync(path.join(dir, "node_modules"));
        fs.rmSync(path.join(dir, "leeway.json"));

        const listed = JSON.parse(LeewayCli.run(["list", "--all", "--json"], home, home).stdout);
        const killed = LeewayCli.run(["kill", "--orphans"], home, home);
        const next = LeewayCli.folder().dir;
        const claimed = LeewayCli.exportedPorts(LeewayCli.run(["env", "--export"], next, home).stdout);

        expect(listed.ranges).toEqual([]);
        expect(listed.orphans).toEqual([{ port: ports.PORT_WEB, pid: server.pid }]);
        expect(killed.stdout).toContain(`pid ${server.pid}  ${ports.PORT_WEB}  killed`);
        expect(claimed).toEqual(ports);
        expect(LeewayCli.claimedFolders(home)).toEqual([shown(next)]);
    }, 60_000);

    it("says so when there are no orphans, naming the pools", async () => {
        const { dir, home } = LeewayCli.folder();
        const [port] = await freePorts(1);
        const pool = `${port}-${port}`;
        LeewayCli.run(["pools", "set", pool], dir, home);

        const result = LeewayCli.run(["kill", "--orphans"], dir, home);

        expect(result.status).toBe(0);
        expect(result.stdout).toBe(`leeway: nothing is listening in ${pool} outside every range\n`);
    }, 60_000);

    it("refuses --orphans with a port, printing the usage", () => {
        const { home, ports } = claimedFolder();

        const result = LeewayCli.run(["kill", "--orphans", String(ports.PORT_WEB)], home, home);

        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(/^usage: leeway/);
    }, 60_000);

    it("kills the range holding a given port from any folder", async () => {
        const { home, ports } = claimedFolder();
        const server = await startServer(ports.PORT_WEB);

        const result = LeewayCli.run(["kill", String(ports.PORT_API)], home, home);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain(`pid ${server.pid}  PORT_WEB ${ports.PORT_WEB}  killed`);
        await expect.poll(() => Listeners.accepts(ports.PORT_WEB)).toBe(false);
    }, 60_000);

    it("kills the range holding a given port while the pools are unreadable, and refuses an orphan port", () => {
        const { dir, home, ports } = claimedFolder();
        const registryPath = RangeRegistry.defaultPath(home);
        fs.writeFileSync(registryPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(registryPath, "utf8")), pools: "41000-41999" }));

        const inRange = LeewayCli.run(["kill", String(ports.PORT_API)], home, home);
        const orphan = LeewayCli.run(["kill", String((ports.PORT_API ?? 0) + 100)], home, home);

        expect(inRange.status).toBe(0);
        expect(inRange.stdout).toBe(`leeway: nothing is listening in ${shown(dir)}  ${ports.PORT_WEB}-${ports.PORT_API}\n`);
        expect(orphan.status).toBe(1);
        expect(orphan.stderr).toMatch(/^leeway: the pools in .*; fix it/);
    }, 60_000);

    it("says so when nothing listens in the range", () => {
        const { dir, home, ports } = claimedFolder();

        const result = LeewayCli.run(["kill"], dir, home);

        expect(result.status).toBe(0);
        expect(result.stdout).toBe(`leeway: nothing is listening in ${shown(dir)}  ${ports.PORT_WEB}-${ports.PORT_API}\n`);
    }, 60_000);
});

describe("leeway release", () => {
    it("releases this folder's range, so leeway list --all no longer shows it and the next claim takes the ports again", () => {
        const { dir, home, ports } = claimedFolder();
        const other = LeewayCli.folder().dir;
        LeewayCli.run(["env", "--export"], other, home);

        const result = LeewayCli.run(["release"], dir, home);
        const listed = LeewayCli.run(["list", "--all", "--json"], dir, home);
        const reclaimed = LeewayCli.exportedPorts(LeewayCli.run(["env", "--export"], LeewayCli.folder().dir, home).stdout);

        expect(result.status).toBe(0);
        expect(result.stdout).toBe(`leeway: released ${ports.PORT_WEB}-${ports.PORT_API} for ${shown(dir)}\n`);
        expect(JSON.parse(listed.stdout).ranges.map((range: { folder: string }) => range.folder)).toEqual([shown(other)]);
        expect(reclaimed).toEqual(ports);
    }, 60_000);

    it("releases a folder given by path from anywhere, even once the folder is gone", () => {
        const { dir, home, ports } = claimedFolder();
        fs.rmSync(dir, { recursive: true, force: true });

        const result = LeewayCli.run(["release", dir], home, home);

        expect(result.status).toBe(0);
        expect(result.stdout).toBe(`leeway: released ${ports.PORT_WEB}-${ports.PORT_API} for ${shown(dir)}\n`);
    }, 60_000);

    it("fails for a folder without a range and writes nothing", () => {
        const { dir, home } = claimedFolder();
        const registryPath = RangeRegistry.defaultPath(home);
        const before = fs.readFileSync(registryPath, "utf8");

        const result = LeewayCli.run(["release", path.join(dir, "typo")], dir, home);

        expect(result.status).toBe(1);
        expect(result.stderr).toBe(`leeway: ${path.join(dir, "typo")} has no range\n`);
        expect(fs.readFileSync(registryPath, "utf8")).toBe(before);
    }, 60_000);

    it("says what still listens in the released range is an orphan now, and leaves it running", async () => {
        const { dir, home, ports } = claimedFolder();
        const server = await startServer(ports.PORT_WEB);

        const result = LeewayCli.run(["release"], dir, home);
        const listed = LeewayCli.run(["list", "--all", "--json"], dir, home);

        expect(result.stdout).toBe(
            `leeway: released ${ports.PORT_WEB}-${ports.PORT_API} for ${shown(dir)}\n` +
                `  pid ${server.pid}  ${ports.PORT_WEB}  still listening, now an orphan; stop it with leeway kill ${ports.PORT_WEB}\n`,
        );
        expect(await Listeners.accepts(ports.PORT_WEB)).toBe(true);
        expect(JSON.parse(listed.stdout).orphans).toEqual([{ port: ports.PORT_WEB, pid: server.pid }]);
    }, 60_000);

    it("releases and says so when the listener scan fails", () => {
        const { dir, home, ports } = claimedFolder();
        const pathName = Object.keys(process.env).find(name => name.toUpperCase() === "PATH") ?? "PATH";

        const result = LeewayCli.run(["release"], dir, home, { [pathName]: LeewayCli.temporaryDir("leeway-path-") });

        expect(result.status).toBe(0);
        expect(result.stdout).toBe(`leeway: released ${ports.PORT_WEB}-${ports.PORT_API} for ${shown(dir)}\n`);
        expect(result.stderr).toBe(`leeway: could not check ${ports.PORT_WEB}-${ports.PORT_API} for servers still listening\n`);
        expect(LeewayCli.claimedFolders(home)).toEqual([]);
    }, 60_000);

    it("calls no listener an orphan when the released range lies outside the pools", async () => {
        const { dir, home, ports } = claimedFolder();
        await startServer(ports.PORT_WEB);
        LeewayCli.run(["pools", "set", "40000-40999"], dir, home);

        const result = LeewayCli.run(["release"], dir, home);

        expect(result.status).toBe(0);
        expect(result.stdout).toBe(`leeway: released ${ports.PORT_WEB}-${ports.PORT_API} for ${shown(dir)}\n`);
    }, 60_000);
});

describe("leeway move", () => {
    it("names what still listens on the old range, with the kill that stops it", async () => {
        const { dir, home, ports } = claimedFolder();
        const server = await startServer(ports.PORT_WEB);

        const moved = LeewayCli.run(["move"], dir, home);
        const killed = LeewayCli.run(["kill", String(ports.PORT_WEB)], dir, home);

        expect(moved.status).toBe(0);
        expect(moved.stderr).toMatch(
            new RegExp(
                `\\n  pid ${server.pid}  ${ports.PORT_WEB}  still listening; if it's this folder's, stop it with leeway kill ${ports.PORT_WEB}\\n$`,
            ),
        );
        expect(killed.status).toBe(0);
        await expect.poll(() => Listeners.accepts(ports.PORT_WEB)).toBe(false);
    }, 60_000);

    it("names nothing when nothing listens on the old range", () => {
        const { dir, home, ports } = claimedFolder();

        const moved = LeewayCli.run(["move"], dir, home);

        expect(moved.status).toBe(0);
        expect(moved.stderr).toMatch(/restart anything still using the old ports\n$/);
        expect(moved.stderr).not.toContain(`leeway kill ${ports.PORT_WEB}`);
    }, 60_000);
});

describe.runIf(process.platform === "linux")("leeway list and kill without the linux scan tools", () => {
    it("names iproute2 when ss is not on PATH, while a claim still works", () => {
        const { dir, home } = LeewayCli.folder();
        const emptyPath = { PATH: LeewayCli.temporaryDir("leeway-path-") };

        const claimed = LeewayCli.run(["env"], dir, home, emptyPath);
        const listed = LeewayCli.run(["list"], dir, home, emptyPath);
        const killed = LeewayCli.run(["kill"], dir, home, emptyPath);

        expect(claimed.status).toBe(0);
        expect([listed.status, listed.stderr]).toEqual([1, "leeway: install iproute2 for ss\n"]);
        expect([killed.status, killed.stderr]).toEqual([1, "leeway: install iproute2 for ss\n"]);
    });

    it("names procps when ss is on PATH but ps is not", async () => {
        const { dir, home, ports } = claimedFolder();
        const pathDir = LeewayCli.temporaryDir("leeway-path-");
        await startServer(ports.PORT_WEB);
        fs.symlinkSync(spawnSync("sh", ["-c", "command -v ss"], { encoding: "utf8" }).stdout.trim(), path.join(pathDir, "ss"));

        const listed = LeewayCli.run(["list"], dir, home, { PATH: pathDir });
        const killed = LeewayCli.run(["kill"], dir, home, { PATH: pathDir });

        expect([listed.status, listed.stderr]).toEqual([1, "leeway: install procps for ps\n"]);
        expect([killed.status, killed.stderr]).toEqual([1, "leeway: install procps for ps\n"]);
    }, 60_000);
});

function claimedFolder() {
    const folder = LeewayCli.folder();
    const ports = LeewayCli.exportedPorts(LeewayCli.run(["env", "--export"], folder.dir, folder.home).stdout);

    return { ...folder, ports };
}

function killingScript(startListener: string): string {
    return `import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
${startListener};
const accepts = () => new Promise(resolve => {
    const socket = net.connect(Number(process.env.PORT_WEB), "127.0.0.1", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
});
while (!(await accepts())) await new Promise(resolve => setTimeout(resolve, 100));
const kill = spawnSync(process.execPath, [${JSON.stringify(LeewayCli.cliPath)}, "kill"], { encoding: "utf8" });
console.log(JSON.stringify({ status: kill.status, stdout: kill.stdout }));
setInterval(() => {}, 1000);
`;
}

async function killReport(leeway: ChildProcess): Promise<{ status: number | null; stdout: string }> {
    for await (const line of readline.createInterface({ input: leeway.stdout! })) {
        if (line.startsWith("{")) {
            return JSON.parse(line);
        }
    }

    throw new Error("leeway exited before the kill reported");
}

function shown(dir: string): string {
    return process.platform === "win32" ? dir.toLowerCase() : dir;
}

function startServer(port: number | undefined): Promise<ChildProcess> {
    const server = spawn(process.execPath, ["-e", Listeners.serverScript, String(port)], { stdio: ["ignore", "pipe", "inherit"] });

    servers.push(server);

    return new Promise((resolve, reject) => {
        server.stdout?.once("data", () => resolve(server));
        server.once("exit", code => reject(new Error(`server exited with ${code} before listening`)));
    });
}

async function freePorts(count: number): Promise<number[]> {
    const holders = Array.from({ length: count }, () => net.createServer());
    const ports = await Promise.all(
        holders.map(holder => new Promise<number>(resolve => holder.listen(0, () => resolve((holder.address() as net.AddressInfo).port)))),
    );

    await Promise.all(holders.map(holder => new Promise(resolve => holder.close(resolve))));

    return ports;
}
