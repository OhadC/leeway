import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WriteRefusingFolder } from "../../test/write-refusing-folder.ts";
import { RangeRegistry, type ClaimRangeOptions, type PortBindState, type RangeEntry } from "./range-registry.ts";

const cleanups: (() => void)[] = [];

afterEach(() => {
    WriteRefusingFolder.allowAgain();
    cleanups.splice(0).forEach(cleanup => cleanup());
});

describe("RangeRegistry.claim", () => {
    it("gives the first folder a range at the start of the pool, one port per name", async () => {
        const home = createHome();
        const registryPath = RangeRegistry.defaultPath(home);

        const { entry, previous } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B", "PORT_C"]);

        expect(entry).toEqual({ folder: "/repo", start: 21000, end: 21002, ports: { PORT_A: 21000, PORT_B: 21001, PORT_C: 21002 } });
        expect(previous).toBeUndefined();
        expect(JSON.parse(fs.readFileSync(path.join(home, ".leeway", "ranges.json"), "utf8"))).toEqual({
            version: 1,
            folders: { "/repo": { start: 21000, end: 21002, ports: { PORT_A: 21000, PORT_B: 21001, PORT_C: 21002 } } },
        });
    });

    it("gives a folder the same range on every claim with the same names", async () => {
        const registryPath = createRegistryPath();
        await claim(registryPath, "/other", ["PORT_X"]);
        const { entry: first } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B"]);

        const again = await claim(registryPath, "/repo", ["PORT_A", "PORT_B"]);

        expect(first).toEqual({ folder: "/repo", start: 21001, end: 21002, ports: { PORT_A: 21001, PORT_B: 21002 } });
        expect(again).toEqual({ entry: first, previous: first, inUse: {} });
        expect(Object.keys(readRegistry(registryPath).folders)).toEqual(["/other", "/repo"]);
    });

    it("keeps a range that is not living in the registry when the claim keeps its own range", async () => {
        const deleted = { start: 21000, end: 21000, ports: { PORT_X: 21000 } };
        const kept = { start: 21010, end: 21011, ports: { PORT_A: 21010, PORT_B: 21011 } };
        const registryPath = createRegistryPath({ version: 1, folders: { "/deleted": deleted, "/repo": kept } });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B"], { holdsConfig: candidate => candidate !== "/deleted" });

        expect(entry).toEqual({ folder: "/repo", ...kept });
        expect(readRegistry(registryPath).folders).toEqual({ "/deleted": deleted, "/repo": kept });
    });

    it("moves a folder whose range overlaps another folder's, as a hand-edited registry can", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: {
                "/other": { start: 21000, end: 21001, ports: { PORT_X: 21000, PORT_Y: 21001 } },
                "/repo": { start: 21001, end: 21002, ports: { PORT_A: 21001, PORT_B: 21002 } },
            },
        });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B"]);

        expect(entry).toEqual({ folder: "/repo", start: 21002, end: 21003, ports: { PORT_A: 21003, PORT_B: 21002 } });
    });

    it("moves a folder whose range lies outside the pool into the pool", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: { "/repo": { start: 5000, end: 5001, ports: { PORT_A: 5000, PORT_B: 5001 } } },
        });

        const { entry, previous } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B"]);

        expect(entry).toEqual({ folder: "/repo", start: 21000, end: 21001, ports: { PORT_A: 21000, PORT_B: 21001 } });
        expect(previous).toEqual({ folder: "/repo", start: 5000, end: 5001, ports: { PORT_A: 5000, PORT_B: 5001 } });
    });

    it("places folders with different catalogue sizes side by side without overlap", async () => {
        const registryPath = createRegistryPath();

        const small = await claim(registryPath, "/small-repo", ["PORT_A", "PORT_B"]);
        const large = await claim(registryPath, "/large-repo", ["PORT_W", "PORT_X", "PORT_Y", "PORT_Z"]);
        const third = await claim(registryPath, "/third", ["PORT_A", "PORT_B"]);

        expect([small, large, third].map(({ entry: { start, end } }) => ({ start, end }))).toEqual([
            { start: 21000, end: 21001 },
            { start: 21002, end: 21005 },
            { start: 21006, end: 21007 },
        ]);
    });

    it("drops a range that is not living and hands its ports to the next claim that fits", async () => {
        const alive = { start: 21002, end: 21003, ports: { PORT_A: 21002, PORT_B: 21003 } };
        const registryPath = createRegistryPath({
            version: 1,
            folders: { "/deleted": { start: 21000, end: 21001, ports: { PORT_A: 21000, PORT_B: 21001 } }, "/alive": alive },
        });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B"], { holdsConfig: candidate => candidate !== "/deleted" });

        expect(entry).toEqual({ folder: "/repo", start: 21000, end: 21001, ports: { PORT_A: 21000, PORT_B: 21001 } });
        expect(readRegistry(registryPath).folders).toEqual({
            "/alive": alive,
            "/repo": { start: 21000, end: 21001, ports: { PORT_A: 21000, PORT_B: 21001 } },
        });
    });

    it("keeps a folder's start when its catalogue grows into free ports", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: {
                "/repo": { start: 21010, end: 21011, ports: { PORT_A: 21010, PORT_B: 21011 } },
                "/other": { start: 21020, end: 21020, ports: { PORT_X: 21020 } },
            },
        });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B", "PORT_C"]);

        expect(entry).toEqual({ folder: "/repo", start: 21010, end: 21012, ports: { PORT_A: 21010, PORT_B: 21011, PORT_C: 21012 } });
    });

    it("moves a growing folder to the first gap that fits when the next ports belong to another folder", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: {
                "/low": { start: 21000, end: 21001, ports: { PORT_X: 21000, PORT_Y: 21001 } },
                "/repo": { start: 21004, end: 21005, ports: { PORT_A: 21004, PORT_B: 21005 } },
                "/next": { start: 21006, end: 21006, ports: { PORT_X: 21006 } },
            },
        });

        const { entry, previous } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B", "PORT_C", "PORT_D", "PORT_E"]);

        expect(previous).toEqual({ folder: "/repo", start: 21004, end: 21005, ports: { PORT_A: 21004, PORT_B: 21005 } });
        expect(entry).toEqual({
            folder: "/repo",
            start: 21007,
            end: 21011,
            ports: { PORT_A: 21007, PORT_B: 21008, PORT_C: 21009, PORT_D: 21010, PORT_E: 21011 },
        });
    });

    it("keeps a folder's start when its catalogue shrinks", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: { "/repo": { start: 21010, end: 21012, ports: { PORT_A: 21010, PORT_B: 21011, PORT_C: 21012 } } },
        });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_C"]);

        expect(entry).toEqual({ folder: "/repo", start: 21010, end: 21011, ports: { PORT_A: 21010, PORT_C: 21011 } });
    });

    it("skips past a port something else holds or the OS reserved to the next start whose ports are all free", async () => {
        const registryPath = createRegistryPath();

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B"], {
            testPort: portStates({ 21001: "in-use", 21003: "unavailable" }),
        });

        expect(entry).toEqual({ folder: "/repo", start: 21004, end: 21005, ports: { PORT_A: 21004, PORT_B: 21005 } });
    });

    it("keeps a folder's range while its own servers listen on it, reporting the ports in use", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: { "/repo": { start: 21010, end: 21011, ports: { PORT_A: 21010, PORT_B: 21011 } } },
        });

        const { entry, inUse } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B", "PORT_C"], {
            testPort: portStates({ 21010: "in-use", 21011: "in-use" }),
        });

        expect(entry).toEqual({ folder: "/repo", start: 21010, end: 21012, ports: { PORT_A: 21010, PORT_B: 21011, PORT_C: 21012 } });
        expect(inUse).toEqual({ PORT_A: 21010, PORT_B: 21011 });
    });

    it("moves a folder when one of its ports with no listener has become unavailable", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: {
                "/other": { start: 21000, end: 21001, ports: { PORT_X: 21000, PORT_Y: 21001 } },
                "/repo": { start: 21010, end: 21011, ports: { PORT_A: 21010, PORT_B: 21011 } },
            },
        });

        const { entry, previous } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B"], {
            testPort: portStates({ 21010: "in-use", 21011: "unavailable" }),
        });

        expect(previous).toEqual({ folder: "/repo", start: 21010, end: 21011, ports: { PORT_A: 21010, PORT_B: 21011 } });
        expect(entry).toEqual({ folder: "/repo", start: 21002, end: 21003, ports: { PORT_A: 21002, PORT_B: 21003 } });
        expect(readRegistry(registryPath).folders["/repo"]).toEqual({ start: 21002, end: 21003, ports: { PORT_A: 21002, PORT_B: 21003 } });
    });

    it("treats another folder's entry with extra keys as holding its ports, and keeps its keys", async () => {
        const newer = { start: 21000, end: 21001, ports: { PORT_X: 21000, PORT_Y: 21001 }, pool: "web", pinned: true };
        const registryPath = createRegistryPath({ version: 1, folders: { "/newer": newer } });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A"]);

        expect(entry.start).toBe(21002);
        expect(readRegistry(registryPath).folders["/newer"]).toEqual(newer);
    });

    it("keeps the extra keys of the folder's own entry when the claim keeps its range", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: { "/repo": { start: 21010, end: 21010, ports: { PORT_A: 21010 }, pool: "web" } },
        });

        await claim(registryPath, "/repo", ["PORT_A", "PORT_B"]);

        expect(readRegistry(registryPath).folders["/repo"]).toEqual({
            start: 21010,
            end: 21011,
            ports: { PORT_A: 21010, PORT_B: 21011 },
            pool: "web",
        });
    });

    it("keeps the extra keys of the folder's own entry when the claim moves its range", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: {
                "/repo": { start: 21010, end: 21010, ports: { PORT_A: 21010 }, pool: "web" },
                "/next": { start: 21011, end: 21011, ports: { PORT_X: 21011 } },
            },
        });

        await claim(registryPath, "/repo", ["PORT_A", "PORT_B"]);

        expect(readRegistry(registryPath).folders["/repo"]).toEqual({
            start: 21000,
            end: 21001,
            ports: { PORT_A: 21000, PORT_B: 21001 },
            pool: "web",
        });
    });

    it("treats a range reaching outside the pool as holding its ports", async () => {
        const straddling = { start: 20990, end: 21004, ports: { PORT_X: 20990, PORT_Y: 21004 } };
        const registryPath = createRegistryPath({ version: 1, folders: { "/straddling": straddling } });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A"]);

        expect(entry.start).toBe(21005);
        expect(readRegistry(registryPath).folders["/straddling"]).toEqual(straddling);
    });

    it("writes back entries without a readable range unchanged, without treating them as holding ports", async () => {
        const unknown = {
            "/no-range": { ports: { PORT_A: 21000 }, pool: "web" },
            "/reversed": { start: 21001, end: 21000, ports: { PORT_A: 21000 } },
            "/past-the-last-port": { start: 21000, end: 65536, ports: { PORT_A: 21000 } },
            "/fractional": { start: 21000.5, end: 21001, ports: { PORT_A: 21001 } },
            "/text": { start: "21000", end: "21001", ports: { PORT_A: 21000 } },
            "/not-an-object": "21000",
        };
        const registryPath = createRegistryPath({ version: 1, folders: unknown });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B"]);

        expect(entry.start).toBe(21000);
        expect(readRegistry(registryPath).folders).toEqual({
            ...unknown,
            "/repo": { start: 21000, end: 21001, ports: { PORT_A: 21000, PORT_B: 21001 } },
        });
    });

    it("treats differently spelled paths of one Windows folder as one folder", async () => {
        const registryPath = createRegistryPath();

        const { entry: first } = await claim(registryPath, "C:\\Worktrees\\Repo", ["PORT_A"], { platform: "win32" });
        const { entry: second } = await claim(registryPath, "c:/worktrees/repo/", ["PORT_A"], { platform: "win32" });

        expect(second).toEqual({ folder: "c:\\worktrees\\repo", start: 21000, end: 21000, ports: { PORT_A: 21000 } });
        expect(second).toEqual(first);
        expect(Object.keys(readRegistry(registryPath).folders)).toEqual(["c:\\worktrees\\repo"]);
    });

    it("recognises a folder's entry stored under a differently spelled key, and rewrites it under one key", async () => {
        const stored = { start: 21010, end: 21010, ports: { PORT_A: 21010 } };
        const registryPath = createRegistryPath({ version: 1, folders: { "C:/Worktrees/Repo/": stored } });

        const { entry, previous } = await claim(registryPath, "c:\\worktrees\\repo", ["PORT_A"], { platform: "win32" });

        expect(entry).toEqual({ folder: "c:\\worktrees\\repo", ...stored });
        expect(previous).toEqual(entry);
        expect(readRegistry(registryPath).folders).toEqual({ "c:\\worktrees\\repo": stored });
    });

    it("keeps Linux folder paths that differ only in case apart", async () => {
        const registryPath = createRegistryPath();

        const upper = await claim(registryPath, "/home/dev/Repo", ["PORT_A"]);
        const lower = await claim(registryPath, "/home/dev/repo/", ["PORT_A"]);

        expect([upper.entry.start, lower.entry.start]).toEqual([21000, 21001]);
        expect(Object.keys(readRegistry(registryPath).folders)).toEqual(["/home/dev/Repo", "/home/dev/repo"]);
    });

    it.each([7, "2.0"])("claims from a registry with version %j and keeps that version", async version => {
        const registryPath = createRegistryPath({ version, folders: {} });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A"]);

        expect(entry).toEqual({ folder: "/repo", start: 21000, end: 21000, ports: { PORT_A: 21000 } });
        expect(readRegistry(registryPath).version).toBe(version);
    });

    it("claims from a registry without a version and writes none", async () => {
        const registryPath = createRegistryPath({ folders: {} });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A"]);

        expect(entry).toEqual({ folder: "/repo", start: 21000, end: 21000, ports: { PORT_A: 21000 } });
        expect(readRegistry(registryPath)).not.toHaveProperty("version");
    });

    it("keeps top-level registry data it does not understand", async () => {
        const registryPath = createRegistryPath({ version: 1, profiles: { web: [30000, 30999] }, folders: {} });

        await claim(registryPath, "/repo", ["PORT_A"]);

        expect(readRegistry(registryPath)).toEqual({
            version: 1,
            profiles: { web: [30000, 30999] },
            folders: { "/repo": { start: 21000, end: 21000, ports: { PORT_A: 21000 } } },
        });
    });

    it.each([
        ["corrupt JSON", "{ not json"],
        ["a JSON array", "[]"],
        ["a registry without folders", JSON.stringify({ version: 1 })],
        ["a registry whose folders is not an object", JSON.stringify({ version: 1, folders: [] })],
    ])("refuses to claim from %s, leaving the file alone", async (_, contents) => {
        const registryPath = createRegistryPath();
        fs.mkdirSync(path.dirname(registryPath), { recursive: true });
        fs.writeFileSync(registryPath, contents);

        await expect(claim(registryPath, "/repo", ["PORT_A"])).rejects.toThrow(registryPath);
        expect(fs.readFileSync(registryPath, "utf8")).toBe(contents);
    });

    it("fails with a leeway release message when no gap in the 21000-29999 pool fits", async () => {
        const hogPorts = Object.fromEntries(Array.from({ length: 8996 }, (_, index) => [`PORT_${index}`, 21000 + index]));
        const registryPath = createRegistryPath({
            version: 1,
            folders: { "/hog": { start: 21000, end: 29995, ports: hogPorts } },
        });

        await expect(claim(registryPath, "/too-big", ["PORT_A", "PORT_B", "PORT_C", "PORT_D", "PORT_E"])).rejects.toThrow(
            /release unused folders' ranges with leeway release <folder>/,
        );
        expect(await claim(registryPath, "/fits", ["PORT_A", "PORT_B", "PORT_C", "PORT_D"])).toMatchObject({
            entry: { start: 29996, end: 29999 },
        });
    });
});

