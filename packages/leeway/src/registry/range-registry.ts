import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ConfigFile } from "../config-file.ts";
import { JsonValue } from "../json-value.ts";
import { type Pool, Pools } from "./pools.ts";

export type RangeEntry = {
    folder: string;
    start: number;
    end: number;
    ports: Record<string, number>;
};

export type RangeClaim = {
    entry: RangeEntry;
    previous: RangeEntry | undefined;
    inUse: Record<string, number>;
};

export type PortBindState = "free" | "in-use" | "unavailable";

export type ClaimRangeOptions = {
    registryPath: string;
    folder: string;
    names: readonly string[];
    pinned?: Record<string, number>;
    move?: boolean;
    platform: NodeJS.Platform;
    holdsConfig: (folder: string) => boolean;
    testPort: (port: number) => Promise<PortBindState>;
    now: () => number;
};

const LOCK_RETRY_MS = 50;

const LOCK_STALE_MS = 10_000;

const LOCK_WAIT_MS = 30_000;

const LOCK_REFRESH_MS = 2_000;

const LOCK_BUSY_CODES = new Set(["EEXIST", "ENOTEMPTY", "EPERM", "EACCES", "EBUSY"]);

const WRITE_REFUSED_CODES = new Set(["EPERM", "EACCES", "EROFS"]);

const RENAME_BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

const RENAME_RETRY_MS = 10;

const RENAME_ATTEMPTS = 100;

const BIND_HOSTS = ["127.0.0.1", "::1", "0.0.0.0", "::"];

const MISSING_ADDRESS_FAMILY_CODES = new Set(["EAFNOSUPPORT", "EADDRNOTAVAIL"]);

type StoredRange = Omit<RangeEntry, "folder">;

type RegistryFile = {
    [key: string]: unknown;
    folders: Record<string, unknown>;
};

type ParsedRegistry = {
    fields: Record<string, unknown>;
    folders: ParsedFolder[];
};

type ParsedFolder = {
    key: string;
    raw: unknown;
    range: StoredRange | undefined;
};

type RegistryWrite = (registry: RegistryFile) => Promise<void>;

export class RangeRegistry {
    private static readonly VERSION = 1;

    static defaultPath(home: string): string {
        return path.join(home, ".leeway", "ranges.json");
    }

    static async claim(options: ClaimRangeOptions): Promise<RangeClaim> {
        const registry = RangeRegistry.read(options.registryPath);
        if (!options.move && RangeRegistry.hasReadableRange(registry, options.folder, options.platform)) {
            const plan = await RangeRegistry.planClaim(options, registry);

            if (isDeepStrictEqual(RangeRegistry.fileOf(plan.registry), RangeRegistry.fileOf(registry))) {
                return plan.claim;
            }
        }

        return RangeRegistry.whileLocked(options.registryPath, options.now, async write => {
            const lockedPlan = await RangeRegistry.planClaim(options, RangeRegistry.read(options.registryPath));

            await write(RangeRegistry.fileOf(lockedPlan.registry));

            return lockedPlan.claim;
        });
    }

    static pools(registryPath = RangeRegistry.defaultPath(os.homedir())): Pool[] {
        return RangeRegistry.poolsOf(RangeRegistry.readFile(registryPath), registryPath);
    }

    static async setPools(texts: readonly string[], registryPath = RangeRegistry.defaultPath(os.homedir())): Promise<void> {
        const pools = Pools.ofTexts(texts);

        await RangeRegistry.whileLocked(registryPath, Date.now, write => write({ ...RangeRegistry.readFile(registryPath), pools }));
    }

    static async resetPools(registryPath = RangeRegistry.defaultPath(os.homedir())): Promise<void> {
        await RangeRegistry.whileLocked(registryPath, Date.now, async write => {
            const { pools, ...file } = RangeRegistry.readFile(registryPath);

            if (pools !== undefined) {
                await write(file);
            }
        });
    }

