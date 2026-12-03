import { beforeAll, describe, expect, test } from "bun:test";
import {
  ASSETS_DIR,
  buildWebBundle,
  buildWebBundleSync,
  INDEX,
  indexHtml,
  mediaType,
  type WebBundle,
  type WebFile,
} from "./bundle.ts";

/** §3.4: under 300 kB compressed, without the terminal view. */
const PAGE_WEIGHT_BUDGET = 300 * 1024;

let bundle: WebBundle;
beforeAll(async () => {
  bundle = await buildWebBundle();
});

describe("buildWebBundle", () => {
  test("builds index.html and hashed scripts and styles under assets/", () => {
    const paths = Object.keys(bundle.files);
    expect(paths).toContain(INDEX);
    const assets = paths.filter((p) => p !== INDEX);
    expect(assets.some((p) => /^assets\/main-[a-z0-9]+\.js$/.test(p))).toBe(true);
    expect(assets.some((p) => /^assets\/main-[a-z0-9]+\.css$/.test(p))).toBe(true);
    for (const path of assets) expect(path.startsWith(`${ASSETS_DIR}/`)).toBe(true);
  });

  test("index.html loads every built script and style, and nothing else", () => {
    const html = bundle.files[INDEX]?.body ?? "";
    const referenced = [...html.matchAll(/(?:src|href)="\/([^"]+)"/g)].map((m) => m[1]);
    expect(referenced.sort()).toEqual(
      Object.keys(bundle.files)
        .filter((p) => p !== INDEX)
        .sort(),
    );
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

  test("the page weighs under 300 kB compressed (§3.4)", () => {
    const weight = Object.values(bundle.files).reduce(
      (sum, file) => sum + Bun.gzipSync(new TextEncoder().encode(file.body)).byteLength,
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
    ["assets/a.svg", "image/svg+xml"],
    ["assets/a.bin", "application/octet-stream"],
  ])("%s is %s", (path, type) => {
    expect(mediaType(path)).toBe(type);
  });
});