describe("RangeRegistry.claim with move", () => {
    it("places the range in the first gap sharing no port with the old range or another folder's", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: {
                "/low": { start: 21000, end: 21001, ports: { PORT_X: 21000, PORT_Y: 21001 } },
                "/repo": { start: 21002, end: 21004, ports: { PORT_A: 21002, PORT_B: 21003, PORT_C: 21004 } },
                "/next": { start: 21007, end: 21007, ports: { PORT_X: 21007 } },
            },
        });

        const { entry, previous } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B", "PORT_C"], { move: true });

        expect(previous).toEqual({ folder: "/repo", start: 21002, end: 21004, ports: { PORT_A: 21002, PORT_B: 21003, PORT_C: 21004 } });
        expect(entry).toEqual({ folder: "/repo", start: 21008, end: 21010, ports: { PORT_A: 21008, PORT_B: 21009, PORT_C: 21010 } });
        expect(readRegistry(registryPath).folders["/repo"]).toEqual({ start: 21008, end: 21010, ports: entry.ports });
    });

    it("fails with the no room message and keeps the old range when only its own ports would fit", async () => {
        const folders = { "/repo": { start: 21000, end: 21001, ports: { PORT_A: 21000, PORT_B: 21001 } } };
        const registryPath = createRegistryPath({ version: 1, pools: [{ start: 21000, end: 21002 }], folders });

        await expect(claim(registryPath, "/repo", ["PORT_A", "PORT_B"], { move: true })).rejects.toThrow(
            /no room for 2 ports in 21000-21002/,
        );
        expect(readRegistry(registryPath).folders).toEqual(folders);
    });
});

