/** GitHub behind the forge interface (§8.6): API calls from the engine, as the board's App. */
import type { BranchPush, ForgeRepo, NodeExec, PushOutcome } from "../types.ts";
import type { GitHubApp } from "./app.ts";
import type { GitHubAppService } from "./credentials.ts";
import { GitHubPulls } from "./pulls.ts";
import { originIsRepo, pushWithAppToken } from "./push.ts";
import { type GitHubRepo, repoName } from "./remote.ts";

export class GitHubRepository implements ForgeRepo {
  readonly kind = "github";
  readonly label = "GitHub";
  readonly name: string;
  readonly key: string;

  constructor(
    private readonly service: GitHubAppService,
    private readonly at: GitHubRepo,
  ) {
    this.name = repoName(at);
    this.key = this.name.toLowerCase();
  }

  waitUntil(now: Date): Date | undefined {
    return this.service.limits.waitUntil(this.at.owner, now);
  }

  async pulls(options: { fresh?: boolean } = {}): Promise<GitHubPulls> {
    return new GitHubPulls(await this.app(options.fresh === true), this.at);
  }

  async push(exec: NodeExec, push: BranchPush): Promise<PushOutcome> {
    let app: GitHubApp;
    try {
      app = await this.app(false);
    } catch (error) {
      return { ok: false, reason: (error as Error).message, refused: false };
    }
    return pushWithAppToken(app, exec, { repo: this.at, ...push });
  }

  isOrigin(exec: NodeExec, clone: string): Promise<boolean> {
    return originIsRepo(exec, clone, this.at);
  }

  personToken(): Promise<string | undefined> {
    return this.service.personToken();
  }

  /** The App; its latest state when that is recent, not the key files read again per ticket per pass. */
  private async app(fresh: boolean): Promise<GitHubApp> {
    const state = await (fresh ? this.service.state() : this.service.recentState());
    if (!state.configured) throw new Error("[github] isn't set");
    if (!state.ok) throw new Error(state.problem);
    return state.app;
  }
}
