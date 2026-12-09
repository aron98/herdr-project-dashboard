/**
 * `board mods install` and `board mods uninstall` (spec §3.3, plan M3).
 *
 * Install, into the app's home (`~/.config/herdr-app`, or `HERDR_APP_HOME`):
 * 1. copies each `board-*` mod folder into `mods/` (see `files.ts`);
 * 2. merges the suggested `keys.json` into the person's, asking before
 *    taking a key they already use;
 * 3. adds the pulse drawer to the person's layout: their own layout as it
 *    is, or, for one of Herdr's read-only layouts, a clone made with
 *    `layout.clone` after asking (cloning switches to it);
 * 4. runs `herdr-app check` on each mod.
 *
 * What it did is recorded (`mods-install.json` in the board's config folder,
 * per app home), so running it again changes nothing, and uninstall takes out
 * exactly what install added: a key goes back to what it was, a file it
 * changed gets its original text back when nothing else changed in it, a
 * layout it switched to is switched away from. A no is recorded too, so
 * running it again doesn't ask that question again (unless `askAgain`).
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { entryAt, modFiles, removeFolder, sourceMods, syncFolder } from "./files.ts";
import {
  EMPTY_KEYS_RECORD,
  formatKeys,
  type KeyQuestion,
  type KeysFile,
  type KeysRecord,
  keysForPlatform,
  mergeKeys,
  parseKeys,
  sameJson,
  unmergeKeys,
} from "./keys.ts";
import {
  addPulse,
  cloneName,
  formatLayout,
  hasPulse,
  isShipped,
  type LayoutNode,
  parseLayout,
  removePulse,
} from "./layout.ts";

/** Runs `herdr-app` with `args`; `HERDR_APP_HOME` is set to the app home. */
export type HerdrApp = (
  args: readonly string[],
  env: Readonly<Record<string, string>>,
) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface ModsOptions {
  /** The app's home: `~/.config/herdr-app` or `HERDR_APP_HOME`. */
  appHome: string;
  /** `~/.config/herdr-board`, where the install record is kept. */
  configDir: string;
  /** The folder with the mods to install (`mods/` of this repository). */
  modsDir: string;
  /** `process.platform`: picks `cmd-` or `ctrl-` keys. */
  platform: string;
  /** The layout to add the drawer to, instead of the one shown. */
  layout?: string;
  /**
   * Asks the person a yes/no question. `undefined` means it couldn't ask (no
   * terminal): taken as no, but not recorded as the person's answer.
   */
  ask(question: string): Promise<boolean | undefined>;
  /** Asks again what the person answered no to before (`--ask-again`, `--yes`). */
  askAgain?: boolean;
  herdrApp: HerdrApp;
  /** Prints a line of what happened. */
  log(line: string): void;
  /** Whether to run `herdr-app check` on each mod (default true). */
  check?: boolean;
  /** How long to wait for `layout.clone` to write the clone, in ms (default 5 s). */
  cloneWaitMs?: number;
}

export interface ModsResult {
  /** What went wrong; install or uninstall exits non-zero when there is any. */
  problems: string[];
}

/** One mod install copied. */
interface ModRecord {
  /** Its files, relative to its folder. */
  files: string[];
  /** The symlink that was there before, put back by uninstall. */
  symlink?: string;
}

/** What install did in one app home. */
export interface InstallRecord {
  mods: Record<string, ModRecord>;
  /** Set when install made the app's `mods/` folder itself. */
  modsFolder?: "created";
  keys?: KeysRecord & { original: string };
  layout?: {
    name: string;
    /** The layout's text before install changed it (not for a clone). */
    original?: string;
    /** Set when install made the layout with `layout.clone`. */
    cloned?: { from: string };
    /** The layout shown before install switched to this one (an existing clone). */
    switchedFrom?: string;
  };
  /** Questions the person answered no to; not asked again unless `askAgain`. */
  declined?: Declined;
}

/** The person's noes. */
interface Declined {
  /** Herdr's layouts whose clone the person didn't want the drawer in. */
  layouts?: string[];
  /** Symlinked mods the person kept, with the symlink's target. */
  symlinks?: Record<string, string>;
  /** Used keys the person kept. */
  keys?: { section: string; key: string; action: unknown }[];
}