describe("RangeRegistry.claim port layout", () => {
    const REPO = { start: 21010, end: 21013, ports: { PORT_A: 21010, PORT_B: 21011, PORT_C: 21012, PORT_D: 21013 } };

    it("leaves every port name on its port when one is added in the middle, writing the ports in catalogue order", async () => {
        const registryPath = createRegistryPath({ version: 1, folders: { "/repo": REPO } });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_NEW", "PORT_B", "PORT_C", "PORT_D"]);

        expect(entry.ports).toEqual({ PORT_A: 21010, PORT_NEW: 21014, PORT_B: 21011, PORT_C: 21012, PORT_D: 21013 });
        expect(Object.keys((readRegistry(registryPath).folders["/repo"] as RangeEntry).ports)).toEqual([
            "PORT_A",
            "PORT_NEW",
            "PORT_B",
            "PORT_C",
            "PORT_D",
        ]);
    });

    it("leaves every port name on its port when one is added at the front", async () => {
        const registryPath = createRegistryPath({ version: 1, folders: { "/repo": REPO } });

        const { entry } = await claim(registryPath, "/repo", ["PORT_NEW", "PORT_A", "PORT_B", "PORT_C", "PORT_D"]);

        expect(entry.ports).toEqual({ PORT_NEW: 21014, PORT_A: 21010, PORT_B: 21011, PORT_C: 21012, PORT_D: 21013 });
    });

    it("changes no port when the catalogue is reordered", async () => {
        const registryPath = createRegistryPath({ version: 1, folders: { "/repo": REPO } });

        const { entry } = await claim(registryPath, "/repo", ["PORT_D", "PORT_B", "PORT_A", "PORT_C"]);

        expect(entry.ports).toEqual(REPO.ports);
    });

    it("gives a renamed port name the port of the name it replaced", async () => {
        const registryPath = createRegistryPath({ version: 1, folders: { "/repo": REPO } });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_RENAMED", "PORT_C", "PORT_D"]);

        expect(entry.ports).toEqual({ PORT_A: 21010, PORT_RENAMED: 21011, PORT_C: 21012, PORT_D: 21013 });
    });

    it("moves only the port names whose port fell outside the narrower range when one is removed from the middle", async () => {
        const registryPath = createRegistryPath({ version: 1, folders: { "/repo": REPO } });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_C", "PORT_D"]);

        expect(entry).toEqual({ folder: "/repo", start: 21010, end: 21012, ports: { PORT_A: 21010, PORT_C: 21012, PORT_D: 21011 } });
    });

    it("moves no port name when the last one is removed", async () => {
        const registryPath = createRegistryPath({ version: 1, folders: { "/repo": REPO } });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B", "PORT_C"]);

        expect(entry.ports).toEqual({ PORT_A: 21010, PORT_B: 21011, PORT_C: 21012 });
    });

    it("keeps the ports still inside a moved range that overlaps the old one", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: {
                "/low": { start: 21000, end: 21001, ports: { PORT_X: 21000, PORT_Y: 21001 } },
                "/repo": { start: 21004, end: 21005, ports: { PORT_A: 21004, PORT_B: 21005 } },
                "/next": { start: 21006, end: 21006, ports: { PORT_X: 21006 } },
            },
        });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B", "PORT_C"]);

        expect(entry).toEqual({ folder: "/repo", start: 21002, end: 21004, ports: { PORT_A: 21004, PORT_B: 21002, PORT_C: 21003 } });
    });

    it("lets the first of two port names sharing a port keep it, and gives the other a free port", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: { "/repo": { start: 21010, end: 21012, ports: { PORT_A: 21011, PORT_B: 21011, PORT_C: 21012 } } },
        });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B", "PORT_C"]);

        expect(entry.ports).toEqual({ PORT_A: 21011, PORT_B: 21010, PORT_C: 21012 });
    });

    it("lays the ports out in catalogue order when the previous ports are unreadable", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: { "/repo": { start: 21010, end: 21012, ports: { PORT_C: 21010, PORT_A: "21011" } } },
        });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B", "PORT_C"]);

        expect(entry.ports).toEqual({ PORT_A: 21010, PORT_B: 21011, PORT_C: 21012 });
    });
});

