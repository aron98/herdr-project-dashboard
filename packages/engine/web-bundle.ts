/**
 * The web board (§3.4) for the engine to serve. `main.ts` imports
 * {@link embeddedWebBundle} as a Bun macro, so `bun build --compile` builds the
 * board once and inlines its files into the binary; under `bun` it builds the
 * board when `main.ts` is loaded.
 */
import { buildWebBundleSync, type WebBundle } from "@herdr-board/web/bundle";

export function embeddedWebBundle(): WebBundle {
  return buildWebBundleSync();
}
