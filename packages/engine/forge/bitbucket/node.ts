/**
 * Calls to a Bitbucket's REST API from a node (§8.6), through the node
 * runtime's `exec`: one `curl` per call, run by a small shell script there.
 *
 * **The token stays on the node.** The engine names its file and never sees
 * its content:
 *
 * - the script reads the file, which only its owner may read, and hands the
 *   `Authorization` header to curl through a pipe (`-K /dev/fd/3`), written
 *   by the shell's own `printf`: the token is in no command line, no
 *   environment and no file besides its own;
 * - what comes back is looked through there first: an answer or an error
 *   that contains the token (a proxy's page that echoes the request, say)
 *   isn't passed on;
 * - curl reads no `~/.curlrc` (`-q`), follows no redirect, which would take
 *   the header along, and speaks only the scheme of the configured URL.
 *
 * **No clear answer is an error of its own.** A definite one is an HTTP
 * answer that came whole. Everything else (the node away, curl without a
 * connection or cut off, output that isn't an HTTP answer) is a
 * {@link ForgeUnreachable} or a {@link ForgeError} with status 0, and says
 * nothing about whether the request arrived.
 */
import {
  capabilityList,
  chooseNode,
  type GlobalConfig,
  missingCapabilities,
  type Project,
} from "@herdr-board/core";
import { type NodeSpec, Topology } from "../../nodes/topology.ts";
import { type ExecResult, type NodeRuntime, RuntimeError } from "../../runtime/types.ts";
import { ForgeError, ForgeUnreachable } from "../types.ts";

/** Names the script in the command line, and its own messages. */
export const BITBUCKET_CALL = "board-bitbucket-call";
/** The environment variable with a request's JSON body. */
export const BODY_ENV = "BOARD_BITBUCKET_BODY";

/** Seconds curl may take for a call, and the `exec` around it. */
const CALL_TIMEOUT = 60;
const EXEC_TIMEOUT = 90;

/** The script's own exit codes; curl's go up to 102. */
const NO_TOKEN = 111;
const ECHOED_TOKEN = 112;
/** curl isn't installed. */
const NOT_FOUND = 127;
/**
 * curl's exit codes for a connection that couldn't be made, timed out or
 * broke off: proxy, name, connect, HTTP/2, partial file, timeout, TLS
 * handshake, empty reply, send, receive, stream.
 */
const NO_CONNECTION = new Set([5, 6, 7, 16, 18, 28, 35, 52, 55, 56, 92]);

/**
 * `$1` the token's file, `$2` the scheme, `$3` the method, `$4` the URL.
 * Prints the answer with its headers (`-i`); its exit code is curl's.
 */
const SCRIPT = `
fail() { printf '%s\\n' "$1" >&2; exit ${NO_TOKEN}; }
set +x
f=$1
case $f in "~/"*) f=$HOME/\${f#"~/"};; esac
test -f "$f" || fail "$1 doesn't exist: put an HTTP access token there (mode 0600)"
case $(ls -ldL "$f") in
-???------*) ;;
*) fail "$1 can be read by others than its owner: chmod 600 $1" ;;
esac
t=
IFS= read -r t < "$f" || test -n "$t" || fail "$1 can't be read, or is empty"
t=$(printf '%s' "$t" | tr -d '\\r')
case $t in ''|*[!A-Za-z0-9+/=_.~-]*) fail "$1 doesn't hold an HTTP access token on its first line" ;; esac
body=$${BODY_ENV}
unset ${BODY_ENV}
command -v curl >/dev/null || exit ${NOT_FOUND}
out=$(
  printf '%s' "$body" | {
    printf 'header = "Authorization: Bearer %s"\\n' "$t" | {
      if test -n "$body"; then
        set -- "$@" -H 'Content-Type: application/json' --data-binary @-
      fi
      p=$2 m=$3 u=$4
      shift 4
      curl -q -K /dev/fd/3 -sS -i -g --suppress-connect-headers --proto "=$p" \\
        --connect-timeout 15 --max-time ${CALL_TIMEOUT} \\
        -H 'Accept: application/json' -H 'Expect:' -H 'X-Atlassian-Token: no-check' \\
        -X "$m" "$@" --url "$u" 3<&0 0<&4 2>&1
    }
  } 4<&0
)
code=$?
case $out in *"$t"*) exit ${ECHOED_TOKEN} ;; esac
printf '%s' "$out"
exit $code
`;

export interface NodeCall {
  method: "GET" | "POST" | "PUT";
  url: string;
  tokenFile: string;
  body?: unknown;
}

/** The command of a call: the token's file is only named in it. */
export function callArgv(call: NodeCall): string[] {
  const scheme = new URL(call.url).protocol.replace(":", "");
  return ["sh", "-c", SCRIPT, BITBUCKET_CALL, call.tokenFile, scheme, call.method, call.url];
}

/**
 * The nodes that can make a project's calls (§8.6), in order of preference:
 * the project's default node when it has every capability the project
 * requires, then, for a project that requires some, the other workers that do.
 */