/** Sets `record.declined[kind]`, leaving out what is empty. */
function setDeclined<K extends keyof Declined>(record: InstallRecord, kind: K, value: Declined[K]) {
  const declined: Declined = { ...record.declined, [kind]: value };
  const empty = (v: unknown) =>
    v === undefined || (Array.isArray(v) ? v.length === 0 : Object.keys(v as object).length === 0);
  for (const k of Object.keys(declined) as (keyof Declined)[]) {
    if (empty(declined[k])) delete declined[k];
  }
  if (Object.keys(declined).length === 0) delete record.declined;
  else record.declined = declined;
}

const ASKED_BEFORE = "you said no before; --ask-again asks again";

interface RecordFile {
  version: 1;
  homes: Record<string, InstallRecord>;
}

/** Where the install record is kept. */
export function recordPath(configDir: string): string {
  return join(configDir, "mods-install.json");
}

async function readRecordFile(configDir: string): Promise<RecordFile> {
  const text = await readFile(recordPath(configDir), "utf8").catch(() => null);
  if (text === null) return { version: 1, homes: {} };
  const value = JSON.parse(text) as RecordFile;
  if (value?.version !== 1 || typeof value.homes !== "object") {
    throw new Error(`${recordPath(configDir)} isn't an install record this version knows`);
  }
  return value;
}

/** The install record for `appHome`, if install has run there. */
export async function readRecord(
  configDir: string,
  appHome: string,
): Promise<InstallRecord | null> {
  return (await readRecordFile(configDir)).homes[appHome] ?? null;
}

