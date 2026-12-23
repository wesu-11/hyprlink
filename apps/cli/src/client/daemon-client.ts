import {
  DaemonMethods,
  DaemonStatusResultSchema,
  type DaemonStatusResult,
} from "@hyprlink/protocol";
import { requestUnix, type Validator } from "./unix-client.ts";

export class DaemonClient {
  readonly #socketPath: string;
  readonly #timeoutMs: number;

  constructor(socketPath: string, timeoutMs = 1500) {
    this.#socketPath = socketPath;
    this.#timeoutMs = timeoutMs;
  }

  get socketPath(): string {
    return this.#socketPath;
  }

  async request<T>(
    method: string,
    params: Record<string, unknown> = {},
    validator?: Validator<T>,
  ): Promise<T> {
    const result = await requestUnix({
      socketPath: this.#socketPath,
      method,
      params,
      timeoutMs: this.#timeoutMs,
    });
    return validator === undefined ? (result as T) : validator.parse(result);
  }

  async status(): Promise<DaemonStatusResult> {
    return await this.request(DaemonMethods.SystemGetStatus, {}, DaemonStatusResultSchema);
  }
}