describe("RangeRegistry.claim from the machine's pools", () => {
    it("places the first range at the start of the first pool", async () => {
        const registryPath = createRegistryPath({ version: 1, pools: [{ start: 3000, end: 3999 }], folders: {} });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B"]);

        expect(entry).toEqual({ folder: "/repo", start: 3000, end: 3001, ports: { PORT_A: 3000, PORT_B: 3001 } });
    });

    it("places a range in the next pool, in set order, once the earlier pools are full", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            pools: [
                { start: 5000, end: 5001 },
                { start: 3000, end: 3999 },
            ],
            folders: { "/other": { start: 5000, end: 5001, ports: { PORT_X: 5000, PORT_Y: 5001 } } },
        });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A"]);

        expect(entry).toEqual({ folder: "/repo", start: 3000, end: 3000, ports: { PORT_A: 3000 } });
    });

    it("tries each pool's gaps from low to high and never places a range across two adjacent pools", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            pools: [
                { start: 3000, end: 3004 },
                { start: 3005, end: 3009 },
            ],
            folders: {
                "/low": { start: 3000, end: 3000, ports: { PORT_X: 3000 } },
                "/middle": { start: 3003, end: 3003, ports: { PORT_X: 3003 } },
            },
        });

        const small = await claim(registryPath, "/small", ["PORT_A", "PORT_B"]);
        const large = await claim(registryPath, "/large", ["PORT_A", "PORT_B", "PORT_C"]);

        expect(small.entry).toMatchObject({ start: 3001, end: 3002 });
        expect(large.entry).toMatchObject({ start: 3005, end: 3007 });
    });

    it("keeps a range that sits inside any of the pools", async () => {
        const stored = { start: 4010, end: 4011, ports: { PORT_A: 4010, PORT_B: 4011 } };
        const registryPath = createRegistryPath({
            version: 1,
            pools: [
                { start: 3000, end: 3999 },
                { start: 4000, end: 4999 },
            ],
            folders: { "/repo": stored },
        });

        const { entry, previous } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B"]);

        expect(entry).toEqual({ folder: "/repo", ...stored });
        expect(previous).toEqual(entry);
    });

    it("moves a range the pools no longer hold into the pools", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            pools: [{ start: 3000, end: 3999 }],
            folders: { "/repo": { start: 21000, end: 21001, ports: { PORT_A: 21000, PORT_B: 21001 } } },
        });

        const { entry, previous } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B"]);

        expect(previous).toEqual({ folder: "/repo", start: 21000, end: 21001, ports: { PORT_A: 21000, PORT_B: 21001 } });
        expect(entry).toEqual({ folder: "/repo", start: 3000, end: 3001, ports: { PORT_A: 3000, PORT_B: 3001 } });
    });

    it("moves a range whose growth would reach past the end of its pool", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            pools: [
                { start: 3000, end: 3001 },
                { start: 3002, end: 3999 },
            ],
            folders: { "/repo": { start: 3000, end: 3001, ports: { PORT_A: 3000, PORT_B: 3001 } } },
        });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B", "PORT_C"]);

        expect(entry).toMatchObject({ start: 3002, end: 3004 });
    });

    it("keeps a grown range's start in its pool when the next ports are free", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            pools: [{ start: 3000, end: 3999 }],
            folders: {
                "/other": { start: 3000, end: 3000, ports: { PORT_X: 3000 } },
                "/repo": { start: 3010, end: 3010, ports: { PORT_A: 3010 } },
            },
        });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B"]);

        expect(entry).toEqual({ folder: "/repo", start: 3010, end: 3011, ports: { PORT_A: 3010, PORT_B: 3011 } });
    });

    it("treats another folder's range outside every pool as holding its ports", async () => {
        const outside = { start: 2990, end: 3004, ports: { PORT_X: 2990, PORT_Y: 3004 } };
        const registryPath = createRegistryPath({ version: 1, pools: [{ start: 3000, end: 3999 }], folders: { "/outside": outside } });

        const { entry } = await claim(registryPath, "/repo", ["PORT_A"]);

        expect(entry.start).toBe(3005);
        expect(readRegistry(registryPath).folders["/outside"]).toEqual(outside);
    });

    it("fails naming every pool when the catalogue fits in none of them", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            pools: [
                { start: 3000, end: 3001 },
                { start: 4000, end: 4002 },
            ],
            folders: {},
        });

        await expect(claim(registryPath, "/repo", ["PORT_A", "PORT_B", "PORT_C", "PORT_D"])).rejects.toThrow(
            `leeway: no room for 4 ports in 3000-3001, 4000-4002; release unused folders' ranges with leeway release <folder> and try again`,
        );
    });

    it("keeps the pools, and keys it does not understand on them, when it claims", async () => {
        const pools = [{ start: 3000, end: 3999, label: "web" }];
        const registryPath = createRegistryPath({ version: 1, pools, folders: {} });

        await claim(registryPath, "/repo", ["PORT_A"]);

        expect(readRegistry(registryPath)).toMatchObject({ pools });
    });

    it.each([
        ["not a list", { start: 3000, end: 3999 }],
        ["an empty list", []],
        ["a pool that is not an object", ["3000-3999"]],
        ["a fractional port", [{ start: 3000.5, end: 3999 }]],
        ["a port written as text", [{ start: "3000", end: 3999 }]],
        ["a missing end", [{ start: 3000 }]],
        ["port 0", [{ start: 0, end: 3999 }]],
        ["a port past 65535", [{ start: 3000, end: 65536 }]],
        ["a start above its end", [{ start: 3999, end: 3000 }]],
        [
            "overlapping pools",
            [
                { start: 3000, end: 3999 },
                { start: 3999, end: 4999 },
            ],
        ],
    ])("refuses to claim from a registry whose pools are %s, leaving the file alone", async (_, pools) => {
        const registryPath = createRegistryPath({ version: 1, pools, folders: {} });
        const before = fs.readFileSync(registryPath, "utf8");

        await expect(claim(registryPath, "/repo", ["PORT_A"])).rejects.toThrow(new RegExp(`${escaped(registryPath)}.*fix it`));
        expect(fs.readFileSync(registryPath, "utf8")).toBe(before);
    });
});

