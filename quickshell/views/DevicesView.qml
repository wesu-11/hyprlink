import QtQuick
import QtQuick.Layouts
import QtQuick.Controls
import Quickshell
import "../components"
import "../lib/Format.js" as Format

// Discovered LocalSend devices, saved pairings and first-contact trust.
//
// Trust is never implied by discovery, reachability, an alias or an address:
// a device is Trusted only when its exact TLS fingerprint is in the persistent
// pairing record. Sending requires Trusted.
ScrollColumn {
    id: root
    property var theme
    property var daemon

    property string message: ""
    property bool messageIsError: false
    property string targetFingerprint: ""
    property var inspectDevice: null

    readonly property string homeDirectory: Quickshell.env("HOME") || "/"

    /** Paired devices that are not in the current discovery list. */
    readonly property var savedOnly: {
        const devices = root.daemon.devices;
        const paired = root.daemon.paired;
        const result = [];
        for (let index = 0; index < paired.length; index++) {
            let discovered = false;
            for (let other = 0; other < devices.length; other++) {
                if (sameFingerprint(devices[other].fingerprint, paired[index].fingerprint)) {
                    discovered = true;
                    break;
                }
            }
            if (!discovered) result.push(paired[index]);
        }
        return result;
    }

    function sameFingerprint(left, right) {
        return String(left || "").toUpperCase() === String(right || "").toUpperCase();
    }

    function isPaired(fingerprint) {
        for (let index = 0; index < daemon.paired.length; index++) {
            if (sameFingerprint(daemon.paired[index].fingerprint, fingerprint)) return true;
        }
        return false;
    }

    /** Transport identity is current AND the exact fingerprint is persisted. */
    function isTrusted(device) {
        return device.verified === true && isPaired(device.fingerprint);
    }

    /** A different identity answers at the address of a saved pairing. */
    function addressMatchesPaired(device) {
        for (let index = 0; index < daemon.paired.length; index++) {
            const pairing = daemon.paired[index];
            if (sameFingerprint(pairing.fingerprint, device.fingerprint)) continue;
            for (let channel = 0; channel < pairing.channels.length; channel++) {
                for (let other = 0; other < device.channels.length; other++) {
                    if (pairing.channels[channel].host === device.channels[other].host
                        && pairing.channels[channel].port === device.channels[other].port) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    function deviceState(device) {
        if (isTrusted(device)) return "Trusted";
        if (!isPaired(device.fingerprint) && addressMatchesPaired(device)) return "Identity changed";
        return "Verification required";
    }

    function stateExplanation(device) {
        const state = deviceState(device);
        if (state === "Trusted") return "Fingerprint persisted · transfers allowed";
        if (state === "Identity changed") return "A different certificate answers at a previously paired address";
        if (isPaired(device.fingerprint)) return "Saved pairing, but the identity is not verified right now";
        return "Not trusted yet · review the fingerprint and confirm it";
    }

    function deviceAddress(device) {
        if (!device || device.channels.length === 0) return "no HTTPS channel";
        return device.channels[0].host + ":" + device.channels[0].port;
    }

    property double lastPermissionToggleMs: 0

function setMessage(text, isError) {
        root.message = text;
        root.messageIsError = isError;
    }

    function showError(error) {
        setMessage(String(error), true);
    }

    function sendPaths(paths) {
        root.daemon.sendSelectedFiles(root.targetFingerprint, paths).then(function(result) {
            setMessage("Transfer started: " + result.transferId, false);
        }).catch(root.showError);
    }

    function review(device) {
        root.inspectDevice = device;
        trustDialog.open();
    }

    function confirmTrust() {
        const device = root.inspectDevice;
        if (device === null) return;
        root.daemon.pairDevice(device.fingerprint).then(function() {
            setMessage("Trusted " + device.alias + " (" + Format.shortFingerprint(device.fingerprint) + ")", false);
            trustDialog.close();
        }).catch(root.showError);
    }

    RowLayout {
        Layout.fillWidth: true
        SectionTitle {
            theme: root.theme
            title: "Devices"
            subtitle: "LocalSend peers on this network and your saved pairings"
        }
        Item { Layout.fillWidth: true }
        ThemedButton {
            theme: root.theme
            label: "Refresh"
            onClicked: root.daemon.refreshDiscovery().catch(root.showError)
        }
    }

    // ----- Manual address (outgoing fallback) -----
    Card {
        Layout.fillWidth: true
        theme: root.theme

        Text {
            Layout.fillWidth: true
            text: "Manual address"
            textFormat: Text.PlainText
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }
        RowLayout {
            Layout.fillWidth: true
            LabeledInput {
                id: manualHost
                Layout.fillWidth: true
                theme: root.theme
                label: "LAN IP address"
                placeholder: "192.168.1.20"
            }
            LabeledInput {
                id: manualPort
                Layout.preferredWidth: 110
                theme: root.theme
                label: "Port"
                text: "53317"
            }
            ThemedButton {
                theme: root.theme
                label: "Probe"
                onClicked: {
                    const port = parseInt(manualPort.text, 10);
                    if (!manualHost.text || isNaN(port)) {
                        setMessage("Enter an IP address and a port", true);
                        return;
                    }
                    root.daemon.discover(manualHost.text, port).then(function(device) {
                        setMessage("Reached " + device.alias + " · review its fingerprint before trusting it", false);
                    }).catch(root.showError);
                }
            }
        }
        Text {
            Layout.fillWidth: true
            text: "Private, link-local or loopback addresses only. A probe only proves reachability; it never trusts the device. Manual targets follow the same rules as discovered ones."
            textFormat: Text.PlainText
            wrapMode: Text.WordWrap
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
        }
    }

    // ----- Discovered devices -----
    Repeater {
        model: root.daemon.devices
        delegate: Card {
            required property var modelData
            Layout.fillWidth: true
            theme: root.theme

            RowLayout {
                Layout.fillWidth: true
                spacing: 14

                Rectangle {
                    width: 44
                    height: 44
                    radius: 12
                    color: theme.surfaceSecondary
                    border.width: 1
                    border.color: theme.border
                    Text {
                        anchors.centerIn: parent
                        text: (modelData.alias || "?").slice(0, 1).toUpperCase()
                        textFormat: Text.PlainText
                        color: theme.textPrimary
                        font.family: theme.fontFamily
                        font.pixelSize: 18
                        font.weight: theme.weightSemibold
                    }
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 2
                    Text {
                        text: modelData.alias
                        textFormat: Text.PlainText
                        color: theme.textPrimary
                        font.family: theme.fontFamily
                        font.pixelSize: theme.fontSizeBody + 2
                        font.weight: theme.weightSemibold
                    }
                    Text {
                        Layout.fillWidth: true
                        text: (modelData.deviceType || "device")
                            + " · " + root.deviceAddress(modelData)
                            + " · " + Format.shortFingerprint(modelData.fingerprint)
                        textFormat: Text.PlainText
                        color: theme.textSecondary
                        font.family: theme.fontFamily
                        font.pixelSize: theme.fontSizeSmall
                        elide: Text.ElideRight
                    }
                }

                ColumnLayout {
                    spacing: 1
                    Text {
                        Layout.alignment: Qt.AlignRight
                        text: root.deviceState(modelData)
                        textFormat: Text.PlainText
                        color: root.isTrusted(modelData) ? theme.textPrimary : theme.textSecondary
                        font.family: theme.fontFamily
                        font.pixelSize: theme.fontSizeSmall
                        font.weight: theme.weightMedium
                    }
                    Text {
                        Layout.alignment: Qt.AlignRight
                        text: root.stateExplanation(modelData)
                        textFormat: Text.PlainText
                        color: theme.textMuted
                        font.family: theme.fontFamily
                        font.pixelSize: theme.fontSizeTiny
                    }
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 8
                ThemedButton {
                    theme: root.theme
                    label: "Send files"
                    enabled: root.isTrusted(modelData)
                    onClicked: {
                        root.targetFingerprint = modelData.fingerprint;
                        filesPicker.openIn(root.homeDirectory);
                    }
                }
                ThemedButton {
                    theme: root.theme
                    label: "Send folder"
                    enabled: root.isTrusted(modelData)
                    onClicked: {
                        root.targetFingerprint = modelData.fingerprint;
                        folderPicker.openIn(root.homeDirectory);
                    }
                }
                ThemedButton {
                    theme: root.theme
                    label: root.isPaired(modelData.fingerprint) ? "Identity…" : "Review identity…"
                    variant: root.isPaired(modelData.fingerprint) ? "secondary" : "primary"
                    onClicked: root.review(modelData)
                }
                ThemedButton {
                    theme: root.theme
                    label: "Forget"
                    visible: root.isPaired(modelData.fingerprint)
                    onClicked: root.daemon.forgetDevice(modelData.fingerprint).catch(root.showError)
                }
                Item { Layout.fillWidth: true }
            }
        }
    }

    Card {
        Layout.fillWidth: true
        visible: root.daemon.devices.length === 0
        theme: root.theme
        EmptyState {
            theme: root.theme
            title: "No LocalSend devices discovered"
            hint: "Open LocalSend on your phone and keep both devices on the same network, or probe a manual address above."
        }
    }

    // ----- Saved pairings not currently discovered -----
    Card {
        Layout.fillWidth: true
        visible: root.savedOnly.length > 0
        theme: root.theme

        Text {
            Layout.fillWidth: true
            text: "Saved pairings"
            textFormat: Text.PlainText
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }
        Text {
            Layout.fillWidth: true
            text: "Trusted devices that are offline. Trust is kept until you forget the device."
            textFormat: Text.PlainText
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
        }
        Repeater {
            model: root.savedOnly
            delegate: RowLayout {
                required property var modelData
                Layout.fillWidth: true
                Text {
                    Layout.fillWidth: true
                    text: modelData.alias + " · " + Format.shortFingerprint(modelData.fingerprint)
                    textFormat: Text.PlainText
                    color: theme.textSecondary
                    font.family: theme.fontFamily
                    font.pixelSize: theme.fontSizeSmall
                    elide: Text.ElideRight
                }
                Text {
                    text: "Offline"
                    textFormat: Text.PlainText
                    color: theme.textMuted
                    font.family: theme.fontFamily
                    font.pixelSize: theme.fontSizeTiny
                }
                ThemedButton {
                    theme: root.theme
                    label: "Forget"
                    onClicked: root.daemon.forgetDevice(modelData.fingerprint).catch(root.showError)
                }
            }
        }
    }

    // ----- Unconfirmed announcements -----
    Card {
        Layout.fillWidth: true
        visible: root.daemon.unconfirmed.length > 0
        theme: root.theme
        Text {
            Layout.fillWidth: true
            text: "Unconfirmed announcements (diagnostics only)"
            textFormat: Text.PlainText
            color: theme.textSecondary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            font.weight: theme.weightMedium
        }
        Repeater {
            model: root.daemon.unconfirmed
            delegate: Text {
                required property var modelData
                Layout.fillWidth: true
                text: modelData.alias + " · " + Format.shortFingerprint(modelData.fingerprint)
                textFormat: Text.PlainText
                color: theme.textMuted
                font.family: theme.fontFamily
                font.pixelSize: theme.fontSizeSmall
            }
        }
    }

    Text {
        Layout.fillWidth: true
        visible: root.message !== ""
        text: root.message
        textFormat: Text.PlainText
        color: root.messageIsError ? theme.textPrimary : theme.textSecondary
        font.family: theme.fontFamily
        wrapMode: Text.WordWrap
        font.pixelSize: theme.fontSizeSmall
    }

    // ----- First-contact trust dialog -----
    Popup {
        id: trustDialog
        property var theme: root.theme
        modal: false
        focus: true
        closePolicy: Popup.CloseOnEscape
        padding: 0
        width: Math.min(parent ? parent.width - 64 : 620, 620)
        implicitHeight: trustColumn.implicitHeight + 36
        anchors.centerIn: Overlay.overlay

        background: Rectangle {
            color: root.theme.surfaceElevated
            radius: root.theme.radiusCard
            border.width: 1
            border.color: root.theme.borderStrong
        }

        contentItem: ColumnLayout {
            id: trustColumn
            spacing: root.theme.spaceMd

            Text {
                Layout.fillWidth: true
                text: root.inspectDevice !== null && root.addressMatchesPaired(root.inspectDevice) && !root.isPaired(root.inspectDevice.fingerprint)
                    ? "Identity changed"
                    : "Trust this device?"
                textFormat: Text.PlainText
                color: root.theme.textPrimary
                font.family: root.theme.fontFamily
                font.pixelSize: root.theme.fontSizeTitle
                font.weight: root.theme.weightSemibold
            }

            Text {
                Layout.fillWidth: true
                text: root.inspectDevice === null
                    ? ""
                    : root.inspectDevice.alias + " · " + root.deviceAddress(root.inspectDevice)
                        + (root.inspectDevice.verified ? " · reached over HTTPS" : " · not reached yet")
                textFormat: Text.PlainText
                color: root.theme.textSecondary
                font.family: root.theme.fontFamily
                font.pixelSize: root.theme.fontSizeBody
                wrapMode: Text.WordWrap
            }

            Text {
                Layout.fillWidth: true
                text: root.inspectDevice === null ? "" : root.inspectDevice.fingerprint
                textFormat: Text.PlainText
                color: root.theme.textPrimary
                font.family: root.theme.monoFamily
                font.pixelSize: root.theme.fontSizeBody
                wrapMode: Text.WrapAnywhere
            }

            Text {
                Layout.fillWidth: true
                text: "This is the device's TLS certificate identity (SHA-256). Compare it with the fingerprint shown by LocalSend on the phone. Trust it only if they match exactly. A different certificate will be rejected later."
                textFormat: Text.PlainText
                color: root.theme.textMuted
                font.family: root.theme.fontFamily
                font.pixelSize: root.theme.fontSizeSmall
                wrapMode: Text.WordWrap
            }

            Text {
                Layout.fillWidth: true
                visible: root.inspectDevice !== null
                    && !root.isPaired(root.inspectDevice.fingerprint)
                    && root.addressMatchesPaired(root.inspectDevice)
                text: "A different identity now answers at the address of a device you trusted before. That can be a reinstall, or an impersonation. Compare the fingerprint carefully."
                textFormat: Text.PlainText
                color: root.theme.textSecondary
                font.family: root.theme.fontFamily
                font.pixelSize: root.theme.fontSizeSmall
                wrapMode: Text.WordWrap
            }

            RowLayout {
                Layout.fillWidth: true
                Item { Layout.fillWidth: true }
                ThemedButton {
                    theme: root.theme
                    label: "Cancel"
                    onClicked: trustDialog.close()
                }
                ThemedButton {
                    theme: root.theme
                    label: "Trust device"
                    variant: "primary"
                    visible: root.inspectDevice !== null
                        && root.inspectDevice.verified
                        && !root.isPaired(root.inspectDevice.fingerprint)
                    onClicked: root.confirmTrust()
                }
            }
        }
    }

    FilePicker {
        id: filesPicker
        theme: root.theme
        mode: "files"
        multiple: true
        startDirectory: root.homeDirectory
        onAccepted: function(paths) { root.sendPaths(paths); }
    }

    FilePicker {
        id: folderPicker
        theme: root.theme
        mode: "folder"
        startDirectory: root.homeDirectory
        onAccepted: function(paths) { root.sendPaths(paths); }
    }
}
