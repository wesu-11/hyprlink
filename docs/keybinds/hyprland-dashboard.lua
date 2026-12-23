-- HyprLink dashboard keybind (Hyprland Lua configuration).
--
-- Review the key for conflicts, then paste this into a file your
-- ~/.config/hypr/hyprland.lua requires, for example ~/.config/hypr/hypr-user.lua.
-- HyprLink never edits your live configuration.
--
-- Requires `qs` (Quickshell 0.3.2) on PATH.
--
-- How it works:
--   * `ipc call hyprlink toggle` opens the dashboard when hidden and hides it
--     when visible. The window object stays alive while hidden.
--   * If no dashboard is running, the IPC call exits nonzero and the fallback
--     starts one. `-n` (--no-duplicate) prevents a second instance.
--   * `show` is also a `qs ipc` subcommand, so if you ever need to force-show
--     from a terminal use: qs -p <config> ipc call hyprlink -- show

local hyprlink = (os.getenv("HOME") or "") .. "/Projects/HyprLink/quickshell"

hl.bind(
    "SUPER + ALT + H",
    hl.dsp.exec_cmd(
        "qs -p '" .. hyprlink .. "' ipc call hyprlink toggle || qs -n -p '" .. hyprlink .. "'"
    )
)
