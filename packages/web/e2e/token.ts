/** The human token of the e2e server (`serve.ts`); a test value, not a secret. */
export const E2E_TOKEN = "e2e-human-token-0123456789";

/** The port of the e2e server's seed endpoint (`seed.ts`): two after the board's
 * (the one after it is the agent fixture's, `fixture.ts`). */
export function seedPort(port: number): number {
  return port + 2;
}
