import type { PortListener } from "../os/listener-scan.ts";

export class PortHolders {
    static hint(inUse: Record<string, number>, listeners: PortListener[]): string {
        return Object.entries(inUse)
            .map(
                ([name, port]) =>
                    `leeway: ${port} (${name}) is in use by ${PortHolders.holder(port, listeners)}; if it's this folder's, leeway kill; if not, leeway move\n`,
            )
            .join("");
    }

    private static holder(port: number, listeners: PortListener[]): string {
        const pid = listeners.find(listener => listener.port === port && listener.pid !== null)?.pid;

        return pid ? `pid ${pid}` : "a process leeway can't see";
    }
}
