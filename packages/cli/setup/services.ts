/**
 * Tunnel services on a machine as its service manager sees them (§4.7): the
 * ones guided setup wrote, and ones it didn't (an `autossh` or `ssh`
 * launchd agent or systemd user unit made by hand), each with its state.
 * `board setup` and `board nodes add` offer to replace a hand-made one that
 * forwards the ports their tunnel needs; `board doctor` reports each of
 * the board's that isn't up, just started or keeps failing, and a hand-made
 * one on the board's ports: to remove when the board's tunnel forwards them,
 * to restart only when it is the way to the engine.
 */
import { shQuote } from "../commands/engine-install.ts";
import type { ExecResult } from "../context.ts";
import { labelOf } from "../progress.ts";
import type { Asker } from "./ask.ts";
import type { Forward, Tunnel } from "./files.ts";
import { serviceArgv } from "./files.ts";
import type { Host } from "./hosts.ts";

/** A launchd agent or systemd user unit the scan found. */
export interface ServiceFile {
  /** Its path, from the home folder. */
  path: string;
  /** Its launchd label, or its systemd unit's name (without `.service`). */
  name: string;
  text: string;
  /** What the service manager said about it: `key=value`s. */
  status: Map<string, string>;
}

/** Where a hand-made tunnel service's file goes when it is replaced, from the home folder. */
export const REPLACED_DIR = ".config/herdr-board/replaced";

const OURS = /^(dev\.herdr\.board-tunnel\.|board-tunnel-)/;

/**
 * The script that lists the tunnel services in the home folder: guided
 * setup's (by name), and every other launchd agent (`~/Library/LaunchAgents`)
 * or systemd user unit (`~/.config/systemd/user`, `~/.local/share/systemd/user`)
 * whose file names `ssh` or `autossh` anywhere (a command line may go on over
 * several lines); each as `==> <path>\t<name>`, its text (a binary plist as
 * XML, by `plutil`),
 * and `--> <status>` (`key = value;` from `launchctl print`, `Key=Value;`
 * from `systemctl --user show`; nothing when it isn't loaded), with
 * `age=<elapsed>` (`ps`'s `[[dd-]hh:]mm:ss`) when its process runs.
 */
export function scanServicesScript(os: string): string {
  if (os === "Darwin") {
    return `t=$(printf '\\t')
for f in "$HOME"/Library/LaunchAgents/*.plist; do
  [ -f "$f" ] || continue
  x=$(plutil -convert xml1 -o - "$f" 2>/dev/null) || x=$(cat "$f")
  case "$(basename "$f")" in
    dev.herdr.board-tunnel.*) ;;
    *) printf '%s\n' "$x" | grep -q ssh || continue ;;
  esac
  l=$(printf '%s' "$x" | tr -d '\\n' | sed -n 's/.*<key>Label<\\/key>[[:space:]]*<string>\\([^<]*\\)<\\/string>.*/\\1/p')
  [ -n "$l" ] || l=$(basename "$f" .plist)
  printf '==> %s\t%s\n' "\${f#"$HOME"/}" "$l"
  printf '%s\n' "$x"
  s=$(launchctl print "gui/$(id -u)/$l" 2>/dev/null | grep -E "^\${t}(state|runs|last exit code|last terminating signal|pid) = " | sed "s/^\${t}//" | tr '\\n' ';')
  p=$(printf '%s' "$s" | tr ';' '\\n' | sed -n 's/^pid = //p')
  a=; [ -n "$p" ] && a=$(ps -o etime= -p "$p" 2>/dev/null | tr -d ' ')
  echo "--> $s\${a:+age=$a;}"
done
`;
  }
  return `seen=' '
for f in "$HOME"/.config/systemd/user/*.service "$HOME"/.local/share/systemd/user/*.service; do
  [ -f "$f" ] || continue
  u=$(basename "$f" .service)
  # The first one found is the one systemd loads.
  case "$seen" in *" $u "*) continue ;; esac
  seen="$seen$u "
  case "$u" in
    board-tunnel-*) ;;
    *@) continue ;;
    *) grep -q ssh "$f" || continue ;;
  esac
  printf '==> %s\t%s\n' "\${f#"$HOME"/}" "$u"
  cat "$f"; echo
  s=$(systemctl --user show "$u" -p LoadState -p ActiveState -p SubState -p NRestarts -p ExecMainStatus -p MainPID 2>/dev/null | tr '\\n' ';')
  p=$(printf '%s' "$s" | tr ';' '\\n' | sed -n 's/^MainPID=//p')
  a=; [ -n "$p" ] && [ "$p" != 0 ] && a=$(ps -o etime= -p "$p" 2>/dev/null | tr -d ' ')
  echo "--> $s\${a:+age=$a;}"
done
`;
}

