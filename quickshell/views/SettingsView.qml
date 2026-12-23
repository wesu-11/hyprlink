import QtQuick
import QtQuick.Layouts
import Quickshell
import "../components"

// Engine settings, receive folder access and LocalSend identity.
ScrollColumn {
    id: root
    property var theme
    property var daemon

    property string message: ""
    property bool messageIsError: false

    readonly property string homeDirectory: Quickshell.env("HOME") || "/"

    function setMessage(text, isError) {
        root.message = text;
        root.messageIsError = isError;
    }

    function showError(error) {
        setMessage(String(error), true);
    }

    function syncFromSettings() {
        if (!root.daemon.settings) return;
        receiveDir.text = root.daemon.settings.localsend.receiveDir;
        offerTimeout.text = String(root.daemon.settings.localsend.offerTimeoutSecs);
    }

    function saveEngineSettings() {
        const seconds = parseInt(offerTimeout.text, 10);
        if (isNaN(seconds) || seconds < 1 || seconds > 3600) {
            setMessage("Offer timeout must be 1..3600 seconds", true);
            return;
        }
        root.daemon.updateSettings({
            localsend: { receiveDir: receiveDir.text, offerTimeoutSecs: seconds }
        }).then(function() {
            setMessage("Engine settings saved", false);
        }).catch(root.showError);
    }

    Component.onCompleted: syncFromSettings()

    Connections {
        target: root.daemon
        function onSettingsChanged() { root.syncFromSettings(); }
    }

    RowLayout {
        Layout.fillWidth: true
        SectionTitle {
            theme: root.theme
            title: "Settings"
            subtitle: "Receive location, transfer policy and engine identity"
        }
        Item { Layout.fillWidth: true }
        Text {
            textFormat: Text.PlainText
            text: root.daemon.engine ? "Engine " + root.daemon.engine.state : "Engine unavailable"
            color: root.theme.textMuted
            font.family: root.theme.fontFamily
            font.pixelSize: root.theme.fontSizeSmall
        }
    }

    // ----- Receiving -----
    Card {
        Layout.fillWidth: true
        theme: root.theme

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Receiving"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }

        RowLayout {
            Layout.fillWidth: true
            LabeledInput {
                id: receiveDir
                Layout.fillWidth: true
                theme: root.theme
                label: "Receive folder"
                placeholder: "/home/user/Downloads/HyprLink"
            }
            ThemedButton {
                theme: root.theme
                label: "Browse"
                onClicked: receivePicker.openIn(receiveDir.text || root.homeDirectory)
            }
        }

        RowLayout {
            Layout.fillWidth: true
            spacing: 8
            ThemedButton {
                theme: root.theme
                label: "Open folder"
                onClicked: root.daemon.openReceiveFolder().then(function(result) {
                    setMessage("Opened " + result.path, false);
                }).catch(root.showError)
            }
            ThemedButton {
                theme: root.theme
                label: "Reset to default"
                onClicked: root.daemon.updateSettings({ localsend: { receiveDir: "" } }).then(function() {
                    setMessage("Receive folder reset to the engine default", false);
                }).catch(root.showError)
            }
            Item { Layout.fillWidth: true }
            ThemedButton {
                theme: root.theme
                label: "Save"
                variant: "primary"
                onClicked: root.saveEngineSettings()
            }
        }

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Incoming files are written under this folder in collision-safe names; nothing is overwritten."
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
        }
    }

    // ----- Transfer policy -----
    Card {
        Layout.fillWidth: true
        theme: root.theme

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Transfer policy"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }

        ThemedToggle {
            Layout.fillWidth: true
            theme: root.theme
            label: "Auto-accept transfers from explicitly paired, TLS-verified devices"
            checked: root.daemon.settings ? root.daemon.settings.localsend.autoAcceptPaired : false
            onToggled: function(value) {
                root.daemon.updateSettings({ localsend: { autoAcceptPaired: value } }).catch(root.showError);
            }
        }

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Only a fingerprint proved by the LocalSend TLS certificate counts as paired. Discovery alone never pairs a device, and unverified senders always need approval."
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
        }

        RowLayout {
            Layout.fillWidth: true
            LabeledInput {
                id: offerTimeout
                Layout.preferredWidth: 180
                theme: root.theme
                label: "Offer timeout (seconds)"
            }
            ThemedButton {
                theme: root.theme
                label: "Save"
                variant: "primary"
                onClicked: root.saveEngineSettings()
            }
            Item { Layout.fillWidth: true }
        }

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "A pending offer blocks all other senders (the core has one upload session), so resolve offers promptly."
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
        }
    }

    // ----- Identity -----
    Card {
        Layout.fillWidth: true
        theme: root.theme

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "LocalSend identity"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }

        KeyValueRow {
            theme: root.theme
            label: "Alias"
            value: root.daemon.localsendStatus ? root.daemon.localsendStatus.alias : "engine not connected"
        }
        KeyValueRow {
            theme: root.theme
            label: "Port"
            value: root.daemon.localsendStatus ? String(root.daemon.localsendStatus.port) : "unknown"
        }
        KeyValueRow {
            theme: root.theme
            label: "Fingerprint"
            value: root.daemon.localsendStatus ? root.daemon.localsendStatus.fingerprint : ""
            mono: true
        }
        KeyValueRow {
            theme: root.theme
            label: "Approval clients"
            value: root.daemon.localsendStatus ? String(root.daemon.localsendStatus.approvalClients) : "0"
        }

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "This certificate identity persists across restarts and is separate from HyprLink phone pairing. Regenerating it would invalidate peer trust, so normal restarts never do."
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
        }
    }

    // ----- Session -----
    Card {
        Layout.fillWidth: true
        theme: root.theme

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Desktop session"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }
        KeyValueRow {
            theme: root.theme
            label: "Daemon socket"
            value: root.daemon.socketPath
            mono: true
        }
        KeyValueRow {
            theme: root.theme
            label: "Wayland"
            value: root.daemon.daemonStatus && root.daemon.daemonStatus.session.wayland ? "detected" : "not detected"
        }
        KeyValueRow {
            theme: root.theme
            label: "Hyprland"
            value: root.daemon.daemonStatus && root.daemon.daemonStatus.session.hyprland ? "detected" : "not detected"
        }
    }

    Text {
        textFormat: Text.PlainText
        Layout.fillWidth: true
        visible: root.message !== ""
        text: root.message
        color: root.messageIsError ? theme.error : theme.success
        font.family: theme.fontFamily
        wrapMode: Text.WordWrap
        font.pixelSize: theme.fontSizeSmall
    }

    FilePicker {
        id: receivePicker
        theme: root.theme
        mode: "folder"
        startDirectory: root.homeDirectory
        onAccepted: function(paths) {
            if (paths.length > 0) receiveDir.text = paths[0];
        }
    }
}
