/**
 * `board setup --tailscale-serve` (§4.7): puts Tailscale's HTTPS proxy
 * (`tailscale serve`) in front of an engine that listens on `127.0.0.1`, on
 * the engine's machine, and sets the engine's `web_url` (§13.2) to the
 * machine's name on the tailnet. Never Tailscale Funnel, which is public.
 *
 * What is served already is kept: a port that serves anything but this engine
 * is left alone. `tailscale` is asked only for its state until the person
 * agrees to the one command that changes it.
 */
import {
  CONFIG_DEFAULTS,
  editTomlReport,
  type GlobalConfig,
  parseGlobalConfig,
} from "@herdr-board/core";
import { CliError } from "../client.ts";
import { shQuote, why } from "../commands/engine-install.ts";
import type { Asker } from "./ask.ts";
import { ask, askText, type Host } from "./hosts.ts";

/** The part of `tailscale status --json` (Go's `ipnstate.Status`) used here. */
interface TailscaleStatus {
  BackendState?: string;
  Self?: { DNSName?: string } | null;
  CertDomains?: string[] | null;
}

/** The part of `tailscale serve status --json` (Go's `ipn.ServeConfig`) used here. */
export interface ServeConfig {
  TCP?: Record<string, { HTTPS?: boolean }> | null;
  /** By `<host>:<port>`. */
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> | null }> | null;
  /** The `<host>:<port>` that Funnel puts on the public internet. */
  AllowFunnel?: Record<string, boolean> | null;
  /** What `tailscale serve` without `--bg` serves while it runs, by session. */
  Foreground?: Record<string, ServeConfig> | null;
}

/** What a port of the machine serves on the tailnet, compared with what the board wants. */
export type PortState = "free" | "ours" | "taken" | "funnel";

/**
 * What `port` serves: nothing, the engine at `target` (at `/` of `name`),
 * something else, or anything at all through Funnel. Tailscale Services have
 * addresses of their own, so they never take the machine's port.
 */
export function portState(
  config: ServeConfig | null,
  name: string,
  port: number,
  target: string,
): PortState {
  if (!config) return "free";
  const sessions = Object.values(config.Foreground ?? {});
  const onPort = (key: string) => key.endsWith(`:${port}`);
  const funnel = (c: ServeConfig) =>
    Object.entries(c.AllowFunnel ?? {}).some(([key, on]) => on && onPort(key));
  if ([config, ...sessions].some(funnel)) return "funnel";
  const serves = (c: ServeConfig) =>
    c.TCP?.[port] !== undefined || Object.keys(c.Web ?? {}).some(onPort);
  // One in the foreground ends with its terminal: never the board's.
  if (sessions.some(serves)) return "taken";
  if (!serves(config)) return "free";
  const root = config.Web?.[`${name}:${port}`]?.Handlers?.["/"]?.Proxy;
  return config.TCP?.[port]?.HTTPS === true && sameTarget(root, target) ? "ours" : "taken";
}

function sameTarget(proxy: string | undefined, target: string): boolean {
  if (proxy === undefined) return false;
  return proxy.replace(/\/$/, "").replace("//localhost:", "//127.0.0.1:") === target;
}

/** The HTTPS origin of `name` at `port`, as browsers write it (without 443). */
function originOf(name: string, port: number): string {
  return new URL(`https://${name}:${port}`).origin;
}

/** Finds `tailscale` (also where macOS has it, outside a plain SSH shell's `PATH`), then asks its state. */
const LOOK = `ts=$(command -v tailscale || true)
for f in /usr/local/bin/tailscale /opt/homebrew/bin/tailscale /Applications/Tailscale.app/Contents/MacOS/Tailscale; do
  if [ -z "$ts" ] && [ -x "$f" ]; then ts="$f"; fi
done
echo "$ts"
[ -n "$ts" ] || exit 0
"$ts" status --json --peers=false </dev/null
`;

export interface ServeOptions {
  host: Host;
  /** `config.toml` there, as a word of a shell script. */
  config: string;
  /** How messages name that file. */
  configName: string;
  asker: Asker;
}

