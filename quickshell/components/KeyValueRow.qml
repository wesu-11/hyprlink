import QtQuick
import QtQuick.Layouts

// One "label: value" line used by diagnostics and settings summaries.
RowLayout {
    id: root
    property var theme
    property string label: ""
    property string value: ""
    property color valueColor: theme ? theme.textPrimary : "#F0F0F0"
    property bool mono: false

    Layout.fillWidth: true
    spacing: 12

    Text {
        textFormat: Text.PlainText
        text: root.label
        color: root.theme ? root.theme.textSecondary : "#B0B0B0"
        font.family: root.theme ? root.theme.fontFamily : "sans-serif"
        font.pixelSize: root.theme ? root.theme.fontSizeSmall : 12
    }

    Text {
        textFormat: Text.PlainText
        Layout.fillWidth: true
        text: root.value
        color: root.valueColor
        horizontalAlignment: Text.AlignRight
        font.family: root.mono && root.theme ? root.theme.monoFamily : (root.theme ? root.theme.fontFamily : "sans-serif")
        font.pixelSize: root.theme ? root.theme.fontSizeSmall : 12
        elide: Text.ElideMiddle
        wrapMode: Text.NoWrap
    }
}
