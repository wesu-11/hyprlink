import QtQuick
import QtQuick.Layouts
import "../components"

// Phone pairing, paired-device management and the desktop-state summary.
//
// The daemon owns every security decision; this view only starts challenges,
// shows what the daemon reports and sends explicit approve/reject/revoke
// commands over the local Unix socket.
ScrollColumn {
    id: root
    property var theme
    property var daemon

    property string message: ""
    property bool messageIsError: false
    property string confirmRevokeId: ""
    property int nowMs: Date.now()

    readonly property var pairing: root.daemon.pairing
    readonly property var desktop: root.daemon.hyprland
    readonly property bool enabled: root.pairing ? root.pairing.enabled : false
    readonly property var challenge: root.pairing ? root.pairing.challenge : null
    readonly property var claims: root.pairing ? root.pairing.claims : []
    readonly property var phones: root.pairing ? root.pairing.devices : []

    function setMessage(text, isError) {
        root.message = text;
        root.messageIsError = isError;
    }

    function showError(error) {
        setMessage(String(error), true);
    }

    function secondsLeft() {
        if (!root.challenge) return 0;
        return Math.max(0, Math.ceil((root.challenge.expiresAtEpochMs - root.nowMs) / 1000));
    }

    function hasPermission(device, permission) {
        return device.permissions.indexOf(permission) !== -1;
    }

    property double lastPermissionToggleMs: 0

    function setPermission(device, permission, granted) {
        const now = Date.now();
        if (now - lastPermissionToggleMs < 300) {
            setMessage("Wait — please wait before toggling permissions again", true);
            return;
        }
        lastPermissionToggleMs = now;
        const next = device.permissions.filter(function(entry) { return entry !== permission; });
        if (granted) next.push(permission);
        root.daemon.setPhonePermissions(device.deviceId, next).then(function() {
            setMessage("Permissions updated for " + device.name, false);
        }).catch(root.showError);
    }

    function formatTime(epochMs) {
        if (!epochMs) return "never";
        return new Date(epochMs).toLocaleString();
    }

    Timer {
        interval: 1000
        repeat: true
        running: root.challenge !== null
        onTriggered: root.nowMs = Date.now()
    }

    RowLayout {
        Layout.fillWidth: true
        SectionTitle {
            theme: root.theme
            title: "Pairing"
            subtitle: "Phone access to this desktop, paired credentials and live desktop state"
        }
        Item { Layout.fillWidth: true }
        Text {
            textFormat: Text.PlainText
            text: root.enabled ? "Phone API enabled" : "Phone API disabled"
            color: root.theme.textMuted
            font.family: root.theme.fontFamily
            font.pixelSize: root.theme.fontSizeSmall
        }
    }

    // ----- Phone API -----
    Card {
        Layout.fillWidth: true
        theme: root.theme

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Phone HTTPS API"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }

        ThemedToggle {
            Layout.fillWidth: true
            theme: root.theme
            label: "Enable the phone API on this machine's LAN interfaces"
            checked: root.enabled
            onToggled: function(value) {
                root.daemon.phoneSetEnabled(value).then(function() {
                    setMessage(value ? "Phone API enabled" : "Phone API disabled", false);
                }).catch(root.showError);
            }
        }

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Enabling starts an HTTPS listener (default port 4443) and creates a HyprLink development CA on first use. This is separate from the LocalSend certificate. Disabling stops the listener and drops live phone sessions; paired credentials stay stored."
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
        }

        Rectangle {
            Layout.fillWidth: true
            implicitHeight: 1
            color: theme.withAlpha(theme.border, 0.6)
        }

        KeyValueRow {
            theme: root.theme
            label: "Port"
            value: root.pairing ? String(root.pairing.port) : "unknown"
        }
        KeyValueRow {
            theme: root.theme
            label: "Certificate expires"
            value: root.daemon.tlsInfo ? root.formatTime(root.daemon.tlsInfo.notAfterEpochMs) : "not generated yet"
        }
        KeyValueRow {
            theme: root.theme
            label: "Server address names"
            value: root.daemon.tlsInfo ? String(root.daemon.tlsInfo.subjectAltNames.length) + " in the certificate" : "none"
        }

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            visible: root.pairing && root.pairing.addresses.length > 0
            text: root.pairing
                ? root.pairing.addresses.join("\n")
                : ""
            color: theme.textSecondary
            font.family: theme.monoFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WrapAnywhere
        }

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "CA fingerprint (SHA-256)"
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
        }

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: root.pairing && root.pairing.caFingerprintSha256
                ? root.pairing.caFingerprintSha256
                : "not generated yet"
            color: theme.textSecondary
            font.family: theme.monoFamily
            font.pixelSize: theme.fontSizeTiny
            wrapMode: Text.WrapAnywhere
        }

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            visible: root.pairing && root.pairing.caCertificatePath
            text: root.pairing && root.pairing.caCertificatePath
                ? "CA certificate: " + root.pairing.caCertificatePath
                : ""
            color: theme.textMuted
            font.family: theme.monoFamily
            font.pixelSize: theme.fontSizeTiny
            wrapMode: Text.WrapAnywhere
        }

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "The phone must trust this CA once (Android: Settings → Security → Install a certificate → CA certificate). Compare the fingerprint on both screens before pairing. Nothing is installed on the phone from here."
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
        }

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            visible: root.pairing && root.pairing.lastError
            text: root.pairing && root.pairing.lastError ? String(root.pairing.lastError) : ""
            color: theme.textSecondary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
        }
    }

    // ----- Pair a phone -----
    Card {
        Layout.fillWidth: true
        theme: root.theme
        visible: root.enabled

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Pair a phone"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            visible: root.challenge === null
            text: "Start a two-minute, single-use challenge. Scan the QR code with the phone camera; the phone asks to pair, and nothing is approved until you confirm it here."
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
        }

        ThemedButton {
            theme: root.theme
            label: "Start pairing"
            variant: "primary"
            visible: root.challenge === null
            onClicked: root.daemon.startPairing().then(function() {
                setMessage("Pairing challenge created", false);
            }).catch(root.showError)
        }

        Rectangle {
            Layout.alignment: Qt.AlignHCenter
            visible: root.challenge !== null
            implicitWidth: qrCanvas.width + 24
            implicitHeight: qrCanvas.height + 24
            radius: theme.radiusCard
            color: "#FFFFFF"

            Canvas {
                id: qrCanvas
                anchors.centerIn: parent
                width: 264
                height: 264
                visible: root.challenge !== null
                property var rows: root.challenge ? root.challenge.qr.rows : []
                onRowsChanged: requestPaint()
                onPaint: {
                    const ctx = getContext("2d");
                    ctx.clearRect(0, 0, width, height);
                    ctx.fillStyle = "#FFFFFF";
                    ctx.fillRect(0, 0, width, height);
                    const rows = qrCanvas.rows;
                    const count = rows.length;
                    if (count === 0) return;
                    const module = width / (count + 8);
                    ctx.fillStyle = "#000000";
                    for (let y = 0; y < count; y++) {
                        const row = rows[y];
                        for (let x = 0; x < count; x++) {
                            if (row.charAt(x) === "1") {
                                ctx.fillRect((x + 4) * module, (y + 4) * module, module + 0.4, module + 0.4);
                            }
                        }
                    }
                }
            }
        }

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            visible: root.challenge !== null
            horizontalAlignment: Text.AlignHCenter
            text: "Expires in " + root.secondsLeft() + "s"
            color: root.secondsLeft() <= 20 ? theme.textPrimary : theme.textMuted
            font.family: theme.monoFamily
            font.pixelSize: theme.fontSizeSmall
        }

        ThemedButton {
            theme: root.theme
            label: "Cancel challenge"
            visible: root.challenge !== null
            onClicked: root.daemon.cancelPairing().then(function() {
                setMessage("Pairing cancelled", false);
            }).catch(root.showError)
        }
    }

    // ----- Pending requests -----
    Card {
        Layout.fillWidth: true
        theme: root.theme
        visible: root.enabled

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Pending requests"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }

        EmptyState {
            theme: root.theme
            visible: root.claims.length === 0
            title: "No phone is waiting for approval"
            hint: "A request appears here after a phone scans a pairing challenge."
        }

        Repeater {
            model: root.claims

            delegate: Rectangle {
                required property var modelData
                Layout.fillWidth: true
                implicitHeight: claimColumn.implicitHeight + 24
                radius: theme.radiusControl
                color: theme.surfaceElevated
                border.width: 1
                border.color: theme.withAlpha(theme.border, 0.9)

                ColumnLayout {
                    id: claimColumn
                    anchors.fill: parent
                    anchors.margins: 12
                    spacing: 8

                    Text {
                        textFormat: Text.PlainText
                        Layout.fillWidth: true
                        text: modelData.deviceName + (modelData.deviceModel ? " · " + modelData.deviceModel : "")
                        color: theme.textPrimary
                        font.family: theme.fontFamily
                        font.pixelSize: theme.fontSizeBody
                        font.weight: theme.weightMedium
                    }

                    Text {
                        textFormat: Text.PlainText
                        Layout.fillWidth: true
                        text: "Request " + modelData.claimId + " · expires " + root.formatTime(modelData.expiresAtEpochMs)
                        color: theme.textMuted
                        font.family: theme.monoFamily
                        font.pixelSize: theme.fontSizeTiny
                        elide: Text.ElideMiddle
                    }

                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 8
                        ThemedButton {
                            theme: root.theme
                            label: "Approve"
                            variant: "primary"
                            onClicked: root.daemon.approveClaim(modelData.claimId).then(function(device) {
                                setMessage("Paired " + device.name, false);
                            }).catch(root.showError)
                        }
                        ThemedButton {
                            theme: root.theme
                            label: "Reject"
                            onClicked: root.daemon.rejectClaim(modelData.claimId).then(function() {
                                setMessage("Pairing request rejected", false);
                            }).catch(root.showError)
                        }
                        Item { Layout.fillWidth: true }
                    }
                }
            }
        }
    }

    // ----- Paired phones -----
    Card {
        Layout.fillWidth: true
        theme: root.theme

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Paired phones"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }

        EmptyState {
            theme: root.theme
            visible: root.phones.length === 0
            title: "No paired phones"
            hint: "HyprLink phone credentials are separate from LocalSend device trust."
        }

        Repeater {
            model: root.phones

            delegate: Rectangle {
                required property var modelData
                Layout.fillWidth: true
                implicitHeight: phoneColumn.implicitHeight + 24
                radius: theme.radiusControl
                color: theme.surfaceElevated
                border.width: 1
                border.color: theme.withAlpha(theme.border, 0.9)

                ColumnLayout {
                    id: phoneColumn
                    anchors.fill: parent
                    anchors.margins: 12
                    spacing: 8

                    RowLayout {
                        Layout.fillWidth: true
                        Text {
                            textFormat: Text.PlainText
                            Layout.fillWidth: true
                            text: modelData.name
                            color: theme.textPrimary
                            font.family: theme.fontFamily
                            font.pixelSize: theme.fontSizeBody
                            font.weight: theme.weightMedium
                            elide: Text.ElideRight
                        }
                        Text {
                            textFormat: Text.PlainText
                            text: "paired " + root.formatTime(modelData.createdAtEpochMs)
                            color: theme.textMuted
                            font.family: theme.fontFamily
                            font.pixelSize: theme.fontSizeTiny
                        }
                    }

                    Text {
                        textFormat: Text.PlainText
                        Layout.fillWidth: true
                        text: modelData.deviceId + " · last seen " + root.formatTime(modelData.lastSeenEpochMs)
                        color: theme.textMuted
                        font.family: theme.monoFamily
                        font.pixelSize: theme.fontSizeTiny
                        elide: Text.ElideMiddle
                    }

                    ThemedToggle {
                        Layout.fillWidth: true
                        theme: root.theme
                        label: "View desktop state"
                        checked: root.hasPermission(modelData, "state.read")
                        onToggled: function(value) { root.setPermission(modelData, "state.read", value); }
                    }
                    ThemedToggle {
                        Layout.fillWidth: true
                        theme: root.theme
                        label: "Control workspaces and windows"
                        checked: root.hasPermission(modelData, "desktop.actions")
                        onToggled: function(value) { root.setPermission(modelData, "desktop.actions", value); }
                    }
		    
 		                        ThemedToggle {
                        Layout.fillWidth: true
                        theme: root.theme
                        label: "Remote input"
                        checked: root.hasPermission(modelData, "input")
                        onToggled: function(value) {
                            root.setPermission(modelData, "input", value);
                        }
                    }

                    ThemedToggle {
                        Layout.fillWidth: true
                        theme: root.theme
                        label: "Power actions"
                        checked: root.hasPermission(modelData, "power")
                        onToggled: function(value) {
                            root.setPermission(modelData, "power", value);
                        }
                    }

                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 8
                        ThemedButton {
                            theme: root.theme
                            label: root.confirmRevokeId === modelData.deviceId ? "Confirm revoke" : "Revoke"
                            variant: "danger"
                            onClicked: {
                                if (root.confirmRevokeId === modelData.deviceId) {
                                    root.confirmRevokeId = "";
                                    root.daemon.revokePhone(modelData.deviceId).then(function() {
                                        setMessage("Revoked " + modelData.name, false);
                                    }).catch(root.showError);
                                } else {
                                    root.confirmRevokeId = modelData.deviceId;
                                }
                            }
                        }
                        ThemedButton {
                            theme: root.theme
                            label: "Cancel"
                            variant: "ghost"
                            visible: root.confirmRevokeId === modelData.deviceId
                            onClicked: root.confirmRevokeId = ""
                        }
                        Item { Layout.fillWidth: true }
                    }

                    Text {
                        textFormat: Text.PlainText
                        Layout.fillWidth: true
                        visible: root.confirmRevokeId === modelData.deviceId
                        text: "Revocation deletes the credential and closes this phone's live connection immediately."
                        color: theme.textMuted
                        font.family: theme.fontFamily
                        font.pixelSize: theme.fontSizeTiny
                        wrapMode: Text.WordWrap
                    }
                }
            }
        }
    }

    // ----- Desktop state -----
    Card {
        Layout.fillWidth: true
        theme: root.theme

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Desktop state"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }

        KeyValueRow {
            theme: root.theme
            label: "Hyprland IPC"
            value: root.desktop ? root.desktop.health.state : "unavailable"
        }
        KeyValueRow {
            theme: root.theme
            label: "Compositor"
            value: root.desktop && root.desktop.health.compositorVersion
                ? "v" + root.desktop.health.compositorVersion
                : "unknown"
        }
        KeyValueRow {
            theme: root.theme
            label: "Active workspace"
            value: root.desktop && root.desktop.activeWorkspaceName
                ? root.desktop.activeWorkspaceName
                : "none"
        }
        KeyValueRow {
            theme: root.theme
            label: "Workspaces / windows / monitors"
            value: root.desktop
                ? root.desktop.workspaces.length + " / " + root.desktop.windows.length + " / " + root.desktop.monitors.length
                : "0 / 0 / 0"
        }
        KeyValueRow {
            theme: root.theme
            label: "State revision"
            value: root.desktop ? String(root.desktop.revision) : "0"
        }

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            visible: root.desktop && root.desktop.health.lastError
            text: root.desktop && root.desktop.health.lastError ? String(root.desktop.health.lastError) : ""
            color: theme.textSecondary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
        }

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Desktop actions are typed and allowlisted; enable them in the configuration after smoke-testing the dispatch templates."
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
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
}
