/**
 * The e2e server's ports: the engine on `WEB_E2E_PORT` (default 7399), and
 * the fixture next to it, which makes runs with fake terminals (`serve.ts`).
 * Shared by the server (Bun) and the tests (Node).
 */
export const E2E_PORT = Number(process.env.WEB_E2E_PORT ?? "7399");

/** How many ports in a row one e2e server takes, its engine's first (`serve.ts`). */
export const SERVER_PORTS = 4;

/** The fixture's port for an engine on `port`. */
export function fixturePort(port: number): number {
  return port + 1;
}

/**
 * The port of the HTTPS proxy in front of the engine on `port`, and the
 * engine's `web_url` (§13.2): the web board as `tailscale serve` shows it.
 */
export function proxyPort(port: number): number {
  return port + 3;
}

export const PROXY_URL = `https://localhost:${proxyPort(E2E_PORT)}`;

export const FIXTURE_URL = `http://127.0.0.1:${fixturePort(E2E_PORT)}`;

/** A run the fixture made: its id and its terminal's address. */
export interface FixtureRun {
  run: string;
  terminal: string;
}

/** What was typed into a fixture run's terminal, and the sizes it was given. */
export interface FixtureTerminal {
  typed: string[];
  resizes: { cols: number; rows: number }[];
}
