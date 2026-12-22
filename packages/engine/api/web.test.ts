import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { WebBundle } from "@herdr-board/web/bundle";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { type ErrorBody, errorResponse } from "./errors.ts";
import { Router } from "./router.ts";
import { createHandler, type EngineServer, startServer } from "./server.ts";
import { ENGINE_VERSION } from "./version.ts";
import { CONTENT_SECURITY_POLICY, webHandler, withVersion } from "./web.ts";

const TOKEN = "test-token-0123456789";

const BUNDLE: WebBundle = {
  files: {
    "index.html": { type: "text/html; charset=utf-8", body: "<!doctype html><p>board</p>" },
    "assets/main-abc.js": { type: "text/javascript; charset=utf-8", body: "console.log(1);" },
    "assets/main-abc.css": { type: "text/css; charset=utf-8", body: "body{margin:0}" },
  },
};

const handle = webHandler(BUNDLE);

function request(path: string, init: RequestInit = {}): Response {
  const url = new URL(path, "http://127.0.0.1:7317");
  try {
    return handle(new Request(url.href, init), url);
  } catch (error) {
    return errorResponse(error);
  }
}

describe("webHandler", () => {
  test("/ is index.html, with the strict Content-Security-Policy", async () => {
    const response = request("/");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await response.text()).toBe(
      `<meta name="board-version" content="${ENGINE_VERSION}"><!doctype html><p>board</p>`,
    );
    expect(response.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("no-cache");
  });

  test("index.html names the version of the engine that serves it (§4.6)", async () => {
    const html = "<!doctype html>\n<head>\n<title>x</title>\n</head>\n<body></body>";
    const handler = webHandler(
      { files: { "index.html": { type: "text/html", body: html } } },
      "0.13.0",
    );
    const url = new URL("http://127.0.0.1:7317/board/dash");
    const body = await handler(new Request(url.href), url).text();
    expect(body).toBe(
      '<!doctype html>\n<head>\n<title>x</title>\n<meta name="board-version" content="0.13.0">\n</head>\n<body></body>',
    );
    // Only the page: the scripts and styles stay as built.
    expect(await request("/assets/main-abc.js").text()).toBe("console.log(1);");
  });

  test("a version is quoted safely in the meta element", () => {
    expect(withVersion("<head></head>", '1"<x>&')).toBe(
      '<head><meta name="board-version" content="1&quot;&lt;x>&amp;">\n</head>',
    );
  });

  test("the policy allows only the board's own scripts and styles, nothing inline", () => {
    const directives = new Map(
      CONTENT_SECURITY_POLICY.split(";").map((d) => {
        const [name = "", ...values] = d.trim().split(/\s+/);
        return [name, values] as const;
      }),
    );
    expect(directives.get("default-src")).toEqual(["'none'"]);
    expect(directives.get("script-src")).toEqual(["'self'"]);
    expect(directives.get("style-src")).toEqual(["'self'"]);
    expect(directives.get("connect-src")).toEqual(["'self'"]);
    expect(directives.get("frame-ancestors")).toEqual(["'none'"]);
    expect(CONTENT_SECURITY_POLICY).not.toContain("unsafe");
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/https?:/);
  });

  test.each(["/board/dash", "/tickets/DASH-12", "/settings"])(
    "the app page %s is index.html, so addresses can be reloaded",
    async (path) => {
      const response = request(path);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("board");
    },
  );

  test("hashed assets are served with their type and cached for good", async () => {
    const response = request("/assets/main-abc.js");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(response.headers.get("cache-control")).toContain("immutable");
    expect(response.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
    expect(await response.text()).toBe("console.log(1);");
  });

  test.each(["/assets/missing.js", "/assets/other", "/favicon.ico", "/x/y.png"])(
    "%s is 404",
    (path) => {
      expect(request(path).status).toBe(404);
    },
  );

  test("only GET and HEAD are allowed, and the 405 says so", () => {
    for (const response of [
      request("/", { method: "POST" }),
      request("/assets/main-abc.js", { method: "DELETE" }),
    ]) {
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET, HEAD");
    }
  });

  test.each([
    ["a 405", "/", "POST"],
    ["a 404", "/assets/missing.js", "GET"],
  ])("%s carries the security headers too", (_name, path, method) => {
    const response = request(path, { method });
    expect(response.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("HEAD answers the headers without a body", async () => {
    const response = request("/assets/main-abc.js", { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe("15");
    expect(await response.text()).toBe("");
  });

  test("sends gzip to browsers that accept it", async () => {
    const response = request("/assets/main-abc.css", {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(response.headers.get("vary")).toBe("Accept-Encoding");
    const body = new Uint8Array(await response.arrayBuffer());
    expect(new TextDecoder().decode(Bun.gunzipSync(body))).toBe("body{margin:0}");
  });

  test.each(["identity", "gzip;q=0", "deflate"])("sends plain text for %s", (accept) => {
    const response = request("/", { headers: { "Accept-Encoding": accept } });
    expect(response.headers.get("content-encoding")).toBeNull();
  });

  test("answers 304 when the ETag matches", () => {
    const etag = request("/").headers.get("etag");
    expect(etag).toBeString();
    const response = request("/", { headers: { "If-None-Match": etag ?? "" } });
    expect(response.status).toBe(304);
    expect(request("/", { headers: { "If-None-Match": `"x", ${etag}` } }).status).toBe(304);
  });

  test("the gzipped and the plain body have their own ETags", () => {
    const gzip = { "Accept-Encoding": "gzip" };
    const plainTag = request("/").headers.get("etag") ?? "";
    const gzipTag = request("/", { headers: gzip }).headers.get("etag") ?? "";
    expect(gzipTag).toBe(plainTag.replace(/"$/, '-gz"'));
    // A tag of one representation doesn't stand for the other.
    expect(request("/", { headers: { "If-None-Match": gzipTag } }).status).toBe(200);
    expect(request("/", { headers: { ...gzip, "If-None-Match": plainTag } }).status).toBe(200);
    expect(request("/", { headers: { ...gzip, "If-None-Match": gzipTag } }).status).toBe(304);
  });

  test("a bundle without index.html is refused", () => {
    expect(() => webHandler({ files: {} })).toThrow("index.html");
  });
});

describe("the server's handler with the web board", () => {
  const boom = () => {
    throw new Error("boom");
  };

  test("an unexpected error is thrown by the web handler, not answered there", () => {
    const url = new URL("http://127.0.0.1:7317/");
    // A request whose headers can't be read stands in for a bug.
    const bad = new Request(url.href);
    Object.defineProperty(bad, "headers", {
      get() {
        throw new Error("boom");
      },
    });
    expect(() => handle(bad, url)).toThrow("boom");
  });

  test("an unexpected error is reported and answered 500 with the security headers", async () => {
    const reported: unknown[] = [];
    const handler = createHandler(
      new Router(),
      TOKEN,
      (error) => reported.push(error),
      undefined,
      boom,
    );
    const response = await handler(new Request("http://127.0.0.1:7317/tickets"));
    expect(response.status).toBe(500);
    expect(response.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(reported).toHaveLength(1);
    expect((reported[0] as Error).message).toBe("boom");
  });

  test("a known error from the web board isn't reported", async () => {
    const reported: unknown[] = [];
    const handler = createHandler(
      new Router(),
      TOKEN,
      (error) => reported.push(error),
      undefined,
      webHandler(BUNDLE),
    );
    const response = await handler(new Request("http://127.0.0.1:7317/", { method: "POST" }));
    expect(response.status).toBe(405);
    expect(response.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
    expect(reported).toHaveLength(0);
  });

  test("errors of the API don't get the web board's headers", async () => {
    const handler = createHandler(new Router(), TOKEN, () => {}, undefined, boom);
    const response = await handler(new Request("http://127.0.0.1:7317/v1/nope"));
    expect(response.status).toBe(401);
    expect(response.headers.get("content-security-policy")).toBeNull();
  });
});

describe("the server with the web board", () => {
  let dir: string;
  let store: Store;
  let server: EngineServer | undefined;

  beforeEach(async () => {
    dir = await tempDir();
    store = await Store.open({ dataDir: dir });
  });
  afterEach(async () => {
    await server?.stop();
    server = undefined;
    await store.close();
    await removeDir(dir);
  });

  test("serves the board at / without a token", async () => {
    server = startServer({ store, humanToken: TOKEN, bind: "127.0.0.1:0", web: BUNDLE });
    const response = await fetch(new URL("/", server.url));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
    expect(await response.text()).toContain("board");
  });

  test("/v1 still needs a token, even for paths that look like app pages", async () => {
    server = startServer({ store, humanToken: TOKEN, bind: "127.0.0.1:0", web: BUNDLE });
    for (const path of ["/v1", "/v1/health", "/v1/settings"]) {
      const response = await fetch(new URL(path, server.url));
      expect(response.status).toBe(401);
      expect(((await response.json()) as ErrorBody).error.code).toBe("unauthorized");
    }
  });

  test("a missing file answers in the API's error format", async () => {
    server = startServer({ store, humanToken: TOKEN, bind: "127.0.0.1:0", web: BUNDLE });
    const response = await fetch(new URL("/assets/nope.js", server.url));
    expect(response.status).toBe(404);
    expect(((await response.json()) as ErrorBody).error.code).toBe("not_found");
  });

  test("without a bundle, / is 404", async () => {
    server = startServer({ store, humanToken: TOKEN, bind: "127.0.0.1:0" });
    expect((await fetch(new URL("/", server.url))).status).toBe(404);
  });
});
