import QtQuick
import QtQuick.Layouts

// Flat translucent surface with a restrained border.
Rectangle {
    id: root
    property var theme
    property int padding: theme ? theme.spaceLg : 16
    default property alias content: column.data

    color: theme ? theme.cardSurface : "#0A0A0A"
    radius: theme ? theme.radiusCard : 14
    border.width: 1
    border.color: theme ? theme.withAlpha(theme.border, 0.75) : "#252525"
    implicitHeight: column.implicitHeight + padding * 2

    ColumnLayout {
        id: column
        anchors.fill: parent
        anchors.margins: root.padding
        spacing: root.theme ? root.theme.spaceMd : 12
    }
}
