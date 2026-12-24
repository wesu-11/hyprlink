import type { DesktopActionRequest, HyprlandWindow } from "@hyprlink/protocol";
import { Icon } from "../../components/Icon.tsx";

export interface WindowRowProps {
  window: HyprlandWindow;
  focused: boolean;
  canAct: boolean;
  activeWorkspaceId: number | null;
  activeWorkspaceName: string | null;
  confirmingClose: boolean;
  onAction: (request: DesktopActionRequest) => void;
  onAskClose: (address: string) => void;
  onCancelClose: () => void;
}

function windowStates(window: HyprlandWindow): string[] {
  const states: string[] = [];
  if (window.floating) states.push("floating");
  if (window.fullscreen > 0) states.push("fullscreen");
  if (window.pinned) states.push("pinned");
  if (window.hidden) states.push("hidden");
  return states;
}

export function WindowRow({
  window,
  focused,
  canAct,
  activeWorkspaceId,
  activeWorkspaceName,
  confirmingClose,
  onAction,
  onAskClose,
  onCancelClose,
}: WindowRowProps) {
  const title = window.title || window.class || "Untitled window";
  const app = window.class || "Unknown app";
  const states = windowStates(window);

  const canMove =
    canAct &&
    activeWorkspaceId !== null &&
    activeWorkspaceId >= 1 &&
    window.workspaceId !== activeWorkspaceId;
  const moveLabel =
    activeWorkspaceName !== null
      ? `Move to workspace ${activeWorkspaceName}`
      : "Move to active workspace";
  const moveTitle = !canAct
    ? "Desktop control permission required"
    : activeWorkspaceId === null || activeWorkspaceId < 1
      ? "No active workspace"
      : window.workspaceId === activeWorkspaceId
        ? "Already on the active workspace"
        : moveLabel;

  return (
    <div className={confirmingClose ? "window-item confirming" : "window-item"}>
      <article className={focused ? "window-row focused" : "window-row"}>
        <span className="window-glyph" aria-hidden="true">
          <Icon name="terminal" size={17} />
        </span>

        <div className="window-main">
          <div className="window-title" title={title}>
            {title}
          </div>
          <div className="window-meta">
            <span>{app}</span>
            <span aria-hidden="true"> · </span>
            <span>
              {window.width} × {window.height}
            </span>
            {states.length > 0 ? (
              <>
                <span aria-hidden="true"> · </span>
                <span>{states.join(", ")}</span>
              </>
            ) : null}
          </div>
        </div>

        <div className="window-actions" role="group" aria-label={`Actions for ${title}`}>
          <button
            type="button"
            className="action-button"
            disabled={!canAct || focused}
            aria-label={focused ? `${title} is focused` : `Focus ${title}`}
            title={focused ? "Focused" : "Focus window"}
            onClick={() =>
              onAction({ action: "window.focus", args: { address: window.address } })
            }
          >
            <Icon name="focus" size={16} />
          </button>
          <button
            type="button"
            className={window.floating ? "action-button active" : "action-button"}
            disabled={!canAct}
            aria-label={window.floating ? `Tile ${title}` : `Float ${title}`}
            title={window.floating ? "Tile window (disable floating)" : "Float window"}
            onClick={() =>
              onAction({
                action: "window.toggleFloating",
                args: { address: window.address },
              })
            }
          >
            <Icon name="float" size={16} />
          </button>
          <button
            type="button"
            className={window.fullscreen > 0 ? "action-button active" : "action-button"}
            disabled={!canAct}
            aria-label={window.fullscreen > 0 ? `Exit fullscreen for ${title}` : `Fullscreen ${title}`}
            title={window.fullscreen > 0 ? "Exit fullscreen" : "Toggle fullscreen"}
            onClick={() =>
              onAction({
                action: "window.toggleFullscreen",
                args: { address: window.address },
              })
            }
          >
            <Icon name="fullscreen" size={16} />
          </button>
          <button
            type="button"
            className="action-button"
            disabled={!canMove}
            aria-label={
              canMove
                ? `${moveLabel}: ${title}`
                : `Move ${title} (already on the active workspace)`
            }
            title={moveTitle}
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
            <Icon name="move" size={16} />
          </button>
          <button
            type="button"
            className="action-button"
            disabled={!canAct}
            aria-label={`Close ${title}`}
            title="Close window"
            aria-expanded={confirmingClose}
            onClick={() => onAskClose(window.address)}
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      </article>

      {confirmingClose ? (
        <div className="window-confirm" role="group" aria-label={`Confirm closing ${title}`}>
          <p className="window-confirm-text">
            Close <strong>{title}</strong>? Unsaved work may be lost.
          </p>
          <div className="row wrap gap-sm">
            <button
              type="button"
              className="button small danger"
              onClick={() => {
                onCancelClose();
                onAction({ action: "window.close", args: { address: window.address } });
              }}
            >
              Close window
            </button>
            <button type="button" className="button small ghost" onClick={onCancelClose}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
