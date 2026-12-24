import { useMemo, useState } from "react";
import type {
  DesktopActionRequest,
  DesktopStateSnapshot,
  HyprlandWindow,
} from "@hyprlink/protocol";
import type { ConnectionStatus } from "../../hooks/useHyprLink.ts";
import { windowsByWorkspace } from "../../lib/store.ts";
import { Brand } from "../../components/Brand.tsx";
import { Icon } from "../../components/Icon.tsx";
import { StatusPill } from "../../components/StatusPill.tsx";
import { WindowRow } from "./WindowRow.tsx";

export interface DeskViewProps {
  desktop: DesktopStateSnapshot | null;
  connection: ConnectionStatus;
  canAct: boolean;
  message: string | null;
  onAction: (request: DesktopActionRequest) => void;
  onRefresh: () => void;
}

function formatVersion(version: string): string {
  return version.startsWith("v") ? version : `v${version}`;
}

function focusedSummary(window: HyprlandWindow | null): string {
  if (window === null) return "No focused window";
  const parts = [window.class.trim(), window.title.trim()].filter((part) => part.length > 0);
  return parts.length > 0 ? parts.join(" · ") : "Untitled window";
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
  // `null` means "use the default": the active workspace's group when present,
  // otherwise the first group with windows. Explicit user toggles win.
  const [expandedOverrides, setExpandedOverrides] = useState<Record<number, boolean>>({});

  const grouped = useMemo<Map<number, DesktopStateSnapshot["windows"]>>(
    () => (desktop === null ? new Map() : windowsByWorkspace(desktop)),
    [desktop],
  );
  const groups = useMemo(
    () => [...grouped.entries()].sort(([left], [right]) => left - right),
    [grouped],
  );
  const workspaceNames = useMemo(() => {
    const names = new Map<number, string>();
    for (const workspace of desktop?.workspaces ?? []) names.set(workspace.id, workspace.name);
    for (const [id, windows] of groups) {
      if (!names.has(id) && windows[0] !== undefined) names.set(id, windows[0].workspaceName);
    }
    return names;
  }, [desktop, groups]);

  const focused =
    desktop?.windows.find((window) => window.address === desktop.focusedWindowAddress) ?? null;
  const activeWorkspaceId = desktop?.activeWorkspaceId ?? null;
  const activeWorkspaceName = desktop?.activeWorkspaceName ?? null;

  const defaultExpandedId =
    activeWorkspaceId !== null && groups.some(([id]) => id === activeWorkspaceId)
      ? activeWorkspaceId
      : (groups[0]?.[0] ?? null);

  const connectionLabel =
    connection === "online" ? (
      <StatusPill tone="ok">Live</StatusPill>
    ) : connection === "connecting" ? (
      <StatusPill tone="warn">Connecting</StatusPill>
    ) : (
      <StatusPill tone="bad">Offline</StatusPill>
    );

  const versionLabel =
    desktop?.health.compositorVersion != null
      ? formatVersion(desktop.health.compositorVersion)
      : "version unknown";

  return (
    <div className="desk stack-lg">
      <header className="topbar">
        <Brand />
        <div className="topbar-status" aria-live="polite">
          {connectionLabel}
        </div>
      </header>

      {connection !== "online" ? (
        <div className="banner" role="status">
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

      {message !== null ? (
        <div className="banner error-banner" role="alert">
          {message}
        </div>
      ) : null}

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
          <section className="status-card" aria-label="Desktop status">
            <div className="status-eyebrow">
              {desktop.health.state === "connected"
                ? "Hyprland connected"
                : `Hyprland ${desktop.health.state}`}
            </div>
            <div className="status-workspace">
              {activeWorkspaceName !== null
                ? `Workspace ${activeWorkspaceName}`
                : "No active workspace"}
            </div>
            <div className="status-focus">
              {focused !== null ? (
                <>
                  <span className="status-focus-label">Focused:</span> {focusedSummary(focused)}
                </>
              ) : (
                "No focused window"
              )}
            </div>
            <div className="status-meta">
              <span className="meta-chip">{versionLabel}</span>
              <span className="meta-chip">rev {desktop.revision}</span>
            </div>
            {desktop.health.lastError !== null ? (
              <p className="hint error">{desktop.health.lastError}</p>
            ) : null}
          </section>

          <section className="stack-sm" aria-labelledby="monitors-heading">
            <div className="section-head">
              <h2 id="monitors-heading" className="section-title">
                Monitors
              </h2>
              <span className="section-count">{desktop.monitors.length}</span>
            </div>
            {desktop.monitors.length === 0 ? (
              <p className="hint">No monitors reported.</p>
            ) : (
              <div className="monitor-list">
                {desktop.monitors.map((monitor) => (
                  <div key={monitor.name} className="monitor-card">
                    <span className="monitor-icon" aria-hidden="true">
                      <Icon name="monitor" size={18} />
                    </span>
                    <div className="monitor-info">
                      <div className="monitor-name">{monitor.name}</div>
                      <div className="monitor-meta">
                        {monitor.width} × {monitor.height} ·{" "}
                        {Math.round(monitor.refreshRate)} Hz
                      </div>
                    </div>
                    {monitor.focused ? <StatusPill tone="ok">Focused</StatusPill> : null}
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="stack-sm" aria-labelledby="workspaces-heading">
            <div className="section-head">
              <h2 id="workspaces-heading" className="section-title">
                Workspaces
              </h2>
              <span className="section-hint">{canAct ? "Tap to switch" : "View only"}</span>
            </div>
            {desktop.workspaces.length === 0 ? (
              <p className="hint">No workspaces reported.</p>
            ) : (
              <div className="workspace-grid">
                {desktop.workspaces.map((workspace) => {
                  const active = workspace.id === activeWorkspaceId;
                  const selectable = canAct && !workspace.isSpecial && workspace.id >= 1;
                  return (
                    <button
                      key={workspace.name}
                      type="button"
                      className={active ? "workspace-tile active" : "workspace-tile"}
                      disabled={!selectable || active}
                      aria-pressed={active}
                      title={
                        workspace.isSpecial
                          ? "Special workspaces are shown read-only"
                          : active
                            ? `${workspace.name} is the active workspace`
                            : canAct
                              ? `Switch to workspace ${workspace.name}`
                              : "Desktop control permission required"
                      }
                      onClick={() =>
                        onAction({
                          action: "workspace.focus",
                          args: { workspaceId: workspace.id },
                        })
                      }
                    >
                      <span className="workspace-number">{workspace.name}</span>
                      <span className="workspace-count">{workspace.windows} win</span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          <section className="stack-sm" aria-labelledby="windows-heading">
            <div className="section-head">
              <h2 id="windows-heading" className="section-title">
                Windows
              </h2>
              <span className="section-count">{desktop.windows.length}</span>
            </div>
            {desktop.windows.length === 0 ? (
              <p className="hint">No open windows.</p>
            ) : (
              <div className="window-groups">
                {groups.map(([workspaceId, windows]) => {
                  const expanded =
                    expandedOverrides[workspaceId] ?? workspaceId === defaultExpandedId;
                  const workspaceName = workspaceNames.get(workspaceId) ?? String(workspaceId);
                  const bodyId = `workspace-windows-${workspaceId}`;
                  return (
                    <div
                      key={workspaceId}
                      className={expanded ? "window-group expanded" : "window-group"}
                    >
                      <button
                        type="button"
                        className="window-group-header"
                        aria-expanded={expanded}
                        aria-controls={bodyId}
                        onClick={() =>
                          setExpandedOverrides((current) => ({
                            ...current,
                            [workspaceId]: !expanded,
                          }))
                        }
                      >
                        <span className="window-group-label">
                          Workspace {workspaceName}
                        </span>
                        <span className="window-group-right">
                          <span className="window-group-count">
                            {windows.length} {windows.length === 1 ? "window" : "windows"}
                          </span>
                          <Icon name={expanded ? "chevron-up" : "chevron-down"} size={16} />
                        </span>
                      </button>
                      {expanded ? (
                        <div className="window-group-body" id={bodyId}>
                          {windows.map((window) => (
                            <WindowRow
                              key={window.address}
                              window={window}
                              focused={window.address === desktop.focusedWindowAddress}
                              canAct={canAct}
                              activeWorkspaceId={activeWorkspaceId}
                              activeWorkspaceName={activeWorkspaceName}
                              confirmingClose={confirmClose === window.address}
                              onAction={onAction}
                              onAskClose={(address) => setConfirmClose(address)}
                              onCancelClose={() => setConfirmClose(null)}
                            />
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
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
