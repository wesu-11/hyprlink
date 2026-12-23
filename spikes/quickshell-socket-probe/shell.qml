import QtQuick
import Quickshell
import Quickshell.Io

SocketServer {
    id: server
    active: true
    path: "/tmp/opencode/qsprobe/sock.sock"
    handler: Socket {
        id: h
        onConnectedChanged: console.log("conn changed connected=" + connected)
        parser: SplitParser {
            splitMarker: "\n"
            onRead: function (data) { console.log("GOTFRAME:" + data) }
        }
    }
}
