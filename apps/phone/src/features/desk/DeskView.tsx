import { useMemo, useState } from "react";
import type {
  DesktopActionRequest,
  DesktopStateSnapshot,
  HyprlandWindow,
} from "@hyprlink/protocol";
import type { ConnectionStatus } from "../../hooks/useHyprLink.ts";
import { windowsByWorkspace } from "../../lib/store.ts";
import { StatusPill } from "../../components/StatusPill.tsx";

export interface DeskViewProps {
  desktop: DesktopStateSnapshot | null;
  connection: ConnectionStatus;
  canAct: boolean;
  message: string | null;
  onAction: (request: DesktopActionRequest) => void;
  onRefresh: () => void;
}

function windowBadges(window: HyprlandWindow): string[] {
  const badges: string[] = [];
  if (window.floating) badges.push("floating");
  if (window.fullscreen > 0) badges.push("fullscreen");
  if (window.pinned) badges.push("pinned");
  if (window.hidden) badges.push("hidden");
  return badges;
}

export function DeskView({
  desktop,
  connection,
  canAct,
  message,
  onAction,
  onRefresh,
}: DeskViewProps) {
  const [confirmClose, setConfirmClose] = useState<string | null>(null);
  const grouped = useMemo<Map<number, DesktopStateSnapshot["windows"]>>(
    () => (desktop === null ? new Map() : windowsByWorkspace(desktop)),
    [desktop],
  );
  const focused =
    desktop?.windows.find((window) => window.address === desktop.focusedWindowAddress) ?? null;
  const activeWorkspaceId = desktop?.activeWorkspaceId ?? null;

  const connectionPill =
    connection === "online" ? (
      <StatusPill tone="ok">Live</StatusPill>
    ) : connection === "connecting" ? (
      <StatusPill tone="warn">Connecting</StatusPill>
    ) : (
      <StatusPill tone="bad">Offline</StatusPill>
    );

  return (
    <div className="desk stack-lg">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">H</span> HyprLink
        </div>
        {connectionPill}
      </header>

      {connection !== "online" ? (
        <div className="banner">
          <span>
            {connection === "connecting"
              ? "Reconnecting to the desktop…"
              : "The desktop connection is offline. State may be out of date."}
          </span>
          <button type="button" className="button small ghost" onClick={onRefresh}>
            Retry
          </button>
        </div>
      ) : null}

      {message !== null ? <div className="banner error-banner">{message}</div> : null}

      {desktop === null ? (
        <div className="card empty">
          <strong>Waiting for desktop state</strong>
          <p className="hint">
            The daemon sends a full snapshot as soon as the session is ready.
          </p>
          <button type="button" className="button" onClick={onRefresh}>
            Request snapshot
          </button>
        </div>
      ) : (
        <>
          <section className="hero card">
            <span className="section-label">Active workspace</span>
            <div className="hero-value">{desktop.activeWorkspaceName ?? "None"}</div>
            <div className="hero-meta">
              {focused !== null ? (
                <>
                  <span className="mono">{focused.class}</span> · {focused.title}
                </>
              ) : (
                "No focused window"
              )}
            </div>
            <div className="row wrap gap-sm meta-row">
              <StatusPill tone={desktop.health.state === "connected" ? "ok" : "bad"}>
                Hyprland {desktop.health.state}
              </StatusPill>
              {desktop.health.compositorVersion !== null ? (
                <StatusPill tone="idle">v{desktop.health.compositorVersion}</StatusPill>
              ) : null}
              <StatusPill tone="idle">rev {desktop.revision}</StatusPill>
            </div>
            {desktop.health.lastError !== null ? (
              <p className="hint error">{desktop.health.lastError}</p>
            ) : null}
          </section>

          <section className="stack">
            <div className="row space-between">
              <h2>Monitors</h2>
              <span className="muted small">{desktop.monitors.length}</span>
            </div>
            {desktop.monitors.length === 0 ? (
              <p className="muted small">No monitors reported.</p>
            ) : (
              <div className="grid">
                {desktop.monitors.map((monitor) => (
                  <div key={monitor.name} className="card compact">
                    <div className="row space-between">
                      <strong>{monitor.name}</strong>
                      {monitor.focused ? <StatusPill tone="ok">focused</StatusPill> : null}
                    </div>
                    <div className="mono small muted">
                      {monitor.width}×{monitor.height} @ {Math.round(monitor.refreshRate)}Hz
                    </div>
                    <div className="small">
                      Workspace <strong>{monitor.activeWorkspaceName}</strong>
                      {monitor.specialWorkspaceName !== "" ? (
                        <span className="muted"> · {monitor.specialWorkspaceName}</span>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="stack">
            <div className="row space-between">
              <h2>Workspaces</h2>
              <span className="muted small">
                {canAct ? "Tap to switch" : "View only"}
              </span>
            </div>
            {desktop.workspaces.length === 0 ? (
              <p className="muted small">No workspaces reported.</p>
            ) : (
              <div className="chips">
                {desktop.workspaces.map((workspace) => {
                  const active = workspace.id === activeWorkspaceId;
                  const selectable = canAct && !workspace.isSpecial && workspace.id >= 1;
                  return (
                    <button
                      key={workspace.name}
                      type="button"
                      className={`chip${active ? " active" : ""}`}
                      disabled={!selectable || active}
                      title={
                        workspace.isSpecial
                          ? "Special workspaces are shown read-only"
                          : canAct
                            ? `Switch to ${workspace.name}`
                            : "Desktop control permission required"
                      }
                      onClick={() =>
                        onAction({
                          action: "workspace.focus",
                          args: { workspaceId: workspace.id },
                        })
                      }
                    >
                      <span className="chip-name">{workspace.name}</span>
                      <span className="chip-meta">{workspace.windows} win</span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          <section className="stack">
            <div className="row space-between">
              <h2>Windows</h2>
              <span className="muted small">{desktop.windows.length}</span>
            </div>
            {desktop.windows.length === 0 ? (
              <p className="muted small">No open windows.</p>
            ) : (
              <div className="stack">
                {[...grouped.entries()]
                  .sort(([left], [right]) => left - right)
                  .map(([workspaceId, windows]) => (
                    <div key={workspaceId} className="window-group">
                      <div className="section-label">
                        Workspace {desktop.workspaces.find((w) => w.id === workspaceId)?.name ?? workspaceId}
                      </div>
                      {windows.map((window) => {
                        const isFocused = window.address === desktop.focusedWindowAddress;
                        return (
                          <article
                            key={window.address}
                            className={`card window${isFocused ? " focused" : ""}`}
                          >
                            <div className="row space-between">
                              <strong className="window-title">{window.title || window.class}</strong>
                              {isFocused ? <StatusPill tone="ok">focus</StatusPill> : null}
                            </div>
                            <div className="small muted mono">
                              {window.class} · {window.width}×{window.height}
                              {windowBadges(window).map((badge) => (
                                <span key={badge} className="badge">
                                  {badge}
                                </span>
                              ))}
                            </div>
                            <div className="row wrap gap-sm">
                              <button
                                type="button"
                                className="button small"
                                disabled={!canAct || isFocused}
                                onClick={() =>
                                  onAction({ action: "window.focus", args: { address: window.address } })
                                }
                              >
                                Focus
                              </button>
                              <button
                                type="button"
                                className="button small"
                                disabled={!canAct}
                                onClick={() =>
                                  onAction({
                                    action: "window.toggleFloating",
                                    args: { address: window.address },
                                  })
                                }
                              >
                                {window.floating ? "Tile" : "Float"}
                              </button>
                              <button
                                type="button"
                                className="button small"
                                disabled={!canAct}
                                onClick={() =>
                                  onAction({
                                    action: "window.toggleFullscreen",
                                    args: { address: window.address },
                                  })
                                }
                              >
                                {window.fullscreen > 0 ? "Unfullscreen" : "Fullscreen"}
                              </button>
                              <button
                                type="button"
                                className="button small"
                                disabled={
                                  !canAct ||
                                  activeWorkspaceId === null ||
                                  activeWorkspaceId < 1 ||
                                  window.workspaceId === activeWorkspaceId
                                }
                                onClick={() =>
                                  onAction({
                                    action: "window.moveToWorkspace",
                                    args: {
                                      address: window.address,
                                      workspaceId: activeWorkspaceId ?? 1,
                                    },
                                  })
                                }
                              >
                                Move here
                              </button>
                              {confirmClose === window.address ? (
                                <>
                                  <button
                                    type="button"
                                    className="button small danger"
                                    onClick={() => {
                                      setConfirmClose(null);
                                      onAction({
                                        action: "window.close",
                                        args: { address: window.address },
                                      });
                                    }}
                                  >
                                    Confirm close
                                  </button>
                                  <button
                                    type="button"
                                    className="button small ghost"
                                    onClick={() => setConfirmClose(null)}
                                  >
                                    Cancel
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="button small ghost"
                                  disabled={!canAct}
                                  onClick={() => setConfirmClose(window.address)}
                                >
                                  Close
                                </button>
                              )}
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  ))}
              </div>
            )}
          </section>

          {!canAct ? (
            <p className="hint">
              This phone can view the desktop. Grant “desktop actions” in the HyprLink
              dashboard to control workspaces and windows.
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
