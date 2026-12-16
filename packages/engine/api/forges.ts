/**
 * `POST /v1/forges/check` (§8.6, §13.3): checks the board's GitHub App now,
 * for `board doctor`: its key, GitHub taking it, and its installation and
 * permissions on each project's GitHub repository. It changes nothing; the
 * key and tokens never leave the engine. Not for run tokens.
 */
import { checkGitHubApp, type ForgesCheckResponse } from "../forge/github/check.ts";
import { json } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

export function forgeRoutes(router: Router, context: ApiContext): void {
  const github = context.github;
  router.post("/v1/forges/check", async () => {
    const response: ForgesCheckResponse = {
      checks: github ? await checkGitHubApp(github, context.store.projects()) : [],
    };
    return json(response);
  });
}
