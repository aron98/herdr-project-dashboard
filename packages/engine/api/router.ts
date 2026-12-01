/**
 * A small router (plan §1): routes are a method and a path pattern such as
 * `/v1/tickets/:key`. Segments starting with `:` match one non-empty path
 * segment and are passed to the handler, decoded.
 */
import { methodNotAllowed, notFound } from "./errors.ts";

export type Params = Record<string, string>;

export interface RouteContext {
  request: Request;
  url: URL;
  params: Params;
}

export type Handler = (context: RouteContext) => Response | Promise<Response>;

interface Route {
  method: string;
  segments: string[];
  handler: Handler;
}

export class Router {
  private readonly routes: Route[] = [];

  add(method: string, pattern: string, handler: Handler): this {
    if (!pattern.startsWith("/")) throw new Error(`a route pattern starts with /: ${pattern}`);
    this.routes.push({ method: method.toUpperCase(), segments: split(pattern), handler });
    return this;
  }

  get(pattern: string, handler: Handler): this {
    return this.add("GET", pattern, handler);
  }
  post(pattern: string, handler: Handler): this {
    return this.add("POST", pattern, handler);
  }
  put(pattern: string, handler: Handler): this {
    return this.add("PUT", pattern, handler);
  }
  patch(pattern: string, handler: Handler): this {
    return this.add("PATCH", pattern, handler);
  }
  delete(pattern: string, handler: Handler): this {
    return this.add("DELETE", pattern, handler);
  }

  /**
   * Finds the handler for a request. Throws 404 if no route matches the path,
   * 405 if routes match the path but not the method. `HEAD` falls back to `GET`.
   */
  match(method: string, pathname: string): { handler: Handler; params: Params } {
    const path = split(pathname);
    const allowed = new Set<string>();
    let get: { handler: Handler; params: Params } | undefined;
    for (const route of this.routes) {
      const params = matchSegments(route.segments, path);
      if (!params) continue;
      if (route.method === method) return { handler: route.handler, params };
      if (method === "HEAD" && route.method === "GET") get ??= { handler: route.handler, params };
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