async function saveRecord(configDir: string, appHome: string, record: InstallRecord | null) {
  const file = await readRecordFile(configDir);
  if (record === null) delete file.homes[appHome];
  else file.homes[appHome] = record;
  const path = recordPath(configDir);
  if (Object.keys(file.homes).length === 0) {
    await rm(path, { force: true });
    // The folder install made for the record, if nothing else is in it.
    await rmdir(dirname(path)).catch(() => {});
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(file, null, 2)}\n`);
  await rename(tmp, path);
}

async function readText(path: string): Promise<string | null> {
  return readFile(path, "utf8").catch(() => null);
}

/**
 * Writes `value` to `path`: the `original` text when the value is the same
 * as it (so a file uninstall restores is byte for byte what it was), else
 * `format(value)`, and nothing when that is what the file holds already.
 */
async function writeJson<T>(
  path: string,
  value: T,
  format: (value: T) => string,
  original: string | undefined,
  parse: (text: string) => unknown,
) {
  let text = format(value);
  if (original !== undefined) {
    try {
      if (sameJson(parse(original), value)) text = original;
    } catch {
      // An original that doesn't parse can't be the same.
    }
  }
  if ((await readText(path)) === text) return false;
  await writeFile(path, text);
  return true;
}

function show(action: unknown): string {
  return typeof action === "string" ? `"${action}"` : JSON.stringify(action);
}

function layoutPath(appHome: string, name: string) {
  return join(appHome, "layouts", `${name}.json`);
}

/** The layout the window shows: `herdr-app status`, else `shared.json`, else `main`. */
async function shownLayout(options: ModsOptions): Promise<string> {
  const status = await options
    .herdrApp(["status"], { HERDR_APP_HOME: options.appHome })
    .catch(() => null);
  if (status?.code === 0) {
    try {
      const layout = (JSON.parse(status.stdout) as { layout?: unknown }).layout;
      if (typeof layout === "string" && layout !== "") return layout;
    } catch {
      // Not JSON: fall back to the files.
    }
  }
  const shared = await readText(join(options.appHome, "shared.json"));
  if (shared !== null) {
    try {
      const layout = (JSON.parse(shared) as { layout?: unknown }).layout;
      if (typeof layout === "string" && layout !== "") return layout;
    } catch {
      // Herdr keeps a corrupt shared.json aside itself.
    }
  }
  return "main";
}

async function doCommand(options: ModsOptions, command: string, args: Record<string, unknown>) {
  const result = await options.herdrApp(["do", command, JSON.stringify(args)], {
    HERDR_APP_HOME: options.appHome,
  });
  if (result.code !== 0) {
    const why = (result.stdout + result.stderr).trim() || `exit code ${result.code}`;
    throw new Error(`herdr-app do ${command} failed: ${why}`);
  }
}

// ── Install ──────────────────────────────────────────────────────────────────

/** `board mods install`. Safe to run again: it changes only what is out of date. */
export async function installMods(options: ModsOptions): Promise<ModsResult> {
  const problems: string[] = [];
  const record: InstallRecord = (await readRecord(options.configDir, options.appHome)) ?? {
    mods: {},
  };
  const save = () => saveRecord(options.configDir, options.appHome, record);
  const fail = (message: string) => {
    problems.push(message);
    options.log(`✗ ${message}`);
  };

  await installFolders(options, record, fail);
  await save();
  await installKeys(options, record, fail);
  await save();
  await installLayout(options, record, fail);
  await save();
  if (options.check !== false) await checkMods(options, record, fail);
  return { problems };
}

async function installFolders(
  options: ModsOptions,
  record: InstallRecord,
  fail: (message: string) => void,
) {
  const names = await sourceMods(options.modsDir);
  if (names.length === 0) {
    // A wrong --from: leave what is installed alone rather than take it all out.
    fail(`no board-* mods in ${options.modsDir}`);
    return;
  }
  const modsFolder = join(options.appHome, "mods");
  if (names.length > 0 && !existsSync(modsFolder)) {
    await mkdir(modsFolder, { recursive: true });
    record.modsFolder = "created";
  }
  const askedBefore = options.askAgain ? undefined : record.declined?.symlinks;
  // The earlier noes stay unless the person answers again: a run that can't
  // ask (no terminal) forgets none of them.
  const symlinksKept: Record<string, string> = { ...record.declined?.symlinks };
  for (const name of names) {
    const target = join(options.appHome, "mods", name);
    const entry = await entryAt(target);
    const earlier = record.mods[name];
    let linked = earlier?.symlink;
    if (entry.kind === "symlink") {
      const before = askedBefore?.[name] === entry.target;
      const replace = before
        ? false
        : await options.ask(
            `mods/${name} is a symlink to ${entry.target}. Replace it with a copy (uninstall puts the symlink back)?`,
          );
      if (replace === false) symlinksKept[name] = entry.target;
      if (replace === true) delete symlinksKept[name];
      if (!replace) {
        options.log(
          `- mods/${name}: left the symlink as it is${before ? ` (${ASKED_BEFORE})` : ""}`,
        );
        continue;
      }
      await rm(target);
      linked = entry.target;
    } else if (entry.kind === "file" || (entry.kind === "dir" && earlier === undefined)) {
      fail(
        `mods/${name} is already there and wasn't installed by board: move it away, then run again`,
      );
      continue;
    }
    const files = await modFiles(join(options.modsDir, name));
    const written = await syncFolder(target, files, earlier?.files ?? []);
    record.mods[name] = {
      files: [...files.keys()],
      ...(linked !== undefined && { symlink: linked }),
    };
    if (earlier === undefined || entry.kind !== "dir") options.log(`✓ mods/${name}: installed`);
    else if (written.length > 0) options.log(`✓ mods/${name}: updated ${written.length} file(s)`);
    else options.log(`✓ mods/${name}: up to date`);
  }
  setDeclined(record, "symlinks", symlinksKept);
  // Mods an earlier install copied that are no longer shipped.
  for (const name of Object.keys(record.mods)) {
    if (names.includes(name)) continue;
    await uninstallFolder(options, name, record.mods[name] as ModRecord);
    delete record.mods[name];
  }
}

