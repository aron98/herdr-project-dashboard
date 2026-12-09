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
  /** Load again now (after a change made on the page); settles when done. */
  reload: () => Promise<void>;
}

/**
 * Loads `path` whenever it or `revision` changes; a `null` path loads
 * nothing, and neither does revision 0: the first load waits for the feed's
 * hello (feed.ts), so a page loads its data once. `load` replaces the plain `GET` when the page needs more than one
 * request.
 */
export function useResource<T>(
  path: string | null,
  revision: number,
  onSessionEnded: () => void,
  load: (path: string) => Promise<T> = api,
): Resource<T> {
  const [state, setState] = useState<{
    path: string | null;
    data: T | null;
    error: ApiFailure | null;
  }>({ path, data: null, error: null });
  const loading = useRef<Promise<void> | null>(null);
  const again = useRef(false);
  const latest = useRef({ path, load, onSessionEnded, mounted: true });
  latest.current = { ...latest.current, path, load, onSessionEnded };

  const reload = useCallback((): Promise<void> => {
    if (loading.current !== null) {
      again.current = true;
      return loading.current;
    }
    const run = async () => {
      do {
        again.current = false;
        const { path: wanted, load: fetcher } = latest.current;
        if (wanted === null) return;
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
    };
    loading.current = run().finally(() => {
      loading.current = null;
    });
    return loading.current;
  }, []);

  useEffect(() => {
    latest.current.mounted = true;
    return () => {
      latest.current.mounted = false;
    };
  }, []);
  // Revision 0: the feed hasn't said hello yet, and the first load waits for it.
  useEffect(() => {
    if (revision > 0) reload();
  }, [path, revision, reload]);

  const current = state.path === path;
  return {
    data: current ? state.data : null,
    error: current ? state.error : null,
    reload,
  };
}
