import pkg from "../package.json" with { type: "json" };

/** CLI version, taken from package.json so it cannot drift. */
export const CLI_VERSION: string = pkg.version;
