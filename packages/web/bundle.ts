/**
 * Builds the web board (§3.4) with `Bun.build` into static files held in
 * memory: `index.html` plus hashed scripts and styles under `assets/`, and
 * the web app manifest and its icon. The engine embeds the result in its
 * binary through a Bun macro (`packages/engine/web-bundle.ts`), so nothing is
 * written to disk.
 */
import { join } from "node:path";

/** One built file: its media type and its text. */
export interface WebFile {
  type: string;
  body: string;
}

/** The built web board: files by path, without a leading slash (`index.html`, `assets/…`). */
export interface WebBundle {
  files: Record<string, WebFile>;
}

/** The page every path outside `assets/` answers with; the app routes in the browser. */
export const INDEX = "index.html";
/**
 * The `<meta>` the engine stamps into the `index.html` it serves with its own
 * version, so a page knows the version it was served by (§4.6).
 */
export const VERSION_META = "board-version";
/** The folder of the hashed files, which never change once built. */
export const ASSETS_DIR = "assets";

const ENTRY = join(import.meta.dir, "src", "main.tsx");

/** Files served as they are, at the top level: the web app manifest and its icon (§3.4). */
const STATIC_DIR = join(import.meta.dir, "static");

/** The web app manifest, so the board can be added to a phone's home screen (§3.4). */
export const MANIFEST = "manifest.webmanifest";
/** The board's icon: the manifest's, the tab's and the notifications'. */
export const ICON = "icon.svg";
export const STATIC_FILES: readonly string[] = [MANIFEST, ICON];

/** Builds the web board. Throws with Bun's messages when the build fails. */
export async function buildWebBundle(): Promise<WebBundle> {
  const result = await Bun.build({
    entrypoints: [ENTRY],
    target: "browser",
    format: "esm",
    // The terminal view (xterm.js) is its own chunk, loaded by the agent page only.
    splitting: true,
    minify: true,
    naming: {
      entry: `${ASSETS_DIR}/[name]-[hash].[ext]`,
      chunk: `${ASSETS_DIR}/[name]-[hash].[ext]`,
      asset: `${ASSETS_DIR}/[name]-[hash].[ext]`,
    },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    throw: false,
  });
  if (!result.success) {
    const messages = result.logs.map((log) => String(log.message ?? log)).join("\n");
    throw new Error(`the web board doesn't build:\n${messages}`);
  }
  const files: Record<string, WebFile> = {};
  const scripts: string[] = [];
  const styles: string[] = [];
  for (const output of result.outputs) {
    const path = output.path.replace(/^\.\//, "");
    files[path] = { type: mediaType(path), body: await output.text() };
    if (output.kind === "entry-point" && path.endsWith(".js")) scripts.push(path);
    if (path.endsWith(".css")) styles.push(path);
  }
  for (const name of STATIC_FILES) {
    files[name] = { type: mediaType(name), body: await Bun.file(join(STATIC_DIR, name)).text() };
  }
  files[INDEX] = { type: mediaType(INDEX), body: indexHtml(scripts, styles) };
  return { files };
}

/**
 * {@link buildWebBundle} in a child `bun` process, waiting for it. Bun macros
 * can't call `Bun.build` themselves (the bundler waits for the macro), so the
 * engine's macro uses this.
 */
export function buildWebBundleSync(): WebBundle {
  const child = Bun.spawnSync([process.execPath, import.meta.path], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (child.exitCode !== 0) {
    throw new Error(`the web board doesn't build:\n${child.stderr.toString()}`);
  }
  return JSON.parse(child.stdout.toString()) as WebBundle;
}

/**
 * The page that loads the app. It has no inline script or style, so the
 * Content-Security-Policy can allow only the board's own files (§15).
 */
export function indexHtml(scripts: readonly string[], styles: readonly string[]): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="color-scheme" content="light dark">',
    '<meta name="theme-color" content="#f6f8fa" media="(prefers-color-scheme: light)">',
    '<meta name="theme-color" content="#151b23" media="(prefers-color-scheme: dark)">',
    "<title>Herdr Board</title>",
    `<link rel="manifest" href="/${MANIFEST}">`,
    `<link rel="icon" href="/${ICON}" type="image/svg+xml">`,
    `<link rel="apple-touch-icon" href="/${ICON}">`,
    ...styles.map((path) => `<link rel="stylesheet" href="/${path}">`),
    ...scripts.map((path) => `<script type="module" src="/${path}"></script>`),
    "</head>",
    "<body>",
    '<div id="app"></div>',
    "<noscript>The Herdr Board needs JavaScript.</noscript>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

/** The media type of a built file, from its extension. */
export function mediaType(path: string): string {
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  if (path.endsWith(".json")) return "application/json; charset=utf-8";
  if (path.endsWith(".webmanifest")) return "application/manifest+json; charset=utf-8";
  if (path.endsWith(".svg")) return "image/svg+xml";
  return "application/octet-stream";
}

/** Run as a script: builds the bundle and prints it as JSON, for {@link buildWebBundleSync}. */
if (import.meta.main) {
  try {
    process.stdout.write(JSON.stringify(await buildWebBundle()));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