    static release(
        folder: string,
        platform: NodeJS.Platform = process.platform,
        registryPath = RangeRegistry.defaultPath(os.homedir()),
    ): Promise<RangeEntry> {
        return RangeRegistry.whileLocked(registryPath, Date.now, write =>
            RangeRegistry.releaseLocked(folder, platform, registryPath, write),
        );
    }

    static async testPort(port: number): Promise<PortBindState> {
        for (const host of BIND_HOSTS) {
            const code = await bindErrorCode(port, host);

            if (code && !MISSING_ADDRESS_FAMILY_CODES.has(code)) {
                return code === "EADDRINUSE" ? "in-use" : "unavailable";
            }
        }

        return "free";
    }

    static livingEntries(
        registryPath = RangeRegistry.defaultPath(os.homedir()),
        holdsConfig: (folder: string) => boolean = ConfigFile.isIn,
    ): RangeEntry[] {
        return RangeRegistry.entriesOf(RangeRegistry.read(registryPath).folders).filter(entry => holdsConfig(entry.folder));
    }

    static entryOfFolder(entries: RangeEntry[], folder: string, platform: NodeJS.Platform): RangeEntry | undefined {
        return entries.find(entry => RangeRegistry.isSameFolder(entry.folder, folder, platform));
    }

    static isSameFolder(left: string, right: string, platform: NodeJS.Platform): boolean {
        return RangeRegistry.folderKey(left, platform) === RangeRegistry.folderKey(right, platform);
    }

    static entryOfPort(entries: RangeEntry[], port: number): RangeEntry | undefined {
        return entries.find(entry => port >= entry.start && port <= entry.end);
    }

    private static folderKey(folder: string, platform: NodeJS.Platform): string {
        return platform === "win32" ? path.win32.resolve(folder).toLowerCase() : path.posix.resolve(folder);
    }

    private static hasReadableRange(registry: ParsedRegistry, folder: string, platform: NodeJS.Platform): boolean {
        return RangeRegistry.entriesOf(registry.folders).some(entry => RangeRegistry.isSameFolder(entry.folder, folder, platform));
    }

    private static async planClaim(
        { registryPath, folder: folderPath, names, pinned = {}, move = false, platform, holdsConfig, testPort }: ClaimRangeOptions,
        registry: ParsedRegistry,
    ): Promise<{ registry: ParsedRegistry; claim: RangeClaim }> {
        const portStates = new Map<number, PortBindState>();
        const testPortOnce = async (port: number) => {
            const state = portStates.get(port) ?? (await testPort(port));
            portStates.set(port, state);

            return state;
        };
        const folder = RangeRegistry.folderKey(folderPath, platform);
        const pools = RangeRegistry.poolsOf(registry.fields, registryPath);

        RangeRegistry.refusePinnedInPools(pinned, pools);

        const isOwn = ({ key }: ParsedFolder) => RangeRegistry.folderKey(key, platform) === folder;
        const own = registry.folders.filter(isOwn);
        const [current] = RangeRegistry.readableRanges(own);
        const ownKeys = Object.fromEntries(own.flatMap(({ raw }) => (JsonValue.isObject(raw) ? Object.entries(raw) : [])));
        const others = registry.folders.filter(entry => !isOwn(entry));
        const keepable = move ? undefined : current;
        const kept = keepable && (await RangeRegistry.keep(keepable, names, RangeRegistry.readableRanges(others), pools, testPortOnce));
        const living = kept ? others : others.filter(({ key }) => holdsConfig(key));
        const occupied = [...RangeRegistry.readableRanges(living), ...(move && current ? [current] : [])];
        const range = kept ?? (await RangeRegistry.place(keepable, occupied, names, pools, testPortOnce));

        if (!range) {
            throw new Error(
                `leeway: no room for ${names.length} ports in ${Pools.text(pools)}; release unused folders' ranges with leeway release <folder> and try again`,
            );
        }

        return {
            registry: { fields: registry.fields, folders: [...living, { key: folder, raw: { ...ownKeys, ...range }, range }] },
            claim: {
                entry: { folder, ...range },
                previous: current && { folder, ...current },
                inUse: Object.fromEntries(Object.entries(range.ports).filter(([, port]) => portStates.get(port) === "in-use")),
            },
        };
    }

