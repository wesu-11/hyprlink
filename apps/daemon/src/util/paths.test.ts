import { describe, expect, test } from "bun:test";
import {
  InvalidRuntimeDirError,
  MissingRuntimeDirError,
  resolvePaths,
} from "./paths.ts";

describe("resolvePaths", () => {
  test("rejects a missing XDG_RUNTIME_DIR", () => {
    expect(() => resolvePaths({})).toThrow(MissingRuntimeDirError);
  });

  test("rejects a relative XDG_RUNTIME_DIR", () => {
    expect(() => resolvePaths({ XDG_RUNTIME_DIR: "run/user/1000" })).toThrow(
      InvalidRuntimeDirError,
    );
  });

  test("resolves sockets and config under absolute roots", () => {
    const paths = resolvePaths({
      XDG_RUNTIME_DIR: "/run/user/1000",
      HOME: "/home/u",
    });
    expect(paths.runtimeDir).toBe("/run/user/1000/hyprlink");
    expect(paths.daemonSocket).toBe("/run/user/1000/hyprlink/daemon.sock");
    expect(paths.engineSocket).toBe("/run/user/1000/hyprlink/localsend.sock");
    expect(paths.configFile).toBe("/home/u/.config/hyprlink/config.toml");
  });
});