async function installKeys(
  options: ModsOptions,
  record: InstallRecord,
  fail: (message: string) => void,
) {
  const suggestedText = await readText(join(options.modsDir, "keys.json"));
  if (suggestedText === null) return;
  const suggested = keysForPlatform(
    parseKeys(suggestedText, "the mods' keys.json"),
    options.platform,
  );
  const path = join(options.appHome, "keys.json");
  const text = await readText(path);
  if (text === null) {
    fail("keys.json isn't there yet: start the Herdr app once, then run board mods install again");
    return;
  }
  let keys: KeysFile;
  try {
    keys = parseKeys(text);
  } catch (error) {
    fail(`left keys.json alone: ${error instanceof Error ? error.message : error}`);
    return;
  }
  const askedBefore = options.askAgain ? [] : (record.declined?.keys ?? []);
  // The earlier noes stay unless the person answers again (as for symlinks).
  let kept: NonNullable<Declined["keys"]> = [...(record.declined?.keys ?? [])];
  const same = (d: { section: string; key: string; action: unknown }, q: KeyQuestion) =>
    d.section === q.section && d.key === q.key && sameJson(d.action, q.suggested);
  const notAsked: KeyQuestion[] = [];
  const merged = await mergeKeys(
    keys,
    suggested,
    record.keys ?? EMPTY_KEYS_RECORD,
    async (q: KeyQuestion) => {
      const no = { section: q.section, key: q.key, action: q.suggested };
      if (askedBefore.some((d) => same(d, q))) {
        notAsked.push(q);
        return false;
      }
      const answer = await options.ask(
        `The key ${q.key} (${q.section}) runs ${show(q.current)}. Use it for ${show(q.suggested)} instead?`,
      );
      if (answer !== undefined) kept = kept.filter((d) => !same(d, q));
      if (answer === false) kept.push(no);
      return answer === true;
    },
  );
  setDeclined(record, "keys", kept);
  const original = record.keys?.original ?? text;
  const changed = await writeJson(path, merged.keys, formatKeys, original, parseKeys);
  if (merged.record.keys.length > 0 || merged.record.sections.length > 0) {
    record.keys = { ...merged.record, original };
  } else {
    delete record.keys;
  }
  for (const r of merged.record.keys)
    options.log(`✓ key ${r.key} (${r.section}): ${show(r.action)}`);
  for (const q of merged.skipped) {
    options.log(
      `- key ${q.key} (${q.section}): kept ${show(q.current)}; not bound to ${show(q.suggested)}` +
        (notAsked.includes(q) ? ` (${ASKED_BEFORE})` : ""),
    );
  }
  if (changed) {
    options.log(
      "  keys.json changed: Herdr now treats it as yours and stops adding new default keys to it on upgrade",
    );
  }
}

