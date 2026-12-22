/**
 * The account pool (§7.11, §13.3): `GET /v1/accounts` lists the accounts in
 * `[pool] order`, each with its provider, kind, harness and family, its
 * usage-limit mark (until when, why, which run) and its running runs, never
 * its `env` values. `POST /v1/accounts/:name/clear` clears a mark early.
 */
import {
  type Account,
  type AccountMarkRecord,
  accountFamily,
  accountPool,
  DEFAULT_ACCOUNT_LIMITS,
  isRunInProgress,
} from "@herdr-board/core";
import type { Store } from "../store/store.ts";
import { ApiError, json } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

/** One account as the API shows it: no `env` values (§7.11). */
export interface AccountView {
  name: string;
  provider: string;
  kind: Account["kind"];
  harness: Account["harness"];
  family: string;
  models: string[] | null;
  limits: string[];
  use_extra_usage: boolean;
  /** Its usage-limit mark, while it holds; `null` when the account is available. */
  mark: Omit<AccountMarkRecord, "account"> | null;
  /** The ids of its runs under way. */
  running: string[];
}

export interface AccountsView {
  accounts: AccountView[];
  /** What is wrong with `runtime/accounts.json`, if anything (§7.11). */
  problem: string | null;
}

/** The account pool in order, with marks and running runs (§13.3). */
export function accountsView(store: Store, now: Date): AccountsView {
  const pool = store.global ? accountPool(store.global) : undefined;
  const runs = store.runs().filter(isRunInProgress);
  return {
    accounts: (pool?.accounts ?? []).map(({ name, account }) =>
      accountView(store, name, account, now, runs),
    ),
    problem: store.accounts?.problem() ?? null,
  };
}

function accountView(
  store: Store,
  name: string,
  account: Account,
  now: Date,
  runs: readonly { id: string; account?: string | undefined }[],
): AccountView {
  const mark = store.accounts?.markOf(name, now);
  const { account: _, ...rest } = mark ?? { account: name };
  return {
    name,
    provider: account.provider,
    kind: account.kind,
    harness: account.harness,
    family: accountFamily(account),
    models: account.models ? [...account.models] : null,
    limits: [...(account.limits ?? DEFAULT_ACCOUNT_LIMITS)],
    use_extra_usage: account.use_extra_usage ?? false,
    mark: mark ? (rest as Omit<AccountMarkRecord, "account">) : null,
    running: runs.filter((r) => r.account === name).map((r) => r.id),
  };
}

export function accountRoutes(router: Router, context: ApiContext): void {
  const { store } = context;
  const now = () => context.now?.() ?? new Date();
  router.get("/v1/accounts", () => json(accountsView(store, now())));
  // Human token only (§13.3): run tokens may use only the routes marked for them.
  router.post("/v1/accounts/:name/clear", async ({ params }) => {
    const name = params.name ?? "";
    const at = now();
    const pool = store.global ? accountPool(store.global) : undefined;
    const entry = pool?.accounts.find((a) => a.name === name);
    if (entry === undefined) {
      throw new ApiError(404, "unknown_account", `no account named ${name} in the pool`, {
        account: name,
      });
    }
    await store.accounts.clear(name, at);
    return json({
      account: accountView(store, name, entry.account, at, store.runs().filter(isRunInProgress)),
    });
  });
}
