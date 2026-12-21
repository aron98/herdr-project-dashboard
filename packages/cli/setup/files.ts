/**
 * The files guided setup writes (§4.7): SSH tunnel services (a systemd user
 * unit or a launchd agent), the restricted `authorized_keys` lines their keys
 * get, the `[nodes.<name>]` section of a worker, and the `PATH` line for
 * `~/.bashrc`. Pure functions: what they return is shown to the person
 * before anything is written.
 */

/** The engine's port when the config doesn't name one (§12.1). */
export const DEFAULT_PORT = 7317;

/** One forward of a tunnel: `listen` (`ip:port`) on one end, to `to` (`ip:port`) on the other. */
export interface Forward {
  listen: string;
  to: string;
}

/** An SSH tunnel kept open by the service manager. */
export interface Tunnel {
  /** What the tunnel is for; names its service (`board-tunnel-<id>`). */
  id: string;
  /** Where ssh connects: a host, `user@host` or a `Host` of `~/.ssh/config`. */
  host: string;
  /** A `ProxyCommand` ssh needs to reach `host` (AWS SSM's, say), if any. */
  proxy?: string;
  /** The private key, an absolute path. */
  key: string;
  /** `-L`: listens here, connects there. */
  local: Forward[];
  /** `-R`: listens there, connects here. */
  remote: Forward[];
}

/** The service name of a tunnel: `board-tunnel-<id>` (systemd) or its launchd label. */
export function tunnelService(id: string, os: string): string {
  return os === "Darwin" ? `dev.herdr.board-tunnel.${id}` : `board-tunnel-${id}`;
}

/** Where a tunnel's service file goes, from the home folder. */
export function tunnelServicePath(id: string, os: string): string {
  return os === "Darwin"
    ? `Library/LaunchAgents/${tunnelService(id, os)}.plist`
    : `.config/systemd/user/${tunnelService(id, os)}.service`;
}

/** Where a tunnel's key goes, from the home folder. */
export function tunnelKeyPath(id: string): string {
  return `.ssh/board-tunnel-${id}`;
}

/**
 * The ssh command line of a tunnel. It never asks anything (`BatchMode`),
 * uses only its own key, fails when a forward can't be set up (so the service
 * manager tries again), gives up on a connection that doesn't answer
 * within 20 s, and notices a dead connection within about 45 s, so after
 * sleep or an outage it is back within about a minute (the service manager
 * starts it again 10 s after it ends).
 * Every listening address is explicit: sshd's `permitlisten` treats a
 * forward without one (`localhost`) differently from `127.0.0.1`.
 */
export function tunnelArgv(tunnel: Tunnel, ssh: string): string[] {
  checkId(tunnel.id);
  const argv = [
    ssh,
    "-N",
    "-i",
    tunnel.key,
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "BatchMode=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ConnectTimeout=20",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
  ];
  if (tunnel.proxy) argv.push("-o", `ProxyCommand=${checkProxy(tunnel.proxy)}`);
  for (const f of tunnel.local) argv.push("-L", `${checkAddress(f.listen)}:${checkAddress(f.to)}`);
  for (const f of tunnel.remote) argv.push("-R", `${checkAddress(f.listen)}:${checkAddress(f.to)}`);
  argv.push("--", checkHost(tunnel.host));
  return argv;
}

/**
 * The tunnel a service file written by {@link tunnelServiceFile} keeps open:
 * its host, `ProxyCommand` and forwards, read back from its command line.
 * `undefined` for a file that isn't one.
 */
export function parseTunnelService(
  text: string,
): Pick<Tunnel, "host" | "proxy" | "local" | "remote"> | undefined {
  const argv = serviceArgv(text);
  if (!argv) return undefined;
  const end = argv.indexOf("--");
  const host = end === -1 ? undefined : argv[end + 1];
  if (!host) return undefined;
  const tunnel: Pick<Tunnel, "host" | "proxy" | "local" | "remote"> = {
    host,
    local: [],
    remote: [],
  };
  for (let i = 0; i < end; i++) {
    const word = argv[i] as string;
    const next = argv[i + 1] ?? "";
    if (word === "-o" && next.startsWith("ProxyCommand=")) {
      tunnel.proxy = next.slice("ProxyCommand=".length);
    } else if (word === "-L" || word === "-R") {
      const m = /^(\d{1,3}(?:\.\d{1,3}){3}:\d+|localhost:\d+):(.+)$/.exec(next);
      if (m)
        (word === "-L" ? tunnel.local : tunnel.remote).push({
          listen: m[1] as string,
          to: m[2] as string,
        });
    }
  }
  return tunnel;
}

