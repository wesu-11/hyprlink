import QtQuick
import QtQuick.Layouts
import Quickshell
import "../components"
import "../lib/Format.js" as Format

// Local quick-share: recipient, enable switch, folders and source actions.
ScrollColumn {
    id: root
    property var theme
    property var daemon

    property string message: ""
    property bool messageIsError: false
    property string folderTarget: ""
    property var artifacts: []

    readonly property string homeDirectory: Quickshell.env("HOME") || "/"

    // Explicit dependency reads so candidate bindings update with the daemon.
    readonly property var candidates: {
        const devices = root.daemon.devices;
        const paired = root.daemon.paired;
        const result = [];
        for (let index = 0; index < devices.length; index++) {
            const device = devices[index];
            if (!device.verified) continue;
            for (let other = 0; other < paired.length; other++) {
                if (paired[other].fingerprint === device.fingerprint) {
                    result.push(device);
                    break;
                }
            }
        }
        return result;
    }

    readonly property string defaultFingerprint: daemon.settings
        ? daemon.settings.share.defaultRecipientFingerprint : ""

    function peerAlias(fingerprint) {
        for (let index = 0; index < daemon.paired.length; index++) {
            if (daemon.paired[index].fingerprint === fingerprint) return daemon.paired[index].alias;
        }
        return fingerprint ? Format.shortFingerprint(fingerprint) : "none";
    }

    function showError(error) {
        root.message = String(error);
        root.messageIsError = true;
    }

    function showResult(result) {
        const what = result.artifact ? result.artifact.name : result.files + " file(s)";
        root.message = "Sent " + what + " to " + result.peer.alias + " · transfer " + result.transferId;
        root.messageIsError = false;
        refreshArtifacts();
    }

    function refreshArtifacts() {
        root.daemon.listQuickShareArtifacts().then(function(result) {
            root.artifacts = (result && result.artifacts) ? result.artifacts : [];
        }).catch(root.showError);
    }

    function syncFolders() {
        if (!daemon.settings) return;
        screenshotDir.text = daemon.settings.share.screenshotDirectory;
        downloadsDir.text = daemon.settings.share.downloadsDirectory;
    }

    Component.onCompleted: {
        syncFolders();
        refreshArtifacts();
    }

    Connections {
        target: root.daemon
        function onSettingsChanged() { root.syncFolders(); }
    }

    RowLayout {
        Layout.fillWidth: true
        SectionTitle {
            theme: root.theme
            title: "Quick share"
            subtitle: "Send the clipboard, a screenshot or a recent download to your phone"
        }
        Item { Layout.fillWidth: true }
        Text {
            textFormat: Text.PlainText
            text: root.daemon.settings && root.daemon.settings.share.localShortcutsEnabled ? "Enabled" : "Disabled"
            color: root.theme.textMuted
            font.family: root.theme.fontFamily
            font.pixelSize: root.theme.fontSizeSmall
        }
    }

    // ----- Recipient -----
    Card {
        Layout.fillWidth: true
        theme: root.theme

        RowLayout {
            Layout.fillWidth: true
            Text {
                textFormat: Text.PlainText
                Layout.fillWidth: true
                text: "Default recipient"
                color: theme.textPrimary
                font.family: theme.fontFamily
                font.pixelSize: theme.fontSizeHeading
                font.weight: theme.weightMedium
            }
            Text {
                textFormat: Text.PlainText
                text: root.defaultFingerprint === "" ? "Not selected" : "Selected"
                color: theme.textMuted
                font.family: theme.fontFamily
                font.pixelSize: theme.fontSizeSmall
            }
        }

        Rectangle {
            Layout.fillWidth: true
            implicitHeight: recipientColumn.implicitHeight + 20
            radius: theme.radiusControl
            color: theme.surfaceSunken
            border.width: 1
            border.color: root.defaultFingerprint === ""
                ? theme.withAlpha(theme.warning, 0.5)
                : theme.withAlpha(theme.border, 0.8)

            ColumnLayout {
                id: recipientColumn
                anchors.fill: parent
                anchors.margins: 10
                spacing: 2
                Text {
                    textFormat: Text.PlainText
                    Layout.fillWidth: true
                    text: root.defaultFingerprint === ""
                        ? "No recipient selected: quick-share is unavailable"
                        : root.peerAlias(root.defaultFingerprint)
                    color: root.defaultFingerprint === "" ? theme.warning : theme.textPrimary
                    font.family: theme.fontFamily
                    font.pixelSize: theme.fontSizeBody
                    font.weight: theme.weightMedium
                }
                Text {
                    textFormat: Text.PlainText
                    Layout.fillWidth: true
                    text: root.defaultFingerprint === ""
                        ? "Pick a verified, paired device below."
                        : root.defaultFingerprint
                    color: theme.textSecondary
                    font.family: theme.monoFamily
                    font.pixelSize: theme.fontSizeSmall
                    elide: Text.ElideMiddle
                }
            }
        }

        Repeater {
            model: root.candidates
            delegate: Rectangle {
                required property var modelData
                Layout.fillWidth: true
                implicitHeight: 38
                radius: theme.radiusControl
                color: root.defaultFingerprint === modelData.fingerprint
                    ? theme.accentSoft
                    : candidateMouse.containsMouse
                        ? theme.withAlpha(theme.textPrimary, 0.05)
                        : "transparent"
                border.width: 1
                border.color: root.defaultFingerprint === modelData.fingerprint
                    ? theme.withAlpha(theme.accent, 0.5)
                    : "transparent"

                RowLayout {
                    anchors.fill: parent
                    anchors.leftMargin: 10
                    anchors.rightMargin: 8
                    Text {
                        textFormat: Text.PlainText
                        Layout.fillWidth: true
                        text: modelData.alias + "  ·  " + Format.shortFingerprint(modelData.fingerprint)
                        color: theme.textPrimary
                        font.family: theme.fontFamily
                        font.pixelSize: theme.fontSizeBody
                        elide: Text.ElideRight
                    }
                    Text {
                        textFormat: Text.PlainText
                        visible: root.defaultFingerprint === modelData.fingerprint
                        text: "✓"
                        color: theme.accent
                        font.pixelSize: 15
                        font.weight: Font.Bold
                    }
                }

                MouseArea {
                    id: candidateMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.daemon.setDefaultPeer(modelData.fingerprint).catch(root.showError)
                }
            }
        }

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            visible: root.candidates.length === 0
            text: "No verified, paired LocalSend device is available. Pair a device on the Devices page first."
            wrapMode: Text.WordWrap
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
        }

        ThemedButton {
            theme: root.theme
            label: "Clear recipient"
            enabled: root.defaultFingerprint !== ""
            onClicked: root.daemon.setDefaultPeer("").catch(root.showError)
        }
    }

    // ----- Enable -----
    Card {
        Layout.fillWidth: true
        theme: root.theme

        ThemedToggle {
            Layout.fillWidth: true
            theme: root.theme
            label: "Enable local quick-share (keybinds and dashboard actions send without a second prompt)"
            checked: root.daemon.settings ? root.daemon.settings.share.localShortcutsEnabled : false
            onToggled: function(value) {
                root.daemon.updateSettings({ share: { localShortcutsEnabled: value } }).catch(root.showError);
            }
        }
        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Caution: the clipboard keybind sends whatever is on the clipboard. Password-manager content marked as sensitive is refused before it is read, but not every password manager sets that marker."
            wrapMode: Text.WordWrap
            color: theme.warning
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
        }
    }

    // ----- Source actions -----
    Card {
        Layout.fillWidth: true
        theme: root.theme

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Send now"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }

        RowLayout {
            Layout.fillWidth: true
            spacing: 10

            Repeater {
                model: [
                    { key: "clipboard", title: "Clipboard", hint: "Text, image or copied files" },
                    { key: "screenshot", title: "Screenshot", hint: "Latest image in the configured folder" },
                    { key: "download", title: "Download", hint: "Newest file in Downloads" }
                ]
                delegate: Rectangle {
                    required property var modelData
                    Layout.fillWidth: true
                    Layout.preferredHeight: 74
                    radius: theme.radiusControl
                    color: actionMouse.containsMouse ? theme.surfaceElevated : theme.surfaceSunken
                    border.width: 1
                    border.color: theme.withAlpha(theme.border, 0.8)

                    ColumnLayout {
                        anchors.fill: parent
                        anchors.margins: 12
                        spacing: 1
                        Text {
                            textFormat: Text.PlainText
                            text: modelData.title
                            color: theme.textPrimary
                            font.family: theme.fontFamily
                            font.pixelSize: theme.fontSizeBody
                            font.weight: theme.weightMedium
                        }
                        Text {
                            textFormat: Text.PlainText
                            Layout.fillWidth: true
                            text: modelData.hint
                            color: theme.textSecondary
                            font.family: theme.fontFamily
                            font.pixelSize: theme.fontSizeSmall
                            wrapMode: Text.WordWrap
                        }
                    }

                    MouseArea {
                        id: actionMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: {
                            if (modelData.key === "clipboard") {
                                root.daemon.quickShareClipboard().then(root.showResult).catch(root.showError);
                            } else {
                                root.daemon.quickShareRecent(modelData.key === "screenshot" ? "screenshot" : "recent-download")
                                    .then(root.showResult).catch(root.showError);
                            }
                        }
                    }
                }
            }
        }
    }

    // ----- Folders -----
    Card {
        Layout.fillWidth: true
        theme: root.theme

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Quick-share folders"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }
        RowLayout {
            Layout.fillWidth: true
            LabeledInput {
                id: screenshotDir
                Layout.fillWidth: true
                theme: root.theme
                label: "Screenshot folder (empty = not configured)"
                placeholder: "/home/user/Pictures/Screenshots"
            }
            ThemedButton {
                theme: root.theme
                label: "Choose"
                onClicked: {
                    root.folderTarget = "screenshot";
                    folderPicker.openIn(screenshotDir.text || root.homeDirectory);
                }
            }
        }
        RowLayout {
            Layout.fillWidth: true
            LabeledInput {
                id: downloadsDir
                Layout.fillWidth: true
                theme: root.theme
                label: "Downloads folder (empty = XDG download dir)"
                placeholder: "/home/user/Downloads"
            }
            ThemedButton {
                theme: root.theme
                label: "Choose"
                onClicked: {
                    root.folderTarget = "downloads";
                    folderPicker.openIn(downloadsDir.text || root.homeDirectory);
                }
            }
        }
        RowLayout {
            Layout.fillWidth: true
            ThemedButton {
                theme: root.theme
                label: "Save folders"
                variant: "primary"
                onClicked: {
                    root.daemon.updateSettings({
                        share: {
                            screenshotDirectory: screenshotDir.text,
                            downloadsDirectory: downloadsDir.text
                        }
                    }).then(function() {
                        root.message = "Folders saved";
                        root.messageIsError = false;
                    }).catch(root.showError);
                }
            }
            Item { Layout.fillWidth: true }
        }
    }

    // ----- Artifacts -----
    Card {
        Layout.fillWidth: true
        theme: root.theme

        RowLayout {
            Layout.fillWidth: true
            Text {
                textFormat: Text.PlainText
                Layout.fillWidth: true
                text: "Recent artifacts"
                color: theme.textPrimary
                font.family: theme.fontFamily
                font.pixelSize: theme.fontSizeHeading
                font.weight: theme.weightMedium
            }
            Text {
                textFormat: Text.PlainText
                text: "10 min expiry"
                color: theme.textMuted
                font.family: theme.fontFamily
                font.pixelSize: theme.fontSizeSmall
            }
            ThemedButton { theme: root.theme; label: "Refresh"; onClicked: root.refreshArtifacts() }
        }
        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            visible: root.artifacts.length === 0
            text: "No live artifacts."
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
        }
        Repeater {
            model: root.artifacts
            delegate: RowLayout {
                required property var modelData
                Layout.fillWidth: true
                Text {
                    textFormat: Text.PlainText
                    Layout.fillWidth: true
                    text: modelData.source + " · " + modelData.name + " · " + Format.formatBytes(modelData.size)
                    color: theme.textPrimary
                    font.family: theme.fontFamily
                    font.pixelSize: theme.fontSizeSmall
                    elide: Text.ElideRight
                }
                ThemedButton {
                    theme: root.theme
                    label: "Send"
                    onClicked: root.daemon.quickShareArtifact(modelData.id).then(root.showResult).catch(root.showError)
                }
            }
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
        id: folderPicker
        theme: root.theme
        mode: "folder"
        startDirectory: root.homeDirectory
        onAccepted: function(paths) {
            const path = paths.length > 0 ? paths[0] : "";
            if (root.folderTarget === "screenshot") screenshotDir.text = path;
            else downloadsDir.text = path;
        }
    }
}
