import QtQuick
import QtQuick.Layouts
import "../components"

// Phase 4 desktop controls: audio, display, power dock, presenter timer,
// and the remote-input safety controls (enable + emergency disable).
ScrollColumn {
    id: root
    property var theme
    property var daemon

    property string message: ""
    property bool messageIsError: false
    property string pendingPower: ""
    property int tickSeconds: 0

    readonly property var state: daemon ? daemon.phase4State : null
    readonly property var audioState: state ? state.audio : null
    readonly property var displayState: state ? state.display : null
    readonly property var presenterState: daemon ? daemon.presenter : (state ? state.presenter : null)
    readonly property var caps: daemon ? daemon.capabilities : null

    function setMessage(text, isError) {
        root.message = text;
        root.messageIsError = isError;
    }
    function showError(error) { setMessage(String(error), true); }
    function refresh() {
        root.daemon.refreshPhase4State().catch(root.showError);
    }
    function invoke(action, params, okMessage) {
        root.daemon.phase4Invoke(action, params || {}).then(function(result) {
            if (result && result.data && result.data.confirmRequired) {
                setMessage(result.data.warning || "Confirmation required", true);
            } else if (okMessage) {
                setMessage(okMessage, false);
            }
            root.refresh();
        }).catch(root.showError);
    }
    function defaultSink() {
        if (!audioState || !audioState.sinks) return null;
        for (let i = 0; i < audioState.sinks.length; i++) {
            if (audioState.sinks[i].isDefault) return audioState.sinks[i];
        }
        return audioState.sinks.length ? audioState.sinks[0] : null;
    }
    function defaultSource() {
        if (!audioState || !audioState.sources) return null;
        for (let i = 0; i < audioState.sources.length; i++) {
            if (audioState.sources[i].isDefault) return audioState.sources[i];
        }
        return audioState.sources.length ? audioState.sources[0] : null;
    }
    function clamp100(v) { return Math.max(0, Math.min(100, v)); }
    function fmtElapsed(ms) {
        const total = Math.floor(ms / 1000);
        const m = Math.floor(total / 60);
        const s = total % 60;
        return m + ":" + (s < 10 ? "0" : "") + s;
    }
    readonly property int displayElapsedMs: {
        if (!presenterState) return 0;
        let ms = presenterState.elapsedMs || 0;
        if (presenterState.state === "running") ms += tickSeconds * 1000;
        return ms;
    }
    function powerClicked(actionName, warnText) {
        if (root.pendingPower !== actionName) {
            root.pendingPower = actionName;
            setMessage(warnText + " Click again to confirm.", true);
            return;
        }
        root.pendingPower = "";
        invoke("power.action", { action: actionName, confirm: true }, actionName + " sent");
    }

    Component.onCompleted: refresh()
    Connections {
        target: root.daemon
        function onPhase4StateChanged() { tickSeconds = 0; }
        function onPresenterChanged() { tickSeconds = 0; }
    }
    Timer {
        interval: 1000
        running: presenterState && presenterState.state === "running"
        repeat: true
        onTriggered: tickSeconds++
    }

    RowLayout {
        Layout.fillWidth: true
        SectionTitle {
            theme: root.theme
            title: "Controls"
            subtitle: "Audio, display, power and presenter — via the daemon only"
        }
        Item { Layout.fillWidth: true }
        ThemedButton {
            theme: root.theme
            label: "Refresh"
            variant: "ghost"
            onClicked: root.refresh()
        }
    }

    Text {
        textFormat: Text.PlainText
        Layout.fillWidth: true
        visible: root.message !== ""
        text: root.message
        color: root.messageIsError ? root.theme.error : root.theme.textMuted
        font.family: root.theme.fontFamily
        font.pixelSize: root.theme.fontSizeSmall
        wrapMode: Text.WordWrap
    }

    // ----- Audio -----
    Card {
        Layout.fillWidth: true
        theme: root.theme
        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Audio"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }
        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            visible: !root.audioState
            text: root.caps && !root.caps.input && !root.audioState ? "Audio controls unavailable (wpctl not detected)." : "Audio state unavailable."
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
        }
        RowLayout {
            Layout.fillWidth: true
            visible: !!root.audioState
            Text {
                textFormat: Text.PlainText
                Layout.fillWidth: true
                text: root.defaultSink() ? ("Output: " + root.defaultSink().name + " · " + (root.defaultSink().volume !== null && root.defaultSink().volume !== undefined ? root.defaultSink().volume + "%" : "volume unknown")) : "No output device"
                color: theme.textSecondary
                font.family: theme.fontFamily
                font.pixelSize: theme.fontSizeBody
                wrapMode: Text.WordWrap
            }
        }
        RowLayout {
            Layout.fillWidth: true
            visible: !!root.audioState
            spacing: 8
            ThemedButton { theme: root.theme; label: "Volume −5%"; enabled: !!root.defaultSink(); onClicked: { const s = root.defaultSink(); if (s) invoke("audio.setVolume", { value: clamp100((s.volume || 0) - 5) }, "Volume lowered"); } }
            ThemedButton { theme: root.theme; label: "Volume +5%"; enabled: !!root.defaultSink(); onClicked: { const s = root.defaultSink(); if (s) invoke("audio.setVolume", { value: clamp100((s.volume || 0) + 5) }, "Volume raised"); } }
            Item { Layout.fillWidth: true }
            ThemedButton {
                theme: root.theme
                label: root.defaultSource() && root.defaultSource().muted ? "Unmute mic" : "Mute mic"
                enabled: !!root.defaultSource()
                onClicked: { const m = root.defaultSource(); if (m) invoke("audio.setMicrophoneMuted", { muted: !m.muted }, m.muted ? "Microphone unmuted" : "Microphone muted"); }
            }
        }
        Repeater {
            model: root.audioState && root.audioState.sinks ? root.audioState.sinks : []
            delegate: RowLayout {
                required property var modelData
                Layout.fillWidth: true
                Text {
                    textFormat: Text.PlainText
                    Layout.fillWidth: true
                    text: modelData.name + (modelData.isDefault ? " (default)" : "")
                    color: root.theme.textSecondary
                    font.family: root.theme.fontFamily
                    font.pixelSize: root.theme.fontSizeSmall
                    elide: Text.ElideRight
                }
                ThemedButton {
                    theme: root.theme
                    label: "Use"
                    compact: true
                    enabled: !modelData.isDefault
                    onClicked: invoke("audio.setDefaultSink", { sinkIndex: modelData.index }, "Default output changed")
                }
            }
        }
    }

    // ----- Display -----
    Card {
        Layout.fillWidth: true
        theme: root.theme
        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Display"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }
        RowLayout {
            Layout.fillWidth: true
            spacing: 8
            Text {
                textFormat: Text.PlainText
                Layout.fillWidth: true
                text: root.displayState && root.displayState.builtinBrightness !== null && root.displayState.builtinBrightness !== undefined ? ("Built-in brightness: " + root.displayState.builtinBrightness + "%") : "Built-in brightness unavailable"
                color: theme.textSecondary
                font.family: theme.fontFamily
                font.pixelSize: theme.fontSizeBody
            }
            ThemedButton { theme: root.theme; label: "−"; enabled: root.displayState && root.displayState.builtinBrightness !== null && root.displayState.builtinBrightness !== undefined; onClicked: invoke("display.setBrightness", { level: clamp100((root.displayState.builtinBrightness || 0) - 10) }, "Brightness lowered") }
            ThemedButton { theme: root.theme; label: "+"; enabled: root.displayState && root.displayState.builtinBrightness !== null && root.displayState.builtinBrightness !== undefined; onClicked: invoke("display.setBrightness", { level: clamp100((root.displayState.builtinBrightness || 0) + 10) }, "Brightness raised") }
        }
        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            visible: !(root.displayState && root.displayState.externalMonitors && root.displayState.externalMonitors.length)
            text: "No external DDC/CI monitor detected (ddcutil reports none on this machine)."
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
        }
        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            visible: !root.caps || !root.caps.displayNightLight
            text: "Night light unavailable: hyprsunset is not installed."
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
        }
        RowLayout {
            Layout.fillWidth: true
            visible: root.caps && root.caps.displayNightLight
            spacing: 8
            Text {
                textFormat: Text.PlainText
                Layout.fillWidth: true
                text: root.displayState && root.displayState.nightLight && root.displayState.nightLight.enabled ? "Night light: on" : "Night light: off"
                color: theme.textSecondary
                font.family: theme.fontFamily
                font.pixelSize: theme.fontSizeBody
            }
            ThemedButton {
                theme: root.theme
                label: root.displayState && root.displayState.nightLight && root.displayState.nightLight.enabled ? "Turn off" : "Turn on"
                onClicked: invoke("display.setNightLight", { enabled: !(root.displayState && root.displayState.nightLight && root.displayState.nightLight.enabled) }, "Night light updated")
            }
        }
    }

    // ----- Power dock -----
    Card {
        Layout.fillWidth: true
        theme: root.theme
        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Power"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }
        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Restart and shutdown need a second click here and will terminate the connection."
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
        }
        RowLayout {
            Layout.fillWidth: true
            spacing: 8
            ThemedButton { theme: root.theme; label: "Lock"; onClicked: invoke("power.action", { action: "lock" }, "Lock sent") }
            ThemedButton { theme: root.theme; label: "Suspend"; onClicked: invoke("power.action", { action: "suspend" }, "Suspend sent") }
            ThemedButton { theme: root.theme; label: root.pendingPower === "restart" ? "Confirm restart" : "Restart"; variant: "danger"; onClicked: powerClicked("restart", "Restarting will terminate the connection.") }
            ThemedButton { theme: root.theme; label: root.pendingPower === "shutdown" ? "Confirm shutdown" : "Shutdown"; variant: "danger"; onClicked: powerClicked("shutdown", "Shutting down will terminate the connection.") }
        }
    }

    // ----- Presenter -----
    Card {
        Layout.fillWidth: true
        theme: root.theme
        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Presenter timer"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }
        RowLayout {
            Layout.fillWidth: true
            spacing: 8
            Text {
                textFormat: Text.PlainText
                Layout.fillWidth: true
                text: fmtElapsed(displayElapsedMs) + " · " + (presenterState ? presenterState.state : "—")
                color: theme.textSecondary
                font.family: theme.fontFamily
                font.pixelSize: theme.fontSizeBody
            }
            ThemedButton { theme: root.theme; label: "Start"; onClicked: invoke("presenter.start", {}, "Presenter started") }
            ThemedButton { theme: root.theme; label: "Pause"; onClicked: invoke("presenter.pause", {}, "Presenter paused") }
            ThemedButton { theme: root.theme; label: "Reset"; onClicked: invoke("presenter.reset", {}, "Presenter reset") }
        }
    }

    // ----- Remote input safety -----
    Card {
        Layout.fillWidth: true
        theme: root.theme
        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: "Remote input"
            color: theme.textPrimary
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeHeading
            font.weight: theme.weightMedium
        }
        Text {
            textFormat: Text.PlainText
            Layout.fillWidth: true
            text: {
                if (!state || !state.input) return "Input state unavailable.";
                const i = state.input;
                if (i.emergencyDisabled) return "Emergency-disabled. Re-enable below to allow phone input.";
                if (!i.available) return "No pointer/keyboard backend: ydotoold socket and/or wtype not available on this machine.";
                return i.enabled ? "Enabled for paired phones with the input permission." : "Disabled globally (default). Phones cannot inject input.";
            }
            color: theme.textMuted
            font.family: theme.fontFamily
            font.pixelSize: theme.fontSizeSmall
            wrapMode: Text.WordWrap
        }
        ThemedToggle {
            theme: root.theme
            label: "Allow remote input from phones"
            checked: daemon.settings && daemon.settings.phase4 ? daemon.settings.phase4.inputEnabled : false
            onToggled: function(value) {
                daemon.updateSettings({ phase4: { inputEnabled: value } }).then(function() {
                    return daemon.phase4Invoke("input.setEnabled", { enabled: value });
                }).then(function() {
                    setMessage(value ? "Remote input enabled" : "Remote input disabled", false);
                    refresh();
                }).catch(showError);
            }
        }
        RowLayout {
            Layout.fillWidth: true
            ThemedButton {
                theme: root.theme
                label: "Emergency disable input"
                variant: "danger"
                onClicked: daemon.emergencyDisableInput().then(function() {
                    setMessage("Remote input emergency-disabled", false);
                }).catch(showError)
            }
            Item { Layout.fillWidth: true }
        }
    }
}