export function capableNodes(
  project: Pick<Project, "default_node" | "placement">,
  global: GlobalConfig | undefined,
): NodeSpec[] {
  const topology = Topology.fromConfig(global);
  const required = project.placement?.requires ?? [];
  const capable = topology.nodes.filter(
    (n) => n.roles.includes("worker") && missingCapabilities(n.capabilities, required).length === 0,
  );
  const name = chooseNode({ labels: [] }, project, global).node;
  let chosen: NodeSpec | undefined;
  try {
    chosen = topology.node(name);
  } catch {
    // Not in the config: only what the project requires can pick a node.
  }
  const first = capable.filter((n) => n.name === chosen?.name);
  return required.length === 0
    ? first
    : [...first, ...capable.filter((n) => n.name !== chosen?.name)];
}

/**
 * The node that makes a project's calls now: of the capable ones, the first
 * that is connected. When none is, the call waits.
 */
export async function forgeNode(
  runtime: NodeRuntime,
  project: Pick<Project, "default_node" | "placement">,
  global: GlobalConfig | undefined,
): Promise<string> {
  const nodes = capableNodes(project, global);
  const only = nodes[0];
  const required = project.placement?.requires ?? [];
  if (only === undefined) {
    throw new ForgeUnreachable(
      required.length > 0
        ? `a worker with ${capabilityList(required)}: no node of the config has ${required.length === 1 ? "it" : "them"}`
        : "a node to reach Bitbucket from: the project's default node isn't a worker of the config",
    );
  }
  if (nodes.length === 1 || only.machine === undefined) return only.name;
  let connected: Set<string>;
  try {
    const machines = await runtime.machines();
    connected = new Set(machines.filter((m) => m.state === "connected").map((m) => m.name));
  } catch (error) {
    throw nodeAway(only.name, error);
  }
  const found = nodes.find((n) => n.machine === undefined || connected.has(n.machine));
  if (found !== undefined) return found.name;
  throw new ForgeUnreachable(
    `one of ${capabilityList(nodes.map((n) => n.name))}, which Bitbucket is called from: none can be reached`,
  );
}

function nodeAway(node: string, error: unknown): ForgeError {
  const why = error instanceof Error ? error.message : String(error);
  return new ForgeUnreachable(
    `node ${node}, which Bitbucket is called from and can't be reached: ${why}`,
  );
}

/** An HTTP answer that came whole. */
export interface NodeAnswer {
  status: number;
  headers: Headers;
  text: string;
}

/** Makes a call from `node`. Throws a {@link ForgeError} without a whole HTTP answer. */
export async function callFromNode(
  runtime: NodeRuntime,
  node: string,
  call: NodeCall,
): Promise<NodeAnswer> {
  let result: ExecResult;
  try {
    result = await runtime.exec(node, callArgv(call), {
      timeoutSeconds: EXEC_TIMEOUT,
      ...(call.body !== undefined ? { env: { [BODY_ENV]: JSON.stringify(call.body) } } : {}),
    });
  } catch (error) {
    if (error instanceof RuntimeError && error.kind === "invalid_params") throw error;
    throw nodeAway(node, error);
  }
  const doing = `${call.method} ${call.url}`;
  if (result.timedOut || result.code === null) {
    throw new ForgeUnreachable(`Bitbucket: ${doing} got no answer on node ${node} in time`);
  }
  switch (result.code) {
    case 0:
      break;
    case NO_TOKEN:
      throw new ForgeError(`on node ${node}, ${result.stderr.trim().slice(0, 500)}`, 0);
    case ECHOED_TOKEN:
      throw new ForgeError(
        `the answer to ${doing} contained the token, so node ${node} kept it back: something between it and Bitbucket echoes requests`,
        0,
      );
    case NOT_FOUND:
      throw new ForgeError(`node ${node} has no curl, which Bitbucket is called with`, 0);
    default: {
      const said = /curl: \(\d+\)[^\n]*/.exec(result.stdout)?.[0] ?? `curl exited ${result.code}`;
      if (!NO_CONNECTION.has(result.code)) {
        throw new ForgeError(`${doing} failed on node ${node}: ${said.slice(0, 500)}`, 0);
      }
      throw new ForgeUnreachable(
        `Bitbucket, which node ${node} doesn't get through to (is its VPN up?): ${said.slice(0, 500)}`,
      );
    }
  }
  const answer = result.truncated ? undefined : parseAnswer(result.stdout);
  if (answer === undefined) {
    throw new ForgeError(`the answer to ${doing} on node ${node} isn't a whole HTTP answer`, 0);
  }
  return answer;
}

/** curl's `-i` output: the last header block, after any 1xx, and the body. */
export function parseAnswer(output: string): NodeAnswer | undefined {
  let rest = output;
  for (;;) {
    const block = /^HTTP\/[0-9.]+ (\d{3})[^\n]*\n((?:[^\r\n]+\r?\n)*)\r?\n?/.exec(rest);
    if (!block) return undefined;
    rest = rest.slice(block[0].length);
    const status = Number(block[1]);
    if (status < 200) continue;
    const headers = new Headers();
    for (const line of (block[2] ?? "").split(/\r?\n/)) {
      const at = line.indexOf(":");
      if (at <= 0) continue;
      try {
        headers.append(line.slice(0, at).trim(), line.slice(at + 1).trim());
      } catch {
        // A header fetch's Headers doesn't take says nothing the engine needs.
      }
    }
    return { status, headers, text: rest };
  }
}
