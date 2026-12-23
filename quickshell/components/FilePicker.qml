import QtQuick
import QtQuick.Layouts
import QtQuick.Controls
import Qt.labs.folderlistmodel

// In-window file/folder picker.
//
// Renders inside the dashboard's own window through QtQuick's Overlay instead
// of creating a separate native dialog window. It is deliberately non-modal:
// the main window can never be trapped behind an unusable picker. Selection
// logic is exposed as functions so it can be exercised programmatically.
Popup {
    id: popup
    property var theme
    property string mode: "files"        // "files" | "folder"
    property bool multiple: true
    property string startDirectory: "/"
    property string currentDirectory: "/"
    property var selected: ({})

    signal accepted(var paths)

    modal: false
    focus: true
    closePolicy: Popup.CloseOnEscape
    padding: 0
    width: Math.min(parent ? parent.width - 48 : 680, 680)
    height: Math.min(parent ? parent.height - 48 : 460, 460)
    anchors.centerIn: Overlay.overlay

    readonly property string title: mode === "folder" ? "Choose a folder" : "Choose files"
    readonly property int selectedCount: Object.keys(selected).length
    readonly property int entryCount: folderModel.count

    function openIn(directory) {
        currentDirectory = directory && directory !== "" ? directory : startDirectory;
        selected = ({});
        popup.open();
    }

    function closePicker() {
        popup.close();
    }

    function navigateTo(directory) {
        if (!directory || directory === "") return;
        currentDirectory = directory;
        selected = ({});
    }

    function parentOf(directory) {
        if (directory === "/" || directory === "") return "/";
        const index = directory.lastIndexOf("/");
        return index <= 0 ? "/" : directory.slice(0, index);
    }

    function goUp() {
        if (currentDirectory !== "/") navigateTo(parentOf(currentDirectory));
    }

    function toggleSelection(path) {
        const next = {};
        const keys = Object.keys(selected);
        for (let index = 0; index < keys.length; index++) next[keys[index]] = true;
        if (next[path]) {
            delete next[path];
        } else {
            if (!multiple) {
                for (const key of Object.keys(next)) delete next[key];
            }
            next[path] = true;
        }
        selected = next;
    }

    function selectOnly(path) {
        const next = {};
        next[path] = true;
        selected = next;
    }

    function selectedPaths() {
        return Object.keys(selected).sort();
    }

    function acceptSelection() {
        if (mode === "folder") {
            const directory = currentDirectory;
            popup.close();
            popup.accepted([directory]);
            return;
        }
        const paths = selectedPaths();
        if (paths.length === 0) return;
        popup.close();
        popup.accepted(paths);
    }

    onClosed: selected = ({})

    background: Rectangle {
        color: popup.theme ? popup.theme.surfaceElevated : "#111111"
        radius: popup.theme ? popup.theme.radiusCard : 14
        border.width: 1
        border.color: popup.theme ? popup.theme.border : "#252525"
    }

    contentItem: ColumnLayout {
        spacing: popup.theme ? popup.theme.spaceMd : 12

        RowLayout {
            Layout.fillWidth: true
            Layout.margins: popup.theme ? popup.theme.spaceLg : 16
            Layout.bottomMargin: 0
            spacing: 8

            Text {
                textFormat: Text.PlainText
                text: popup.title
                color: popup.theme ? popup.theme.textPrimary : "#F0F0F0"
                font.family: popup.theme ? popup.theme.fontFamily : "sans-serif"
                font.pixelSize: popup.theme ? popup.theme.fontSizeTitle : 19
                font.weight: popup.theme ? popup.theme.weightSemibold : Font.DemiBold
            }
            Item { Layout.fillWidth: true }
            ThemedButton {
                theme: popup.theme
                label: "Up"
                enabled: popup.currentDirectory !== "/"
                onClicked: popup.goUp()
            }
        }

        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            Layout.leftMargin: popup.theme ? popup.theme.spaceLg : 16
            Layout.rightMargin: popup.theme ? popup.theme.spaceLg : 16
            text: popup.currentDirectory
            color: popup.theme ? popup.theme.textSecondary : "#B0B0B0"
            font.family: popup.theme ? popup.theme.monoFamily : "monospace"
            font.pixelSize: popup.theme ? popup.theme.fontSizeSmall : 12
            elide: Text.ElideMiddle
        }

        Rectangle {
            Layout.fillWidth: true
            Layout.fillHeight: true
            Layout.leftMargin: popup.theme ? popup.theme.spaceLg : 16
            Layout.rightMargin: popup.theme ? popup.theme.spaceLg : 16
            radius: popup.theme ? popup.theme.radiusControl : 9
            color: popup.theme ? popup.theme.surfaceSunken : "#080808"
            border.width: 1
            border.color: popup.theme ? popup.theme.border : "#252525"
            clip: true

            FolderListModel {
                id: folderModel
                folder: popup.currentDirectory === "" ? "" : "file://" + popup.currentDirectory
                showDirs: true
                showFiles: popup.mode === "files"
                showDotAndDotDot: false
                showHidden: false
                sortField: FolderListModel.Name
            }

            ListView {
                id: listView
                anchors.fill: parent
                anchors.margins: 4
                model: folderModel
                clip: true
                spacing: 2
                boundsBehavior: Flickable.StopAtBounds

                delegate: Rectangle {
                    required property string fileName
                    required property string filePath
                    required property bool fileIsDir

                    width: ListView.view.width
                    height: 34
                    radius: popup.theme ? popup.theme.radiusControl - 2 : 7
                    color: {
                        if (rowMouse.containsMouse) return popup.theme ? popup.theme.withAlpha(popup.theme.textPrimary, 0.07) : "#1A1A1A";
                        if (!fileIsDir && popup.selected[filePath]) return popup.theme ? popup.theme.accentSoft : "#1A1A1A";
                        return "transparent";
                    }

                    RowLayout {
                        anchors.fill: parent
                        anchors.leftMargin: 10
                        anchors.rightMargin: 10
                        spacing: 8

                        Rectangle {
                            width: 8
                            height: 8
                            radius: 4
                            color: fileIsDir
                                ? (popup.theme ? popup.theme.warning : "#A8A8A8")
                                : popup.selected[filePath]
                                    ? (popup.theme ? popup.theme.accent : "#EDEDED")
                                    : (popup.theme ? popup.theme.border : "#252525")
                        }

                        Text {
                            textFormat: Text.PlainText
                            Layout.fillWidth: true
                            text: fileName
                            color: popup.theme ? popup.theme.textPrimary : "#F0F0F0"
                            font.family: popup.theme ? popup.theme.fontFamily : "sans-serif"
                            font.pixelSize: popup.theme ? popup.theme.fontSizeBody : 14
                            elide: Text.ElideMiddle
                        }

                        Text {
                            textFormat: Text.PlainText
                            visible: fileIsDir
                            text: "folder"
                            color: popup.theme ? popup.theme.textMuted : "#777777"
                            font.family: popup.theme ? popup.theme.fontFamily : "sans-serif"
                            font.pixelSize: popup.theme ? popup.theme.fontSizeTiny : 11
                        }
                    }

                    MouseArea {
                        id: rowMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: {
                            if (fileIsDir) popup.navigateTo(filePath);
                            else popup.toggleSelection(filePath);
                        }
                    }
                }
            }

            Text {
                textFormat: Text.PlainText
                anchors.centerIn: parent
                visible: folderModel.count === 0
                text: "This folder is empty"
                color: popup.theme ? popup.theme.textMuted : "#777777"
                font.family: popup.theme ? popup.theme.fontFamily : "sans-serif"
                font.pixelSize: popup.theme ? popup.theme.fontSizeSmall : 12
            }
        }

        RowLayout {
            Layout.fillWidth: true
            Layout.margins: popup.theme ? popup.theme.spaceLg : 16
            Layout.topMargin: 0
            spacing: 8

            Text {
                textFormat: Text.PlainText
                Layout.fillWidth: true
                text: popup.mode === "folder"
                    ? "Sends the current folder"
                    : popup.selectedCount === 0
                        ? "Click files to select them"
                        : popup.selectedCount + " file(s) selected"
                color: popup.theme ? popup.theme.textSecondary : "#B0B0B0"
                font.family: popup.theme ? popup.theme.fontFamily : "sans-serif"
                font.pixelSize: popup.theme ? popup.theme.fontSizeSmall : 12
                elide: Text.ElideRight
            }

            ThemedButton {
                theme: popup.theme
                label: "Cancel"
                onClicked: popup.closePicker()
            }

            ThemedButton {
                theme: popup.theme
                label: popup.mode === "folder" ? "Use this folder" : "Send selected"
                variant: "primary"
                enabled: popup.mode === "folder" || popup.selectedCount > 0
                onClicked: popup.acceptSelection()
            }
        }
    }
}
