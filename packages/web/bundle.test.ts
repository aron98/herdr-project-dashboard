import { beforeAll, describe, expect, test } from "bun:test";
import {
  ASSETS_DIR,
  buildWebBundle,
  buildWebBundleSync,
  ICON,
  INDEX,
  indexHtml,
  MANIFEST,
  mediaType,
  STATIC_FILES,
  type WebBundle,
  type WebFile,
} from "./bundle.ts";

/** §3.4: under 300 kB compressed, without the terminal view. */
const PAGE_WEIGHT_BUDGET = 300 * 1024;

let bundle: WebBundle;
beforeAll(async () => {
  bundle = await buildWebBundle();
});

/** The path of the terminal view's chunk (`src/terminal.ts`). */
function terminalChunk(): string {
  const chunks = Object.keys(bundle.files).filter((p) =>
    /^assets\/terminal-[a-z0-9]+\.js$/.test(p),
  );
  expect(chunks).toHaveLength(1);
  return chunks[0] as string;
}

describe("buildWebBundle", () => {
  test("builds index.html and hashed scripts and styles under assets/", () => {
    const paths = Object.keys(bundle.files);
    expect(paths).toContain(INDEX);
    const assets = paths.filter((p) => p !== INDEX);
    expect(assets.some((p) => /^assets\/main-[a-z0-9]+\.js$/.test(p))).toBe(true);
    expect(assets.some((p) => /^assets\/main-[a-z0-9]+\.css$/.test(p))).toBe(true);
    for (const path of assets) {
      if (!STATIC_FILES.includes(path)) expect(path.startsWith(`${ASSETS_DIR}/`)).toBe(true);
    }
  });

  test("index.html links every built file but the terminal view, and nothing else", () => {
    const html = bundle.files[INDEX]?.body ?? "";
    const referenced = new Set([...html.matchAll(/(?:src|href)="\/([^"]+)"/g)].map((m) => m[1]));
    expect([...referenced].sort()).toEqual(
      Object.keys(bundle.files)
        .filter((p) => p !== INDEX && p !== terminalChunk())
        .sort(),
    );
  });

  test("the app's script uses no eval: the Content-Security-Policy refuses it (§3.4)", () => {
    // zod probes `new Function("")` when it parses; the web board imports the
    // core's zod-free subpaths (`@herdr-board/core/version`, …), never its root.
    const main = Object.keys(bundle.files).find((p) => /^assets\/main-[a-z0-9]+\.js$/.test(p));
    const app = bundle.files[main as string]?.body ?? "";
    expect(app).not.toMatch(/\bFunction\(|\beval\(/);
    expect(app).not.toContain("$ZodObject");
  });

  test("the terminal view (xterm.js) is a chunk of its own, which the app loads when needed", () => {
    const chunk = terminalChunk();
    expect(bundle.files[chunk]?.body).toContain("xterm-helper-textarea");
    const main = Object.keys(bundle.files).find((p) => /^assets\/main-[a-z0-9]+\.js$/.test(p));
    const app = bundle.files[main as string]?.body ?? "";
    expect(app).toContain(chunk.slice(`${ASSETS_DIR}/`.length));
    expect(app).not.toContain("xterm-helper-textarea");
  });

  test("index.html has no inline script or style, which the CSP would block", () => {
    const html = bundle.files[INDEX]?.body ?? "";
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(html).not.toMatch(/<style/);
    expect(html).not.toMatch(/\son[a-z]+=/);
    expect(html).not.toMatch(/\sstyle=/);
  });

  test("makes no external requests: no absolute URLs in the page", () => {
    for (const [path, file] of Object.entries(bundle.files)) {
      if (path.endsWith(".js")) continue;
      expect(file.body).not.toMatch(/(?:src|href)="(?:https?:)?\/\//);
      expect(file.body).not.toMatch(/url\((?:["']?)(?:https?:)?\/\//);
    }
  });

  test("the page weighs under 300 kB compressed, without the terminal view (§3.4)", () => {
    const weight = Object.entries(bundle.files)
      .filter(([path]) => path !== terminalChunk())
      .reduce(
        (sum, [, file]) => sum + Bun.gzipSync(new TextEncoder().encode(file.body)).byteLength,
        0,
      );
    expect(weight).toBeLessThan(PAGE_WEIGHT_BUDGET);
  });

  test("files carry their media types", () => {
    for (const [path, file] of Object.entries(bundle.files)) {
      expect(file.type).toBe(mediaType(path));
    }
  });
});

describe("the web app manifest (§3.4)", () => {
  test("is served with its icon and linked from the page", () => {
    expect(bundle.files[MANIFEST]?.type).toBe("application/manifest+json; charset=utf-8");
    expect(bundle.files[ICON]?.type).toBe("image/svg+xml");
    const html = bundle.files[INDEX]?.body ?? "";
    expect(html).toContain(`<link rel="manifest" href="/${MANIFEST}">`);
    expect(html).toContain(`<link rel="icon" href="/${ICON}" type="image/svg+xml">`);
  });

  test("makes the board installable: a name, the start page, standalone, an icon", () => {
    const manifest = JSON.parse(bundle.files[MANIFEST]?.body ?? "{}") as {
      name?: string;
      short_name?: string;
      start_url?: string;
      display?: string;
      icons?: { src: string }[];
    };
    expect(manifest.name).toBe("Herdr Board");
    expect(manifest.short_name).toBeTruthy();
    expect(manifest.start_url).toBe("/");
    expect(manifest.display).toBe("standalone");
    for (const icon of manifest.icons ?? []) expect(icon.src).toBe(`/${ICON}`);
    expect(manifest.icons?.length).toBeGreaterThan(0);
  });
});

describe("buildWebBundleSync", () => {
  test("builds the same files in a child process, for the engine's macro", () => {
    const sync = buildWebBundleSync();
    expect(Object.keys(sync.files).sort()).toEqual(Object.keys(bundle.files).sort());
    expect(sync.files[INDEX]).toEqual(bundle.files[INDEX] as WebFile);
  });
});

describe("indexHtml", () => {
  test("links styles before the module scripts", () => {
    const html = indexHtml(["assets/main-1.js"], ["assets/main-2.css"]);
    expect(html.indexOf('href="/assets/main-2.css"')).toBeLessThan(
      html.indexOf('src="/assets/main-1.js"'),
    );
    expect(html).toContain('<script type="module" src="/assets/main-1.js"></script>');
    expect(html).toContain('<meta name="viewport"');
  });
});

describe("mediaType", () => {
  test.each([
    ["index.html", "text/html; charset=utf-8"],
    ["assets/a.js", "text/javascript; charset=utf-8"],
    ["assets/a.css", "text/css; charset=utf-8"],
    ["manifest.json", "application/json; charset=utf-8"],
    ["manifest.webmanifest", "application/manifest+json; charset=utf-8"],
    ["assets/a.svg", "image/svg+xml"],
    ["assets/a.bin", "application/octet-stream"],
  ])("%s is %s", (path, type) => {
    expect(mediaType(path)).toBe(type);
  });
});