describe("RangeRegistry pools", () => {
    it("sets the pools in the given order, then resets to none, leaving everything else in the registry alone", async () => {
        const folders = { "/repo": { start: 21000, end: 21000, ports: { PORT_A: 21000 }, label: "web" }, "/no-range": "21000" };
        const registryPath = createRegistryPath({ version: 7, profiles: { web: 1 }, folders });

        await RangeRegistry.setPools(["21000-29999", "3000-3999"], registryPath);
        const afterSet = readRegistry(registryPath);
        await RangeRegistry.resetPools(registryPath);

        expect(afterSet).toEqual({
            version: 7,
            profiles: { web: 1 },
            folders,
            pools: [
                { start: 21000, end: 29999 },
                { start: 3000, end: 3999 },
            ],
        });
        expect(readRegistry(registryPath)).toEqual({ version: 7, profiles: { web: 1 }, folders });
    });

    it("resets without writing a registry when there is none", async () => {
        const registryPath = createRegistryPath();

        await RangeRegistry.resetPools(registryPath);

        expect(fs.existsSync(registryPath)).toBe(false);
    });

    it("reads back the pools that were set, and the default pool before", async () => {
        const registryPath = createRegistryPath();

        const before = RangeRegistry.pools(registryPath);
        await RangeRegistry.setPools(["3000-3999"], registryPath);

        expect(before).toEqual([{ start: 21000, end: 29999 }]);
        expect(RangeRegistry.pools(registryPath)).toEqual([{ start: 3000, end: 3999 }]);
    });

    it("accepts adjacent pools and keeps them apart", async () => {
        const registryPath = createRegistryPath();

        await RangeRegistry.setPools(["4000-4999", "3000-3999"], registryPath);

        expect(RangeRegistry.pools(registryPath)).toEqual([
            { start: 4000, end: 4999 },
            { start: 3000, end: 3999 },
        ]);
    });

    it("replaces pools that are unreadable", async () => {
        const registryPath = createRegistryPath({ version: 1, pools: "3000-3999", folders: {} });

        await RangeRegistry.setPools(["3000-3999"], registryPath);

        expect(RangeRegistry.pools(registryPath)).toEqual([{ start: 3000, end: 3999 }]);
    });

    it.each([
        ["no pools", []],
        ["a fractional port", ["3000.5-3999"]],
        ["a word", ["web"]],
        ["a single port", ["3000"]],
        ["a negative port", ["-3000-3999"]],
        ["port 0", ["0-3999"]],
        ["a port past 65535", ["3000-65536"]],
        ["a start above its end", ["3999-3000"]],
        ["overlapping pools", ["4000-4999", "3000-4000"]],
    ])("refuses to set %s and writes nothing", async (_, pools) => {
        const registryPath = createRegistryPath({ version: 1, pools: [{ start: 5000, end: 5999 }], folders: {} });
        const before = fs.readFileSync(registryPath, "utf8");

        await expect(RangeRegistry.setPools(pools, registryPath)).rejects.toThrow(/^leeway: /);
        expect(fs.readFileSync(registryPath, "utf8")).toBe(before);
    });

    it("waits for a claim holding the registry lock before setting the pools", async () => {
        const registryPath = createRegistryPath();
        const holder = heldFirstClaim(registryPath, "/holder");
        await holder.locked;

        const setting = settledFlag(RangeRegistry.setPools(["3000-3999"], registryPath));
        await pause(200);
        const whileLocked = setting.settled();
        holder.finish();
        await setting.claimed;

        expect(whileLocked).toBe(false);
        expect(readRegistry(registryPath)).toMatchObject({
            folders: { "/holder": { start: 21000 } },
            pools: [{ start: 3000, end: 3999 }],
        });
    });
});