/**
 * Sets `tailscale serve` and `web_url` up on the engine's machine, each with
 * a yes; the engine reads `web_url` when it next starts. Returns the web
 * board's address when both are in place. What stands in the way is said, and
 * left to do: nothing is changed then.
 */
export async function setUpServe(options: ServeOptions): Promise<string | undefined> {
  const { asker, host } = options;
  let served: Served = { is: "no" };
  try {
    return await serve(options, (now) => {
      served = now;
    });
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    const rest = "once that is settled, run board setup again with --tailscale-serve";
    asker.fail(rest);
    const { is, origin } = served as Served;
    const state = {
      no: "tailscale serve isn't set up",
      unknown: `tailscale serve ran on ${host.name}, and may lead ${origin} to the engine by now (tailscale serve status there says), but web_url isn't set`,
      yes: `tailscale serve on ${host.name} leads ${origin} to the engine, but setup couldn't set web_url, without which signing in there is refused`,
    }[is];
    asker.say(`Failed: ${state}: ${error.message}\nTo do it by hand:\n    ${rest}`);
    return undefined;
  }
}

/** Whether `tailscale serve` leads `origin` to the engine; `unknown` once it ran and its state can't be read. */
interface Served {
  is: "no" | "unknown" | "yes";
  origin?: string;
}

/** `onServed` is told each change of whether it serves. */
async function serve(
  options: ServeOptions,
  onServed: (served: Served) => void,
): Promise<string | undefined> {
  const { host, config, configName, asker } = options;
  const text = await askText(host, `cat ${config}\n`, "reading the engine's config");
  const global = configOf(text, configName, host);
  const target = proxyTarget(global, configName, host);
  const { program, name } = await tailnetName(host);

  // A web_url of this machine set by hand names the port to use.
  const current = global.web_url === undefined ? undefined : new URL(global.web_url);
  if (current && current.hostname !== name) {
    throw new CliError(
      `${configName} on ${host.name} has web_url = ${JSON.stringify(global.web_url)}, but the machine's name on the tailnet is ${name}; remove web_url there, or correct it`,
    );
  }
  const port = current ? Number(current.port || "443") : 443;
  const origin = originOf(name, port);

  const line = `web_url = ${JSON.stringify(origin)}`;
  const withWebUrl = (text: string, global: GlobalConfig): string => {
    const edited = editTomlReport(text, { ...global, web_url: origin });
    if (edited.rewritten || !parseGlobalConfig(edited.text).ok) {
      throw new CliError(
        `can't add web_url to ${configName} on ${host.name} without rewriting the file; add ${line} at its top by hand`,
      );
    }
    return edited.text;
  };
  // Before tailscale serve runs: it is no use without web_url.
  if (current === undefined) withWebUrl(text, global);

  /** What the port serves now; throws when that must stay. */
  const usablePort = async (): Promise<"free" | "ours"> => {
    const state = portState(await serveConfig(host, program), name, port, target);
    if (state === "funnel") {
      throw new CliError(
        `port ${port} of ${host.name} is on the public internet through Tailscale Funnel, where the board must never be; it is left as it is. Look at it with tailscale funnel status and turn it off, or give the board another port: ${otherPort(name, port, configName)}`,
      );
    }
    if (state === "taken") {
      throw new CliError(
        `tailscale serve on ${host.name} serves something else on port ${port} already; it is left as it is. Look at it with tailscale serve status and turn it off, or give the board another port: ${otherPort(name, port, configName)}`,
      );
    }
    return state;
  };
  if ((await usablePort()) === "ours") {
    asker.say(`tailscale serve on ${host.name} leads ${origin} to the engine already.`);
  } else {
    const shown = program.includes("/") && !program.endsWith("/tailscale") ? program : "tailscale";
    const command = `${shown} serve --bg --https=${port} ${target}`;
    asker.say(
      `tailscale serve on ${host.name} puts the web board at ${origin}, for your tailnet only: every device and person the tailnet lets reach ${host.name} can open its sign-in page.`,
    );
    const byHand = `on ${host.local ? "this machine" : host.name}: ${command}; then run board setup again with --tailscale-serve`;
    if (!(await asker.confirm(`Run it on ${host.name}?`, command, byHand))) return undefined;
    // The question may have waited long: the port can be in use by now.
    await usablePort();
    onServed({ is: "unknown", origin });
    const result = await host.run(
      `${shQuote(program)} serve --bg --https=${port} ${shQuote(target)} </dev/null\n`,
      { step: `Starting tailscale serve on ${host.name}`, timeoutMs: 60_000 },
    );
    // What it serves decides, not its exit code: it can end with 0 without
    // serving (when the tailnet has yet to allow it, it only prints where
    // to), and a lost connection says nothing.
    const after = portState(await serveConfig(host, program), name, port, target);
    if (after !== "ours") {
      onServed({ is: "no" });
      throw new CliError(
        `tailscale serve on ${host.name} ${result.code === 0 ? "ended without serving the engine" : "failed"}: ${why(result)}`,
      );
    }
    asker.say(`${origin} leads to the engine on ${host.name}.`);
  }
  onServed({ is: "yes", origin });

  if (current?.origin === origin) {
    asker.say(`Kept ${configName} (web_url = ${origin}).`);
    return origin;
  }
  asker.say(
    `The engine takes the web board's sign-ins from that address once ${configName} on ${host.name} names it:`,
  );
  const byHand = `add to the top of ${configName} on ${host.name}: ${line}; then restart the engine`;
  if (!(await asker.confirm(`Add it to ${configName} on ${host.name}?`, line, byHand))) {
    return undefined;
  }
  // The file as it is now: a setting changed since the start is kept.
  const latest = await askText(host, `cat ${config}\n`, "reading the engine's config");
  const now = configOf(latest, configName, host);
  if (now.web_url !== global.web_url || proxyTarget(now, configName, host) !== target) {
    throw new CliError(
      `web_url or bind in ${configName} on ${host.name} changed meanwhile; it is left as it is`,
    );
  }
  const written = await host.run(replaceFileScript(config, latest, withWebUrl(latest, now)), {
    step: `Changing the engine's config on ${host.name}`,
  });
  if (written.code === CHANGED_MEANWHILE) {
    throw new CliError(
      `${configName} on ${host.name} changed just as it was written; it is left as it is`,
    );
  }
  if (written.code !== 0) {
    throw new CliError(`changing the engine's config on ${host.name} failed: ${why(written)}`);
  }
  asker.say(`Added web_url to ${configName}.`);
  return origin;
}

