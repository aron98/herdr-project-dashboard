/**
 * Merging the mods' suggested keys into the person's `keys.json` (spec §3.3),
 * and taking them out again. Pure: the caller reads and writes the files and
 * asks the person.
 */

/** A `keys.json`: sections (`global`, `terminal`, `layout:<name>`, `mod:<name>`) of key → action. */
export type KeysFile = Record<string, Record<string, unknown>>;

/** One key install set: what it was before, so uninstall can put it back. */
export interface KeyRecord {
  section: string;
  key: string;
  /** The action install bound. */
  action: unknown;
  /** The action the person had there, when install took a used key; absent when the key was free. */
  previous?: unknown;
}

/** What install did to `keys.json`. */
export interface KeysRecord {
  keys: KeyRecord[];
  /** Sections install created, removed again when uninstall leaves them empty. */
  sections: string[];
}

/** A used key the person is asked about. */
export interface KeyQuestion {
  section: string;
  key: string;
  current: unknown;
  suggested: unknown;
}

export const EMPTY_KEYS_RECORD: KeysRecord = Object.freeze({ keys: [], sections: [] });

/** Whether two JSON values are the same. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return (
    ka.length === kb.length &&
    ka.every(
      (k) =>
        Object.hasOwn(b, k) &&
        sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    )
  );
}

/**
 * Reads a `keys.json`'s text: an object of sections, each an object. Throws
 * on anything else, so a file the app wouldn't read either is left alone.
 */
export function parseKeys(text: string, what = "keys.json"): KeysFile {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${what} is not a JSON object`);
  }
  for (const [section, keys] of Object.entries(value)) {
    if (typeof keys !== "object" || keys === null || Array.isArray(keys)) {
      throw new Error(`${what}: section ${section} is not an object`);
    }
  }
  return value as KeysFile;
}

/**
 * On macOS the suggested keys are used as they are; elsewhere `cmd-` becomes
 * `ctrl-`, as Herdr's own defaults do.
 */
export function keysForPlatform(suggested: KeysFile, platform: string): KeysFile {
  if (platform === "darwin") return suggested;
  const out: KeysFile = {};
  for (const [section, keys] of Object.entries(suggested)) {
    out[section] = {};
    for (const [key, action] of Object.entries(keys)) {
      out[section][key.replace(/^cmd-/, "ctrl-")] = action;
    }
  }
  return out;
}

function clone(keys: KeysFile): KeysFile {
  return structuredClone(keys);
}

function find(record: KeysRecord, section: string, key: string): KeyRecord | undefined {
  return record.keys.find((r) => r.section === section && r.key === key);
}

/**
 * Merges `suggested` into the person's `keys`. A free key is added; a key
 * already bound to the same action is left as it is; a key the person uses
 * for something else is taken only when `take` says so. `record` is what an
 * earlier install did: its keys stay recorded while they still hold install's
 * action, so running install again changes nothing and asks nothing.
 */
export async function mergeKeys(
  keys: KeysFile,
  suggested: KeysFile,
  record: KeysRecord,
  take: (question: KeyQuestion) => Promise<boolean>,
): Promise<{ keys: KeysFile; record: KeysRecord; skipped: KeyQuestion[] }> {
  const out = clone(keys);
  const next: KeysRecord = { keys: [], sections: [] };
  const skipped: KeyQuestion[] = [];
  for (const [section, wanted] of Object.entries(suggested)) {
    const created = out[section] === undefined;
    const target = out[section] ?? {};
    if (created || record.sections.includes(section)) next.sections.push(section);
    for (const [key, action] of Object.entries(wanted)) {
      const current = target[key];
      const earlier = find(record, section, key);
      if (current === undefined) {
        target[key] = action;
        next.keys.push({ section, key, action });
      } else if (sameJson(current, action)) {
        // Install's own (keep its record), or the person had bound it already (not ours).
        if (earlier && sameJson(earlier.action, action)) next.keys.push(earlier);
      } else {
        const question = { section, key, current, suggested: action };
        if (await take(question)) {
          target[key] = action;
          next.keys.push({ section, key, action, previous: current });
        } else {
          skipped.push(question);
        }
      }
    }
    if (Object.keys(target).length > 0 || !created) out[section] = target;
  }
  // Keys an earlier install set that are no longer suggested: take them out.
  const dropped: KeysRecord = {
    keys: record.keys.filter(
      (r) => !next.keys.some((n) => n.section === r.section && n.key === r.key),
    ),
    sections: record.sections.filter((s) => !next.sections.includes(s)),
  };
  return { keys: unmergeKeys(out, dropped), record: next, skipped };
}

/**
 * Takes out what install added: each recorded key that still holds
 * install's action goes back to what the person had (or goes, if it was
 * free); a key the person has rebound since is theirs and stays. A section
 * install created goes when nothing is left in it.
 */
export function unmergeKeys(keys: KeysFile, record: KeysRecord): KeysFile {
  const out = clone(keys);
  for (const r of record.keys) {
    const section = out[r.section];
    if (section === undefined || !sameJson(section[r.key], r.action)) continue;
    if (r.previous === undefined) delete section[r.key];
    else section[r.key] = r.previous;
  }
  for (const name of record.sections) {
    const section = out[name];
    if (section !== undefined && Object.keys(section).length === 0) delete out[name];
  }
  return out;
}

/** A `keys.json`'s text as install writes it. */
export function formatKeys(keys: KeysFile): string {
  return `${JSON.stringify(keys, null, 2)}\n`;
}