/**
 * The command line a launchd agent (`ProgramArguments`, or `Program`) or
 * systemd unit (`ExecStart=`) runs.
 */
export function serviceArgv(text: string): string[] | undefined {
  return text.includes("<plist") ? plistArguments(text) : systemdExecStart(text);
}

/**
 * A systemd unit's lines as systemd reads them: a line ending in `\` goes on
 * on the next (the two joined with a space, comment lines between them
 * skipped), and blank lines and comments (`#`, `;`) are dropped.
 */
function systemdLines(text: string): string[] {
  const lines: string[] = [];
  let pending: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const comment = /^[#;]/.test(line);
    if (pending === undefined && (line === "" || comment)) continue;
    if (pending !== undefined && comment) continue;
    const joined = pending === undefined ? line : `${pending} ${line}`;
    // An odd number of backslashes at the end continues the line.
    if ((/\\+$/.exec(joined)?.[0].length ?? 0) % 2 === 1 && line !== "") {
      pending = joined.slice(0, -1).trimEnd();
      continue;
    }
    pending = undefined;
    lines.push(joined);
  }
  if (pending !== undefined) lines.push(pending);
  return lines;
}

/**
 * The words of a systemd unit's first `ExecStart=` (in `[Service]`; an empty
 * one resets it), unquoted and with its `Environment=` variables put in as
 * systemd does: `${NAME}` inside a word, `$NAME` alone split into words.
 * Specifiers other than `%%` (`%h`, `%i` …) stay as they are: they never
 * stand for a port. `EnvironmentFile=` and drop-ins aren't read.
 */
function systemdExecStart(text: string): string[] | undefined {
  let section = "";
  let exec: string | undefined;
  const env = new Map<string, string>();
  for (const line of systemdLines(text)) {
    if (/^\[.*\]$/.test(line)) {
      section = line;
      continue;
    }
    const m = /^([A-Za-z]+)\s*=\s*(.*)$/.exec(line);
    if (!m || (section !== "" && section !== "[Service]")) continue;
    const [, key, value = ""] = m;
    if (key === "ExecStart") {
      if (value === "") exec = undefined;
      else exec ??= value;
    } else if (key === "Environment") {
      for (const assignment of systemdWords(value, new Map())) {
        const at = assignment.indexOf("=");
        if (at > 0) env.set(assignment.slice(0, at), assignment.slice(at + 1));
      }
    }
  }
  if (exec === undefined) return undefined;
  // A prefix such as `-` (failure ignored) or `@` isn't part of the command.
  return systemdWords(exec.replace(/^[-@:+!|]+/, ""), env);
}

/** The words of a systemd command line: quoted, escaped and with variables as systemd reads them. */
function systemdWords(line: string, env: Map<string, string>): string[] {
  const words: string[] = [];
  const space = (c: string | undefined) => c === " " || c === "\t";
  let i = 0;
  while (i < line.length) {
    if (space(line[i])) {
      i++;
      continue;
    }
    const start = i;
    let word = "";
    let quote: string | undefined;
    while (i < line.length && (quote !== undefined || !space(line[i]))) {
      const c = line[i] as string;
      if (quote === undefined && (c === '"' || c === "'")) {
        quote = c;
        i++;
      } else if (c === quote) {
        quote = undefined;
        i++;
      } else if (c === "\\" && i + 1 < line.length) {
        const next = line[i + 1] as string;
        word += next === "n" ? "\n" : next === "t" ? "\t" : next;
        i += 2;
      } else if (c === "%" && line[i + 1] === "%") {
        word += "%";
        i += 2;
      } else if (c === "$" && line[i + 1] === "$") {
        word += "$";
        i += 2;
      } else if (c === "$" && line[i + 1] === "{") {
        const close = line.indexOf("}", i);
        const name = close === -1 ? "" : line.slice(i + 2, close);
        if (/^\w+$/.test(name)) {
          word += env.get(name) ?? "";
          i = close + 1;
        } else {
          word += c;
          i++;
        }
      } else {
        word += c;
        i++;
      }
    }
    // `$NAME` as a word of its own is split into words; inside one it stays.
    const bare = /^\$(\w+)$/.exec(line.slice(start, i));
    if (bare) words.push(...(env.get(bare[1] as string) ?? "").split(/\s+/).filter(Boolean));
    else words.push(word);
  }
  return words;
}

