/**
 * Bitbucket Data Center behind the forge interface (§8.6): API calls from a
 * node that has the project's required capabilities, with the token that
 * lives there; pushes from the run's node with its own git credentials.
 */
import { redactUrl } from "../../dispatch/checkout.ts";
import type { BranchPush, ForgePulls, ForgeRepo, NodeExec, PushOutcome } from "../types.ts";
import type { NodeAnswer, NodeCall } from "./node.ts";
import { BitbucketPulls } from "./pulls.ts";
import {
  type BitbucketRepo,
  bitbucketRepoKey,
  bitbucketRepoName,
  parseBitbucketRepo,
} from "./remote.ts";

/** Seconds a push may take, as other network steps (§7.5). */
const PUSH_TIMEOUT = 600;

export interface BitbucketRepositoryOptions {
  at: BitbucketRepo;
  /** The project's `repo`: the address pushes go to. */
  remote: string;
  /** Finds the node that makes the calls now ({@link forgeNode}). */
  node: () => Promise<string>;
  call: (node: string, call: NodeCall) => Promise<NodeAnswer>;
  now: () => Date;
}

export class BitbucketRepository implements ForgeRepo {
  readonly kind = "bitbucket";
  readonly label = "Bitbucket";
  readonly name: string;
  readonly key: string;

  constructor(private readonly options: BitbucketRepositoryOptions) {
    this.name = bitbucketRepoName(options.at);
    this.key = bitbucketRepoKey(options.at);
  }

  async pulls(): Promise<ForgePulls> {
    const { at, call, now } = this.options;
    const node = await this.options.node();
    return new BitbucketPulls(
      (request) => call(node, { ...request, tokenFile: at.tokenFile }),
      at,
      now,
    );
  }

  /**
   * `git push` to the project's `repo`, as the run's node clones and fetches
   * it: with the node's own git credentials, never asking for any, and no
   * hook. Only a remote branch that isn't where the lease says refuses it
   * for good: a hook or rule on Bitbucket is a failure that is tried again,
   * and so is a push whose outcome git couldn't tell. A push that arrived
   * though its answer didn't is up to date the next time.
   */
  async push(exec: NodeExec, push: BranchPush): Promise<PushOutcome> {
    const argv = ["git", "-c", "core.hooksPath=/dev/null", "-C", push.clone, "push", "--porcelain"];
    if (push.lease) argv.push(`--force-with-lease=${push.lease.ref}:${push.lease.expected}`);
    argv.push(this.options.remote, push.refspec);
    let result: Awaited<ReturnType<NodeExec>>;
    try {
      result = await exec(argv, {
        env: { GIT_TERMINAL_PROMPT: "0" },
        timeoutSeconds: PUSH_TIMEOUT,
      });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        reason: `the run's node, which the submission is pushed from and can't be reached: ${why}`,
        refused: false,
        unreachable: true,
      };
    }
    if (result.timedOut) return { ok: false, reason: "the push timed out", refused: false };
    if (result.code === 0) return { ok: true, stdout: result.stdout, stderr: result.stderr };
    const rejected = /^!\t.*$/m.exec(result.stdout)?.[0].split("\t").at(-1);
    const why = [rejected, result.stderr.trim()].filter(Boolean).join(": ");
    const stale = /\(stale info\)/.test(rejected ?? "");
    return {
      ok: false,
      reason: redactUrl(why || `git push exited with ${result.code}`).slice(0, 2000),
      refused: stale || /^\[rejected\]/.test(rejected ?? ""),
      ...(stale ? { stale: true } : {}),
    };
  }

  async isOrigin(exec: NodeExec, clone: string): Promise<boolean> {
    const { at } = this.options;
    const origin = await exec(["git", "-C", clone, "remote", "get-url", "origin"], {}).catch(
      () => undefined,
    );
    if (origin === undefined || origin.code !== 0) return false;
    const named = origin.stdout.trim();
    if (named === this.options.remote.trim()) return true;
    const parsed = parseBitbucketRepo(named, {
      bitbucket: { it: { url: at.url, token_file: at.tokenFile } },
    });
    return parsed !== undefined && bitbucketRepoKey(parsed) === this.key;
  }

  /** The token on the node is the board's; the engine holds none of the person's. */
  async personToken(): Promise<undefined> {
    return undefined;
  }
}
