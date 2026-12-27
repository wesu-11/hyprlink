import QtQuick
import Quickshell
import Quickshell.Io

// Daemon bridge: one persistent Unix-socket connection to hyprlinkd.
//
// Frames are newline-delimited JSON. A socket read is not a frame, so a
// SplitParser reassembles them. The socket does not auto-reconnect in
// Quickshell 0.3.2: a timer re-assigns `connected` after a drop.
Scope {
    id: root

    readonly property string socketPath: {
        const runtime = Quickshell.env("XDG_RUNTIME_DIR");
        return runtime ? runtime + "/hyprlink/daemon.sock" : "";
    }

    property bool connected: false
    property bool registered: false
    property int revision: -1
    property var daemonStatus: null
    property var capabilities: null
    property var engine: null
    property var localsendStatus: null
    property var devices: []
    property var unconfirmed: []
    property var incoming: []
    property var transfers: []
    property var paired: []
    property var settings: null
    property var hyprland: null
    property var phase4State: null
    property var presenter: null
    property var pairing: null
    property var tlsInfo: null
    property string lastError: ""
    property var pending: ({})
    property int requestCounter: 0

    signal daemonEvent(string name, var data)

    function sendFrame(message) {
        const text = JSON.stringify(message);
        // The daemon rejects frames over 1 MiB; never send one.
        if (text.length > 1024 * 1024 - 1) {
            return false;
        }
        socket.write(text + "\n");
        socket.flush();
        return true;
    }

    function call(method, params, callback) {
        if (!socket.connected) {
            if (callback) callback(new Error("daemon is not connected"), null);
            return null;
        }
        const id = "qs-" + (++requestCounter);
        if (callback) pending[id] = callback;
        const sent = sendFrame({ v: 1, id: id, method: method, params: params === undefined ? {} : params });
        if (!sent) {
            if (callback) {
                delete pending[id];
                callback(new Error("request is too large for the daemon IPC frame limit"), null);
            }
            return null;
        }
        return id;
    }

    function request(method, params) {
        return new Promise(function(resolve, reject) {
            call(method, params, function(error, result) {
                if (error) reject(error);
                else resolve(result);
            });
        });
    }

    function failPending(message) {
        for (const id in pending) {
            const callback = pending[id];
            delete pending[id];
            callback(new Error(message), null);
        }
    }

    function handleFrame(line) {
        let message;
        try {
            message = JSON.parse(line);
        } catch (error) {
            lastError = "invalid frame from daemon";
            return;
        }
        if (message.event !== undefined) {
            handleEvent(message.event, message.data === undefined ? {} : message.data);
            return;
        }
        if (message.id !== undefined) {
            const callback = pending[message.id];
            if (callback === undefined) return;
            delete pending[message.id];
            if (message.ok === true) callback(null, message.result);
            else {
                const body = message.error || {};
                callback(new Error((body.code || "ERROR") + ": " + (body.message || "request failed")), null);
            }
        }
    }

    function applySnapshot(snapshot) {
        if (!snapshot || typeof snapshot.revision !== "number") return;
        if (snapshot.revision < revision) return;
        revision = snapshot.revision;
        engine = snapshot.engine || null;
        localsendStatus = snapshot.status || null;
        devices = snapshot.devices || [];
        unconfirmed = snapshot.unconfirmed || [];
        incoming = snapshot.incoming || [];
        transfers = snapshot.transfers || [];
    }

    function upsert(list, item, key) {
        const result = [];
        let replaced = false;
        for (let index = 0; index < list.length; index++) {
            if (list[index][key] === item[key]) {
                result.push(item);
                replaced = true;
            } else {
                result.push(list[index]);
            }
        }
        if (!replaced) result.push(item);
        return result;
    }

    function removeKey(list, key, value) {
        return list.filter(function(entry) { return entry[key] !== value; });
    }

    function handleEvent(name, data) {
        if (name === "state.snapshot") {
            applySnapshot(data);
        } else if (name === "localsend.engine.status") {
            if (data && data.revision >= revision) {
                engine = data.engine || null;
                localsendStatus = data.status || null;
                if (data.revision > revision) revision = data.revision;
            }
            // A reconnect may have happened while the UI stayed open: the
            // saved pairing list and artifacts belong to the new engine state.
            if (data && data.engine && data.engine.state === "connected") {
                refreshPaired();
            }
        } else if (name === "localsend.device.discovered" || name === "localsend.device.updated") {
            devices = upsert(devices, data, "fingerprint");
            unconfirmed = removeKey(unconfirmed, "fingerprint", data.fingerprint);
        } else if (name === "localsend.device.expired") {
            devices = removeKey(devices, "fingerprint", data.fingerprint);
            unconfirmed = removeKey(unconfirmed, "fingerprint", data.fingerprint);
        } else if (name === "localsend.incoming.request") {
            incoming = upsert(incoming, data, "requestId");
        } else if (name === "localsend.incoming.resolved") {
            incoming = removeKey(incoming, "requestId", data.requestId);
        } else if (name.indexOf("localsend.transfer.") === 0) {
            let next = upsert(transfers, data, "transferId");
            next.sort(function(left, right) { return right.startedEpochMs - left.startedEpochMs; });
            transfers = next.slice(0, 100);
        } else if (name === "pairing.overview") {
            pairing = data;
        } else if (name === "phone.device.paired" || name === "phone.device.revoked") {
            refreshPhone();
        } else if (name === "hyprland.snapshot") {
            hyprland = data;
        } else if (name === "hyprland.delta" && hyprland) {
            const next = Object.assign({}, hyprland);
            if (data.type === "activeWorkspace") {
                next.activeWorkspaceId = data.workspaceId;
                next.activeWorkspaceName = data.workspaceName;
            } else if (data.type === "focusedWindow") {
                next.focusedWindowAddress = data.address;
            } else if (data.type === "invalidated") {
                next.health = Object.assign({}, next.health, { lastError: data.reason });
            }
            next.revision = data.revision;
            hyprland = next;
        } else if (name === "presenter.changed") {
            presenter = data;
            if (phase4State) {
                const nextState = Object.assign({}, phase4State);
                nextState.presenter = data;
                phase4State = nextState;
            }
        }
        daemonEvent(name, data);
    }

    function refreshAll() {
        request("system.getStatus").then(function(result) {
            daemonStatus = result;
        }).catch(function(error) {
            lastError = String(error);
        });
        request("system.getCapabilities").then(function(result) {
            capabilities = result;
        }).catch(function(error) {
            lastError = String(error);
        });
        request("localsend.getSnapshot").then(function(result) {
            applySnapshot(result);
        }).catch(function(error) {
            lastError = String(error);
        });
        request("settings.get").then(function(result) {
            settings = result;
        }).catch(function(error) {
            lastError = String(error);
        });
        refreshPaired();
        refreshPhone();
    }

    function refreshPhone() {
        const phone = request("phone.getStatus").then(function(result) {
            pairing = result;
        }).catch(function(error) {
            lastError = String(error);
        });
        const desktop = request("hyprland.getSnapshot").then(function(result) {
            hyprland = result;
        }).catch(function(error) {
            lastError = String(error);
        });
        const tls = request("phone.getTlsInfo").then(function(result) {
            tlsInfo = result;
        }).catch(function(error) {
            lastError = String(error);
        });
        return Promise.all([phone, desktop, tls]);
    }

    function phoneSetEnabled(enabled) {
        return request("phone.setEnabled", { enabled: enabled }).then(function(result) {
            pairing = result;
            return result;
        });
    }

    function startPairing() {
        return request("pairing.start", {}).then(function(result) {
            return refreshPhone().then(function() { return result; });
        });
    }

    function cancelPairing() {
        return request("pairing.cancel", {}).then(function(result) {
            pairing = result;
            return result;
        });
    }

    function approveClaim(claimId) {
        return request("pairing.approve", { claimId: claimId }).then(function(result) {
            return refreshPhone().then(function() { return result; });
        });
    }

    function rejectClaim(claimId) {
        return request("pairing.reject", { claimId: claimId }).then(function(result) {
            pairing = result;
            return result;
        });
    }

    function revokePhone(deviceId) {
        return request("devices.revokePhone", { deviceId: deviceId }).then(function(result) {
            return refreshPhone().then(function() { return result; });
        });
    }

    function setPhonePermissions(deviceId, permissions) {
        return request("devices.setPermissions", {
            deviceId: deviceId,
            permissions: permissions
        }).then(function(result) {
            return refreshPhone().then(function() { return result; });
        });
    }

    function refreshPaired() {
        request("localsend.listPaired").then(function(result) {
            paired = result.devices || [];
        }).catch(function(error) {
            lastError = String(error);
        });
    }

    function refreshSettings() {
        return request("settings.get").then(function(result) {
            settings = result;
            return result;
        });
    }

    function updateSettings(patch) {
        return request("settings.update", patch).then(function(result) {
            settings = result;
            return result;
        });
    }

    function setDefaultPeer(fingerprint) {
        return request("localsend.setDefaultPeer", { fingerprint: fingerprint }).then(function(result) {
            return refreshSettings().then(function() { return result; });
        });
    }

    function pairDevice(fingerprint) {
        return request("localsend.pairDevice", { fingerprint: fingerprint }).then(function(result) {
            refreshPaired();
            return result;
        });
    }

    function forgetDevice(fingerprint) {
        return request("localsend.forgetDevice", { fingerprint: fingerprint }).then(function(result) {
            refreshPaired();
            return refreshSettings().then(function() { return result; });
        });
    }

    function decideIncoming(requestId, accept, fileIds) {
        const params = { requestId: requestId, accept: accept };
        if (fileIds !== undefined) params.fileIds = fileIds;
        return request("localsend.decideIncoming", params);
    }

    function sendSelectedFiles(fingerprint, paths) {
        return request("localsend.sendSelectedFiles", {
            target: { fingerprint: fingerprint },
            paths: paths
        });
    }

    function quickShareClipboard() {
        return request("localsend.quickShareClipboard", {});
    }

    function quickShareRecent(source) {
        return request("localsend.quickShareRecent", { source: source });
    }

    function quickShareArtifact(artifactId) {
        return request("localsend.quickShareArtifact", { artifactId: artifactId });
    }

    function cancelTransfer(transferId) {
        return request("localsend.cancelTransfer", { transferId: transferId });
    }

    function discover(host, port) {
        return request("localsend.discover", { host: host, port: port });
    }

    function refreshDiscovery() {
        return request("localsend.refreshDiscovery", {});
    }

    function openReceiveFolder() {
        return request("localsend.openReceiveFolder", {});
    }

    function listQuickShareArtifacts() {
        return request("localsend.listQuickShareArtifacts", {});
    }

    // Phase 4: desktop controls, remote input, presenter mode.
    function phase4Invoke(action, params) {
        return request("phase4.invoke", { action: action, params: params || {} });
    }

    function refreshPhase4State() {
        return request("phase4.getState", {}).then(function(result) {
            phase4State = result;
            if (result && result.presenter) presenter = result.presenter;
            return result;
        });
    }

    function emergencyDisableInput() {
        return phase4Invoke("input.emergencyDisable", {}).then(function(result) {
            return refreshPhase4State().then(function() { return result; });
        });
    }

    Socket {
        id: socket
        path: root.socketPath
        connected: root.socketPath !== ""

        parser: SplitParser {
            onRead: function(line) {
                root.handleFrame(line);
            }
        }

        onConnectedChanged: {
            root.connected = connected;
            if (connected) {
                retryTimer.stop();
                registerTimer.restart();
            } else {
                root.registered = false;
                root.engine = null;
                root.localsendStatus = null;
                root.failPending("daemon connection lost");
                retryTimer.restart();
            }
        }

        onError: function(error) {
            root.lastError = "daemon socket: " + error;
            retryTimer.restart();
        }
    }

    Timer {
        id: retryTimer
        interval: 1000
        repeat: false
        onTriggered: socket.connected = true
    }

    Timer {
        id: registerTimer
        interval: 50
        repeat: false
        onTriggered: {
            root.call("client.register", { role: "desktop-ui" }, function(error, result) {
                if (error) {
                    root.lastError = String(error);
                    return;
                }
                root.registered = true;
                root.refreshAll();
            });
        }
    }
}
