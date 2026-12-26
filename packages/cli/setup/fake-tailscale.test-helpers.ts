/**
 * A fake `tailscale` command, for tests: they never call the real one. It
 * keeps its serve config in `$HOME/.tailscale/serve.json`, in the shape of
 * Go's `ipn.ServeConfig`, and logs every call to `$HOME/.tailscale/log`.
 * `fail` there makes `serve --bg` fail with its text; `noop` makes it print
 * its text and end with 0 without serving, as it does on a tailnet that has
 * yet to allow serve. (`curl` is what a test's fake `curl` prints.)
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const TAILNET_NAME = "homelab.tailnet.example";

const SCRIPT = `#!/bin/sh
d="$HOME/.tailscale"
echo "$*" >> "$d/log"
case "$*" in
  "status --json --peers=false")
    if [ -f "$d/down" ]; then cat "$d/down" >&2; exit 1; fi
    cat "$d/status.json" ;;
  "serve status --json") cat "$d/serve.json" ;;
  "serve --bg --https="*)
    if [ -f "$d/fail" ]; then cat "$d/fail" >&2; exit 1; fi
    if [ -f "$d/noop" ]; then cat "$d/noop"; exit 0; fi
    port=$(echo "$3" | cut -d= -f2)
    printf '{"TCP":{"%s":{"HTTPS":true}},"Web":{"${TAILNET_NAME}:%s":{"Handlers":{"/":{"Proxy":"%s"}}}}}' "$port" "$port" "$4" > "$d/serve.json" ;;
  *) echo "fake tailscale: unexpected: $*" >&2; exit 2 ;;
esac
`;

export const RUNNING = {
  BackendState: "Running",
  Self: { DNSName: `${TAILNET_NAME}.` },
  CertDomains: [TAILNET_NAME] as string[] | null,
};

export interface FakeTailscale {
  /** Every call that could change something. */
  changes(): Promise<string[]>;
  calls(): Promise<string[]>;
  write(
    file: "status.json" | "serve.json" | "down" | "fail" | "noop" | "curl",
    text: string,
  ): Promise<void>;
}

/** Puts the fake in `bin`, for the machine whose home folder is `home`. */
export async function fakeTailscale(bin: string, home: string): Promise<FakeTailscale> {
  const dir = join(home, ".tailscale");
  await mkdir(dir, { recursive: true });
  await writeFile(join(bin, "tailscale"), SCRIPT, { mode: 0o755 });
  await writeFile(join(dir, "status.json"), JSON.stringify(RUNNING));
  await writeFile(join(dir, "serve.json"), "null\n");
  const calls = async () =>
    (await readFile(join(dir, "log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  return {
    calls,
    changes: async () => (await calls()).filter((c) => !c.includes("status")),
    write: (file, text) => writeFile(join(dir, file), text),
  };
}