    private static refusePinnedInPools(pinned: Record<string, number>, pools: Pool[]): void {
        for (const [name, port] of Object.entries(pinned)) {
            const pool = pools.find(candidate => Pools.holds([candidate], port));

            if (pool) {
                throw new Error(
                    `leeway: pinned ${name} ${port} is inside the pool ${Pools.text([pool])}; pin a port outside the machine's pools`,
                );
            }
        }
    }

    private static async releaseLocked(
        folder: string,
        platform: NodeJS.Platform,
        registryPath: string,
        write: RegistryWrite,
    ): Promise<RangeEntry> {
        const registry = RangeRegistry.read(registryPath);
        const isOwn = ({ key }: ParsedFolder) => RangeRegistry.isSameFolder(key, folder, platform);
        const [released] = RangeRegistry.entriesOf(registry.folders.filter(isOwn));

        if (!released) {
            throw new Error(`leeway: ${folder} has no range`);
        }

        await write(RangeRegistry.fileOf({ ...registry, folders: registry.folders.filter(entry => !isOwn(entry)) }));

        return released;
    }

    private static async whileLocked<T>(
        registryPath: string,
        now: ClaimRangeOptions["now"],
        action: (write: RegistryWrite) => T | Promise<T>,
    ): Promise<T> {
        const lockPath = `${registryPath}.lock`;

        for (;;) {
            const token = await RangeRegistry.acquireLock(lockPath, now);
            const tokenPath = path.join(lockPath, token);
            const refreshing = setInterval(() => RangeRegistry.refreshToken(tokenPath, now()), LOCK_REFRESH_MS);
            const assertLockHeld = (): void => {
                if (!fs.existsSync(tokenPath)) {
                    throw new LockLostError();
                }
            };
            const writeWhileHeld: RegistryWrite = registry => RangeRegistry.write(registryPath, registry, assertLockHeld);

            try {
                return await action(writeWhileHeld);
            } catch (error) {
                if (!(error instanceof LockLostError)) {
                    throw error;
                }
            } finally {
                clearInterval(refreshing);
                RangeRegistry.unlock(lockPath, token);
            }
        }
    }

    private static refreshToken(tokenPath: string, now: number): void {
        try {
            fs.utimesSync(tokenPath, new Date(now), new Date(now));
        } catch {
            return;
        }
    }

    private static async acquireLock(lockPath: string, now: ClaimRangeOptions["now"]): Promise<string> {
        const owner = randomUUID();
        const proposal = `${lockPath}.${owner}`;
        const waitStart = now();

        RangeRegistry.propose(proposal);

        try {
            for (;;) {
                fs.writeFileSync(path.join(proposal, owner), "");

                try {
                    fs.renameSync(proposal, lockPath);
                    return owner;
                } catch (error) {
                    if (!LOCK_BUSY_CODES.has((error as NodeJS.ErrnoException).code ?? "")) {
                        throw error;
                    }
                }

                const checkedAt = now();

                if (checkedAt - waitStart >= LOCK_WAIT_MS) {
                    throw new Error(
                        `leeway: gave up after ${LOCK_WAIT_MS / 1000} seconds waiting for the lock ${lockPath}; if no leeway is running, delete it`,
                    );
                }

                RangeRegistry.breakStaleLock(lockPath, checkedAt);
                await delay(LOCK_RETRY_MS);
            }
        } finally {
            fs.rmSync(proposal, { recursive: true, force: true });
        }
    }

