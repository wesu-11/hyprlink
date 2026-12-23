import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Regression test against the production-transformed module, not the source.
 *
 * Chrome's Window.fetch brand check is reproduced explicitly because Bun's
 * fetch accepts any receiver: the bug only appears in a browser.
 */

interface BuiltApi {
  PhoneApi: new (baseUrl?: string) => {
    pairInfo(): Promise<{ serverName: string }>;
  };
}

function brandCheckedFetch(): typeof fetch {
  return function brandChecked(this: unknown, input: RequestInfo | URL): Promise<Response> {
    if (this !== globalThis) {
      throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
    }
    return Promise.resolve(
      new Response(
        JSON.stringify({
          apiVersion: 1,
          serverName: "HyprLink",
          caFingerprintSha256: "a".repeat(64),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  } as typeof fetch;
}

test("the production bundle calls fetch with the global receiver", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-pwa-build-"));
  const original = globalThis.fetch;
  try {
    const result = await Bun.build({
      entrypoints: [join(import.meta.dir, "api.ts")],
      outdir: dir,
      target: "browser",
      format: "esm",
      minify: true,
    });
    expect(result.success).toBe(true);
    const output = result.outputs.find((entry) => entry.path.endsWith(".js"));
    expect(output).toBeDefined();

    const built = (await import(
      `${pathToFileURL(output!.path).href}?test=${Date.now()}`
    )) as unknown as BuiltApi;

    (globalThis as { fetch: unknown }).fetch = brandCheckedFetch();
    const api = new built.PhoneApi("");
    expect((await api.pairInfo()).serverName).toBe("HyprLink");
  } finally {
    (globalThis as { fetch: unknown }).fetch = original;
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
