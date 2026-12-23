import QtQuick
import QtQuick.Layouts

// Centered "nothing here" message with an optional hint.
ColumnLayout {
    id: root
    property var theme
    property string title: ""
    property string hint: ""
    spacing: 6

    Layout.fillWidth: true
    Layout.topMargin: root.theme ? root.theme.spaceXl : 24
    Layout.bottomMargin: root.theme ? root.theme.spaceXl : 24

    Text {
        textFormat: Text.PlainText
        Layout.fillWidth: true
        text: root.title
        horizontalAlignment: Text.AlignHCenter
        color: root.theme ? root.theme.textSecondary : "#B0B0B0"
        font.family: root.theme ? root.theme.fontFamily : "sans-serif"
        font.pixelSize: root.theme ? root.theme.fontSizeBody : 14
        font.weight: Font.Medium
        wrapMode: Text.WordWrap
    }

    Text {
        textFormat: Text.PlainText
        Layout.fillWidth: true
        visible: root.hint !== ""
        text: root.hint
        horizontalAlignment: Text.AlignHCenter
        color: root.theme ? root.theme.textMuted : "#777777"
        font.family: root.theme ? root.theme.fontFamily : "sans-serif"
        font.pixelSize: root.theme ? root.theme.fontSizeSmall : 12
        wrapMode: Text.WordWrap
    }
}