/**
 * A launchd agent's command line: its `ProgramArguments`' strings, with
 * `Program`, when it is there too, as the program they run. `undefined`
 * without either. Comments are skipped; a binary plist is read only once
 * the scan has turned it into XML (`plutil`).
 */
function plistArguments(text: string): string[] | undefined {
  const xml = text.replace(/<!--[\s\S]*?-->/g, "");
  const strings = (body: string) =>
    [...body.matchAll(/<string>([\s\S]*?)<\/string>|<string\s*\/>/g)].map((s) =>
      xmlUnescape(s[1] ?? ""),
    );
  const program = /<key>\s*Program\s*<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(xml)?.[1];
  const m = /<key>\s*ProgramArguments\s*<\/key>\s*(?:<array>([\s\S]*?)<\/array>|<array\s*\/>)/.exec(
    xml,
  );
  if (!m) return program === undefined ? undefined : [xmlUnescape(program)];
  const args = strings(m[1] ?? "");
  return program === undefined ? args : [xmlUnescape(program), ...args.slice(1)];
}

/** The `PATH` a tunnel service runs with: ssh may need a `ProxyCommand` (`aws`, `cloudflared` …). */
export function servicePath(os: string): string {
  return os === "Darwin"
    ? "%h/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    : "%h/.local/bin:/usr/local/bin:/usr/bin:/bin";
}

/**
 * The systemd user unit that keeps a tunnel open: restarted 10 s after it
 * ends, however often (a laptop's network comes and goes).
 */
export function systemdTunnelUnit(tunnel: Tunnel, ssh: string, command: string): string {
  const exec = tunnelArgv(tunnel, ssh).map(systemdQuote).join(" ");
  return `# Written by \`${command}\` (spec §4.7). Keeps an SSH tunnel to ${tunnel.host} open.
[Unit]
Description=Herdr board SSH tunnel ${tunnel.id}
StartLimitIntervalSec=0

[Service]
Environment=PATH=${servicePath("Linux")}
ExecStart=${exec}
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`;
}

