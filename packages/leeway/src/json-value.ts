export class JsonValue {
    static isObject(value: unknown): value is Record<string, unknown> {
        return typeof value === "object" && value !== null && !Array.isArray(value);
    }

    static isPort(value: unknown): value is number {
        return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
    }
}