/** What {@link replaceFileScript} exits with for a file that isn't `before` any more. */
const CHANGED_MEANWHILE = 75;

/**
 * Shell lines that replace the text `before` of `file` (a word of a shell
 * script) with `after`: in one rename, so its readers (the engine watches it)
 * never see a part. A symbolic link stays, and its target is replaced; the
 * permissions stay too. The temporary file's name is one the engine removes at
 * its start, should this be cut short. The shell compares the texts itself (the
 * `x` keeps their last line ends), for a machine without `cmp`.
 */
export function replaceFileScript(file: string, before: string, after: string): string {
  return `set -e
f=${file}
hops=0
while [ -L "$f" ]; do
  hops=$((hops + 1))
  if [ "$hops" -gt 40 ]; then echo "too many levels of symbolic links" >&2; exit 1; fi
  to=$(readlink "$f")
  case "$to" in
    /*) f="$to" ;;
    *) f="$(dirname "$f")/$to" ;;
  esac
done
new="$(dirname "$f")/.$(basename "$f").$$.board-tmp"
trap 'rm -f "$new"' EXIT
mode=$(stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f")
(umask 077; printf %s ${shQuote(after)} > "$new")
chmod "$mode" "$new"
now=$(cat "$f" && echo x)
[ "$now" = ${shQuote(`${before}x`)} ] || exit ${CHANGED_MEANWHILE}
mv -f "$new" "$f"
`;
}

function otherPort(name: string, port: number, configName: string): string {
  const other = port === 8443 ? 10443 : 8443;
  return `web_url = ${JSON.stringify(originOf(name, other))} at the top of ${configName}`;
}

/** The engine's config there, from its text. */
export function configOf(text: string, configName: string, host: Host): GlobalConfig {
  const result = parseGlobalConfig(text);
  if (result.ok) return result.value;
  const issues = result.issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message));
  throw new CliError(`${configName} on ${host.name} is invalid: ${issues.join("; ")}`);
}