/** The services in the output of {@link scanServicesScript}. */
export function parseServiceScan(stdout: string): ServiceFile[] {
  const files: ServiceFile[] = [];
  let current: { path: string; name: string; lines: string[] } | undefined;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("==> ")) {
      const [path = "", name = ""] = line.slice(4).split("\t");
      current = { path, name, lines: [] };
    } else if (line.startsWith("--> ") || line === "-->") {
      if (!current) continue;
      const status = new Map<string, string>();
      for (const pair of line.slice(4).split(";")) {
        const at = pair.indexOf("=");
        if (at > 0) status.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
      }
      files.push({
        path: current.path,
        name: current.name,
        text: current.lines.join("\n"),
        status,
      });
      current = undefined;
    } else {
      current?.lines.push(line);
    }
  }
  return files;
}

/**
 * Whether a login with a tunnel's key worked. Its line runs /bin/false, so
 * a login that works ends with 1 (or 0, under a looser line); ssh's own
 * failures end with 255, and one killed for taking too long with a signal.
 */
export function loginWorked(result: Pick<ExecResult, "code">): boolean {
  return result.code === 0 || result.code === 1;
}

/** Whether guided setup wrote the service (by its name). */
export function isOurs(file: ServiceFile): boolean {
  return OURS.test(file.name);
}

/** The ssh tunnel a service runs: `ssh` or `autossh`, and the ports its forwards listen on. */
export interface SshTunnel {
  program: "ssh" | "autossh";
  /** `-L` ports, which listen on the machine itself. */
  local: number[];
  /** `-R` ports, which listen on the machine ssh logs in to. */
  remote: number[];
}

/** The tunnel a service file runs, when it runs `ssh` or `autossh` with forwards. */
export function sshTunnelOf(text: string): SshTunnel | undefined {
  // A command run through `sh -c "…"` is one word: its words count too.
  const words = (serviceArgv(text) ?? []).flatMap((w) => (/\s/.test(w) ? shellWords(w) : [w]));
  const at = words.findIndex((w) => /(^|\/)(auto)?ssh$/.test(w));
  if (at === -1) return undefined;
  const program = (words[at] as string).endsWith("autossh") ? "autossh" : "ssh";
  const tunnel: SshTunnel = { program, local: [], remote: [] };
  const add = (kind: "L" | "R" | "D", port: number | undefined) => {
    // A dynamic forward (`-D`, SOCKS) listens here, as `-L` does.
    if (port !== undefined) (kind === "R" ? tunnel.remote : tunnel.local).push(port);
  };
  for (let i = at + 1; i < words.length; i++) {
    const word = words[i] as string;
    // Options end at `--`; the host and a command aren't options (OpenSSH
    // takes options after the host too).
    if (word === "--") break;
    if (!word.startsWith("-") || word.length < 2) continue;
    // A cluster of flags (`-fNL <spec>`): each letter, until one that takes
    // a value, which is the rest of the word or the next word.
    for (let c = 1; c < word.length; c++) {
      const flag = word[c] as string;
      // autossh's `-M <port>` takes a value; ssh's `-M` (master mode) doesn't.
      if (!SSH_VALUE_FLAGS.includes(flag) && !(flag === "M" && program === "autossh")) continue;
      const value = word.slice(c + 1) || words[++i] || "";
      if (flag === "L" || flag === "R" || flag === "D") add(flag, listenPort(value));
      if (flag === "o") {
        // `-o LocalForward=<port> <host:port>`, `-o "LocalForward <port> …"`:
        // split into words above, the port is the option's value or the next word.
        // `-o "LocalForward 7317 …"` inside `sh -c '…'` stays one word.
        const option = /^(Local|Remote|Dynamic)Forward(?:\s*[=\s]\s*(\S*))?/i.exec(value);
        if (option) {
          const spec = option[2] || words[++i] || "";
          const kind = option[1]?.toLowerCase();
          add(kind === "remote" ? "R" : "L", forwardOptionPort(spec));
        }
      }
      break;
    }
  }
  return tunnel.local.length + tunnel.remote.length > 0 ? tunnel : undefined;
}

