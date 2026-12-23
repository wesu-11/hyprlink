import QtQuick
import QtQuick.Layouts

// Scrollable page body: children are laid out in a column.
Flickable {
    id: root
    property var theme
    property int topPadding: 0
    property int bottomPadding: theme ? theme.spaceLg : 16
    default property alias content: column.data

    clip: true
    contentWidth: width
    contentHeight: column.implicitHeight + topPadding + bottomPadding
    boundsBehavior: Flickable.StopAtBounds
    flickableDirection: Flickable.VerticalFlick

    ColumnLayout {
        id: column
        y: root.topPadding
        width: root.width
        spacing: root.theme ? root.theme.spaceMd : 12
    }
}
