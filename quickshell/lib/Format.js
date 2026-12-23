.pragma library

function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return value + " B";
    const units = ["KiB", "MiB", "GiB", "TiB"];
    let scaled = value;
    let unit = -1;
    while (scaled >= 1024 && unit < units.length - 1) {
        scaled /= 1024;
        unit += 1;
    }
    return scaled.toFixed(scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2) + " " + units[unit];
}

function formatSpeed(bytesPerSecond) {
    return formatBytes(bytesPerSecond) + "/s";
}

function shortFingerprint(fingerprint) {
    if (!fingerprint) return "no fingerprint";
    const text = String(fingerprint);
    return text.length <= 16 ? text : text.slice(0, 8) + "…" + text.slice(-8);
}

function urlToPath(url) {
    let text = String(url);
    if (text.indexOf("file://") === 0) text = text.slice(7);
    try {
        return decodeURIComponent(text);
    } catch (error) {
        return text;
    }
}

function percent(transferred, total) {
    if (!total) return 0;
    return Math.max(0, Math.min(1, Number(transferred) / Number(total)));
}

function stateLabel(state) {
    switch (state) {
        case "waiting_approval": return "waiting";
        case "active": return "active";
        case "completed": return "completed";
        case "failed": return "failed";
        case "cancelled": return "cancelled";
        default: return String(state);
    }
}
