/**
 * `/v1/engine/update` (§4.6, §13.3), for the human token only: the last
 * check's result, a check now, and an install on request. These are exempt
 * from the contract check, so any client can still report and update.
 */
import {
  UpdateCheckFailedError,
  UpdateRefusedError,
  type UpdateService,
  UpdateStoppedError,
} from "../update/service.ts";
import { ApiError, json } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

function updaterOf(context: ApiContext): UpdateService {
  if (!context.updater) {
    throw new ApiError(503, "unavailable", "this engine doesn't check for updates");
  }
  return context.updater;
}

/** The API's answer for what an update throws on purpose (§13.3). */
function apiError(error: unknown): unknown {
  if (error instanceof UpdateRefusedError) {
    return new ApiError(409, error.code, error.message, error.details);
  }
  if (error instanceof UpdateCheckFailedError) {
    return new ApiError(503, "check_failed", error.message);
  }
  if (error instanceof UpdateStoppedError) return new ApiError(503, "unavailable", error.message);
  return error;
}

export function engineUpdateRoutes(router: Router, context: ApiContext): void {
  router.get("/v1/engine/update", () => json(updaterOf(context).result()));

  // Both answer only once the release is downloaded and verified, which
  // takes longer than a silent connection stays open.
  router.post("/v1/engine/update/check", async ({ keepOpen }) => {
    const updater = updaterOf(context);
    keepOpen?.();
    try {
      return json(await updater.check());
    } catch (error) {
      throw apiError(error);
    }
  });

  router.post("/v1/engine/update", async ({ keepOpen }) => {
    const updater = updaterOf(context);
    keepOpen?.();
    try {
      return json(await updater.install(), 202);
    } catch (error) {
      throw apiError(error);
    }
  });
}
