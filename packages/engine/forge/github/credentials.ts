/**
 * The `[github]` settings in use (§8.6, §12.1): the App's ID and its private
 * key, read from `private_key_file` on the control node. A key file that
 * can't be read, or that others than its owner can read, is a problem
 * `/v1/health` and `board doctor` report, and the App isn't used.
 */
import { readFile, stat } from "node:fs/promises";
import type { ForgeProblem, GitHubConfig } from "@herdr-board/core";
import { expandHome } from "../../dispatch/checkout.ts";
import { GitHubApp, readPrivateKey } from "./app.ts";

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
  private kept: { stamp: string; state: GitHubAppState } | undefined;
  private problem: string | undefined;

  constructor(private readonly options: GitHubAppServiceOptions) {}

  /** The App, or why it can't be used; `configured: false` without `[github]`. */
  async state(): Promise<GitHubAppState> {
    const config = this.options.config();
    if (config === undefined) {
      this.problem = undefined;
      return { configured: false };
    }
    const path = expandHome(config.private_key_file, this.options.home);
    let stamp: string;
    try {
      const info = await stat(path);
      if (!info.isFile()) return this.fail(`[github] private_key_file ${path} isn't a file`);
      const checkMode = this.options.checkMode ?? process.platform !== "win32";
      if (checkMode && (info.mode & 0o077) !== 0) {
        return this.fail(
          `[github] private_key_file ${path} can be read by others than its owner (mode ${(info.mode & 0o777).toString(8).padStart(4, "0")}): chmod 600 ${path}`,
        );
      }
      stamp = `${config.app_id}\0${path}\0${info.mtimeMs}\0${info.size}\0${info.ino}`;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return this.fail(
        code === "ENOENT"
          ? `[github] private_key_file ${path} doesn't exist: put the App's private key there (mode 0600)`
          : `[github] private_key_file ${path} can't be read (${(error as Error).message})`,
      );
    }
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

  /** The problem the latest {@link state} found, for `/v1/health` (§13.3). */
  problems(): ForgeProblem[] {
    return this.problem === undefined ? [] : [{ forge: "github", message: this.problem }];
  }

  private fail(problem: string): GitHubAppState {
    this.kept = undefined;
    this.problem = problem;
    return { configured: true, ok: false, problem };
  }
}
