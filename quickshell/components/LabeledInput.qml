import QtQuick
import QtQuick.Layouts

// Styled single-line text input with a label and placeholder.
ColumnLayout {
    id: root
    property var theme
    property string label: ""
    property string placeholder: ""
    property alias text: input.text
    property bool readOnly: false
    signal edited()

    spacing: 5

    Text {
        textFormat: Text.PlainText
        text: root.label
        visible: root.label !== ""
        color: root.theme ? root.theme.textSecondary : "#B0B0B0"
        font.family: root.theme ? root.theme.fontFamily : "sans-serif"
        font.pixelSize: root.theme ? root.theme.fontSizeSmall : 12
    }

    Rectangle {
        Layout.fillWidth: true
        implicitHeight: root.theme ? root.theme.inputHeight : 34
        radius: root.theme ? root.theme.radiusControl : 9
        color: root.theme ? root.theme.inputSurface : "#080808"
        border.width: 1
        border.color: input.activeFocus
            ? (root.theme ? root.theme.accent : "#EDEDED")
            : (root.theme ? root.theme.border : "#252525")

        Text {
            textFormat: Text.PlainText
            anchors.verticalCenter: parent.verticalCenter
            anchors.left: parent.left
            anchors.leftMargin: 11
            visible: input.text.length === 0
            text: root.placeholder
            color: root.theme ? root.theme.textMuted : "#777777"
            font.family: root.theme ? root.theme.fontFamily : "sans-serif"
            font.pixelSize: root.theme ? root.theme.fontSizeBody : 14
        }

        TextInput {
            id: input
            anchors.left: parent.left
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
            anchors.leftMargin: 11
            anchors.rightMargin: 11
            readOnly: root.readOnly
            color: root.theme ? root.theme.textPrimary : "#F0F0F0"
            font.family: root.theme ? root.theme.fontFamily : "sans-serif"
            font.pixelSize: root.theme ? root.theme.fontSizeBody : 14
            selectByMouse: true
            clip: true
            onEditingFinished: root.edited()
        }
    }
}
