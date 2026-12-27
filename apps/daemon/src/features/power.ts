import { createToolExecutor, type ToolExecutor } from "./tools.ts";

/**
 * Power dock adapter using loginctl and systemctl.
 *
 * Fixed executable + argv table only. Phone input never influences argv.
 * Lock and suspend can be direct actions. Restart and shutdown require
 * a second confirmation (the `confirm` flag) and warn that the connection
 * will terminate.
 */

export type PowerAction = "lock" | "suspend" | "restart" | "shutdown";

export interface PowerResult {
  action: PowerAction;
  confirmRequired: boolean;
  warning?: string;
  executed: boolean;
}

export class PowerAdapter {
  readonly #executor: ToolExecutor;

  constructor(executor?: ToolExecutor) {
    this.#executor = executor ?? createToolExecutor();
  }

  /** Whether loginctl/systemctl are available. */
  available(): boolean {
    return this.#executor.available("loginctl") && this.#executor.available("systemctl");
  }

  /** Execute a power action. Restart/shutdown require confirm=true. */
  async execute(action: PowerAction, confirm?: boolean): Promise<PowerResult> {
    switch (action) {
      case "lock":
        await this.#mustRun(["loginctl", "lock-session"]);
        return { action, confirmRequired: false, executed: true };
      case "suspend":
        await this.#mustRun(["systemctl", "suspend"]);
        return { action, confirmRequired: false, executed: true };
      case "restart":
        if (!confirm) {
          return {
            action,
            confirmRequired: true,
            warning: "Restarting will terminate the connection. Confirm to proceed.",
            executed: false,
          };
        }
        await this.#mustRun(["systemctl", "reboot"]);
        return { action, confirmRequired: true, warning: "Connection will terminate.", executed: true };
      case "shutdown":
        if (!confirm) {
          return {
            action,
            confirmRequired: true,
            warning: "Shutting down will terminate the connection. Confirm to proceed.",
            executed: false,
          };
        }
        await this.#mustRun(["systemctl", "poweroff"]);
        return { action, confirmRequired: true, warning: "Connection will terminate.", executed: true };
    }
  }

  async #mustRun(command: string[], options?: { timeoutMs?: number }): Promise<void> {
    const result = await this.#executor.execute(command, options);
    if (!result.ok) {
      throw new Error(
        `${command[0]} ${command[1] ?? ""} failed (exit ${result.exitCode ?? "unknown"}): ${result.stderr.trim().slice(0, 200)}`,
      );
    }
  }
}
