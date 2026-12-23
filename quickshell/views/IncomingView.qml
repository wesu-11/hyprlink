import QtQuick
import QtQuick.Layouts
import "../components"
import "../lib/Format.js" as Format

// Incoming LocalSend offers with explicit accept/decline.
ScrollColumn {
    id: root
    property var theme
    property var daemon

    property string message: ""
    property string busyRequest: ""
    property double nowTick: Date.now()

    function showError(error) {
        root.message = String(error);
    }

    function finishDecision() {
        root.busyRequest = "";
    }

    function decide(requestId, accept) {
        root.busyRequest = requestId;
        // QML's Promise implementation has no finally(); clean up in both
        // the success and the failure handler instead.
        root.daemon.decideIncoming(requestId, accept).then(function(outcome) {
            if (outcome.outcome !== "accepted" && outcome.outcome !== "declined") {
                root.message = "Decision not applied: " + outcome.outcome;
            }
            root.finishDecision();
        }, function(error) {
            root.showError(error);
            root.finishDecision();
        });
    }

    RowLayout {
        Layout.fillWidth: true
        SectionTitle {
            theme: root.theme
            title: "Incoming"
            subtitle: "Approval is required before any file is written"
        }
        Item { Layout.fillWidth: true }
        Text {
            textFormat: Text.PlainText
            text: root.daemon.incoming.length + " pending"
            color: root.theme.textMuted
            font.family: root.theme.fontFamily
            font.pixelSize: root.theme.fontSizeSmall
        }
    }

    Card {
        Layout.fillWidth: true
        visible: root.daemon.incoming.length === 0
        theme: root.theme
        EmptyState {
            theme: root.theme
            title: "No incoming transfer"
            hint: "Offers appear here and expire after the configured timeout. Only one LocalSend session can be active at a time."
        }
    }

    Repeater {
        model: root.daemon.incoming
        delegate: Card {
            required property var modelData
            Layout.fillWidth: true
            theme: root.theme

            RowLayout {
                Layout.fillWidth: true
                spacing: 12

                Rectangle {
                    width: 40
                    height: 40
                    radius: 12
                    color: theme.warningSoft
                    Text {
                        textFormat: Text.PlainText
                        anchors.centerIn: parent
                        text: "↓"
                        color: theme.warning
                        font.family: theme.fontFamily
                        font.pixelSize: 20
                        font.weight: Font.DemiBold
                    }
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 1
                    Text {
                        textFormat: Text.PlainText
                        text: modelData.senderAlias
                        color: theme.textPrimary
                        font.family: theme.fontFamily
                        font.pixelSize: theme.fontSizeBody + 2
                        font.weight: theme.weightSemibold
                    }
                    Text {
                        textFormat: Text.PlainText
                        Layout.fillWidth: true
                        text: modelData.senderProtocol + " " + modelData.senderHost + ":" + modelData.senderPort
                            + " · " + Format.formatBytes(modelData.totalBytes)
                            + " · " + modelData.files.length + " file(s)"
                        color: theme.textSecondary
                        font.family: theme.fontFamily
                        font.pixelSize: theme.fontSizeSmall
                        elide: Text.ElideRight
                    }
                }

                ColumnLayout {
                    spacing: 1
                    Text {
                        textFormat: Text.PlainText
                        Layout.alignment: Qt.AlignRight
                        text: modelData.verification === "verified_tls" && modelData.paired
                            ? "Trusted device"
                            : modelData.verification === "verified_tls"
                                ? "Pairing required"
                                : "Verification needed"
                        color: theme.textSecondary
                        font.family: theme.fontFamily
                        font.pixelSize: theme.fontSizeSmall
                        font.weight: theme.weightMedium
                    }
                    Text {
                        textFormat: Text.PlainText
                        Layout.alignment: Qt.AlignRight
                        text: (modelData.verification === "verified_tls" ? "TLS identity verified" : "identity not verified")
                            + " · " + Math.max(0, Math.ceil((modelData.expiresAtEpochMs - root.nowTick) / 1000)) + "s"
                        color: theme.textMuted
                        font.family: theme.fontFamily
                        font.pixelSize: theme.fontSizeTiny
                    }
                }
            }

            Rectangle {
                Layout.fillWidth: true
                visible: modelData.messagePreview !== null
                implicitHeight: messageText.implicitHeight + 20
                radius: theme.radiusControl
                color: theme.surfaceSunken
                border.width: 1
                border.color: theme.withAlpha(theme.border, 0.7)
                Text {
                    textFormat: Text.PlainText
                    id: messageText
                    anchors.fill: parent
                    anchors.margins: 10
                    text: modelData.messagePreview || ""
                    color: theme.textPrimary
                    font.family: theme.fontFamily
                    wrapMode: Text.WrapAnywhere
                    font.pixelSize: theme.fontSizeBody
                    maximumLineCount: 6
                    elide: Text.ElideRight
                }
            }

            Rectangle {
                Layout.fillWidth: true
                implicitHeight: fileColumn.implicitHeight + 16
                radius: theme.radiusControl
                color: theme.surfaceSunken
                border.width: 1
                border.color: theme.withAlpha(theme.border, 0.7)

                ColumnLayout {
                    id: fileColumn
                    anchors.fill: parent
                    anchors.margins: 8
                    spacing: 2
                    Repeater {
                        model: modelData.files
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
                                elide: Text.ElideMiddle
                            }
                            Text {
                                textFormat: Text.PlainText
                                text: Format.formatBytes(modelData.size)
                                color: theme.textSecondary
                                font.family: theme.fontFamily
                                font.pixelSize: theme.fontSizeSmall
                            }
                        }
                    }
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 8
                ThemedButton {
                    theme: root.theme
                    label: "Accept all"
                    variant: "primary"
                    enabled: root.busyRequest === "" || root.busyRequest === modelData.requestId
                    onClicked: root.decide(modelData.requestId, true)
                }
                ThemedButton {
                    theme: root.theme
                    label: "Decline"
                    enabled: root.busyRequest === "" || root.busyRequest === modelData.requestId
                    onClicked: root.decide(modelData.requestId, false)
                }
                Item { Layout.fillWidth: true }
                Text {
                    textFormat: Text.PlainText
                    visible: root.busyRequest === modelData.requestId
                    text: "Applying decision…"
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
        visible: root.message !== ""
        text: root.message
        color: theme.error
        font.family: theme.fontFamily
        wrapMode: Text.WordWrap
        font.pixelSize: theme.fontSizeSmall
    }

    Timer {
        interval: 1000
        running: root.daemon.incoming.length > 0
        repeat: true
        onTriggered: root.nowTick = Date.now()
    }
}