async function installLayout(
  options: ModsOptions,
  record: InstallRecord,
  fail: (message: string) => void,
) {
  const installed = await readText(join(options.appHome, "installed.json"));
  let installedJson: Record<string, unknown> | null = null;
  try {
    installedJson = installed === null ? null : (JSON.parse(installed) as Record<string, unknown>);
  } catch {
    installedJson = null;
  }

  let target: Target | undefined;
  if (record.layout !== undefined) {
    // `--layout` naming another layout moves the drawer there: once the new
    // layout is known to take it (and a clone of one of Herdr's is agreed
    // to), uninstall takes it out of the old one (asking about a clone or a
    // switch, as uninstall does), and the rest of this function adds it to
    // the new one.
    const wanted =
      options.layout === undefined
        ? record.layout.name
        : isShipped(options.layout, installedJson)
          ? cloneName(options.layout)
          : options.layout;
    if (wanted === record.layout.name || options.layout === undefined) {
      // The layout an earlier install used keeps the drawer, and its record
      // keeps what uninstall must undo (a clone, a switch), even when the
      // drawer was taken out since. Only a layout that is gone is forgotten.
      if (await keepLayout(options, record.layout, fail)) return;
      delete record.layout;
    } else {
      const from = record.layout.name;
      target = await chooseTarget(options, record, options.layout, installedJson, fail);
      if (target === undefined) {
        options.log(`- the pulse drawer: stays in the layout ${from}`);
        return;
      }
      options.log(`- the pulse drawer: moving it from the layout ${from} to ${options.layout}`);
      await uninstallLayout(options, record, fail);
      if (record.layout !== undefined) {
        fail(`couldn't take the pulse drawer out of the layout ${from}, so it stays there`);
        return;
      }
    }
  }

  target ??= await chooseTarget(
    options,
    record,
    options.layout ?? (await shownLayout(options)),
    installedJson,
    fail,
  );
  if (target === undefined) return;
  if (target.kind === "own") {
    await addToLayout(options, record, target.name, fail);
    return;
  }
  const { shown, clone, exists } = target;
  const clonePath = layoutPath(options.appHome, clone);

  if (exists) {
    if (!(await addToLayout(options, record, clone, fail))) return;
    try {
      await doCommand(options, "layout.switch", { name: clone });
      // Recorded even when the drawer was there already: uninstall switches back.
      record.layout = { ...(record.layout ?? { name: clone }), switchedFrom: shown };
      options.log(`✓ switched to the layout ${clone}`);
    } catch (error) {
      const key = options.platform === "darwin" ? "cmd-shift-l" : "ctrl-shift-l";
      fail(`${error instanceof Error ? error.message : error}; switch to ${clone} with ${key}`);
    }
    return;
  }

  try {
    await doCommand(options, "layout.clone", { name: shown, as: clone });
  } catch (error) {
    fail(
      `couldn't clone ${shown}: ${error instanceof Error ? error.message : error} ` +
        "(is the Herdr app running?)",
    );
    return;
  }
  // Wait for the clone to be written whole: a file the app is still writing doesn't parse.
  const end = Date.now() + (options.cloneWaitMs ?? 5000);
  let text = await readText(clonePath);
  while (!parses(text, clone) && Date.now() < end) {
    await Bun.sleep(50);
    text = await readText(clonePath);
  }
  if (text === null) {
    fail(`layout.clone didn't write ${clonePath}`);
    return;
  }
  // Recorded before the drawer is added, so a failure below still leaves the
  // clone install made for uninstall, and the next install adds the drawer.
  record.layout = { name: clone, cloned: { from: shown } };
  options.log(`✓ cloned the layout ${shown} as ${clone}; the window shows it now`);
  try {
    await writeFile(clonePath, formatLayout(addPulse(parseLayout(text, clone))));
    options.log(`✓ layout ${clone}: added the pulse drawer`);
  } catch (error) {
    fail(`layout ${clone}: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * Where the drawer goes: the person's own layout, or a clone of one of
 * Herdr's read-only layouts.
 */
type Target =
  | { kind: "own"; name: string }
  | { kind: "clone"; shown: string; clone: string; exists: boolean };

/**
 * Sees that the layout `shown` can take the drawer, before anything changes:
 * the person's own layout must be there and parse; for one of Herdr's, the
 * person must agree to the clone (asked here), and the clone, or the layout
 * it is made from, must parse. Undefined, having said why, when it can't.
 */
async function chooseTarget(
  options: ModsOptions,
  record: InstallRecord,
  shown: string,
  installedJson: Record<string, unknown> | null,
  fail: (message: string) => void,
): Promise<Target | undefined> {
  const readable = async (name: string): Promise<boolean> => {
    const path = layoutPath(options.appHome, name);
    const text = await readText(path);
    if (text === null) {
      fail(`there is no layout ${name} (${path})`);
      return false;
    }
    try {
      parseLayout(text, name);
      return true;
    } catch (error) {
      fail(`layout ${name}: ${error instanceof Error ? error.message : error}`);
      return false;
    }
  };

  if (!isShipped(shown, installedJson)) {
    return (await readable(shown)) ? { kind: "own", name: shown } : undefined;
  }

  const declined = record.declined?.layouts ?? [];
  const notAdded =
    "- the pulse drawer: not added (run again with --layout <your layout> to pick one";
  if (declined.includes(shown) && !options.askAgain) {
    options.log(`${notAdded}; ${ASKED_BEFORE})`);
    return undefined;
  }
  const clone = cloneName(shown);
  const exists = existsSync(layoutPath(options.appHome, clone));
  if (!(await readable(exists ? clone : shown))) return undefined;
  const yes = await options.ask(
    exists
      ? `Herdr's "${shown}" layout is read-only. Add the pulse drawer to your layout "${clone}" and switch to it?`
      : `Herdr's "${shown}" layout is read-only, so the pulse drawer goes into a personal copy. ` +
          `Clone it as "${clone}" (layout.clone), add the drawer there and switch to it?`,
  );
  if (yes !== undefined) {
    const rest = declined.filter((name) => name !== shown);
    setDeclined(record, "layouts", yes ? rest : [...rest, shown]);
  }
  if (!yes) {
    options.log(`${notAdded})`);
    return undefined;
  }
  return { kind: "clone", shown, clone, exists };
}

