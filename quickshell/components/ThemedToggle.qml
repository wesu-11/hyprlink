import QtQuick
import QtQuick.Layouts

// Label + switch with an animated knob.
RowLayout {
    id: root
    property var theme
    property string label: ""
    property bool checked: false
    signal toggled(bool value)
    spacing: 12

    Text {
        textFormat: Text.PlainText
        Layout.fillWidth: true
        text: root.label
        color: root.theme ? root.theme.textPrimary : "#F0F0F0"
        font.family: root.theme ? root.theme.fontFamily : "sans-serif"
        font.pixelSize: root.theme ? root.theme.fontSizeBody : 14
        wrapMode: Text.WordWrap
    }

    Rectangle {
        id: track
        implicitWidth: 42
        implicitHeight: 24
        radius: height / 2
        color: root.checked
            ? (root.theme ? root.theme.accent : "#EDEDED")
            : (root.theme ? root.theme.surfaceSunken : "#080808")
        border.width: 1
        border.color: root.checked
            ? (root.theme ? root.theme.accent : "#EDEDED")
            : (root.theme ? root.theme.border : "#252525")

        Rectangle {
            width: 16
            height: 16
            radius: 8
            y: (track.height - height) / 2
            x: root.checked ? track.width - width - 4 : 4
            color: root.checked
                ? (root.theme ? root.theme.accentForeground : "#0A0A0A")
                : (root.theme ? root.theme.textSecondary : "#B0B0B0")
            Behavior on x { NumberAnimation { duration: 140; easing.type: Easing.OutCubic } }
        }

        MouseArea {
            anchors.fill: parent
            cursorShape: Qt.PointingHandCursor
            onClicked: root.toggled(!root.checked)
        }
    }
}