describe("RangeRegistry.release", () => {
    it("removes the folder's entry, keeping every other entry and the keys it does not understand", async () => {
        const other = { start: 21002, end: 21002, ports: { PORT_X: 21002 }, pool: "web" };
        const unreadable = { ports: { PORT_A: 21008 } };
        const registryPath = createRegistryPath({
            version: 7,
            profiles: { web: [30000, 30999] },
            pools: [{ start: 21000, end: 21999, note: "mine" }],
            folders: {
                "/other": other,
                "/repo": { start: 21000, end: 21001, ports: { PORT_A: 21000, PORT_B: 21001 }, pool: "web" },
                "/no-range": unreadable,
            },
        });

        const released = await RangeRegistry.release("/repo", "linux", registryPath);

        expect(released).toEqual({ folder: "/repo", start: 21000, end: 21001, ports: { PORT_A: 21000, PORT_B: 21001 } });
        expect(readRegistry(registryPath)).toEqual({
            version: 7,
            profiles: { web: [30000, 30999] },
            pools: [{ start: 21000, end: 21999, note: "mine" }],
            folders: { "/other": other, "/no-range": unreadable },
        });
    });

    it("hands the released ports to the next claim", async () => {
        const registryPath = createRegistryPath();
        await claim(registryPath, "/old", ["PORT_A", "PORT_B"]);
        await claim(registryPath, "/repo", ["PORT_A"]);

        await RangeRegistry.release("/old", "linux", registryPath);
        const { entry } = await claim(registryPath, "/new", ["PORT_A"]);

        expect(entry).toEqual({ folder: "/new", start: 21000, end: 21000, ports: { PORT_A: 21000 } });
    });

    it.each([
        ["no entry", { "/other": { start: 21000, end: 21000, ports: { PORT_X: 21000 } } }],
        ["an entry without a readable range", { "/repo": { ports: { PORT_A: 21008 } } }],
    ])("fails for a folder with %s and writes nothing", async (_, folders) => {
        const registryPath = createRegistryPath({ version: 1, folders });
        const before = fs.readFileSync(registryPath, "utf8");

        await expect(RangeRegistry.release("/repo", "linux", registryPath)).rejects.toThrow("leeway: /repo has no range");
        expect(fs.readFileSync(registryPath, "utf8")).toBe(before);
    });

    it("fails without creating a registry when there is none", async () => {
        const registryPath = createRegistryPath();

        await expect(RangeRegistry.release("/repo", "linux", registryPath)).rejects.toThrow("has no range");
        expect(fs.existsSync(registryPath)).toBe(false);
    });

    it("matches a Windows folder by any spelling of its path", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: { "c:\\worktrees\\repo": { start: 21000, end: 21000, ports: { PORT_A: 21000 } } },
        });

        const released = await RangeRegistry.release("C:/Worktrees/Repo/", "win32", registryPath);

        expect(released.folder).toBe("c:\\worktrees\\repo");
        expect(readRegistry(registryPath).folders).toEqual({});
    });

    it("keeps Linux folder paths that differ only in case apart", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: { "/Repo": { start: 21000, end: 21000, ports: { PORT_A: 21000 } } },
        });

        await expect(RangeRegistry.release("/repo", "linux", registryPath)).rejects.toThrow("has no range");
        expect(Object.keys(readRegistry(registryPath).folders)).toEqual(["/Repo"]);
    });

    it("waits for a claim holding the registry lock, and keeps the range that claim wrote", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: { "/repo": { start: 21005, end: 21005, ports: { PORT_A: 21005 } } },
        });
        const holder = heldFirstClaim(registryPath, "/holder");
        await holder.locked;

        const releasing = settledFlag(RangeRegistry.release("/repo", "linux", registryPath));
        await pause(200);
        const whileLocked = releasing.settled();
        holder.finish();
        await releasing.claimed;

        expect(whileLocked).toBe(false);
        expect(readRegistry(registryPath).folders).toEqual({ "/holder": { start: 21000, end: 21000, ports: { PORT_A: 21000 } } });
    });
});

describe("RangeRegistry.claim lock", () => {
    it("waits while another claim holds the lock, then claims once it finishes", async () => {
        const registryPath = createRegistryPath();
        const holder = heldFirstClaim(registryPath, "/holder");
        await holder.locked;

        const waiter = settledFlag(claim(registryPath, "/repo", ["PORT_A"]));
        await pause(200);
        const whileLocked = waiter.settled();
        holder.finish();

        expect(whileLocked).toBe(false);
        expect(await holder.claimed).toMatchObject({ entry: { start: 21000 } });
        expect(await waiter.claimed).toMatchObject({ entry: { start: 21001 } });
    });

    it("breaks a lock older than about ten seconds, left by a crashed claim", async () => {
        const registryPath = createRegistryPath();
        const crashedToken = path.join(`${registryPath}.lock`, "crashed");
        fs.mkdirSync(path.dirname(crashedToken), { recursive: true });
        fs.writeFileSync(crashedToken, "");
        const crashedAt = new Date(Date.now() - 11_000);
        fs.utimesSync(crashedToken, crashedAt, crashedAt);

        const { entry } = await claim(registryPath, "/repo", ["PORT_A"]);

        expect(entry).toEqual({ folder: "/repo", start: 21000, end: 21000, ports: { PORT_A: 21000 } });
    });

    it("gives up after thirty seconds on a lock it can not break, naming the lock, and leaves the registry untouched", async () => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: { "/other": { start: 21000, end: 21000, ports: { PORT_A: 21000 } } },
        });
        const before = fs.readFileSync(registryPath, "utf8");
        const lockPath = `${registryPath}.lock`;
        fs.mkdirSync(path.join(lockPath, "sub"), { recursive: true });
        let clock = Date.now();

        const claiming = claim(registryPath, "/repo", ["PORT_A"], { now: () => (clock += 11_000) });

        await expect(claiming).rejects.toThrow(
            `leeway: gave up after 30 seconds waiting for the lock ${lockPath}; if no leeway is running, delete it`,
        );
        expect(fs.readFileSync(registryPath, "utf8")).toBe(before);
    });

    it("keeps the lock of a claim that holds it for more than ten seconds", async () => {
        const registryPath = createRegistryPath();
        let clock = Date.now();
        const now = () => clock;
        const holder = heldFirstClaim(registryPath, "/holder", { now });
        await holder.locked;

        clock += 11_000;
        await pause(3_000);
        const waiter = settledFlag(claim(registryPath, "/repo", ["PORT_A"], { now }));
        await pause(200);
        const whileHeld = waiter.settled();
        holder.finish();
        await Promise.all([holder.claimed, waiter.claimed]);

        expect(whileHeld).toBe(false);
        expect(readRegistry(registryPath).folders).toEqual({
            "/holder": { start: 21000, end: 21000, ports: { PORT_A: 21000 } },
            "/repo": { start: 21001, end: 21001, ports: { PORT_A: 21001 } },
        });
    });

    it("redoes a claim that lost its lock while it worked, after the claim that broke it finishes", async () => {
        const registryPath = createRegistryPath();
        const slow = heldFirstClaim(registryPath, "/slow");
        await slow.locked;
        const breaker = heldFirstClaim(registryPath, "/breaker", { now: () => Date.now() + 11_000 });
        await breaker.locked;
        const slowClaim = settledFlag(slow.claimed);

        slow.finish();
        await pause(200);
        const whileBreakerHolds = slowClaim.settled();
        breaker.finish();
        await Promise.all([slowClaim.claimed, breaker.claimed]);

        expect(whileBreakerHolds).toBe(false);
        expect(readRegistry(registryPath).folders).toEqual({
            "/breaker": { start: 21000, end: 21000, ports: { PORT_A: 21000 } },
            "/slow": { start: 21001, end: 21001, ports: { PORT_A: 21001 } },
        });
    });

    it("releases the lock after a successful claim, so the next claim does not wait", async () => {
        const registryPath = createRegistryPath();

        await claim(registryPath, "/first", ["PORT_A"]);

        expect(await claim(registryPath, "/repo", ["PORT_A"], { now: () => Date.now() - 60_000 })).toMatchObject({
            entry: { start: 21001 },
        });
    });

    it("releases the lock after a failed claim", async () => {
        const registryPath = createRegistryPath([]);

        await expect(claim(registryPath, "/repo", ["PORT_A"])).rejects.toThrow(
            `leeway: ${registryPath} is not a valid range registry; fix or delete it`,
        );
        fs.writeFileSync(registryPath, JSON.stringify({ version: 1, folders: {} }));
        expect(await claim(registryPath, "/repo", ["PORT_A"], { now: () => Date.now() - 60_000 })).toMatchObject({
            entry: { start: 21000 },
        });
    });
});

