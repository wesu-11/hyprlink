import QtQuick

// HyprLink design system: strictly monochrome.
//
// One centralized source for colour, type, spacing and radii. Every value is
// neutral black/white/grey; state is communicated by text and weight, never by
// colour. Translucent surfaces carry alpha; text colours are always opaque.
QtObject {
    id: root

    // ----- Typography -----
    // Inter when installed, otherwise the first available clean sans-serif.
    readonly property var fontPreference: [
        "Inter", "Adwaita Sans", "Cantarell", "Ubuntu", "Noto Sans", "DejaVu Sans"
    ]
    readonly property string fontFamily: {
        const families = Qt.fontFamilies();
        for (const candidate of root.fontPreference) {
            if (families.indexOf(candidate) !== -1) return candidate;
        }
        return "sans-serif";
    }
    /** Human-readable resolution shown in Diagnostics (no silent fallback). */
    readonly property string fontSource: {
        const families = Qt.fontFamilies();
        if (families.indexOf("Inter") !== -1) return "Inter";
        if (root.fontFamily === "sans-serif") return "Qt default sans-serif (no preferred family installed)";
        return root.fontFamily + " (Inter not installed)";
    }
    readonly property string monoFamily: {
        const families = Qt.fontFamilies();
        for (const candidate of ["JetBrains Mono", "Fira Code", "Adwaita Mono", "DejaVu Sans Mono"]) {
            if (families.indexOf(candidate) !== -1) return candidate;
        }
        return "monospace";
    }
    readonly property int fontSizeDisplay: 26
    readonly property int fontSizeTitle: 22
    readonly property int fontSizeHeading: 16
    readonly property int fontSizeBody: 15
    readonly property int fontSizeSmall: 13
    readonly property int fontSizeTiny: 12
    readonly property int weightRegular: Font.Normal
    readonly property int weightMedium: Font.Medium
    readonly property int weightSemibold: Font.DemiBold
    readonly property real lineHeightBody: 1.35

    // ----- Palette (monochrome) -----
    readonly property color background: "#000000"
    readonly property color surface: "#0A0A0A"
    readonly property color surfaceElevated: "#111111"
    readonly property color surfaceSecondary: "#151515"
    readonly property color surfaceSunken: "#080808"
    readonly property color border: "#252525"
    readonly property color borderStrong: "#303030"
    readonly property color textPrimary: "#F0F0F0"
    readonly property color textSecondary: "#B0B0B0"
    readonly property color textMuted: "#777777"

    // Monochrome emphasis only: no hue is ever used.
    readonly property color accent: "#EDEDED"
    readonly property color accentForeground: "#0A0A0A"
    // State tones are greys of different brightness.
    readonly property color success: "#D0D0D0"
    readonly property color warning: "#A8A8A8"
    readonly property color error: "#E8E8E8"

    function withAlpha(hex, alpha) {
        const value = String(hex);
        const red = parseInt(value.slice(1, 3), 16) / 255;
        const green = parseInt(value.slice(3, 5), 16) / 255;
        const blue = parseInt(value.slice(5, 7), 16) / 255;
        return Qt.rgba(red, green, blue, alpha);
    }

    // Translucent surfaces; opacity is never applied to text or content trees.
    readonly property color windowSurface: withAlpha("#050505", 0.88)
    readonly property color cardSurface: withAlpha("#0A0A0A", 0.82)
    readonly property color cardSurfaceElevated: withAlpha("#111111", 0.9)
    readonly property color sidebarSurface: withAlpha("#030303", 0.55)
    readonly property color inputSurface: withAlpha("#080808", 0.9)
    readonly property color accentSoft: withAlpha("#FFFFFF", 0.07)
    readonly property color successSoft: withAlpha("#FFFFFF", 0.06)
    readonly property color warningSoft: withAlpha("#FFFFFF", 0.05)
    readonly property color errorSoft: withAlpha("#FFFFFF", 0.09)
    readonly property color scrim: Qt.rgba(0, 0, 0, 0.45)

    // ----- Shape and spacing -----
    readonly property int radiusWindow: 16
    readonly property int radiusCard: 12
    readonly property int radiusControl: 8
    readonly property int radiusPill: 999
    readonly property int spaceXs: 4
    readonly property int spaceSm: 8
    readonly property int spaceMd: 14
    readonly property int spaceLg: 18
    readonly property int spaceXl: 26
    readonly property int space2Xl: 36
    readonly property int controlHeight: 32
    readonly property int inputHeight: 34
    readonly property int titleBarHeight: 52
    readonly property int sidebarWidth: 190
    readonly property int contentMaxWidth: 1100
}
