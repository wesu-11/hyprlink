import QtQuick

// Thin progress bar; `value` is 0..1.
Rectangle {
    id: root
    property var theme
    property real value: 0
    property color fillColor: theme ? theme.accent : "#EDEDED"

    implicitHeight: 8
    radius: height / 2
    color: theme ? theme.surfaceSunken : "#080808"

    Rectangle {
        width: parent.width * Math.max(0, Math.min(1, root.value))
        height: parent.height
        radius: parent.radius
        color: root.fillColor
        Behavior on width { NumberAnimation { duration: 120; easing.type: Easing.OutCubic } }
    }
}
