import QtQuick
import Quickshell
import Quickshell.Io
import "services"
import "windows"

// HyprLink Quickshell entry point.
//
// Run in isolation with: qs -n -p quickshell
// This never touches the user's live Quickshell configuration.
ShellRoot {
    id: root

    // The window object stays alive while hidden, so IPC can reopen it.
    property bool dashboardVisible: true

    Theme { id: theme }
    Daemon { id: daemon }

    MainWindow {
        id: mainWindow
        theme: theme
        daemon: daemon
        visible: root.dashboardVisible
        onHideRequested: root.dashboardVisible = false
    }

    IpcHandler {
        target: "hyprlink"

        function show(): void { root.dashboardVisible = true; }
        function hide(): void { root.dashboardVisible = false; }
        function toggle(): void { root.dashboardVisible = !root.dashboardVisible; }
        function isVisible(): bool { return root.dashboardVisible; }
    }
}