/** The launchd agent that keeps a tunnel open: started at login, again 10 s after it ends. */
export function launchdTunnelAgent(
  tunnel: Tunnel,
  ssh: string,
  home: string,
  command: string,
): string {
  const args = tunnelArgv(tunnel, ssh)
    .map((a) => `    <string>${xmlEscape(a)}</string>`)
    .join("\n");
  const path = servicePath("Darwin").replace("%h", home);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by ${xmlEscape(command)} (spec §4.7). Keeps an SSH tunnel to ${xmlEscape(tunnel.host)} open. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${tunnelService(tunnel.id, "Darwin")}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(path)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
</dict>
</plist>
`;
}

/** The service file of a tunnel for the machine's OS. */
export function tunnelServiceFile(
  tunnel: Tunnel,
  os: string,
  ssh: string,
  home: string,
  command: string,
): string {
  return os === "Darwin"
    ? launchdTunnelAgent(tunnel, ssh, home, command)
    : systemdTunnelUnit(tunnel, ssh, command);
}

/**
 * The shell lines that (re)start a tunnel's service after its file is written.
 * Restarting an unchanged unit only reconnects the tunnel.
 */
export function startTunnelScript(id: string, os: string): string {
  const service = tunnelService(id, os);
  if (os === "Darwin") {
    const plist = `"$HOME/${tunnelServicePath(id, os)}"`;
    return `launchctl bootout "gui/$(id -u)/${service}" >/dev/null 2>&1
launchctl bootstrap "gui/$(id -u)" ${plist}
`;
  }
  return `systemctl --user daemon-reload
systemctl --user enable ${service}.service >/dev/null 2>&1
systemctl --user restart ${service}.service
`;
}

/** What a tunnel's key may do on the machine it logs in to. */
export interface KeyLimits {
  /** `-L` destinations it may open (`ip:port`). */
  open: string[];
  /** `-R` addresses it may listen on (`ip:port`); none means it may not listen. */
  listen: string[];
  comment: string;
}

/**
 * The `authorized_keys` line of a tunnel key: forwarding only, to and from
 * the named loopback addresses, no shell, no command, no agent or X11
 * forwarding, no terminal. sshd has no `permitlisten="none"`, so a key that
 * must not listen at all may listen only on port 1 of the loopback address,
 * which an unprivileged sshd child can't bind.
 */
export function restrictedKey(publicKey: string, limits: KeyLimits): string {
  const key = checkPublicKey(publicKey);
  const listen = limits.listen.length > 0 ? limits.listen : ["127.0.0.1:1"];
  const options = [
    "restrict",
    "port-forwarding",
    ...limits.open.map((a) => `permitopen="${checkAddress(a)}"`),
    ...listen.map((a) => `permitlisten="${checkAddress(a)}"`),
    'command="/bin/false"',
  ];
  return `${options.join(",")} ${key} ${checkComment(limits.comment)}`;
}

/**
 * The `authorized_keys` line that lets the control node's herdr-core log in
 * to a worker through the worker's tunnel: only from the loopback address,
 * where the tunnel arrives; herdr-core needs a shell, so nothing else is
 * restricted.
 */
export function tunnelLoginKey(publicKey: string, comment: string): string {
  return `from="127.0.0.1,::1" ${checkPublicKey(publicKey)} ${checkComment(comment)}`;
}

/**
 * What the line of `publicKey` in `authorized_keys` text lets it do (its
 * `permitopen`s and `permitlisten`s, the latter without `127.0.0.1:1`, which
 * means none) and its comment; `undefined` when no line holds the key.
 */
export function keyLimitsOf(authorizedKeys: string, publicKey: string): KeyLimits | undefined {
  const [type, blob] = checkPublicKey(publicKey).split(" ");
  for (const line of authorizedKeys.split("\n")) {
    const words = line.trim().split(/\s+/);
    const at = words.findIndex((word, i) => word === type && words[i + 1] === blob);
    if (at === -1) continue;
    const options = words.slice(0, at).join(" ");
    const values = (name: string) =>
      [...options.matchAll(new RegExp(`${name}="([^"]*)"`, "g"))].map((m) => m[1] as string);
    return {
      open: values("permitopen"),
      listen: values("permitlisten").filter((a) => a !== "127.0.0.1:1"),
      comment: words.slice(at + 2).join(" "),
    };
  }
  return undefined;
}

/** Whether `authorized_keys` text holds `publicKey` (its type and key), with any options. */
export function hasKey(authorizedKeys: string, publicKey: string): boolean {
  const [type, blob] = checkPublicKey(publicKey).split(" ");
  return authorizedKeys
    .split("\n")
    .some((line) =>
      line.split(/\s+/).some((word, i, words) => word === type && words[i + 1] === blob),
    );
}

/** A worker's section of the engine's config (§12.1). */
export interface NodeSection {
  name: string;
  /** The machine in `hc machine ls` on the control node. */
  runtime: string;
  /** `engine_url`: the engine as the worker's agents reach it. */
  engineUrl?: string;
}

export function nodeSection(section: NodeSection, command: string): string {
  checkId(section.name);
  const lines = [
    `# Added by ${command} (spec §4.7).`,
    `[nodes.${section.name}]`,
    `roles = ["worker"]`,
    `runtime = ${JSON.stringify(section.runtime)}`,
  ];
  if (section.engineUrl) lines.push(`engine_url = ${JSON.stringify(section.engineUrl)}`);
  return `${lines.join("\n")}\n`;
}