    private static propose(proposal: string): void {
        try {
            fs.mkdirSync(proposal, { recursive: true });
        } catch (error) {
            if (WRITE_REFUSED_CODES.has((error as NodeJS.ErrnoException).code ?? "")) {
                throw new Error(
                    `leeway: the registry folder ${path.dirname(proposal)} refuses writes; allow writes to it, or run the same command once outside the sandbox`,
                    { cause: error },
                );
            }

            throw error;
        }
    }

    private static breakStaleLock(lockPath: string, now: number): void {
        try {
            fs.readdirSync(lockPath)
                .map(owner => path.join(lockPath, owner))
                .filter(ownerPath => now - fs.statSync(ownerPath).mtimeMs > LOCK_STALE_MS)
                .forEach(ownerPath => fs.rmSync(ownerPath, { force: true }));
            fs.rmdirSync(lockPath);
        } catch {
            return;
        }
    }

    private static unlock(lockPath: string, owner: string): void {
        fs.rmSync(path.join(lockPath, owner), { force: true });

        try {
            fs.rmdirSync(lockPath);
        } catch {
            return;
        }
    }

    private static async keep(
        current: StoredRange,
        names: readonly string[],
        stored: StoredRange[],
        pools: Pool[],
        testPort: ClaimRangeOptions["testPort"],
    ): Promise<StoredRange | undefined> {
        const ownPorts = new Set(Object.values(current.ports));
        const blocked = await RangeRegistry.firstBlockedPort(current.start, names.length, stored, pools, ownPorts, testPort);

        return blocked === undefined ? RangeRegistry.rangeAt(current.start, names, current) : undefined;
    }

    private static async place(
        current: StoredRange | undefined,
        occupied: StoredRange[],
        names: readonly string[],
        pools: Pool[],
        testPort: ClaimRangeOptions["testPort"],
    ): Promise<StoredRange | undefined> {
        const ownPorts = new Set(Object.values(current?.ports ?? {}));
        const firstBlockedPort = (start: number) =>
            RangeRegistry.firstBlockedPort(start, names.length, occupied, pools, ownPorts, testPort);

        if (current && (await firstBlockedPort(current.start)) === undefined) {
            return RangeRegistry.rangeAt(current.start, names, current);
        }

        for (const pool of pools) {
            for (let start = pool.start; start + names.length - 1 <= pool.end;) {
                const blocked = await firstBlockedPort(start);

                if (blocked === undefined) {
                    return RangeRegistry.rangeAt(start, names, current);
                }

                start = blocked + 1;
            }
        }

        return undefined;
    }

    private static read(registryPath: string): ParsedRegistry {
        const { folders, ...fields } = RangeRegistry.readFile(registryPath);

        return {
            fields,
            folders: Object.entries(folders).map(([key, raw]) => ({ key, raw, range: RangeRegistry.readableRange(raw) })),
        };
    }

    private static fileOf({ fields, folders }: ParsedRegistry): RegistryFile {
        return { ...fields, folders: Object.fromEntries(folders.map(({ key, raw }) => [key, raw])) };
    }

    private static readFile(registryPath: string): RegistryFile {
        let text: string;

        try {
            text = fs.readFileSync(registryPath, "utf8");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                return { version: RangeRegistry.VERSION, folders: {} };
            }

            throw error;
        }

        const registry = parseJson(text);

        if (!JsonValue.isObject(registry) || !JsonValue.isObject(registry.folders)) {
            throw new Error(`leeway: ${registryPath} is not a valid range registry; fix or delete it`);
        }

