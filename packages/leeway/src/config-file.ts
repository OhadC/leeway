import fs from "node:fs";
import path from "node:path";
import schema from "../schema.json" with { type: "json" };
import type { LeewayCatalogue, LeewayConfig, LeewayPinnedPorts } from "./dev-ports.ts";
import { JsonValue } from "./json-value.ts";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const SETTINGS = Object.keys(schema.properties).filter(key => key !== "$schema");

const PORTS_SHAPE = '{ "NAME": { "port": <integer 1-65535> } }';

const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);

export type FoundConfig = {
    folder: string;
    config: LeewayConfig;
};

export class ConfigFile {
    static readonly NAME = "leeway.json";

    static readonly ALL_PORTS_VARIABLE = "LEEWAY_ENV";

    static readonly FOLDER_VARIABLE = "LEEWAY_FOLDER";

    static find(from: string): FoundConfig {
        const folder = ConfigFile.folderOf(from);

        if (!folder) {
            throw new Error(ConfigFile.missingMessage(from));
        }

        return { folder, config: ConfigFile.read(path.join(folder, ConfigFile.NAME)) };
    }

    static missingMessage(from: string): string {
        return `leeway: no ${ConfigFile.NAME} in ${path.resolve(from)} or any folder above it; create one: { "ports": { "PORT_WEB": { "port": 5173 } } }`;
    }

    static folderOf(from: string): string | undefined {
        let current = path.resolve(from);

        while (!ConfigFile.isIn(current)) {
            if (current === path.dirname(current)) {
                return undefined;
            }

            current = path.dirname(current);
        }

        return current;
    }

    static isIn(folder: string): boolean {
        return fs.existsSync(path.join(folder, ConfigFile.NAME));
    }

    private static read(file: string): LeewayConfig {
        const content = ConfigFile.readJson(file);

        if (!JsonValue.isObject(content)) {
            throw new Error(
                `leeway: ${file} must be an object of { "ports": ${PORTS_SHAPE}, "pinned"?: ${PORTS_SHAPE}, "agentGuard"?: <boolean> }`,
            );
        }

        if (!JsonValue.isObject(content.ports) || Object.keys(content.ports).length === 0) {
            throw new Error(`leeway: ${file} needs "ports": ${PORTS_SHAPE}`);
        }

        for (const key of Object.keys(content)) {
            if (!Object.hasOwn(schema.properties, key)) {
                throw new Error(`leeway: ${JSON.stringify(key)} in ${file} is not a setting (${SETTINGS.join(", ")})`);
            }
        }

        if (content.agentGuard !== undefined && typeof content.agentGuard !== "boolean") {
            throw new Error(`leeway: "agentGuard" in ${file} must be true or false`);
        }

        if (content.$schema !== undefined && typeof content.$schema !== "string") {
            throw new Error(`leeway: "$schema" in ${file} must be a string`);
        }

        if (content.pinned !== undefined && !JsonValue.isObject(content.pinned)) {
            throw new Error(`leeway: "pinned" in ${file} must be ${PORTS_SHAPE}`);
        }

        const ports = ConfigFile.portEntries(content.ports, file);
        const pinned = ConfigFile.portEntries(content.pinned ?? {}, file);
        const inBoth = Object.keys(pinned).find(name => Object.hasOwn(ports, name));

        if (inBoth !== undefined) {
            throw new Error(`leeway: ${inBoth} in ${file} is in both ports and pinned`);
        }

        ConfigFile.checkCaseClash([...Object.keys(ports), ...Object.keys(pinned)], file);
        ConfigFile.checkSharedPort(ports, pinned, file);

        return { ports, pinned: content.pinned === undefined ? undefined : pinned, agentGuard: content.agentGuard };
    }

    private static checkCaseClash(names: string[], file: string): void {
        const seen = new Map<string, string>();

        for (const name of names) {
            const clash = seen.get(name.toUpperCase());

            if (clash !== undefined) {
                throw new Error(
                    `leeway: ${clash} and ${name} in ${file} differ only by case, so on Windows they are one environment variable`,
                );
            }

            seen.set(name.toUpperCase(), name);
        }
    }

    private static checkSharedPort(ports: LeewayConfig["ports"], pinned: LeewayPinnedPorts, file: string): void {
        const defaultPorts = new Map<number, string>();

        for (const [name, { port }] of Object.entries(ports)) {
            const clash = defaultPorts.get(port);

            if (clash !== undefined) {
                throw new Error(`leeway: ${clash} and ${name} in ${file} both have port ${port}`);
            }

            defaultPorts.set(port, name);
        }

        for (const [name, { port }] of Object.entries(pinned)) {
            const clash = defaultPorts.get(port);

            if (clash !== undefined) {
                throw new Error(`leeway: ${clash} and ${name} in ${file} both have port ${port}`);
            }
        }
    }

    private static portEntries(entries: Record<string, unknown>, file: string): LeewayCatalogue {
        return Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, ConfigFile.portEntry(name, entry, file)]));
    }

    private static portEntry(name: string, entry: unknown, file: string): LeewayCatalogue[string] {
        if (!ENV_NAME.test(name)) {
            throw new Error(
                `leeway: ${JSON.stringify(name)} in ${file} is not an environment variable name (letters, digits, _; not starting with a digit)`,
            );
        }

        if (name === ConfigFile.ALL_PORTS_VARIABLE) {
            throw new Error(`leeway: ${name} in ${file} is reserved for the {{${name}}} placeholder`);
        }

        if (name.toUpperCase() === ConfigFile.FOLDER_VARIABLE) {
            throw new Error(`leeway: ${name} in ${file} is reserved for the folder leeway hands down`);
        }

        if (!JsonValue.isObject(entry) || !JsonValue.isPort(entry.port)) {
            throw new Error(`leeway: ${name} in ${file} needs a "port" that is an integer 1-65535`);
        }

        return { ...entry, port: entry.port };
    }

    private static readJson(file: string): unknown {
        const content = fs.readFileSync(file, "utf8");
        const text = content.startsWith(BYTE_ORDER_MARK) ? content.slice(BYTE_ORDER_MARK.length) : content;

        try {
            return JSON.parse(text);
        } catch {
            throw new Error(`leeway: ${file} is not valid JSON`);
        }
    }
}
