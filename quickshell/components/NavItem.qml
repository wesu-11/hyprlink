import QtQuick

// Sidebar navigation entry with an active pill and an optional count badge.
Rectangle {
    id: root
    property var theme
    property string label: ""
    property int count: 0
    property bool active: false
    signal clicked()

    implicitHeight: 38
    radius: theme ? theme.radiusControl : 9
    color: root.active
        ? (theme ? theme.accentSoft : "#1A1A1A")
        : mouse.containsMouse
            ? (theme ? theme.withAlpha(theme.textPrimary, 0.06) : "#1A1A1A")
            : "transparent"
    border.width: root.active ? 1 : 0
    border.color: theme ? theme.withAlpha(theme.accent, 0.45) : "#EDEDED"

    Rectangle {
        visible: root.active
        width: 3
        height: 16
        radius: 2
        anchors.left: parent.left
        anchors.leftMargin: 5
        anchors.verticalCenter: parent.verticalCenter
        color: root.theme ? root.theme.accent : "#EDEDED"
    }

    Text {
        textFormat: Text.PlainText
        anchors.left: parent.left
        anchors.leftMargin: 18
        anchors.right: countBadge.left
        anchors.rightMargin: 8
        anchors.verticalCenter: parent.verticalCenter
        text: root.label
        color: root.active
            ? (root.theme ? root.theme.textPrimary : "#F0F0F0")
            : (root.theme ? root.theme.textSecondary : "#B0B0B0")
        font.family: root.theme ? root.theme.fontFamily : "sans-serif"
        font.pixelSize: root.theme ? root.theme.fontSizeBody : 14
        font.weight: root.active ? Font.Medium : Font.Normal
        elide: Text.ElideRight
    }

    Rectangle {
        id: countBadge
        visible: root.count > 0
        anchors.right: parent.right
        anchors.rightMargin: 12
        anchors.verticalCenter: parent.verticalCenter
        width: Math.max(20, countText.implicitWidth + 10)
        height: 18
        radius: 9
        color: root.theme ? root.theme.accent : "#EDEDED"
        Text {
            textFormat: Text.PlainText
            id: countText
            anchors.centerIn: parent
            text: String(root.count)
            color: root.theme ? root.theme.accentForeground : "#0A0A0A"
            font.family: root.theme ? root.theme.fontFamily : "sans-serif"
            font.pixelSize: root.theme ? root.theme.fontSizeTiny : 11
            font.weight: Font.DemiBold
        }
    }

    MouseArea {
        id: mouse
        anchors.fill: parent
        hoverEnabled: true
        cursorShape: Qt.PointingHandCursor
        onClicked: root.clicked()
    }
}
