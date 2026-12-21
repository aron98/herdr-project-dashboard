/**
 * `/v1/engine/update` (§4.6, §13.3), for the human token only: the last
 * check's result, a check now, and an install on request. These are exempt
 * from the contract check, so any client can still report and update.
 */
import { UpdateRefusedError, type UpdateService } from "../update/service.ts";
import { ApiError, json } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

function updaterOf(context: ApiContext): UpdateService {
  if (!context.updater) {
    throw new ApiError(503, "unavailable", "this engine doesn't check for updates");
  }
  return context.updater;
}

export function engineUpdateRoutes(router: Router, context: ApiContext): void {
  router.get("/v1/engine/update", () => json(updaterOf(context).result()));

  router.post("/v1/engine/update/check", async () => json(await updaterOf(context).check()));

  router.post("/v1/engine/update", async () => {
    const updater = updaterOf(context);
    try {
      const switched = await updater.install();
      return json(switched, 202);
    } catch (error) {
      if (error instanceof UpdateRefusedError) {
        throw new ApiError(409, error.code, error.message, error.details);
      }
      throw error;
    }
  });
}