/** ssh's flags that take a value (`ssh -h`); autossh's `-M` too, above. */
const SSH_VALUE_FLAGS = "BbcDEeFIiJLlmOoPpQRSWw";

/** The port `LocalForward`'s or `RemoteForward`'s first value (`[bind:]port`) listens on. */
function forwardOptionPort(value: string): number | undefined {
  const m = /^(?:(?:\[[^\]]*\]|[^:\s]*):)?(\d+)$/.exec(value.trim());
  return m ? Number(m[1]) : undefined;
}

/**
 * The port a forward listens on: `[bind:]port:host:hostport`, or
 * `[bind:]port:/socket` (to a Unix socket), or `[bind:]port` alone (`-D`, or
 * `-R` as a SOCKS proxy). One that listens on a Unix socket has none.
 */
function listenPort(spec: string): number | undefined {
  const m = /^(?:(?:\[[^\]]*\]|[^:/]*):)?(\d+)(?::(?:(?:\[[^\]]*\]|[^:]+):\d+|\/.*))?$/.exec(spec);
  return m ? Number(m[1]) : undefined;
}

/** The words of a shell command line (`sh -c "…"`'s): split at blanks, quotes and backslashes taken off. */
function shellWords(line: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (quote === "'") {
      if (c === "'") quote = undefined;
      else word = `${word ?? ""}${c}`;
    } else if (quote === '"') {
      if (c === '"') quote = undefined;
      else if (c === "\\" && /["\\$`]/.test(line[i + 1] ?? "")) word = `${word ?? ""}${line[++i]}`;
      else word = `${word ?? ""}${c}`;
    } else if (/\s/.test(c)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= "";
    } else if (c === "\\" && i + 1 < line.length) {
      word = (word ?? "") + line[++i];
    } else {
      word = (word ?? "") + c;
    }
  }
  if (word !== undefined) words.push(word);
  return words;
}

/** A tunnel service guided setup didn't write, and the ports of ours it forwards too. */
export interface HandMade {
  file: ServiceFile;
  tunnel: SshTunnel;
  /** The ports both forward, as `-L <port>` or `-R <port>`. */
  clashes: string[];
}

/** The hand-made tunnel services, with the ports `ours` (a tunnel's forwards) needs that they forward. */
export function handMadeTunnels(
  files: ServiceFile[],
  ours?: Pick<Tunnel, "local" | "remote">,
): HandMade[] {
  const ports = (fs: Forward[]) => fs.map((f) => Number(f.listen.split(":").at(-1)));
  const found: HandMade[] = [];
  for (const file of files) {
    if (isOurs(file)) continue;
    const tunnel = sshTunnelOf(file.text);
    if (!tunnel) continue;
    const clashes = ours
      ? [
          ...tunnel.local.filter((p) => ports(ours.local).includes(p)).map((p) => `-L ${p}`),
          ...tunnel.remote.filter((p) => ports(ours.remote).includes(p)).map((p) => `-R ${p}`),
        ]
      : [];
    found.push({ file, tunnel, clashes });
  }
  return found;
}

/**
 * How long a service's process has run before doctor trusts that it is up:
 * a tunnel's ssh is running while it still connects (up to its 20 s
 * `ConnectTimeout`, longer behind a slow proxy), and one that keeps failing
 * is never older than that and the 10 s wait between tries.
 */
export const SETTLED_S = 60;

/** Seconds in `ps`'s elapsed time, `[[dd-]hh:]mm:ss`. */
export function elapsedSeconds(etime: string): number | undefined {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  if (!m) return undefined;
  const [, d = "0", h = "0", min = "0", sec = "0"] = m;
  return ((Number(d) * 24 + Number(h)) * 60 + Number(min)) * 60 + Number(sec);
}

/** How long the service's process has run, in seconds, when the scan says. */
export function ageOf(file: ServiceFile): number | undefined {
  const age = file.status.get("age");
  return age === undefined ? undefined : elapsedSeconds(age);
}

/** How a service is doing, from its status. */
export type Health =
  /** Running for a while: connected. */
  | "up"
  /**
   * Running, but started less than {@link SETTLED_S} ago: it may still be
   * connecting, or be one more try of a tunnel that keeps failing.
   */
  | "starting"
  /** Ended with an error and waits to be started again, or gave up. */
  | "failing"
  /** Loaded, not running, and not ended with an error. */
  | "stopped"
  /** The service manager doesn't know it. */
  | "not loaded";

export function healthOf(file: ServiceFile, os: string): Health {
  const health = managerHealth(file, os);
  const age = ageOf(file);
  return health === "up" && age !== undefined && age < SETTLED_S ? "starting" : health;
}

/** Whether a service is running, as its service manager says. */
export function isRunning(health: Health): boolean {
  return health === "up" || health === "starting";
}

function managerHealth(file: ServiceFile, os: string): Health {
  const s = file.status;
  if (os === "Darwin") {
    if (!s.has("state")) return "not loaded";
    if (s.get("state") === "running") return "up";
    // One killed by a signal has no exit code, only its last terminating signal.
    if (s.has("last terminating signal")) return "failing";
    const exit = s.get("last exit code") ?? "";
    return /^-?\d+/.test(exit) && !exit.startsWith("0") ? "failing" : "stopped";
  }
  if (s.get("LoadState") !== undefined && s.get("LoadState") !== "loaded") return "not loaded";
  if (s.size === 0) return "not loaded";
  const active = s.get("ActiveState");
  if (active === "active") return "up";
  if (s.get("SubState") === "auto-restart" || active === "failed") return "failing";
  if (active === "activating") return "up";
  return "stopped";
}

/** A line about a service's state: what it is, its restarts and last exit. */
export function describeState(file: ServiceFile, os: string): string {
  const s = file.status;
  const parts: string[] = [];
  if (os === "Darwin") {
    parts.push(s.get("state") ?? "not loaded");
    if (s.get("runs")) parts.push(`started ${s.get("runs")} time(s)`);
    const exit = s.get("last exit code");
    if (exit && /^-?\d/.test(exit)) parts.push(`last exit code ${exit}`);
    const signal = s.get("last terminating signal");
    if (signal) parts.push(`last terminating signal ${signal}`);
  } else {
    parts.push([s.get("ActiveState"), s.get("SubState")].filter(Boolean).join("/") || "not loaded");
    const restarts = Number(s.get("NRestarts") ?? 0);
    if (restarts > 0) parts.push(`restarted ${restarts} time(s)`);
    const exit = s.get("ExecMainStatus");
    if (exit && exit !== "0") parts.push(`last exit status ${exit}`);
  }
  return parts.join(", ");
}

/** A word for a command line: as it is when the shell keeps it so, else quoted. */
export function shWord(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : shQuote(value);
}

/** The command that restarts a service now (and starts one that isn't loaded). */
export function restartCommand(file: ServiceFile, os: string): string {
  const name = shWord(file.name);
  if (os === "Darwin") {
    return file.status.has("state")
      ? `launchctl kickstart -k gui/$(id -u)/${name}`
      : `launchctl bootstrap gui/$(id -u) ~/${shWord(file.path)}`;
  }
  return file.status.get("LoadState") === "loaded"
    ? `systemctl --user restart ${name}`
    : `systemctl --user daemon-reload && systemctl --user restart ${name}`;
}

/** The command that shows why a service ended. */
export function logCommand(file: ServiceFile, os: string): string {
  const name = shWord(file.name);
  return os === "Darwin"
    ? `launchctl print gui/$(id -u)/${name}`
    : `journalctl --user -u ${name} -n 20`;
}

/** {@link replaceServiceScript} as one line to paste: stops a service and moves its file aside. */
export function removeCommand(file: ServiceFile, os: string): string {
  return replaceServiceScript(file, os).trim().replaceAll("\n", "; ");
}

/**
 * Shell lines that stop a hand-made tunnel service for good and move its
 * file into {@link REPLACED_DIR}, from where it can be put back.
 */
export function replaceServiceScript(file: ServiceFile, os: string): string {
  const from = `"$HOME"/${shQuote(file.path)}`;
  const dir = `"$HOME"/${REPLACED_DIR}`;
  const move = `mkdir -p ${dir}\nmv -f ${from} ${dir}/\n`;
  return os === "Darwin"
    ? `launchctl bootout "gui/$(id -u)/"${shQuote(file.name)} >/dev/null 2>&1 || true\n${move}`
    : `systemctl --user disable --now ${shQuote(`${file.name}.service`)} >/dev/null 2>&1 || true\n${move}systemctl --user daemon-reload\n`;
}

/**
 * Finds the hand-made tunnel services on `host` that forward the ports
 * `ours` needs, and offers to replace each (stop it, move its file away),
 * shown and asked like every other change. `restart` (lines that restart
 * our tunnel's service, when it is written already) runs after them: it
 * couldn't listen while they did. `"clear"` when none is left in the way,
 * `"in the way"` when one is kept (or the route doesn't work), and
 * `"unseen"` when the scan itself failed: then nothing is written next to a
 * tunnel it couldn't see, which it says, and it is left to do.
 */
export type ClearWay = "clear" | "in the way" | "unseen";

export async function replaceHandMade(options: {
  host: Host;
  os: string;
  ours: Pick<Tunnel, "local" | "remote">;
  /** What runs board again: `board setup`, `board nodes add <name>`. */
  command: string;
  restart?: string;
  /**
   * Whether the board's route works (a login along it), checked once one
   * is in the way and before anything is asked: when it doesn't, none is
   * offered, so the person is never left without a working tunnel. It says
   * why itself. Callers that checked already leave it out.
   */
  routeWorks?: () => Promise<boolean>;
  asker: Asker;
}): Promise<ClearWay> {
  const { host, os, ours, command, restart, routeWorks, asker } = options;
  const on = host.local ? "" : ` on ${host.name}`;
  const scan = await host.run(scanServicesScript(os), {
    step: labelOf("looking for tunnel services made by hand", host.name),
  });
  if (scan.code !== 0) {
    const why = scan.stderr.trim().split("\n").at(-1) || `exit ${scan.code}`;
    const rest = `${on ? `${on.trim()}: ` : ""}make the scan of tunnel services work (${why}), then run ${command} again`;
    asker.say(
      `Couldn't look for tunnel services made by hand${on} (${why}), so the board's tunnel service isn't written or restarted next to one it can't see. To fix it:\n    ${rest}`,
    );
    asker.todo.push(rest);
    return "unseen";
  }
  const inTheWay = handMadeTunnels(parseServiceScan(scan.stdout), ours).filter(
    (h) => h.clashes.length > 0,
  );
  if (inTheWay.length > 0 && routeWorks && !(await routeWorks())) return "in the way";
  // Each is asked first; none is stopped until every one is accepted, so a
  // no never leaves some stopped and the board's tunnel still unwritten.
  const accepted: { h: HandMade; script: string }[] = [];
  for (const h of inTheWay) {
    const kind = os === "Darwin" ? "launchd agent" : "systemd user unit";
    const why =
      h.tunnel.program === "autossh"
        ? "autossh waits longer and longer between tries after a failure, so after sleep or a network outage it can stay down for long"
        : "it isn't the board's, which comes back by itself 10 s after it ends";
    asker.say(
      `~/${h.file.path}${on} is a tunnel ${kind} the board didn't write (${h.file.name}, ${h.tunnel.program}, ${describeState(h.file, os)}); it forwards the ports this tunnel needs (${h.clashes.join(", ")}), and ${why}. Replacing it stops it and moves its file to ~/${REPLACED_DIR}/:`,
    );
    const script = replaceServiceScript(h.file, os);
    if (
      await asker.confirm(
        `Replace ${h.file.name}${on} with the board's tunnel?`,
        script,
        `${on ? `${on.trim()}: ` : ""}${script.trim().replaceAll("\n", "; ")}; then run ${command} again`,
      )
    ) {
      accepted.push({ h, script });
    }
  }
  if (accepted.length < inTheWay.length) {
    if (accepted.length > 0) {
      asker.say(
        `Nothing is replaced${on}: ${accepted.map((a) => a.h.file.name).join(", ")} keep(s) running too, as the board's tunnel can't listen until every one is replaced.`,
      );
    }
    return "in the way";
  }
  if (accepted.length === 0) return "clear";
  await host.sh(
    accepted.map((a) => a.script).join("") + (restart ?? ""),
    `replacing ${accepted.map((a) => a.h.file.name).join(", ")}`,
  );
  asker.say(
    `Replaced ${accepted.map((a) => a.h.file.name).join(", ")}; the file(s) are in ~/${REPLACED_DIR}/${on}.`,
  );
  return "clear";
}
