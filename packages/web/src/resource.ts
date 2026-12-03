/**
 * One API answer a page shows, loaded at the start and again with every
 * change the feed reports (§3.4, Live). Loads never overlap: a change during
 * a load starts one more after it. A load that fails keeps the last answer
 * shown with the problem beside it; a `401` ends the session.
 */
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { ApiFailure, api } from "./api.ts";

export interface Resource<T> {
  /** The last answer; `null` until the first one. */
  data: T | null;
  /** Why the last load failed, if it did. */
  error: ApiFailure | null;
  /** Load again now. */
  reload: () => void;
}

/**
 * Loads `path` whenever it or `revision` changes. `load` replaces the plain
 * `GET` when the page needs more than one request.
 */
export function useResource<T>(
  path: string,
  revision: number,
  onSessionEnded: () => void,
  load: (path: string) => Promise<T> = api,
): Resource<T> {
  const [state, setState] = useState<{ path: string; data: T | null; error: ApiFailure | null }>({
    path,
    data: null,
    error: null,
  });
  const loading = useRef(false);
  const again = useRef(false);
  const latest = useRef({ path, load, onSessionEnded, mounted: true });
  latest.current = { ...latest.current, path, load, onSessionEnded };

  const reload = useCallback(async () => {
    if (loading.current) {
      again.current = true;
      return;
    }
    loading.current = true;
    try {
      do {
        again.current = false;
        const { path: wanted, load: fetcher } = latest.current;
        try {
          const data = await fetcher(wanted);
          if (!latest.current.mounted) return;
          setState({ path: wanted, data, error: null });
        } catch (thrown) {
          if (!latest.current.mounted) return;
          const error =
            thrown instanceof ApiFailure
              ? thrown
              : new ApiFailure(
                  0,
                  "failed",
                  thrown instanceof Error ? thrown.message : String(thrown),
                );
          if (error.signedOut) {
            latest.current.onSessionEnded();
            return;
          }
          // A failure for another address doesn't keep the old address's answer.
          setState((current) => ({
            path: wanted,
            data: current.path === wanted ? current.data : null,
            error,
          }));
        }
        // The address changed during the load: load the new one.
        if (latest.current.path !== wanted) again.current = true;
      } while (again.current);
    } finally {
      loading.current = false;
    }
  }, []);

  useEffect(() => {
    latest.current.mounted = true;
    return () => {
      latest.current.mounted = false;
    };
  }, []);
  useEffect(() => {
    reload();
  }, [path, revision, reload]);

  const current = state.path === path;
  return {
    data: current ? state.data : null,
    error: current ? state.error : null,
    reload,
  };
}