function parses(text: string | null, name: string): boolean {
  if (text === null) return false;
  try {
    parseLayout(text, name);
    return true;
  } catch {
    return false;
  }
}

/**
 * Sees that the layout an earlier install recorded has the drawer, adding it
 * again if it was taken out. False when the layout is gone.
 */
async function keepLayout(
  options: ModsOptions,
  layout: NonNullable<InstallRecord["layout"]>,
  fail: (message: string) => void,
): Promise<boolean> {
  const path = layoutPath(options.appHome, layout.name);
  const text = await readText(path);
  if (text === null) return false;
  let parsed: LayoutNode;
  try {
    parsed = parseLayout(text, layout.name);
    if (hasPulse(parsed)) {
      options.log(`✓ layout ${layout.name}: has the pulse drawer`);
      return true;
    }
    parsed = addPulse(parsed);
  } catch (error) {
    // Keep the record: uninstall still has to undo what install did.
    fail(`layout ${layout.name}: ${error instanceof Error ? error.message : error}`);
    return true;
  }
  await writeFile(path, formatLayout(parsed));
  // The text without the drawer is the person's now; a clone is deleted whole.
  if (layout.cloned === undefined) layout.original = text;
  options.log(`✓ layout ${layout.name}: added the pulse drawer again`);
  return true;
}

/** Adds the drawer to the person's own layout `name`; true when it has it after. */
async function addToLayout(
  options: ModsOptions,
  record: InstallRecord,
  name: string,
  fail: (message: string) => void,
): Promise<boolean> {
  const path = layoutPath(options.appHome, name);
  const text = await readText(path);
  if (text === null) {
    fail(`there is no layout ${name} (${path})`);
    return false;
  }
  let layout: LayoutNode;
  try {
    layout = parseLayout(text, name);
    if (hasPulse(layout)) {
      options.log(`✓ layout ${name}: has the pulse drawer already`);
      return true;
    }
    layout = addPulse(layout);
  } catch (error) {
    fail(`layout ${name}: ${error instanceof Error ? error.message : error}`);
    return false;
  }
  await writeFile(path, formatLayout(layout));
  record.layout = { name, original: text };
  options.log(`✓ layout ${name}: added the pulse drawer`);
  return true;
}

async function checkMods(
  options: ModsOptions,
  record: InstallRecord,
  fail: (message: string) => void,
) {
  for (const name of Object.keys(record.mods).sort()) {
    const folder = join(options.appHome, "mods", name);
    const result = await options
      .herdrApp(["check", folder], { HERDR_APP_HOME: options.appHome })
      .catch((error: unknown) => ({ code: -1, stdout: "", stderr: String(error) }));
    if (result.code === 0) options.log(`✓ herdr-app check ${name}`);
    else fail(`herdr-app check ${name}: ${(result.stdout + result.stderr).trim()}`);
  }
}

// ── Uninstall ────────────────────────────────────────────────────────────────

/** `board mods uninstall`: takes out exactly what install added. */
export async function uninstallMods(options: ModsOptions): Promise<ModsResult> {
  const problems: string[] = [];
  const record = await readRecord(options.configDir, options.appHome);
  if (record === null) {
    options.log(`nothing to uninstall: board mods install hasn't run for ${options.appHome}`);
    return { problems };
  }
  const fail = (message: string) => {
    problems.push(message);
    options.log(`✗ ${message}`);
  };
  const save = () => saveRecord(options.configDir, options.appHome, record);

  await uninstallLayout(options, record, fail);
  await save();
  await uninstallKeys(options, record, fail);
  await save();
  for (const [name, mod] of Object.entries(record.mods)) {
    await uninstallFolder(options, name, mod);
    delete record.mods[name];
  }
  if (record.modsFolder === "created") {
    await rmdir(join(options.appHome, "mods")).catch(() => {});
    delete record.modsFolder;
  }
  if (record.layout === undefined && record.keys === undefined) {
    await saveRecord(options.configDir, options.appHome, null);
  } else {
    await save();
  }
  return { problems };
}

