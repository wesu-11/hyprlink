-- HyprLink local quick-share keybinds (Hyprland Lua config).
--
-- Review the keys for conflicts, then add this to a file your
-- ~/.config/hypr/hyprland.lua requires (for example ~/.config/hypr/hypr-user.lua).
-- HyprLink never edits your live configuration.
--
-- Requirements:
--   * hyprlinkctl is on PATH (scripts/install.sh installs the launcher).
--   * hyprlinkd is running.
--   * Local quick-share is enabled and a verified, paired default LocalSend
--     recipient is selected in the HyprLink dashboard.
--
-- The clipboard keybind sends whatever is on the clipboard. Password-manager
-- content marked sensitive is refused before it is read, but not every
-- password manager sets that marker.

hl.bind("SUPER + ALT + C", hl.dsp.exec_cmd("hyprlinkctl quick-share clipboard"))
hl.bind("SUPER + ALT + X", hl.dsp.exec_cmd("hyprlinkctl quick-share screenshot"))
hl.bind("SUPER + ALT + D", hl.dsp.exec_cmd("hyprlinkctl quick-share recent-download"))
