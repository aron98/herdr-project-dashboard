/**
 * A small router (plan §1): routes are a method and a path pattern such as
 * `/v1/tickets/:key`. Segments starting with `:` match one non-empty path
 * segment and are passed to the handler, decoded.
 */
import type { Run } from "@herdr-board/core";
import { methodNotAllowed, notFound } from "./errors.ts";

export type Params = Record<string, string>;

/**
 * Who made a request (§13.2): the person, with the human token or the web
 * board's session cookie (`session` is the session's key), or one run with
 * its run token.
 */
export type Caller =
  | { type: "human"; via?: "token" | "session"; session?: string }
  | { type: "run"; run: Run };

export interface RouteContext {
  request: Request;
  url: URL;
  params: Params;
  /** The human when left out (tests calling a handler directly). */
  caller?: Caller;
  /**
   * Lets this request take as long as it needs: without it the server closes
   * a connection that is silent for its idle timeout. Absent without a server.
   */
  keepOpen?: (() => void) | undefined;
}

export interface RouteOptions {
  /**
   * A run token may use the route (§13.2), for its own ticket (`:key`) and
   * project (`:slug`) only. Other routes are for the human token.
   */
  runToken?: boolean;
  /**
   * A chat run's token (§9.3, §13.2) may use the route, for its project and
   * the tickets of it. `runToken` alone doesn't let it, nor this another run.
   */
  chatToken?: boolean;
}

export type Handler = (context: RouteContext) => Response | Promise<Response>;

interface Route {
  method: string;
  segments: string[];
  handler: Handler;
  runToken: boolean;
  chatToken: boolean;
}

export interface Match {
  handler: Handler;
  params: Params;
  /** See {@link RouteOptions.runToken}. */
  runToken: boolean;
  /** See {@link RouteOptions.chatToken}. */
  chatToken: boolean;
}

export class Router {
  private readonly routes: Route[] = [];

  add(method: string, pattern: string, handler: Handler, options: RouteOptions = {}): this {
    if (!pattern.startsWith("/")) throw new Error(`a route pattern starts with /: ${pattern}`);
    this.routes.push({
      method: method.toUpperCase(),
      segments: split(pattern),
      handler,
      runToken: options.runToken ?? false,
      chatToken: options.chatToken ?? false,
    });
    return this;
  }

  get(pattern: string, handler: Handler, options?: RouteOptions): this {
    return this.add("GET", pattern, handler, options);
  }
  post(pattern: string, handler: Handler, options?: RouteOptions): this {
    return this.add("POST", pattern, handler, options);
  }
  put(pattern: string, handler: Handler, options?: RouteOptions): this {
    return this.add("PUT", pattern, handler, options);
  }
  patch(pattern: string, handler: Handler, options?: RouteOptions): this {
    return this.add("PATCH", pattern, handler, options);
  }
  delete(pattern: string, handler: Handler, options?: RouteOptions): this {
    return this.add("DELETE", pattern, handler, options);
  }

  /** The routes a run token may use, or a chat run's (see {@link RouteOptions}). */
  runTokenRoutes(
    kind: "runToken" | "chatToken" = "runToken",
  ): { method: string; pattern: string }[] {
    return this.routes
      .filter((r) => r[kind])
      .map((r) => ({ method: r.method, pattern: `/${r.segments.join("/")}` }));
  }

  /**
   * Finds the handler for a request. Throws 404 if no route matches the path,
   * 405 if routes match the path but not the method. `HEAD` falls back to `GET`.
   */
  match(method: string, pathname: string): Match {
    const path = split(pathname);
    const allowed = new Set<string>();
    let get: Match | undefined;
    for (const route of this.routes) {
      const params = matchSegments(route.segments, path);
      if (!params) continue;
      const { handler, runToken, chatToken } = route;
      const found = { handler, params, runToken, chatToken };
      if (route.method === method) return found;
      if (method === "HEAD" && route.method === "GET") get ??= found;
      allowed.add(route.method);
    }
    if (get) return get;
    if (allowed.size === 0) throw notFound(`no such endpoint: ${pathname}`);
    throw methodNotAllowed(method, [...allowed]);
  }
}

function split(path: string): string[] {
  return path.split("/").filter((s) => s !== "");
}

function matchSegments(pattern: string[], path: string[]): Params | undefined {
  if (pattern.length !== path.length) return undefined;
  const params: Params = {};
  for (const [i, want] of pattern.entries()) {
    const got = path[i] as string;
    if (want.startsWith(":")) {
      let value: string;
      try {
        value = decodeURIComponent(got);
      } catch {
        return undefined;
      }
      params[want.slice(1)] = value;
    } else if (want !== got) {
      return undefined;
    }
  }
  return params;
}
