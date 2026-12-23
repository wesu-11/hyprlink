import QtQuick
import QtQuick.Layouts

// Page heading with an optional supporting line.
ColumnLayout {
    property var theme
    property string title: ""
    property string subtitle: ""
    spacing: 2

    Text {
        textFormat: Text.PlainText
        Layout.fillWidth: true
        text: parent.title
        color: parent.theme ? parent.theme.textPrimary : "#F0F0F0"
        font.family: parent.theme ? parent.theme.fontFamily : "sans-serif"
        font.pixelSize: parent.theme ? parent.theme.fontSizeTitle : 19
        font.weight: parent.theme ? parent.theme.weightSemibold : Font.DemiBold
        elide: Text.ElideRight
    }

    Text {
        textFormat: Text.PlainText
        Layout.fillWidth: true
        visible: parent.subtitle !== ""
        text: parent.subtitle
        color: parent.theme ? parent.theme.textSecondary : "#B0B0B0"
        font.family: parent.theme ? parent.theme.fontFamily : "sans-serif"
        font.pixelSize: parent.theme ? parent.theme.fontSizeSmall : 12
        wrapMode: Text.WordWrap
    }
}
