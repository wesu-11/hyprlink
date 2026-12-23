import pkg from "../package.json" with { type: "json" };

/** Daemon version, taken from package.json so it cannot drift. */
export const DAEMON_VERSION: string = pkg.version;
