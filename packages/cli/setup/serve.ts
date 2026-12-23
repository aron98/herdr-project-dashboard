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
import type { Host } from "./hosts.ts";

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
  const { asker } = options;
  try {
    return await serve(options);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    const rest = "once that is settled, run board setup again with --tailscale-serve";
    asker.fail(rest);
    asker.say(
      `Failed: tailscale serve isn't set up: ${error.message}\nTo do it by hand:\n    ${rest}`,
    );
    return undefined;
  }
}

async function serve(options: ServeOptions): Promise<string | undefined> {
  const { host, config, configName, asker } = options;
  const text = await host.sh(`cat ${config}\n`, "reading the engine's config");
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
  if (state === "ours") {
    asker.say(`tailscale serve on ${host.name} leads ${origin} to the engine already.`);
  } else {
    const shown = program.includes("/") && !program.endsWith("/tailscale") ? program : "tailscale";
    const command = `${shown} serve --bg --https=${port} ${target}`;
    asker.say(
      `tailscale serve on ${host.name} puts the web board at ${origin}, for your tailnet only: every device and person the tailnet lets reach ${host.name} can open its sign-in page.`,
    );
    const byHand = `on ${host.local ? "this machine" : host.name}: ${command}; then run board setup again with --tailscale-serve`;
    if (!(await asker.confirm(`Run it on ${host.name}?`, command, byHand))) return undefined;
    const result = await host.run(
      `${shQuote(program)} serve --bg --https=${port} ${shQuote(target)} </dev/null\n`,
      { step: `Starting tailscale serve on ${host.name}`, timeoutMs: 60_000 },
    );
    if (result.code !== 0) {
      throw new CliError(`tailscale serve on ${host.name} failed: ${why(result)}`);
    }
    // It can end with 0 without serving: when the tailnet has yet to allow
    // it, it only prints where to.
    const after = portState(await serveConfig(host, program), name, port, target);
    if (after !== "ours") {
      throw new CliError(
        `tailscale serve on ${host.name} ended without serving the engine: ${why(result)}`,
      );
    }
    asker.say(`${origin} leads to the engine on ${host.name}.`);
  }

  if (current?.origin === origin) {
    asker.say(`Kept ${configName} (web_url = ${origin}).`);
    return origin;
  }
  const line = `web_url = ${JSON.stringify(origin)}`;
  const edited = editTomlReport(text, { ...global, web_url: origin });
  if (edited.rewritten || !parseGlobalConfig(edited.text).ok) {
    throw new CliError(
      `can't add it to ${configName} on ${host.name} without rewriting the file; add ${line} at its top by hand`,
    );
  }
  asker.say(
    `The engine takes the web board's sign-ins from that address once ${configName} on ${host.name} names it:`,
  );
  const byHand = `add to the top of ${configName} on ${host.name}: ${line}; then restart the engine`;
  if (!(await asker.confirm(`Add it to ${configName} on ${host.name}?`, line, byHand))) {
    return undefined;
  }
  // Written through the file, so a link and its permissions stay.
  await host.sh(
    `set -e\nf=${config}\n(umask 077; printf %s ${shQuote(edited.text)} > "$f.new")\n` +
      `cat "$f.new" > "$f"\nrm -f "$f.new"\n`,
    "changing the engine's config",
  );
  asker.say(`Added web_url to ${configName}.`);
  return origin;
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
 * Where the proxy finds the engine: plain HTTP on 127.0.0.1, the form
 * `tailscale serve` documents. Throws for an engine on another address, or
 * one that serves HTTPS itself.
 */
export function proxyTarget(global: GlobalConfig, configName: string, host: Host): string {
  const bind = global.bind ?? CONFIG_DEFAULTS.bind;
  const port = /^(?:127\.0\.0\.1|localhost):(\d+)$/.exec(bind)?.[1];
  if (port === undefined) {
    throw new CliError(
      `the engine on ${host.name} listens on ${bind}, not on 127.0.0.1, where tailscale serve reaches it; set bind = "127.0.0.1:7317" in ${configName} there (other machines then need a tunnel to it), or use its address without tailscale serve`,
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
  const looked = await host.run(LOOK, {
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
  const out = await host.sh(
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
