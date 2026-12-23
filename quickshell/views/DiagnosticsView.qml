import QtQuick
import QtQuick.Layouts
import Quickshell
import "../components"

// Honest connection and capability diagnostics for the daemon and engine.
ScrollColumn {
    id: root
    property var theme
    property var daemon

    readonly property var capabilityRows: {
        const capabilities = root.daemon.capabilities;
        if (!capabilities) return [];
        const rows = [];
        const keys = Object.keys(capabilities);
        for (let index = 0; index < keys.length; index++) {
            rows.push({ name: keys[index], value: capabilities[keys[index]] });
        }
        return rows;
    }

    RowLayout {
        Layout.fillWidth: true
        SectionTitle {
            theme: root.theme
            title: "Diagnostics"
            subtitle: "Connection state, engine health and this build's capabilities"
        }
        Item { Layout.fillWidth: true }
        ThemedButton {
            theme: root.theme
            label: "Refresh"
            onClicked: root.daemon.refreshAll()
        }
    }

    Card {
        Layout.fillWidth: true
        theme: root.theme

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Daemon"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }
        KeyValueRow {
            theme: root.theme
            label: "Version"
            value: root.daemon.daemonStatus
                ? root.daemon.daemonStatus.daemonVersion + " · protocol " + root.daemon.daemonStatus.protocolVersion
                : "not reachable"
        }
        KeyValueRow {
            theme: root.theme
            label: "Process"
            value: root.daemon.daemonStatus
                ? "pid " + root.daemon.daemonStatus.pid + " · uptime " + Math.round(root.daemon.daemonStatus.uptimeMs / 1000) + "s"
                : "-"
        }
        KeyValueRow {
            theme: root.theme
            label: "Socket"
            value: root.daemon.socketPath
            mono: true
        }
        KeyValueRow {
            theme: root.theme
            label: "Local link"
            value: root.daemon.connected
                ? (root.daemon.registered ? "connected, registered as desktop UI" : "connected, registering")
                : "disconnected"
            valueColor: root.daemon.connected ? theme.success : theme.error
        }
        KeyValueRow {
            theme: root.theme
            label: "Session"
            value: root.daemon.daemonStatus
                ? "wayland=" + root.daemon.daemonStatus.session.wayland
                    + " hyprland=" + root.daemon.daemonStatus.session.hyprland
                : "-"
        }
    }

    Card {
        Layout.fillWidth: true
        theme: root.theme

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Engine link"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }
        KeyValueRow {
            theme: root.theme
            label: "State"
            value: root.daemon.engine ? root.daemon.engine.state : "no status yet"
            valueColor: root.daemon.engine && root.daemon.engine.state === "connected"
                ? theme.success
                : root.daemon.engine && root.daemon.engine.state === "connecting"
                    ? theme.warning
                    : theme.error
        }
        KeyValueRow {
            theme: root.theme
            label: "Version"
            value: root.daemon.engine
                ? (root.daemon.engine.engineVersion || "unknown")
                    + " · protocol " + (root.daemon.engine.protocolVersion || "unknown")
                : "-"
        }
        KeyValueRow {
            theme: root.theme
            label: "Reconnect attempt"
            value: String(root.daemon.engine ? root.daemon.engine.reconnectAttempt : 0)
        }
        KeyValueRow {
            theme: root.theme
            label: "State revision"
            value: String(root.daemon.revision)
        }
        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            visible: root.daemon.engine !== null && root.daemon.engine.lastError !== null
            text: root.daemon.engine ? "Last error: " + root.daemon.engine.lastError : ""
            color: theme.error
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
        }
    }

    Card {
        Layout.fillWidth: true
        theme: root.theme

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "LocalSend runtime"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }
        KeyValueRow {
            theme: root.theme
            label: "Listener"
            value: root.daemon.localsendStatus
                ? root.daemon.localsendStatus.listener.state
                    + " (restart " + root.daemon.localsendStatus.listener.restartAttempt + ")"
                : "engine not connected"
            valueColor: root.daemon.localsendStatus && root.daemon.localsendStatus.listener.state === "listening"
                ? theme.success
                : theme.warning
        }
        KeyValueRow {
            theme: root.theme
            label: "Port"
            value: root.daemon.localsendStatus ? String(root.daemon.localsendStatus.port) : "-"
        }
        KeyValueRow {
            theme: root.theme
            label: "Receive folder"
            value: root.daemon.localsendStatus ? root.daemon.localsendStatus.receiveDir : "-"
            mono: true
        }
        KeyValueRow {
            theme: root.theme
            label: "Multicast"
            value: root.daemon.localsendStatus
                ? (root.daemon.localsendStatus.discovery.multicastError || "available (untested)")
                : "-"
            valueColor: root.daemon.localsendStatus && root.daemon.localsendStatus.discovery.multicastError
                ? theme.warning
                : theme.textPrimary
        }
        KeyValueRow {
            theme: root.theme
            label: "Approval"
            value: root.daemon.localsendStatus
                ? root.daemon.localsendStatus.approvalMode
                    + " · clients " + root.daemon.localsendStatus.approvalClients
                : "-"
        }
        KeyValueRow {
            theme: root.theme
            label: "Devices"
            value: root.daemon.localsendStatus
                ? "discovered " + root.daemon.localsendStatus.discovery.deviceCount
                    + " · unconfirmed " + root.daemon.localsendStatus.discovery.unconfirmedCount
                    + " · paired " + root.daemon.localsendStatus.pairedDeviceCount
                : "-"
        }
        KeyValueRow {
            theme: root.theme
            label: "Activity"
            value: root.daemon.localsendStatus
                ? "transfers " + root.daemon.localsendStatus.transferCount
                    + " · pending offers " + root.daemon.localsendStatus.incoming.pendingCount
                : "-"
        }
        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            visible: root.daemon.localsendStatus !== null
                && root.daemon.localsendStatus.listener.error !== null
            text: root.daemon.localsendStatus ? root.daemon.localsendStatus.listener.error : ""
            color: theme.error
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
        }
    }

    Card {
        Layout.fillWidth: true
        theme: root.theme

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Appearance"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }
        KeyValueRow {
            theme: root.theme
            label: "UI font"
            value: root.theme.fontSource
        }
        KeyValueRow {
            theme: root.theme
            label: "Monospace font"
            value: root.theme.monoFamily
            mono: true
        }
        KeyValueRow {
            theme: root.theme
            label: "Application id"
            value: Quickshell.appId + " (set by Quickshell; not configurable)"
            mono: true
        }
        KeyValueRow {
            theme: root.theme
            label: "Window surface"
            value: "translucent black · blur requested where supported"
        }
    }

    Card {
        Layout.fillWidth: true
        theme: root.theme

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Capabilities of this build"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }
        Repeater {
            model: root.capabilityRows
            delegate: RowLayout {
                required property var modelData
                Layout.fillWidth: true
                Text {
                    textFormat: Text.PlainText
                    Layout.fillWidth: true
                    text: modelData.name
                    color: theme.textPrimary
                    font.family: theme.fontFamily
                    font.pixelSize: theme.fontSizeSmall
                }
                Text {
                    textFormat: Text.PlainText
                    text: modelData.value ? "available" : "not implemented"
                    color: theme.textMuted
                    font.family: theme.fontFamily
                    font.pixelSize: theme.fontSizeSmall
                }
            }
        }
    }

    Text {
        textFormat: Text.PlainText
        Layout.fillWidth: true
        visible: root.daemon.lastError !== ""
        text: root.daemon.lastError
        color: theme.error
        font.family: theme.fontFamily
        wrapMode: Text.WordWrap
        font.pixelSize: theme.fontSizeSmall
    }
}
