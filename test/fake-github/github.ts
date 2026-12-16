/**
 * A fake of GitHub's REST API for the board's GitHub App (§8.6), in process:
 * tests pass its `fetch` to the engine. Tests never call the real GitHub.
 *
 * It checks what GitHub checks: the App's JWT (RS256, signed with the App's
 * key, its `iss`, `iat` and `exp`), and installation tokens (not expired,
 * not revoked, covering the repository, with the permission a call needs).
 * It records every request (`requests`) and every token it issued
 * (`tokens`).
 */
import { createPublicKey, generateKeyPairSync, type KeyObject, verify } from "node:crypto";

export type Permissions = Record<string, string>;

export interface FakeInstallation {
  id: number;
  account: string;
  permissions: Permissions;
  /** The repositories it covers, `owner/name`; all of the account's when left out. */
  repositories?: string[];
}

export interface FakeRepo {
  owner: string;
  name: string;
  default_branch: string;
  allow_auto_merge: boolean;
  /** Rules by branch (`GET /repos/…/rules/branches/:branch`), such as `{ type: "pull_request" }`. */
  rules: Record<string, { type: string }[]>;
  /** Branches with classic branch protection. */
  protectedBranches: string[];
  /**
   * The protection of some of those branches, as `GET …/branches/:branch/protection`
   * answers it (`required_pull_request_reviews`, `restrictions`, …). A
   * protected branch not in it answers 403, as to an App without
   * Administration (read).
   */
  protection: Record<string, Record<string, unknown>>;
}

export interface IssuedToken {
  token: string;
  installation: number;
  /** The repositories it is limited to (names); every one of the installation's without. */
  repositories?: string[];
  permissions: Permissions;
  expiresAt: Date;
  revoked: boolean;
}

export interface RecordedRequest {
  method: string;
  path: string;
  /** `jwt`, `token:<token>` or `none`. */
  auth: string;
  body: unknown;
}

/** A fresh RSA key pair, as GitHub gives an App's private key (PKCS#1 PEM). */
export function appKeyPair(): { privateKey: string; publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return { privateKey, publicKey: createPublicKey(publicKey) };
}

export interface FakeGitHubOptions {
  appId: number;
  /** The App's public key, to check its JWTs. */
  publicKey: KeyObject;
  /** The fake's clock; the real one by default. */
  now?: () => Date;
  /** How long a token lasts; an hour, as on GitHub. */
  tokenMs?: number;
}

export class FakeGitHub {
  readonly url = "https://api.github.test";
  readonly installations: FakeInstallation[] = [];
  readonly repos = new Map<string, FakeRepo>();
  readonly tokens: IssuedToken[] = [];
  readonly requests: RecordedRequest[] = [];
  private counter = 0;
  private readonly now: () => Date;

