/**
 * The e2e server's ports: the engine on `WEB_E2E_PORT` (default 7399), and
 * the fixture next to it, which makes runs with fake terminals (`serve.ts`).
 * Shared by the server (Bun) and the tests (Node).
 */
export const E2E_PORT = Number(process.env.WEB_E2E_PORT ?? "7399");

/** The fixture's port for an engine on `port`. */
export function fixturePort(port: number): number {
  return port + 1;
}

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
