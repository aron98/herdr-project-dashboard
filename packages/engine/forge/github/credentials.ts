/**
 * The `[github]` settings in use (§8.6, §12.1): the App's ID and its private
 * key, read from `private_key_file` on the control node. A key file that
 * can't be read, or that others than its owner can read, is a problem
 * `/v1/health` and `board doctor` report, and the App isn't used. The
 * optional `person_token_file` is checked the same way; it is used from
 * M6.11 (#188) on, and a problem with it doesn't stop the App.
 */
import { constants, type Stats } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import type { ForgeProblem, GitHubConfig } from "@herdr-board/core";
import { expandHome } from "../../dispatch/checkout.ts";
import { GitHubApp, readPrivateKey } from "./app.ts";
import { RateLimits } from "./limits.ts";

/**
 * How long `/v1/health` takes the latest {@link GitHubAppService.state} as
 * the key files' state, in ms, rather than looking at them again: every
 * view polls health. A `[github]` edit is seen at once all the same.
 */
export const HEALTH_STATE_MS = 10_000;

/** What the engine can do with `[github]`. */
export type GitHubAppState =
  | { configured: false }
  | { configured: true; ok: true; app: GitHubApp }
  | { configured: true; ok: false; problem: string };

export interface GitHubAppServiceOptions {
  /** The `[github]` settings in use; read again at each use, so an edit applies at once. */
  config: () => GitHubConfig | undefined;
  /** The control node's home folder, for `~`. */
  home: string;
  /** For tests: GitHub's API, a fake's. */
  apiUrl?: string;
  fetch?: typeof fetch;
  now?: () => Date;
  /** Whether the platform has POSIX file modes; true but on Windows. */
  checkMode?: boolean;
}

/**
 * The board's App, as `[github]` sets it up now. The App (and the tokens it
 * holds) is kept while the settings and the key file stay the same.
 */
export class GitHubAppService {
  /** GitHub's budget, shared by the pull requests and the issue sync (§14.6). */
  readonly limits = new RateLimits();
  private kept: { stamp: string; state: GitHubAppState } | undefined;
  private problem: string | undefined;
  private personProblem: string | undefined;
  /** The {@link state} being worked out: calls at the same time share it, and its App. */
  private pending: Promise<GitHubAppState> | undefined;
  /** The latest {@link state}: when it was worked out, and for which `[github]`. */
  private latest: { at: number; config: string; state: GitHubAppState } | undefined;

  constructor(private readonly options: GitHubAppServiceOptions) {}

  /** The App, or why it can't be used; `configured: false` without `[github]`. */
  state(): Promise<GitHubAppState> {
    if (this.pending === undefined) {
      const config = JSON.stringify(this.options.config() ?? null);
      const pending = this.load().finally(() => {
        if (this.pending === pending) this.pending = undefined;
      });
      this.pending = pending;
      pending.then(
        (state) => {
          this.latest = { at: this.now(), config, state };
        },
        () => {},
      );
    }
    return this.pending;
  }

  /**
   * {@link state}, or the latest one when it is less than `maxAgeMs` old
   * and `[github]` hasn't changed since: for `/v1/health`, which every view
   * polls, so that it doesn't look at the key files each time.
   */
  recentState(maxAgeMs = HEALTH_STATE_MS): Promise<GitHubAppState> {
    const latest = this.latest;
    if (
      latest !== undefined &&
      this.now() - latest.at < maxAgeMs &&
      latest.config === JSON.stringify(this.options.config() ?? null)
    ) {
      return Promise.resolve(latest.state);
    }
    return this.state();
  }

  private now(): number {
    return (this.options.now?.() ?? new Date()).getTime();
  }

  /**
   * The person's token from `[github] person_token_file` (§8.5, Q7), for
   * their decisions on pull requests; `undefined` without one, or when the
   * file can't be used (a problem `/v1/health` reports).
   */
  async personToken(): Promise<string | undefined> {
    const file = this.options.config()?.person_token_file;
    if (file === undefined) return undefined;
    const found = await this.secretFile("person_token_file", file, "your token");
    if (found.problem !== undefined) return undefined;
    const token = (await readFile(found.path, "utf8")).trim();
    return token === "" ? undefined : token;
  }

  /** What's wrong with `[github] person_token_file`, as the latest {@link state} found it. */
  personTokenProblem(): string | undefined {
    return this.personProblem;
  }

  private async load(): Promise<GitHubAppState> {
    const config = this.options.config();
    if (config === undefined) {
      this.problem = undefined;
      this.personProblem = undefined;
      return { configured: false };
    }
    this.personProblem =
      config.person_token_file === undefined
        ? undefined
        : (await this.secretFile("person_token_file", config.person_token_file, "your token"))
            .problem;
    const key = await this.secretFile(
      "private_key_file",
      config.private_key_file,
      "the App's private key",
    );
    if (key.problem !== undefined) return this.fail(key.problem);
    const { path, info } = key;
    const stamp = `${config.app_id}\0${path}\0${info.mtimeMs}\0${info.size}\0${info.ino}`;
    if (this.kept?.stamp === stamp) {
      this.problem =
        this.kept.state.configured && !this.kept.state.ok ? this.kept.state.problem : undefined;
      return this.kept.state;
    }
    let state: GitHubAppState;
    try {
      const key = readPrivateKey(await readFile(path, "utf8"));
      state = {
        configured: true,
        ok: true,
        app: new GitHubApp({
          appId: config.app_id,
          privateKey: key,
          limits: this.limits,
          ...(this.options.apiUrl !== undefined ? { apiUrl: this.options.apiUrl } : {}),
          ...(this.options.fetch !== undefined ? { fetch: this.options.fetch } : {}),
          ...(this.options.now !== undefined ? { now: this.options.now } : {}),
        }),
      };
    } catch (error) {
      state = {
        configured: true,
        ok: false,
        problem: `[github] private_key_file ${path} ${(error as Error).message}`,
      };
    }
    this.kept = { stamp, state };
    this.problem = state.configured && !state.ok ? state.problem : undefined;
    return state;
  }

  /** The problems the latest {@link state} found, for `/v1/health` (§13.3). */
  problems(): ForgeProblem[] {
    return [this.problem, this.personProblem]
      .filter((message) => message !== undefined)
      .map((message) => ({ forge: "github", message }));
  }

  /**
   * A `[github]` file that holds a secret: there, a file, and readable by its
   * owner only (where the platform has file modes).
   */
  private async secretFile(
    setting: string,
    file: string,
    what: string,
  ): Promise<{ problem?: undefined; path: string; info: Stats } | { problem: string }> {
    const path = expandHome(file, this.options.home);
    try {
      const info = await stat(path);
      if (!info.isFile()) return { problem: `[github] ${setting} ${path} isn't a file` };
      const checkMode = this.options.checkMode ?? process.platform !== "win32";
      if (checkMode && (info.mode & 0o077) !== 0) {
        return {
          problem: `[github] ${setting} ${path} can be read by others than its owner (mode ${(info.mode & 0o777).toString(8).padStart(4, "0")}): chmod 600 ${path}`,
        };
      }
      await access(path, constants.R_OK);
      return { path, info };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return {
        problem:
          code === "ENOENT"
            ? `[github] ${setting} ${path} doesn't exist: put ${what} there (mode 0600)`
            : `[github] ${setting} ${path} can't be read (${(error as Error).message})`,
      };
    }
  }

  private fail(problem: string): GitHubAppState {
    this.kept = undefined;
    this.problem = problem;
    return { configured: true, ok: false, problem };
  }
}
