import QtQuick

// Themed button with consistent sizing and hover/pressed states.
// `variant`: "primary" | "secondary" | "ghost" | "danger".
Rectangle {
    id: root
    property var theme
    property string label: ""
    property string variant: "secondary"
    property bool compact: false
    signal clicked()

    implicitWidth: labelText.implicitWidth + (compact ? 18 : 26)
    implicitHeight: compact ? 26 : (theme ? theme.controlHeight : 32)
    radius: theme ? theme.radiusControl : 9
    opacity: root.enabled ? 1 : 0.45

    readonly property color _base: {
        if (!theme) return "#111111";
        switch (variant) {
            case "primary": return theme.accent;
            case "danger": return theme.errorSoft;
            case "ghost": return "transparent";
            default: return theme.surfaceElevated;
        }
    }
    readonly property color _hover: {
        if (!theme) return "#252525";
        switch (variant) {
            case "primary": return Qt.lighter(theme.accent, 1.12);
            case "danger": return theme.withAlpha(theme.error, 0.26);
            case "ghost": return theme.withAlpha(theme.textPrimary, 0.07);
            default: return Qt.lighter(theme.surfaceElevated, 1.15);
        }
    }
    readonly property color _text: {
        if (!theme) return "#F0F0F0";
        switch (variant) {
            case "primary": return theme.accentForeground;
            case "danger": return theme.error;
            default: return theme.textPrimary;
        }
    }

    color: !root.enabled
        ? (theme ? theme.surfaceElevated : "#111111")
        : mouse.pressed
            ? Qt.darker(mouse.containsMouse ? root._hover : root._base, 1.15)
            : mouse.containsMouse
                ? root._hover
                : root._base
    border.width: variant === "ghost" ? 0 : 1
    border.color: {
        if (!theme) return "#252525";
        if (variant === "primary") return theme.accent;
        if (variant === "danger") return theme.withAlpha(theme.error, 0.5);
        return theme.withAlpha(theme.border, 0.9);
    }

    Text {
        textFormat: Text.PlainText
        id: labelText
        anchors.centerIn: parent
        text: root.label
        color: root._text
        font.family: root.theme ? root.theme.fontFamily : "sans-serif"
        font.pixelSize: root.theme ? root.theme.fontSizeBody - 1 : 13
        font.weight: root.variant === "primary" ? (root.theme ? root.theme.weightMedium : Font.Medium) : Font.Normal
    }

    MouseArea {
        id: mouse
        anchors.fill: parent
        hoverEnabled: true
        enabled: root.enabled
        cursorShape: Qt.PointingHandCursor
        onClicked: root.clicked()
    }
}