describe("RangeRegistry.claim that changes nothing", () => {
    const stored = { start: 21010, end: 21011, ports: { PORT_A: 21010, PORT_B: 21011 } };

    it("returns the stored range and its ports in use without the lock, leaving the registry untouched", async () => {
        const deleted = { start: 21000, end: 21000, ports: { PORT_X: 21000 } };
        const registryPath = createRegistryPath({ version: 1, folders: { "/deleted": deleted, "/repo": stored } });
        const before = registryFileState(registryPath);
        holdLockUnbreakably(registryPath);

        const claimed = await claim(registryPath, "/repo", ["PORT_B", "PORT_A"], {
            holdsConfig: candidate => candidate !== "/deleted",
            testPort: portStates({ 21010: "in-use" }),
            now: impatientClock(),
        });

        expect(claimed).toEqual({
            entry: { folder: "/repo", ...stored },
            previous: { folder: "/repo", ...stored },
            inUse: { PORT_A: 21010 },
        });
        expect(registryFileState(registryPath)).toEqual(before);
    });

    it.each<[string, string, string[], Partial<ClaimRangeOptions>]>([
        ["a catalogue change", "/repo", ["PORT_A", "PORT_B", "PORT_C"], {}],
        ["a move", "/repo", ["PORT_A", "PORT_B"], { move: true }],
        ["a range whose port became unavailable", "/repo", ["PORT_A", "PORT_B"], { testPort: portStates({ 21011: "unavailable" }) }],
        ["a first claim", "/new", ["PORT_A"], {}],
        ["an entry stored under another spelling of the folder", "/spelled", ["PORT_A", "PORT_B"], {}],
    ])("still takes the lock for %s", async (_, folder, names, overrides) => {
        const registryPath = createRegistryPath({
            version: 1,
            folders: { "/repo": stored, "/spelled/": { ...stored, start: 21020, end: 21021, ports: { PORT_A: 21020, PORT_B: 21021 } } },
        });
        holdLockUnbreakably(registryPath);

        await expect(claim(registryPath, folder, names, { now: impatientClock(), ...overrides })).rejects.toThrow("waiting for the lock");
    });

    it("writes the registry once a reader holding it open lets go, leaving no temporary file", async () => {
        const registryPath = createRegistryPath({ version: 1, folders: { "/repo": stored } });
        const reader = fs.openSync(registryPath, "r");
        setTimeout(() => fs.closeSync(reader), 200);

        const { entry } = await claim(registryPath, "/new", ["PORT_A"]);

        expect(readRegistry(registryPath).folders["/new"]).toEqual({ start: entry.start, end: entry.end, ports: entry.ports });
        expect(fs.readdirSync(path.dirname(registryPath))).toEqual(["ranges.json"]);
    });

    it("returns the stored range from a registry folder that refuses writes", async ({ skip }) => {
        const registryPath = createRegistryPath({ version: 1, folders: { "/repo": stored } });
        skip(!WriteRefusingFolder.refuseWrites(path.dirname(registryPath)), WriteRefusingFolder.unsupportedReason);

        const { entry } = await claim(registryPath, "/repo", ["PORT_A", "PORT_B"]);

        expect(entry).toEqual({ folder: "/repo", ...stored });
    });

    it.for<[string, (registryPath: string) => Promise<unknown>]>([
        ["a claim that must write", registryPath => claim(registryPath, "/new", ["PORT_A"])],
        ["a release", registryPath => RangeRegistry.release("/repo", "linux", registryPath)],
        ["a pools change", registryPath => RangeRegistry.setPools(["30000-30999"], registryPath)],
    ])("fails %s in a registry folder that refuses writes, naming the folder", async ([, write], { skip }) => {
        const registryPath = createRegistryPath({ version: 1, folders: { "/repo": stored } });
        const registryFolder = path.dirname(registryPath);
        skip(!WriteRefusingFolder.refuseWrites(registryFolder), WriteRefusingFolder.unsupportedReason);

        await expect(write(registryPath)).rejects.toThrow(
            `leeway: the registry folder ${registryFolder} refuses writes; allow writes to it, or run the same command once outside the sandbox`,
        );
    });
});

describe("RangeRegistry.claim port tests", () => {
    const stored = { start: 21010, end: 21011, ports: { PORT_A: 21010, PORT_B: 21011 } };

    it.each<[string, string, Partial<ClaimRangeOptions>]>([
        ["a first claim", "/new", {}],
        ["a move", "/repo", { move: true }],
    ])("tests each port once for %s", async (_, folder, overrides) => {
        const registryPath = createRegistryPath({ version: 1, folders: { "/repo": stored } });
        const tested: number[] = [];

        await claim(registryPath, folder, ["PORT_A", "PORT_B"], { testPort: recordingPortTest(tested), ...overrides });

        expect(tested).toEqual([21000, 21001]);
    });

    it("tests each port once while planning a claim whose stored range lost a port", async () => {
        const registryPath = createRegistryPath({ version: 1, folders: { "/repo": stored } });
        holdLockUnbreakably(registryPath);
        const tested: number[] = [];

        const claiming = claim(registryPath, "/repo", ["PORT_A", "PORT_B"], {
            testPort: recordingPortTest(tested, { 21011: "unavailable" }),
            now: impatientClock(),
        });

        await expect(claiming).rejects.toThrow("waiting for the lock");
        expect(tested).toEqual([21010, 21011, 21000, 21001]);
    });
});