/**
 * What `board nodes add` appends to the engine's config for a worker: its
 * section, after a `[nodes.self]` one when the config declares no control
 * node yet (a config that declares nodes must name exactly one; §12.1). The
 * control node keeps its default roles, control and worker, unless
 * `controlRoles` names others (`["control"]`: it runs the engine only).
 */
export function nodeAddition(
  config: string,
  hasControl: boolean,
  section: NodeSection,
  command: string,
  controlRoles?: readonly string[],
): string {
  const parts: string[] = [];
  if (!hasControl) {
    const roles = controlRoles ?? ["control", "worker"];
    const what = controlRoles ? "it runs the engine only" : "as it was by default";
    parts.push(
      `# Added by ${command} (spec §4.7): the control node, ${what}.\n[nodes.self]\nroles = ${JSON.stringify(roles).replaceAll(",", ", ")}\n`,
    );
  }
  parts.push(nodeSection(section, command));
  const separator =
    config === "" || config.endsWith("\n\n") ? "" : config.endsWith("\n") ? "\n" : "\n\n";
  return `${separator}${parts.join("\n")}`;
}

/**
 * A config with its top-level `default_node` set to `node`: the line that
 * is there replaced, else one added before the first table (where TOML's
 * top-level keys end), or at the end of a config without one.
 */
