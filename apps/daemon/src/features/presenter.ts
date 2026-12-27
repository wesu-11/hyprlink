/**
 * Presenter mode timer state.
 *
 * Timer state is owned by the daemon so it remains consistent across
 * Quickshell and phone PWA clients. State changes are published as events.
 */

export type PresenterState = "stopped" | "running" | "paused";

export interface PresenterTimer {
  state: PresenterState;
  elapsedMs: number;
  startTimeMs: number | null;
  pausedAtMs: number | null;
}

export class PresenterAdapter {
  #state: PresenterTimer = {
    state: "stopped",
    elapsedMs: 0,
    startTimeMs: null,
    pausedAtMs: null,
  };

  /** Listeners for timer state changes. */
  #listeners: Set<(timer: PresenterTimer) => void> = new Set();

  /** Get current timer state (computes elapsed for running timers). */
  getState(): PresenterTimer {
    if (this.#state.state === "running" && this.#state.startTimeMs !== null) {
      return {
        ...this.#state,
        elapsedMs: this.#state.elapsedMs + (Date.now() - this.#state.startTimeMs),
      };
    }
    return { ...this.#state };
  }

  /** Subscribe to timer state changes. Returns an unsubscribe function. */
  subscribe(listener: (timer: PresenterTimer) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #notify(): void {
    const current = this.getState();
    for (const listener of this.#listeners) {
      listener(current);
    }
  }

  /** Start the timer. No-op if already running. */
  start(): PresenterTimer {
    if (this.#state.state === "running") return this.getState();
    this.#state = {
      state: "running",
      elapsedMs: this.#state.elapsedMs,
      startTimeMs: Date.now(),
      pausedAtMs: null,
    };
    this.#notify();
    return this.getState();
  }

  /** Pause the timer. No-op if not running. */
  pause(): PresenterTimer {
    if (this.#state.state !== "running") return this.getState();
    const elapsed = this.#state.elapsedMs + (Date.now() - (this.#state.startTimeMs ?? 0));
    this.#state = {
      state: "paused",
      elapsedMs: elapsed,
      startTimeMs: null,
      pausedAtMs: Date.now(),
    };
    this.#notify();
    return this.getState();
  }

  /** Reset the timer to zero. */
  reset(): PresenterTimer {
    this.#state = {
      state: "stopped",
      elapsedMs: 0,
      startTimeMs: null,
      pausedAtMs: null,
    };
    this.#notify();
    return this.getState();
  }
}