describe("RangeRegistry.testPort", { retry: 2 }, () => {
    it("reports a port with a loopback listener as in use, and the same port free once the listener closes", async () => {
        const server = net.createServer();
        await new Promise<void>(resolve => server.listen({ port: 0, host: "127.0.0.1" }, resolve));
        const { port } = server.address() as net.AddressInfo;

        const whileListening = await RangeRegistry.testPort(port);
        await new Promise(resolve => server.close(resolve));

        expect([whileListening, await RangeRegistry.testPort(port)]).toEqual(["in-use", "free"]);
    });

    it("reports a port with a listener on ::1 only as in use, and the same port free once the listener closes", async ({ skip }) => {
        const server = net.createServer();
        const listening = await new Promise<boolean>((resolve, reject) => {
            server.once("error", (error: NodeJS.ErrnoException) =>
                ["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(error.code ?? "") ? resolve(false) : reject(error),
            );
            server.listen({ port: 0, host: "::1" }, () => resolve(true));
        });
        skip(!listening, "this machine can't bind ::1");
        const { port } = server.address() as net.AddressInfo;

        const whileListening = await RangeRegistry.testPort(port);
        await new Promise(resolve => server.close(resolve));

        expect([whileListening, await RangeRegistry.testPort(port)]).toEqual(["in-use", "free"]);
    });
});

describe("RangeRegistry.livingEntries", () => {
    it("returns the readable living ranges wherever they sit, without rewriting the file", () => {
        const alive = { start: 21002, end: 21003, ports: { PORT_A: 21002, PORT_B: 21003 } };
        const registryPath = createRegistryPath({
            version: 2,
            folders: {
                "/deleted": { start: 21000, end: 21001, ports: { PORT_A: 21000, PORT_B: 21001 } },
                "/alive": alive,
                "/newer": { start: 21004, end: 21004, ports: { PORT_A: 21004 }, pool: "web" },
                "/outside-pool": { start: 5000, end: 5000, ports: { PORT_A: 5000 } },
                "/unreadable-ports": { start: 21006, end: 21007, ports: { PORT_A: 21009 } },
                "/no-range": { ports: { PORT_A: 21008 } },
            },
        });
        const before = fs.readFileSync(registryPath, "utf8");

        expect(RangeRegistry.livingEntries(registryPath, candidate => candidate !== "/deleted")).toEqual([
            { folder: "/alive", ...alive },
            { folder: "/newer", start: 21004, end: 21004, ports: { PORT_A: 21004 } },
            { folder: "/outside-pool", start: 5000, end: 5000, ports: { PORT_A: 5000 } },
            { folder: "/unreadable-ports", start: 21006, end: 21007, ports: {} },
        ]);
        expect(fs.readFileSync(registryPath, "utf8")).toBe(before);
    });

    it("returns no entries when there is no registry yet", () => {
        expect(RangeRegistry.livingEntries(createRegistryPath(), () => true)).toEqual([]);
    });
});

describe("RangeRegistry lookups", () => {
    const repo = { folder: "c:\\worktrees\\repo", start: 21000, end: 21001, ports: { PORT_A: 21000, PORT_B: 21001 } };
    const other = { folder: "c:\\worktrees\\other", start: 21002, end: 21002, ports: { PORT_X: 21002 } };

    it("finds a folder's entry by any spelling of its path on Windows", () => {
        expect(RangeRegistry.entryOfFolder([other, repo], "C:/Worktrees/Repo/", "win32")).toBe(repo);
        expect(RangeRegistry.entryOfFolder([other, repo], "C:/Worktrees/Missing", "win32")).toBeUndefined();
    });

    it("finds the entry whose range holds a port", () => {
        expect(RangeRegistry.entryOfPort([repo, other], 21002)).toBe(other);
        expect(RangeRegistry.entryOfPort([repo, other], 21003)).toBeUndefined();
    });
});

function createHome(): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "leeway-ranges-"));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));

    return home;
}

function createRegistryPath(contents?: unknown): string {
    const registryPath = RangeRegistry.defaultPath(createHome());

    if (contents !== undefined) {
        fs.mkdirSync(path.dirname(registryPath), { recursive: true });
        fs.writeFileSync(registryPath, JSON.stringify(contents));
    }

    return registryPath;
}

function readRegistry(registryPath: string): { version: unknown; folders: Record<string, unknown> } {
    return JSON.parse(fs.readFileSync(registryPath, "utf8"));
}

function claim(registryPath: string, folder: string, names: string[], overrides: Partial<ClaimRangeOptions> = {}) {
    return RangeRegistry.claim({
        registryPath,
        folder,
        names,
        platform: "linux",
        holdsConfig: () => true,
        testPort: portStates({}),
        now: Date.now,
        ...overrides,
    });
}

function heldFirstClaim(registryPath: string, folder: string, overrides: Partial<ClaimRangeOptions> = {}) {
    let markLocked!: () => void;
    let finish!: () => void;
    const locked = new Promise<void>(resolve => (markLocked = resolve));
    const finished = new Promise<void>(resolve => (finish = resolve));
    const testPort = async () => {
        markLocked();
        await finished;

        return "free" as const;
    };

    return { locked, finish, claimed: claim(registryPath, folder, ["PORT_A"], { testPort, ...overrides }) };
}

function holdLockUnbreakably(registryPath: string): void {
    fs.mkdirSync(path.join(`${registryPath}.lock`, "held", "unbreakable"), { recursive: true });
}

function impatientClock(): ClaimRangeOptions["now"] {
    let clock = Date.now();

    return () => (clock += 11_000);
}

function registryFileState(registryPath: string) {
    return { contents: fs.readFileSync(registryPath, "utf8"), modifiedAt: fs.statSync(registryPath).mtimeMs };
}

function settledFlag<T>(promise: Promise<T>) {
    let settled = false;
    const claimed = promise.finally(() => {
        settled = true;
    });

    return { claimed, settled: () => settled };
}

function pause(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function escaped(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function recordingPortTest(tested: number[], states: Record<number, PortBindState> = {}): ClaimRangeOptions["testPort"] {
    return async port => {
        tested.push(port);

        return states[port] ?? "free";
    };
}

function portStates(states: Record<number, PortBindState>): ClaimRangeOptions["testPort"] {
    return async port => states[port] ?? "free";
}