  constructor(private readonly options: FakeGitHubOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /** Installs the App on an account, with these permissions. */
  install(installation: FakeInstallation): FakeInstallation {
    this.installations.push(installation);
    return installation;
  }

  /** Removes the App's installation `id`: its tokens stop working, as on GitHub. */
  uninstall(id: number): void {
    const at = this.installations.findIndex((i) => i.id === id);
    if (at >= 0) this.installations.splice(at, 1);
  }

  /** A repository the fake knows. */
  repo(fullName: string, settings: Partial<Omit<FakeRepo, "owner" | "name">> = {}): FakeRepo {
    const [owner, name] = fullName.split("/") as [string, string];
    const repo: FakeRepo = {
      owner,
      name,
      default_branch: "main",
      allow_auto_merge: true,
      rules: {},
      protectedBranches: [],
      protection: {},
      ...settings,
    };
    this.repos.set(fullName.toLowerCase(), repo);
    return repo;
  }

  /** The tokens issued that are still valid. */
  liveTokens(): IssuedToken[] {
    return this.tokens.filter((t) => !t.revoked && t.expiresAt > this.now());
  }

  /** Answers a request as GitHub's API would. */
  readonly fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const request =
      input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    const url = new URL(request.url);
    if (url.origin !== this.url) return reply(502, { message: `not the fake GitHub: ${url}` });
    const text = await request.text();
    const body = text === "" ? undefined : JSON.parse(text);
    const header = request.headers.get("authorization") ?? "";
    const auth = this.authOf(header);
    this.requests.push({ method: request.method, path: url.pathname, auth: auth.label, body });
    return this.route(request.method, decodeURI(url.pathname), auth, body);
  }) as typeof fetch;

  private authOf(header: string): { label: string; jwt?: boolean; token?: IssuedToken } {
    const [scheme, credential = ""] = header.split(" ", 2);
    if (scheme === "Bearer" && credential.split(".").length === 3) {
      return this.validJwt(credential) ? { label: "jwt", jwt: true } : { label: "bad-jwt" };
    }
    if (scheme === "token" || scheme === "Bearer") {
      const token = this.tokens.find((t) => t.token === credential);
      if (token && !token.revoked && token.expiresAt > this.now()) {
        return { label: `token:${credential}`, token };
      }
      return { label: "bad-token" };
    }
    return { label: "none" };
  }

  private validJwt(jwt: string): boolean {
    const [header, payload, signature] = jwt.split(".") as [string, string, string];
    const ok = verify(
      "sha256",
      Buffer.from(`${header}.${payload}`),
      this.options.publicKey,
      Buffer.from(signature, "base64url"),
    );
    if (!ok) return false;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as {
      iat: number;
      exp: number;
      iss: number | string;
    };
    const at = this.now().getTime() / 1000;
    return (
      String(claims.iss) === String(this.options.appId) &&
      claims.iat <= at + 60 &&
      claims.exp > at &&
      claims.exp - claims.iat <= 600
    );
  }

  private installationOn(fullName: string): FakeInstallation | undefined {
    const [owner] = fullName.split("/");
    return this.installations.find(
      (i) =>
        i.account.toLowerCase() === owner?.toLowerCase() &&
        (i.repositories === undefined ||
          i.repositories.some((r) => r.toLowerCase() === fullName.toLowerCase())),
    );
  }

  private route(
    method: string,
    path: string,
    auth: { jwt?: boolean; token?: IssuedToken },
    body: unknown,
  ): Response {
    const needJwt = () =>
      auth.jwt ? undefined : reply(401, { message: "A JSON web token could not be decoded" });

    if (method === "GET" && path === "/app") {
      return (
        needJwt() ?? reply(200, { id: this.options.appId, slug: "board-app", name: "Board App" })
      );
    }
    let match = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(path);
    if (method === "GET" && match) {
      const refused = needJwt();
      if (refused) return refused;
      const installation = this.installationOn(`${match[1]}/${match[2]}`);
      if (!installation) return reply(404, { message: "Not Found" });
      return reply(200, {
        id: installation.id,
        account: { login: installation.account },
        permissions: installation.permissions,
      });
    }
    match = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (method === "POST" && match) {
      const refused = needJwt();
      if (refused) return refused;
      const installation = this.installations.find((i) => i.id === Number(match?.[1]));
      if (!installation) return reply(404, { message: "Not Found" });
      const asked = (body ?? {}) as { repositories?: string[]; permissions?: Permissions };
      const permissions = asked.permissions ?? installation.permissions;
      for (const [name, level] of Object.entries(permissions)) {
        const has = installation.permissions[name];
        if (!(has === "write" || (level === "read" && has === "read"))) {
          return reply(422, {
            message: "The permissions requested are not granted to this installation.",
          });
        }
      }
      const token: IssuedToken = {
        token: `ghs_fake${++this.counter}`,
        installation: installation.id,
        ...(asked.repositories ? { repositories: asked.repositories } : {}),
        permissions,
        expiresAt: new Date(this.now().getTime() + (this.options.tokenMs ?? 3_600_000)),
        revoked: false,
      };
      this.tokens.push(token);
      return reply(201, {
        token: token.token,
        expires_at: token.expiresAt.toISOString(),
        permissions,
        ...(asked.repositories
          ? { repositories: asked.repositories.map((name) => ({ name })) }
          : {}),
      });
    }
    if (method === "DELETE" && path === "/installation/token") {
      if (!auth.token) return reply(401, { message: "Bad credentials" });
      auth.token.revoked = true;
      return new Response(null, { status: 204 });
    }
    match = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path);
    if (match) {
      const fullName = `${match[1]}/${match[2]}`;
      const refused = this.tokenRefusal(auth.token, fullName, "metadata", "read");
      if (refused) return refused;
      const repo = this.repos.get(fullName.toLowerCase());
      if (!repo) return reply(404, { message: "Not Found" });
      const rest = match[3] ?? "";
      if (method === "GET" && rest === "") {
        return reply(200, {
          full_name: fullName,
          default_branch: repo.default_branch,
          allow_auto_merge: repo.allow_auto_merge,
        });
      }
      const protection = /^\/branches\/(.+)\/protection$/.exec(rest);
      if (method === "GET" && protection) {
        const name = protection[1] as string;
        const found = repo.protection[name];
        if (found) return reply(200, found);
        if (repo.protectedBranches.includes(name)) {
          return reply(403, { message: "Resource not accessible by integration" });
        }
        return reply(404, { message: "Branch not protected" });
      }
      const branch = /^\/(rules\/branches|branches)\/(.+)$/.exec(rest);
      if (method === "GET" && branch) {
        const name = branch[2] as string;
        if (branch[1] === "rules/branches") return reply(200, repo.rules[name] ?? []);
        return reply(200, { name, protected: repo.protectedBranches.includes(name) });
      }
    }
    return reply(404, { message: "Not Found" });
  }

  /** Why a token can't make a call on `fullName` needing `name: level`; `undefined` when it can. */
  private tokenRefusal(
    token: IssuedToken | undefined,
    fullName: string,
    name: string,
    level: "read" | "write",
  ): Response | undefined {
    if (!token) return reply(401, { message: "Bad credentials" });
    const installation = this.installations.find((i) => i.id === token.installation);
    if (!installation || installation !== this.installationOn(fullName)) {
      return reply(404, { message: "Not Found" });
    }
    const [, repoName] = fullName.split("/");
    if (
      token.repositories &&
      !token.repositories.some((r) => r.toLowerCase() === repoName?.toLowerCase())
    ) {
      return reply(404, { message: "Not Found" });
    }
    const has = token.permissions[name] ?? (name === "metadata" ? "read" : undefined);
    if (!(has === "write" || (level === "read" && has === "read"))) {
      return reply(403, { message: "Resource not accessible by integration" });
    }
    return undefined;
  }
}

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