/**
 * The port of a `bind` that `tailscale serve` reaches: on `127.0.0.1` itself.
 * `localhost` isn't it: an engine there may listen on `::1` only (it does on
 * macOS). Nor is port 0, which is another one at each start.
 */
export function servablePort(bind: string): number | undefined {
  const port = Number(/^127\.0\.0\.1:(\d+)$/.exec(bind)?.[1] ?? 0);
  return port === 0 ? undefined : port;
}

/** The `bind` to have instead of one {@link servablePort} refuses. */
export function servableBind(bind: string): string {
  const port = Number(/:(\d+)$/.exec(bind)?.[1] ?? 0);
  return port === 0 ? CONFIG_DEFAULTS.bind : `127.0.0.1:${port}`;
}

/**
 * Where the proxy finds the engine: plain HTTP on 127.0.0.1, the form
 * `tailscale serve` documents. Throws for an engine on another address, or
 * one that serves HTTPS itself.
 */
export function proxyTarget(global: GlobalConfig, configName: string, host: Host): string {
  const bind = global.bind ?? CONFIG_DEFAULTS.bind;
  const port = servablePort(bind);
  if (port === undefined) {
    throw new CliError(
      `the engine on ${host.name} listens on ${bind}, not on 127.0.0.1, where tailscale serve reaches it; set bind = "${servableBind(bind)}" in ${configName} there and restart the engine (other machines then need a tunnel to it), or use its address without tailscale serve`,
    );
  }
  if (global.tls_cert) {
    throw new CliError(
      `the engine on ${host.name} serves HTTPS itself (tls_cert), and tailscale serve would need plain HTTP on 127.0.0.1; remove tls_cert and tls_key from ${configName} there`,
    );
  }
  return `http://127.0.0.1:${port}`;
}

/** The machine's name on the tailnet, once Tailscale runs there and can serve HTTPS. */
async function tailnetName(host: Host): Promise<{ program: string; name: string }> {
  const looked = await ask(host, LOOK, {
    step: `Asking Tailscale on ${host.name} for its state`,
    mayFail: true,
  });
  const at = looked.stdout.indexOf("\n");
  const program = looked.stdout.slice(0, at).trim();
  if (looked.code === 0 && program === "") {
    throw new CliError(
      `Tailscale isn't installed on ${host.name} (no tailscale command); install it (https://tailscale.com/download) and sign in with tailscale up`,
    );
  }
  if (looked.code !== 0) {
    throw new CliError(`Tailscale on ${host.name} doesn't answer: ${why(looked)}`);
  }
  const status = fromJson<TailscaleStatus>(looked.stdout.slice(at + 1), "tailscale status", host);
  const state = status?.BackendState;
  if (state !== "Running") {
    const fix =
      state === "NeedsMachineAuth"
        ? "an admin of the tailnet must approve the machine"
        : "sign in or start it there with tailscale up";
    throw new CliError(
      `Tailscale on ${host.name} isn't connected (${state ?? "no state"}); ${fix}`,
    );
  }
  const name = (status?.Self?.DNSName ?? "").replace(/\.$/, "").toLowerCase();
  if (name === "" || !(status?.CertDomains ?? []).some((d) => d.toLowerCase() === name)) {
    throw new CliError(
      `HTTPS certificates are off for the tailnet of ${host.name}; turn on MagicDNS and HTTPS Certificates on the DNS page of Tailscale's admin console (https://login.tailscale.com/admin/dns)`,
    );
  }
  return { program, name };
}

async function serveConfig(host: Host, program: string): Promise<ServeConfig | null> {
  const out = await askText(
    host,
    `${shQuote(program)} serve status --json </dev/null\n`,
    "reading what tailscale serve serves",
  );
  return fromJson<ServeConfig>(out, "tailscale serve status", host);
}

function fromJson<T>(text: string, what: string, host: Host): T | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  // `null` is Go's empty config.
  if (value === null || (typeof value === "object" && !Array.isArray(value))) return value as T;
  throw new CliError(`${what} --json on ${host.name} didn't print JSON`);
}
