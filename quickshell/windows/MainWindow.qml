import QtQuick
import QtQuick.Layouts
import Quickshell
import Quickshell.Wayland
import "../components"
import "../views"

// HyprLink dashboard: a normal floating desktop window (not a shell panel).
FloatingWindow {
    id: window
    property var theme
    property var daemon
    property int tab: 0

    signal hideRequested()

    readonly property var navigation: [
        { label: "Devices" },
        { label: "Pairing", count: daemon.pairing ? daemon.pairing.claims.length : 0 },
        { label: "Incoming", count: daemon.incoming.length },
        { label: "Transfers" },
        { label: "Quick share" },
        { label: "Controls" },
        { label: "Settings" },
        { label: "Diagnostics" }
    ]

    title: "HyprLink"
    color: "transparent"
    implicitWidth: 900
    implicitHeight: 760
    minimumSize: Qt.size(760, 640)
    maximumSize: Qt.size(1920, 1200)
    fullscreen: false
    maximized: false

    // Ask the compositor to blur what is behind the translucent surface.
    // Requires ext-background-effect-v1 support; otherwise this is a no-op.
    BackgroundEffect.blurRegion: Region { item: window.contentItem }

    function daemonText() {
        if (!daemon.connected) return "Daemon: Offline";
        return daemon.registered ? "Daemon: Ready" : "Daemon: Registering";
    }

    function engineText() {
        if (!daemon.engine) return "Engine: Unavailable";
        switch (daemon.engine.state) {
            case "connected": return "Engine: Connected";
            case "connecting": return "Engine: Connecting";
            default: return "Engine: Disconnected";
        }
    }

    Component.onCompleted: console.info("HyprLink UI font: " + theme.fontSource)

    Rectangle {
        id: frame
        anchors.fill: parent
        radius: window.theme.radiusWindow
        color: window.theme.windowSurface
        border.width: 1
        border.color: window.theme.withAlpha(window.theme.border, 0.9)
        clip: true

        ColumnLayout {
            anchors.fill: parent
            spacing: 0

            // ----- Title bar (drag region) -----
            Item {
                Layout.fillWidth: true
                Layout.preferredHeight: window.theme.titleBarHeight

                MouseArea {
                    anchors.fill: parent
                    acceptedButtons: Qt.LeftButton
                    onPressed: window.startSystemMove()
                }

                RowLayout {
                    anchors.fill: parent
                    anchors.leftMargin: window.theme.spaceLg
                    anchors.rightMargin: window.theme.spaceMd
                    spacing: window.theme.spaceSm

                    Rectangle {
                        width: 28
                        height: 28
                        radius: 9
                        color: window.theme.accent
                        Text {
                            textFormat: Text.PlainText
                            anchors.centerIn: parent
                            text: "H"
                            color: window.theme.accentForeground
                            font.family: window.theme.fontFamily
                            font.pixelSize: 16
                            font.weight: Font.Bold
                        }
                    }

                    Text {
                        textFormat: Text.PlainText
                        text: "HyprLink"
                        color: window.theme.textPrimary
                        font.family: window.theme.fontFamily
                        font.pixelSize: window.theme.fontSizeTitle
                        font.weight: window.theme.weightSemibold
                    }

                    Item { Layout.fillWidth: true }

                    Text {
                        textFormat: Text.PlainText
                        text: window.daemonText() + " · " + window.engineText()
                        color: window.theme.textMuted
                        font.family: window.theme.fontFamily
                        font.pixelSize: window.theme.fontSizeSmall
                        elide: Text.ElideRight
                    }

                    ThemedButton {
                        theme: window.theme
                        label: "Hide"
                        variant: "ghost"
                        onClicked: window.hideRequested()
                    }
                }
            }

            Rectangle {
                Layout.fillWidth: true
                implicitHeight: 1
                color: window.theme.withAlpha(window.theme.border, 0.6)
            }

            // ----- Sidebar + content -----
            RowLayout {
                Layout.fillWidth: true
                Layout.fillHeight: true
                spacing: 0

                Rectangle {
                    Layout.preferredWidth: window.theme.sidebarWidth
                    Layout.fillHeight: true
                    color: window.theme.sidebarSurface

                    Item {
                        anchors.fill: parent
                        anchors.margins: window.theme.spaceMd

                        // The whole group is a compact stack at the top; items
                        // are not spread over the sidebar height.
                        Column {
                            anchors.top: parent.top
                            width: parent.width
                            spacing: 14

                            Repeater {
                                model: window.navigation
                                delegate: NavItem {
                                    required property var modelData
                                    required property int index
                                    width: parent.width
                                    theme: window.theme
                                    label: modelData.label
                                    count: modelData.count ? modelData.count : 0
                                    active: window.tab === index
                                    onClicked: window.tab = index
                                }
                            }
                        }
                    }
                }

                Item {
                    Layout.fillWidth: true
                    Layout.fillHeight: true

                    StackLayout {
                        anchors.fill: parent
                        anchors.margins: window.theme.spaceLg
                        currentIndex: window.tab

                        DevicesView { theme: window.theme; daemon: window.daemon }
                        PairingView { theme: window.theme; daemon: window.daemon }
                        IncomingView { theme: window.theme; daemon: window.daemon }
                        TransfersView { theme: window.theme; daemon: window.daemon }
                        QuickShareView { theme: window.theme; daemon: window.daemon }
                        ControlsView { theme: window.theme; daemon: window.daemon }
                        SettingsView { theme: window.theme; daemon: window.daemon }
                        DiagnosticsView { theme: window.theme; daemon: window.daemon }
                    }
                }
            }
        }

        // ----- Resize handles -----
        MouseArea {
            width: 6; anchors.left: parent.left; anchors.top: parent.top; anchors.bottom: parent.bottom
            cursorShape: Qt.SizeHorCursor; z: 10
            onPressed: window.startSystemResize(Qt.LeftEdge)
        }
        MouseArea {
            width: 6; anchors.right: parent.right; anchors.top: parent.top; anchors.bottom: parent.bottom
            cursorShape: Qt.SizeHorCursor; z: 10
            onPressed: window.startSystemResize(Qt.RightEdge)
        }
        MouseArea {
            height: 6; anchors.top: parent.top; anchors.left: parent.left; anchors.right: parent.right
            cursorShape: Qt.SizeVerCursor; z: 10
            onPressed: window.startSystemResize(Qt.TopEdge)
        }
        MouseArea {
            height: 6; anchors.bottom: parent.bottom; anchors.left: parent.left; anchors.right: parent.right
            cursorShape: Qt.SizeVerCursor; z: 10
            onPressed: window.startSystemResize(Qt.BottomEdge)
        }
        MouseArea {
            width: 12; height: 12; anchors.left: parent.left; anchors.top: parent.top
            cursorShape: Qt.SizeFDiagCursor; z: 11
            onPressed: window.startSystemResize(Qt.LeftEdge | Qt.TopEdge)
        }
        MouseArea {
            width: 12; height: 12; anchors.right: parent.right; anchors.top: parent.top
            cursorShape: Qt.SizeBDiagCursor; z: 11
            onPressed: window.startSystemResize(Qt.RightEdge | Qt.TopEdge)
        }
        MouseArea {
            width: 12; height: 12; anchors.left: parent.left; anchors.bottom: parent.bottom
            cursorShape: Qt.SizeBDiagCursor; z: 11
            onPressed: window.startSystemResize(Qt.LeftEdge | Qt.BottomEdge)
        }
        MouseArea {
            width: 12; height: 12; anchors.right: parent.right; anchors.bottom: parent.bottom
            cursorShape: Qt.SizeFDiagCursor; z: 11
            onPressed: window.startSystemResize(Qt.RightEdge | Qt.BottomEdge)
        }
    }
}
