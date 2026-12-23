import QtQuick
import QtQuick.Layouts
import "../components"
import "../lib/Format.js" as Format

// Live transfer activity with progress, speed, terminal states and cancel.
ScrollColumn {
    id: root
    property var theme
    property var daemon

    property string message: ""

    readonly property int activeCount: {
        let count = 0;
        for (let index = 0; index < daemon.transfers.length; index++) {
            const state = daemon.transfers[index].state;
            if (state === "active" || state === "waiting_approval") count += 1;
        }
        return count;
    }

    function stateTone(state) {
        switch (state) {
            case "completed": return theme.success;
            case "failed": return theme.error;
            case "cancelled": return theme.warning;
            case "active": return theme.accent;
            default: return theme.textSecondary;
        }
    }

    function showError(error) {
        root.message = String(error);
    }

    RowLayout {
        Layout.fillWidth: true
        SectionTitle {
            theme: root.theme
            title: "Transfers"
            subtitle: "Progress, speed and results of LocalSend sessions"
        }
        Item { Layout.fillWidth: true }
        Text {
            textFormat: Text.PlainText
            text: root.activeCount + " active"
            color: root.theme.textMuted
            font.family: root.theme.fontFamily
            font.pixelSize: root.theme.fontSizeSmall
        }
    }

    Card {
        Layout.fillWidth: true
        visible: root.daemon.transfers.length === 0
        theme: root.theme
        EmptyState {
            theme: root.theme
            title: "No transfers yet"
            hint: "Incoming and outgoing LocalSend transfers appear here with their progress and result."
        }
    }

    Repeater {
        model: root.daemon.transfers
        delegate: Card {
            required property var modelData
            Layout.fillWidth: true
            theme: root.theme

            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                Text {
                    textFormat: Text.PlainText
                    text: modelData.direction === "incoming" ? "Incoming" : "Outgoing"
                    color: theme.textSecondary
                    font.family: theme.fontFamily
                    font.pixelSize: theme.fontSizeSmall
                }
                Text {
                    textFormat: Text.PlainText
                    Layout.fillWidth: true
                    text: modelData.peer.alias
                    color: theme.textPrimary
                    font.family: theme.fontFamily
                    font.pixelSize: theme.fontSizeBody + 1
                    font.weight: theme.weightSemibold
                    elide: Text.ElideRight
                }
                Text {
                    textFormat: Text.PlainText
                    text: Format.stateLabel(modelData.state)
                    color: theme.textMuted
                    font.family: theme.fontFamily
                    font.pixelSize: theme.fontSizeSmall
                }
                ThemedButton {
                    theme: root.theme
                    label: "Cancel"
                    variant: "danger"
                    visible: modelData.state === "active" || modelData.state === "waiting_approval"
                    onClicked: root.daemon.cancelTransfer(modelData.transferId).then(function(result) {
                        if (!result.cancelled) root.message = "The transfer had already finished";
                    }).catch(root.showError)
                }
            }

            ProgressBar {
                Layout.fillWidth: true
                theme: root.theme
                value: Format.percent(modelData.transferredBytes, modelData.totalBytes)
                fillColor: root.stateTone(modelData.state)
            }

            RowLayout {
                Layout.fillWidth: true
                Text {
                    textFormat: Text.PlainText
                    Layout.fillWidth: true
                    text: Format.formatBytes(modelData.transferredBytes) + " / "
                        + Format.formatBytes(modelData.totalBytes)
                        + (modelData.speedBytesPerSec > 0
                            ? " · " + Format.formatSpeed(modelData.speedBytesPerSec)
                            : "")
                    color: theme.textSecondary
                    font.family: theme.fontFamily
                    font.pixelSize: theme.fontSizeSmall
                }
                Text {
                    textFormat: Text.PlainText
                    text: Format.shortFingerprint(modelData.peer.fingerprint)
                    color: theme.textMuted
                    font.family: theme.monoFamily
                    font.pixelSize: theme.fontSizeTiny
                }
            }

            Rectangle {
                Layout.fillWidth: true
                implicitHeight: filesColumn.implicitHeight + 14
                radius: theme.radiusControl
                color: theme.surfaceSunken
                border.width: 1
                border.color: theme.withAlpha(theme.border, 0.7)

                ColumnLayout {
                    id: filesColumn
                    anchors.fill: parent
                    anchors.margins: 7
                    spacing: 1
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
                                text: modelData.state + (modelData.error ? " · " + modelData.error : "")
                                color: modelData.state === "failed" ? theme.error : theme.textMuted
                                font.family: theme.fontFamily
                                font.pixelSize: theme.fontSizeTiny
                                elide: Text.ElideRight
                                Layout.maximumWidth: 300
                            }
                        }
                    }
                }
            }

            Text {
                textFormat: Text.PlainText
                Layout.fillWidth: true
                visible: modelData.reason !== null
                text: modelData.reason || ""
                color: modelData.state === "failed" ? theme.error : theme.textSecondary
                font.family: theme.fontFamily
                wrapMode: Text.WordWrap
                font.pixelSize: theme.fontSizeSmall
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
}