async function uninstallFolder(options: ModsOptions, name: string, mod: ModRecord) {
  const target = join(options.appHome, "mods", name);
  const left = await removeFolder(target, mod.files);
  if (left.length > 0) {
    options.log(`- mods/${name}: kept, it has files install didn't add (${left.join(", ")})`);
    return;
  }
  if (mod.symlink !== undefined && (await entryAt(target)).kind === "none") {
    await symlink(mod.symlink, target);
    options.log(`✓ mods/${name}: removed; the symlink to ${mod.symlink} is back`);
  } else {
    options.log(`✓ mods/${name}: removed`);
  }
}

async function uninstallLayout(
  options: ModsOptions,
  record: InstallRecord,
  fail: (message: string) => void,
) {
  const layout = record.layout;
  if (layout === undefined) return;
  const path = layoutPath(options.appHome, layout.name);
  const text = await readText(path);
  if (text === null) {
    delete record.layout;
    return;
  }
  let parsed: LayoutNode;
  try {
    parsed = parseLayout(text, layout.name);
  } catch (error) {
    fail(`layout ${layout.name}: ${error instanceof Error ? error.message : error}`);
    return;
  }
  if (layout.cloned !== undefined) {
    const from = layout.cloned.from;
    const shown = await shownLayout(options);
    const yes = await options.ask(
      `board mods install cloned Herdr's "${from}" layout as "${layout.name}". Delete "${layout.name}"` +
        `${shown === layout.name ? ` and switch back to "${from}"` : ""}?`,
    );
    if (yes) {
      if (shown === layout.name) {
        try {
          await doCommand(options, "layout.switch", { name: from });
          options.log(`✓ switched back to the layout ${from}`);
        } catch (error) {
          fail(`${error instanceof Error ? error.message : error}; kept the layout ${layout.name}`);
          return;
        }
      }
      await rm(path);
      options.log(`✓ layout ${layout.name}: deleted`);
      delete record.layout;
      return;
    }
  }
  if (layout.switchedFrom !== undefined)
    await switchBack(options, layout.name, layout.switchedFrom, fail);
  // Without an original text, the drawer was there before install: it stays.
  if (layout.original !== undefined || layout.cloned !== undefined) {
    const changed = await writeJson(path, removePulse(parsed), formatLayout, layout.original, (t) =>
      parseLayout(t),
    );
    options.log(
      changed
        ? `✓ layout ${layout.name}: removed the pulse drawer`
        : `✓ layout ${layout.name}: has no pulse drawer`,
    );
  }
  delete record.layout;
}

/** Switches the window back to `from`, after asking, if it still shows `name`. */
async function switchBack(
  options: ModsOptions,
  name: string,
  from: string,
  fail: (message: string) => void,
) {
  if ((await shownLayout(options)) !== name) return;
  const yes = await options.ask(
    `board mods install switched the window from the layout "${from}" to "${name}". Switch back to "${from}"?`,
  );
  if (!yes) {
    options.log(`- kept the layout ${name} shown`);
    return;
  }
  try {
    await doCommand(options, "layout.switch", { name: from });
    options.log(`✓ switched back to the layout ${from}`);
  } catch (error) {
    fail(`${error instanceof Error ? error.message : error}; still showing the layout ${name}`);
  }
}

async function uninstallKeys(
  options: ModsOptions,
  record: InstallRecord,
  fail: (message: string) => void,
) {
  const keysRecord = record.keys;
  if (keysRecord === undefined) return;
  const path = join(options.appHome, "keys.json");
  const text = await readText(path);
  if (text === null) {
    delete record.keys;
    return;
  }
  let keys: KeysFile;
  try {
    keys = parseKeys(text);
  } catch (error) {
    fail(`left keys.json alone: ${error instanceof Error ? error.message : error}`);
    return;
  }
  const out = unmergeKeys(keys, keysRecord);
  await writeJson(path, out, formatKeys, keysRecord.original, parseKeys);
  for (const r of keysRecord.keys) {
    const now = out[r.section]?.[r.key];
    if (sameJson(keys[r.section]?.[r.key], r.action)) {
      options.log(
        r.previous === undefined
          ? `✓ key ${r.key} (${r.section}): removed`
          : `✓ key ${r.key} (${r.section}): back to ${show(now)}`,
      );
    } else {
      options.log(`- key ${r.key} (${r.section}): kept, it was changed since`);
    }
  }
  delete record.keys;
}
