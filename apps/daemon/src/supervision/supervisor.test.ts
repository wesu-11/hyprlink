import { describe, expect, test } from "bun:test";
import { Logger } from "../util/log.ts";
import { ProcessSupervisor, type SupervisorState } from "./supervisor.ts";

function silentLogger(): Logger {
  return new Logger({ level: "error", sink: () => {} });
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error("condition was not met in time");
}

describe("ProcessSupervisor", () => {
  test("restarts a crashing process until the restart budget is exhausted", async () => {
    const states: SupervisorState[] = [];
    const supervisor = new ProcessSupervisor({
      name: "crash-test",
      command: ["/bin/sh", "-c", "exit 1"],
      logger: silentLogger(),
      restart: { initialMs: 5, maxMs: 10, factor: 2, jitterRatio: 0, maxRestarts: 1 },
      onStateChange: (state) => states.push(state),
    });
    supervisor.start();
    await waitFor(() => supervisor.state === "failed");
    expect(supervisor.restarts).toBe(2);
    expect(states).toContain("backoff");
    await supervisor.stop();
    expect(supervisor.state).toBe("stopped");
  });

  test("stops a long-running process", async () => {
    const supervisor = new ProcessSupervisor({
      name: "sleep-test",
      command: ["sleep", "30"],
      logger: silentLogger(),
      restart: { maxRestarts: 0 },
    });
    supervisor.start();
    await waitFor(() => supervisor.state === "running");
    await supervisor.stop();
    expect(supervisor.state).toBe("stopped");
  });
});