        return { ...registry, folders: registry.folders };
    }

    private static poolsOf(fields: Record<string, unknown>, registryPath: string): Pool[] {
        if (!("pools" in fields)) {
            return Pools.DEFAULT;
        }

        const parsed = Pools.parse(fields.pools);

        if (!parsed.ok) {
            throw new Error(
                `leeway: the pools in ${registryPath} are unreadable (${parsed.problem}); fix it with leeway pools set or leeway pools reset`,
            );
        }

        return parsed.pools;
    }

    private static readableRanges(folders: ParsedFolder[]): StoredRange[] {
        return folders.flatMap(({ range }) => range ?? []);
    }

    private static entriesOf(folders: ParsedFolder[]): RangeEntry[] {
        return folders.flatMap(({ key, range }) => (range ? [{ folder: key, ...range }] : []));
    }

    private static readableRange(value: unknown): StoredRange | undefined {
        const span = Pools.readable(value);

        if (!span || !JsonValue.isObject(value)) {
            return undefined;
        }

        const { start, end } = span;
        const stored = JsonValue.isObject(value.ports) ? Object.entries(value.ports) : [];
        const ports = stored.flatMap(([name, port]) =>
            JsonValue.isPort(port) && port >= start && port <= end ? [[name, port] as const] : [],
        );

        return { start, end, ports: ports.length === stored.length ? Object.fromEntries(ports) : {} };
    }

    private static async firstBlockedPort(
        start: number,
        size: number,
        occupied: StoredRange[],
        pools: Pool[],
        ownPorts: Set<number>,
        testPort: ClaimRangeOptions["testPort"],
    ): Promise<number | undefined> {
        const end = start + size - 1;

        if (!Pools.holds(pools, start, end)) {
            return end;
        }

        const overlapping = occupied.filter(range => range.start <= end && range.end >= start);

        if (overlapping.length > 0) {
            return Math.max(...overlapping.map(range => range.end));
        }

        for (let port = start; port <= end; port++) {
            const state = await testPort(port);

            if (state !== "free" && !(state === "in-use" && ownPorts.has(port))) {
                return port;
            }
        }

        return undefined;
    }

    private static rangeAt(start: number, names: readonly string[], previous: StoredRange | undefined): StoredRange {
        const end = start + names.length - 1;
        const kept = new Map<string, number>();
        const keptPorts = new Set<number>();

        for (const name of names) {
            const port = previous && Object.hasOwn(previous.ports, name) ? previous.ports[name] : undefined;

            if (port !== undefined && port >= start && port <= end && !keptPorts.has(port)) {
                kept.set(name, port);
                keptPorts.add(port);
            }
        }

        const freePorts = Array.from({ length: names.length }, (_, index) => start + index).filter(port => !keptPorts.has(port));

        return { start, end, ports: Object.fromEntries(names.map(name => [name, kept.get(name) ?? freePorts.shift()!])) };
    }

    private static async write(registryPath: string, registry: RegistryFile, assertLockHeld: () => void): Promise<void> {
        const temporaryPath = `${registryPath}.${process.pid}.tmp`;

        try {
            fs.writeFileSync(temporaryPath, `${JSON.stringify(registry, undefined, 4)}\n`);
            await RangeRegistry.renameOnceReadersLetGo(temporaryPath, registryPath, assertLockHeld);
        } catch (error) {
            fs.rmSync(temporaryPath, { force: true });
            throw error;
        }
    }

    private static async renameOnceReadersLetGo(from: string, to: string, assertLockHeld: () => void): Promise<void> {
        for (let attempt = 1; ; attempt++) {
            assertLockHeld();

            try {
                fs.renameSync(from, to);
                return;
            } catch (error) {
                const heldByReader = process.platform === "win32" && RENAME_BUSY_CODES.has((error as NodeJS.ErrnoException).code ?? "");

                if (attempt === RENAME_ATTEMPTS || !heldByReader) {
                    throw error;
                }
            }

            await delay(RENAME_RETRY_MS);
        }
    }
}

class LockLostError extends Error {}

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function bindErrorCode(port: number, host: string): Promise<string | undefined> {
    return new Promise(resolve => {
        const server = net.createServer();

        server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "UNKNOWN"));
        server.listen({ port, host }, () => server.close(() => resolve(undefined)));
    });
}