export function setDefaultNode(config: string, node: string): string {
  checkId(node);
  const line = `default_node = ${JSON.stringify(node)}`;
  const lines = config.split("\n");
  let table = lines.findIndex((l) => /^\s*\[/.test(l));
  if (table === -1) table = lines.length;
  const at = lines.findIndex((l, i) => i < table && /^\s*default_node\s*=/.test(l));
  if (at !== -1) {
    lines[at] = line;
    return lines.join("\n");
  }
  if (table === lines.length) {
    const body = config === "" || config.endsWith("\n") ? config : `${config}\n`;
    return `${body}${line}\n`;
  }
  // Before the comments and blank lines that lead into the first table.
  let insert = table;
  while (insert > 0 && /^\s*(#.*)?$/.test(lines[insert - 1] as string)) insert--;
  lines.splice(insert, 0, ...(insert === 0 ? [line, ""] : [line]));
  return lines.join("\n");
}

/** Whether a config's text has a `[nodes.<name>]` section. */
export function hasNodeSection(config: string, name: string): boolean {
  const quoted = `\\[nodes\\.(?:${escapeRegExp(name)}|"${escapeRegExp(name)}")\\]`;
  return new RegExp(`^\\s*${quoted}\\s*(#.*)?$`, "m").test(config);
}

/**
 * A config's `[nodes.<name>]` section changed to what {@link nodeSection}
 * would write for `section`: `roles` gets `"worker"` (its other roles stay),
 * `runtime` and `engine_url` are set (`engine_url` removed when `section` has
 * none); the section's other keys and every other line stay as they are.
 * `undefined` when there is no such section; `before` and `after` are the
 * section's lines, to show the difference.
 */
export function updateNodeSection(
  config: string,
  section: NodeSection,
): { config: string; before: string; after: string } | undefined {
  checkId(section.name);
  const lines = config.split("\n");
  const header = new RegExp(
    `^\\s*\\[nodes\\.(?:${escapeRegExp(section.name)}|"${escapeRegExp(section.name)}")\\]\\s*(#.*)?$`,
  );
  const start = lines.findIndex((line) => header.test(line));
  if (start === -1) return undefined;
  let end = lines.findIndex((line, i) => i > start && /^\s*\[/.test(line));
  if (end === -1) end = lines.length;
  // Blank lines and comments at its end belong to what follows.
  while (end > start + 1 && /^\s*(#.*)?$/.test(lines[end - 1] as string)) end--;
  const body = lines.slice(start + 1, end);
  const keyAt = (key: string) =>
    body.findIndex((line) => new RegExp(`^\\s*${key}\\s*=`).test(line));

  const set = (key: string, line: string | undefined) => {
    const at = keyAt(key);
    if (at === -1) {
      if (line !== undefined) body.push(line);
      return;
    }
    // A value may run over several lines (an array): up to its closing `]`.
    let last = at;
    if (/=\s*\[/.test(body[at] as string)) {
      while (last < body.length - 1 && !(body[last] as string).includes("]")) last++;
    }
    body.splice(at, last - at + 1, ...(line === undefined ? [] : [line]));
  };
  const roles = rolesOf(body, keyAt("roles"));
  if (!roles.includes("worker")) {
    set("roles", `roles = ${JSON.stringify([...roles, "worker"]).replaceAll(",", ", ")}`);
  }
  set("runtime", `runtime = ${JSON.stringify(section.runtime)}`);
  set(
    "engine_url",
    section.engineUrl ? `engine_url = ${JSON.stringify(section.engineUrl)}` : undefined,
  );

  const before = lines.slice(start, end).join("\n");
  const after = [lines[start] as string, ...body].join("\n");
  return {
    config: [...lines.slice(0, start), after, ...lines.slice(end)].join("\n"),
    before,
    after,
  };
}

/** The roles named by a section's `roles = [...]` line (and the lines it runs over). */
function rolesOf(body: string[], at: number): string[] {
  if (at === -1) return [];
  let text = body[at] as string;
  for (let i = at + 1; !text.includes("]") && i < body.length; i++) text += body[i];
  return [...text.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => (m[1] ?? m[2]) as string);
}

/**
 * Whether two SSH targets (`host`, `user@host`, `user@host:port`, or
 * herdr-core's `ssh://user@host:port`) name the
 * same login: a missing user is `user` (as ssh fills it in), a missing port
 * 22. A `Host` of `~/.ssh/config` compares by its name.
 */
export function sameSshTarget(a: string, b: string, user: string): boolean {
  const normal = (target: string) => {
    // herdr-core spells a target with a port as a URL: ssh://user@host:port.
    let t = target
      .trim()
      .replace(/^ssh:\/\//, "")
      .replace(/\/$/, "");
    if (!t.includes("@") && user) t = `${user}@${t}`;
    return t.replace(/:22$/, "");
  };
  return normal(a) === normal(b);
}

/** The line that puts `~/.local/bin` on the `PATH` of non-interactive shells too. */
export const PATH_LINE = 'export PATH="$HOME/.local/bin:$PATH"  # added by board (spec §4.7)';

/**
 * `~/.bashrc` with {@link PATH_LINE} at its top, above the line that returns
 * early for non-interactive shells (Ubuntu's does); unchanged if it has it.
 */
export function withPathLine(bashrc: string): string {
  if (bashrc.split("\n").some((line) => line.trim() === PATH_LINE)) return bashrc;
  return `${PATH_LINE}\n${bashrc}`;
}

/**
 * The loopback port on the control node where a worker's tunnel brings its
 * SSH server: from the worker's name, so running setup again picks the same
 * one; 20000 to 29999.
 */
export function tunnelPort(name: string): number {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(name)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return 20000 + (hash % 10000);
}

/**
 * {@link tunnelPort}, or the next one up (20000 to 29999, wrapping) when
 * another worker's tunnel or machine uses it already.
 */
export function freeTunnelPort(name: string, used: ReadonlySet<number>): number {
  const first = tunnelPort(name);
  for (let i = 0; i < 10000; i++) {
    const port = 20000 + ((first - 20000 + i) % 10000);
    if (!used.has(port)) return port;
  }
  throw new Error("every tunnel port from 20000 to 29999 is in use");
}

/**
 * The loopback ports on the control node that tunnels or machines other
 * than `name`'s use: the `permitlisten` of other tunnel keys in its
 * `authorized_keys` and the ports of machine targets on 127.0.0.1. `own` is
 * the port `name`'s tunnel key or machine has already, if any.
 */
/**
 * The name a worker's new machine has in herdr-core while it replaces the
 * old one (`board nodes add`): added under it, then renamed.
 */
export function replacementMachine(name: string): string {
  return `${name}-board-new`;
}

export function tunnelPorts(
  name: string,
  authorizedKeys: string,
  machines: readonly { name: string; target: string }[],
): { used: Set<number>; own: number | undefined } {
  const used = new Set<number>();
  let own: number | undefined;
  const ownComment = ` board-tunnel ${name}`;
  for (const line of authorizedKeys.split("\n")) {
    const listen = /permitlisten="(?:127\.0\.0\.1|localhost):(\d+)"/.exec(line);
    if (!listen) continue;
    const port = Number(listen[1]);
    if (port === 1) continue;
    if (line.trimEnd().endsWith(ownComment)) own = port;
    else used.add(port);
  }
  for (const machine of machines) {
    const at = /@?(?:127\.0\.0\.1|localhost):(\d+)$/.exec(machine.target);
    if (!at) continue;
    const port = Number(at[1]);
    if (machine.name === name || machine.name === replacementMachine(name)) own ??= port;
    else used.add(port);
  }
  return { used, own };
}

/**
 * Where a tunnel's `-L` reaches the engine on its machine, from the engine's
 * `bind` (§12.1): the address it listens on, 127.0.0.1 for every address
 * (`0.0.0.0`). Throws for one a tunnel can't name (IPv6).
 */
export function engineForwardTarget(bind: string): string {
  const at = bind.lastIndexOf(":");
  const host = at === -1 ? "" : bind.slice(0, at);
  const port = Number(bind.slice(at + 1)) || DEFAULT_PORT;
  const ip = host === "" || host === "0.0.0.0" || host === "localhost" ? "127.0.0.1" : host;
  return checkAddress(`${ip}:${port}`);
}

/** A tunnel id or node name: it goes into file, service and TOML names. */
function checkId(id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) {
    throw new Error(`${JSON.stringify(id)} isn't a name: use letters, digits, _ and -`);
  }
  return id;
}

/** An `ip:port` forward end: only IPv4 addresses and `localhost` are written. */
function checkAddress(address: string): string {
  if (!/^(?:\d{1,3}(?:\.\d{1,3}){3}|localhost):\d{1,5}$/.test(address)) {
    throw new Error(`${JSON.stringify(address)} isn't an ip:port address`);
  }
  return address;
}

function checkHost(host: string): string {
  if (!/^[A-Za-z0-9._@:[\]-]+$/.test(host) || host.startsWith("-")) {
    throw new Error(`${JSON.stringify(host)} isn't an SSH host`);
  }
  return host;
}

/** `type base64` of a public key, without its comment; refuses anything else. */
function checkPublicKey(publicKey: string): string {
  const [type, blob] = publicKey.trim().split(/\s+/);
  if (
    !type ||
    !blob ||
    !/^(ssh|ecdsa|sk)-[A-Za-z0-9@.-]+$/.test(type) ||
    !/^[A-Za-z0-9+/=]+$/.test(blob)
  ) {
    throw new Error("that isn't an SSH public key");
  }
  return `${type} ${blob}`;
}

/** Whether `text` can be a `ProxyCommand`: one line, without control characters. */
export function isProxyCommand(text: string): boolean {
  return (
    text.trim() !== "" &&
    [...text].every((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
  );
}

/** A `ProxyCommand`: one line, which goes into a service file and a shell line quoted. */
function checkProxy(proxy: string): string {
  if (!isProxyCommand(proxy)) {
    throw new Error(`${JSON.stringify(proxy)} isn't a ProxyCommand: one line of text`);
  }
  return proxy;
}

/**
 * A key comment as `restrictedKey` takes it: `comment` without the
 * characters it refuses (a hand-written one may have any), or `fallback`
 * when nothing is left.
 */
export function safeComment(comment: string, fallback: string): string {
  const kept = comment
    .replace(/[^A-Za-z0-9 ._@-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return kept || fallback;
}

function checkComment(comment: string): string {
  if (!/^[A-Za-z0-9 ._@-]+$/.test(comment))
    throw new Error(`bad key comment ${JSON.stringify(comment)}`);
  return comment;
}

/** Quotes one word for a systemd `ExecStart=` line. */
function systemdQuote(word: string): string {
  // `%` starts a specifier and `$` a variable in systemd's command lines.
  const escaped = word.replaceAll("%", "%%").replaceAll("$", () => "$$");
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(word)
    ? escaped
    : `"${escaped.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function xmlEscape(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function xmlUnescape(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replaceAll("&apos;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
