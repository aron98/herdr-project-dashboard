/**
 * `BOARD_URL` for a run (§7.6): the engine's URL as the agent on its node
 * reaches it. The node's `engine_url`, else the global `public_url`, else
 * the address the engine listens on. A loopback listening address works
 * only on the control node, so a run on another node without an advertised
 * URL fails with a message that says what to set (§12.1). An advertised URL
 * is used as it is, even a loopback one (an SSH tunnel to the worker).
 */
import type { NodeSpec, Topology } from "../nodes/topology.ts";

export interface AdvertisedUrls {
  /** `public_url` (§12.1). */
  publicUrl?: string | undefined;
  /** The address the engine listens on, such as `http://127.0.0.1:7317`. */
  listenUrl: string;
}

/** The engine URL an agent on `node` gets; throws when it couldn't reach it. */
export function agentEngineUrl(topology: Topology, node: NodeSpec, urls: AdvertisedUrls): string {
  const advertised = node.engineUrl ?? urls.publicUrl;
  // An advertised URL is the person's choice, a loopback one too (a tunnel).
  if (advertised !== undefined) return trim(advertised);
  const url = trim(urls.listenUrl);
  if (node !== topology.control && isLoopback(url)) {
    throw new Error(
      `agents on node ${node.name} can't reach the engine at ${url}, a loopback address; ` +
        `set public_url in config.toml, or engine_url in [nodes.${node.name}], to an address they reach`,
    );
  }
  return url;
}

function trim(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Whether a URL's host is this machine only: `localhost`, `127.0.0.0/8` or `::1`. */
export function isLoopback(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1"
  );
}
