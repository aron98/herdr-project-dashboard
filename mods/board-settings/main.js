/**
 * board-settings: the settings view (§3.1, Settings view; §12.5), opened from
 * the palette ("Board: settings") as a tab, and from the board's toolbar
 * with `props: {project}`.
 *
 * - Pages in a side list: **Engine** (status and problems, the restart
 *   notice, the global settings other than nodes and profiles), **Nodes**
 *   (each node's state, **Check now**, **Add node**, per node its settings
 *   and **Remove**), **Agent profiles** (add, edit, remove), **Accounts**
 *   (§7.11: the pool in order, each account's usage-limit mark with
 *   **Clear**, the accounts, `[pool]` and `[tiers.*]`), **Permissions**
 *   (the permission sets: add, edit, remove), one page per
 *   project (its settings, its issue sync (`sync-panel.js`, §14), clones
 *   and profiles, with **Override for this
 *   project** and **Remove override**; pausing and deleting it
 *   (`delete-panel.js`, §7.1)) and **New project**
 *   (`new-project-panel.js`).
 * - The fields come from the engine's schema (`GET /v1/settings/schema`).
 *   Each shows its value and where it comes from (built-in, global or
 *   project); an empty field takes the setting out of the file. Settings
 *   that stay in files are read-only, with why and where to change them.
 * - Every edit is checked by the engine as it is made (`dry_run`): its
 *   problems show under the fields. **Review** shows every change with its
 *   old and new value, what it needs and the file's diff, and asks to
 *   confirm elevated settings; **Save** writes it.
 * - A change made elsewhere: settings nobody is editing follow it; edited
 *   ones that changed too are shown with both values, with **Keep mine**
 *   and **Take theirs**.
 * - Unsaved edits are kept while the tab is open (across pages); Close asks
 *   inside the tab before dropping them.
 *
 * Props: `{ "project"?: "<slug>", "section"?: "sync", "page"?: "nodes" | "profiles" | "accounts" | "permissions" | "new-project", "client_toml"?: "/path/client.toml" }`.
 */

import { h_flex, Input, InputState, v_flex } from "gpui-base";
import { div, View } from "gpui-kit";
import { checking, focused, notify, panes, props, readTextFile, run, theme } from "herdr";
import { DeletePanel, deletedLines } from "./delete-panel.js";
import { createBoardClient, startBoardClient } from "./lib/board-io.js";
import { PauseControl } from "./lib/board-pause.js";
import { CONFIG_DEFAULTS, SETTINGS } from "./lib/contract.js";
import * as views from "./lib/view-actions.js";
import { NewProjectPanel } from "./new-project-panel.js";
import {
  ACCOUNTS_PATH,
  accountNames,
  accountRows,
  addAccount,
  addNode,
  addProfile,
  addSet,
  afterSave,
  builtinBelow,
  changeLine,
  chipOn,
  clearAccountPath,
  cloneNodes,
  closeAction,
  confirmText,
  createEditor,
  dropSyncEdits,
  editField,
  editorKey,
  editText,
  fieldValue,
  followFile,
  formatValue,
  GLOBAL_PAGES,
  getPath,
  HEALTH_PATH,
  isDirty,
  isLoopbackUrl,
  KEEP_CHANGING_TEXT,
  keepMine,
  LINKED_REPO,
  localFileText,
  NODES_CHECK_PATH,
  NODES_PATH,
  namedFields,
  nodeNames,
  nodeStatus,
  onConflict,
  otherProblems,
  overrideProfile,
  ownTab,
  PERMISSIONS_PATH,
  PROJECTS_PATH,
  pageFromProps,
  pageKey,
  parseValue,
  plainFields,
  problemsFor,
  profileNames,
  profileOf,
  projectBelow,
  projectPath,
  RESENDS,
  RESTART_HOW,
  readRefusal,
  rebase,
  rebaseOnConflict,
  removeAccount,
  removeNode,
  restartNotice,
  revertEditor,
  SCHEMA_PATH,
  SETTINGS_PATH,
  SOURCE_TEXT,
  setNames,
  setSetting,
  settingKinds,
  settingLine,
  stayInFilesText,
  TAKES_EFFECT_TEXT,
  takeTheirs,
  tierFields,
  toggled,
  writeBody,
} from "./settings.js";
import { SyncPanel } from "./sync-panel.js";

/** @typedef {import("./settings.js").Page} Page */
/** @typedef {import("./settings.js").SettingsEditor} SettingsEditor */
/** @typedef {import("./settings.js").SettingsView} SettingsView */
/** @typedef {import("./settings.js").SettingInfo} SettingInfo */
/** @typedef {import("./settings.js").Field} Field */
/** @typedef {import("./settings.js").Problem} Problem */
/** @typedef {import("./settings.js").Preview} Preview */

/**
 * What the view knows about one file's edits besides the draft.
 *
 * @typedef {object} FileState
 * @property {Problem[]} problems The engine's problems with the edits (or a value that can't be read).
 * @property {Preview | null} preview The last dry run's answer.
 * @property {string[]} confirm The elevated settings the edits change, to confirm.
 * @property {Set<string>} confirmed Those the person confirmed.
 * @property {string | null} message A refusal without a field.
 * @property {boolean} reviewing Whether the review before saving is open.
 * @property {boolean} saving
 * @property {number} seq Bumped by each dry run, so an older answer is dropped.
 */

/** The board's mod (`mods/board-view`), which a new project opens in. */
const BOARD_MOD = "board-view";

const TEXT = 13;
const SMALL = 11.5;
const TOOLBAR_H = 40;
const SIDE_W = 190;
const LABEL_W = 210;

const STATUS_TEXT = {
  starting: "Connecting…",
  offline: "Engine unreachable",
  unauthorized: "Token refused",
  unconfigured: "Not set up",
  stopped: "Stopped",
};

/** The project whose link form `herdr-app check` draws, beside `check`, which is linked. */
const CHECK_LINK = "check-link";

/** What `herdr-app check` draws the deletion of `check` from. */
const CHECK_REMOVAL = {
  project: "check",
  name: "Check",
  tickets: 1,
  open_tickets: 1,
  runs: [],
  chats: 0,
  schedules: 0,
  worktrees: [],
  unmerged: [
    {
      node: "gpu-box",
      ticket: "CHECK-1",
      branch: "board/CHECK-1",
      commits: 1,
      uncommitted: 0,
      worktree: null,
    },
  ],
  issues: [],
  pull_requests: [{ ticket: "CHECK-1", number: 1, url: "https://example.com/1" }],
  unknown_nodes: [],
  seen: "check",
};

export default class SettingsViewMod extends View {
  init(_props, cx) {
    const p = props() ?? {};
    /** @type {Page} */
    this.page = pageFromProps(p);
    this.configPath = typeof p.client_toml === "string" ? p.client_toml : null;
    this.client = createBoardClient(
      this.configPath !== null ? { configPath: this.configPath } : {},
    );
    /** @type {import("./lib/board-client.js").Resource<{ settings: SettingInfo[] }>} */
    this.schema = this.client.resource(SCHEMA_PATH, { affects: () => false });
    /** @type {import("./lib/board-client.js").Resource<SettingsView>} */
    this.settings = this.client.resource(SETTINGS_PATH, {
      affects: (c) => c.kind === "settings",
    });
    /** @type {import("./lib/board-client.js").Resource<any>} */
    this.nodes = this.client.resource(NODES_PATH, {
      affects: (c) => c.kind === "nodes" || c.kind === "settings",
    });
    /** @type {import("./lib/board-client.js").Resource<any>} The accounts' marks and runs (§7.11). */
    this.accounts = this.client.resource(ACCOUNTS_PATH, {
      // A run that starts or ends changes its ticket or project.
      affects: (c) => ["accounts", "settings", "ticket", "project", "inbox"].includes(c.kind),
    });
    /** @type {import("./lib/board-client.js").Resource<any>} */
    this.health = this.client.resource(HEALTH_PATH, {
      affects: (c) => c.kind === "settings" || c.kind === "nodes" || c.kind === "project",
    });
    /** @type {import("./lib/board-client.js").Resource<{ projects: { slug: string; name?: string }[] }>} */
    this.projects = this.client.resource(PROJECTS_PATH, {
      affects: (c) => c.kind === "project",
    });
    /** @type {import("./lib/board-client.js").Resource<{ sets: { name: string; approved_by: string[] }[] }>} */
    this.sets = this.client.resource(PERMISSIONS_PATH, {
      affects: (c) => c.kind === "settings" || c.kind === "project",
    });
    /** @type {import("./lib/board-client.js").Resource<SettingsView>} */
    this.project = this.client.resource(this.projectPathOf(this.page), {
      affects: (c) =>
        c.kind === "project" && this.page.kind === "project" && c.project === this.page.slug,
    });

    /** @type {Record<string, SettingsEditor>} The edits of each file, by {@link editorKey}. */
    this.editors = {};
    /** @type {Record<string, FileState>} */
    this.files = {};
    /** @type {{ key: string; path: string; type: string } | null} The field being typed into. */
    this.editing = null;
    /** @type {"node" | "profile" | "account" | "set" | null} What the name field adds. */
    this.adding = null;
    this.asking = false;
    this.checkingNodes = false;
    /** @type {string | null} The account whose mark is being cleared. */
    this.clearing = null;
    /** @type {{ text: string; error: boolean } | null} */
    this.notice = null;
    /** @type {Record<string, { version: string | null; text: string | null }>} The files' text, by path. */
    this.texts = {};
    /** @type {((value?: unknown) => void) | null} Wakes the task that reads the files. */
    this.wake = null;
    this.closed = false;

    this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "" });
    this.input.on("submit", (_e, cx) => this.commitEdit(cx));
    this.input.on("blur", (_e, cx) => this.commitEdit(cx));
    this.nameInput = InputState.new({ placeholder: "name (an id: a-z, 0-9, - and _)" });
    this.nameInput.on("submit", (_e, cx) => this.finishAdding(cx));
    /** The New project page's form; kept while the tab is open, like the edits. */
    this.newProject = new NewProjectPanel(this.client, {
      handle: this.handle,
      created: (slug, cx) => this.projectCreated(slug, cx),
    });

    /** The shown project's issue sync (§14); its link form is kept too. */
    this.syncPanel = new SyncPanel(this.client, {
      handle: this.handle,
      unlinked: (slug, cx) => this.dropSyncEdits(slug, cx),
    });

    /** Pause, Resume and Delete of the shown project (§7.1). */
    this.pause = new PauseControl(this.client, views, null, () => this.project.reload());
    this.deletePanel = new DeletePanel(this.client, {
      handle: this.handle,
      deleted: (result, cx) => this.projectDeleted(result, cx),
    });
    /** @type {import("./lib/contract.js").RemovalResult | null} The project just deleted here. */
    this.deleted = null;

    if (checking()) {
      this.preview();
      return;
    }
    this.showProject();
    startBoardClient(this.client, cx, () => this.sync());
    // A mark ends by itself, without a change in the feed: the page follows.
    cx.timer.every(30_000, (cx) => {
      if (this.page.kind === "accounts") cx.notify();
    });
    // A sync's start, progress and end aren't in the feed either.
    cx.timer.every(1000, (cx) => void this.pollSync(new Date(), cx));
    // The files' text, for the line of a setting that stays in files (§12.5):
    // read again when a file's version changes. Only an engine on this
    // machine has files here; elsewhere the view names the file only.
    cx.spawn(async (cx) => {
      while (!this.closed) {
        await new Promise((resolve) => {
          this.wake = resolve;
        });
        await this.readFiles();
        cx.notify();
      }
    });
  }

  async close() {
    this.closed = true;
    this.wake?.();
    this.input.release();
    this.nameInput.release();
    this.newProject.release();
    this.syncPanel.release();
    this.deletePanel.release();
    await this.client.stop();
  }

  /**
   * During `herdr-app check` there is no engine: every page is drawn from
   * sample answers, with an edit, problems, a review, a confirmation and a
   * conflict, so the check goes through each part of the view. The pages
   * list one setting of each kind ({@link settingKinds}); `view.test.ts`
   * draws them with every setting.
   */
  preview() {
    const effective = {
      nodes: { self: { roles: ["control", "worker"] }, "gpu-box": { roles: ["worker"] } },
      agents: {},
    };
    this.schema.data = { settings: settingKinds(/** @type {any} */ (SETTINGS)) };
    this.settings.data = {
      file: "~/.config/herdr-board/config.toml",
      version: "check",
      settings: {
        max_agents: 3,
        nodes: effective.nodes,
        agents: { coder: { argv: ["claude"], sandbox: "omac" } },
        accounts: {
          check: {
            provider: "anthropic",
            kind: "subscription",
            harness: "claude",
            env: { CLAUDE_CONFIG_DIR: "~/.claude-check" },
          },
        },
        pool: { order: ["check"] },
        tiers: { light: { anthropic: { model: "check" } } },
        permissions: { registries: { network: ["registry.example.com"] } },
      },
      effective,
      sources: {},
      restart_pending: [{ setting: "bind", running: CONFIG_DEFAULTS.bind, file: "0.0.0.0:7317" }],
    };
    this.nodes.data = {
      nodes: [
        { node: "self", reachable: true, ready: true, running_agents: 1, check_pending: false },
        { node: "gpu-box", state: "unknown", reachable: false, check_pending: false },
      ],
    };
    this.accounts.data = {
      accounts: [
        {
          name: "check",
          provider: "anthropic",
          kind: "subscription",
          harness: "claude",
          family: "anthropic",
          running: ["r_check"],
          mark: { until: "2999-01-01T00:00:00Z", reason: "session", message: "Check" },
        },
      ],
      problem: "Check",
    };
    this.health.data = {
      status: "degraded",
      problems: { unreachable_nodes: [{ node: "gpu-box", message: "unreachable" }] },
    };
    this.sets.data = { sets: [{ name: "registries", approved_by: ["check"] }] };
    this.projects.data = { projects: [{ slug: "check", name: "Check" }] };
    this.project.data = {
      file: "projects/check/project.toml",
      version: "check",
      settings: { name: "Check", key_prefix: "CHK", nodes: { self: { clone: "~/src/check" } } },
    };
    this.previewSync();
    let global = createEditor("global", this.settings.data);
    global = setSetting(global, "max_agents", 5);
    global = rebase(global, {
      ...this.settings.data,
      version: "check-2",
      settings: {
        ...this.settings.data.settings,
        max_agents: 4,
      },
    });
    this.editors.global = global;
    this.editors["project:check"] = createEditor("project", this.project.data);
    const state = this.fileState("global");
    state.problems = [{ field: "max_agents", message: "must be at least 1" }, { message: "Check" }];
    state.preview = {
      changes: [{ setting: "max_agents", from: 3, to: 5, takes_effect: "now" }],
      diff: "-max_agents = 3\n+max_agents = 5",
      warnings: [{ message: "Check" }],
    };
    state.confirm = ["allow_public_bind", "permissions.registries"];
    state.reviewing = true;
    this.editing = { key: "global", path: "chat.idle_timeout", type: "duration" };
    this.adding = "node";
    this.newProject.setNodes(["self", "gpu-box"]);
    this.newProject.problems = new Map([["slug", ["Check"]]]);
    this.newProject.message = { text: "Check", error: true };
    this.asking = true;
    this.notice = { text: "Check", error: false };
  }

  /** The issue sync of `check`, linked; its form to link is drawn too (`everyPage`). */
  previewSync() {
    this.pause.moveTo("check");
    this.pause.asking = true;
    this.pause.message = { text: "Check", error: true };
    this.deletePanel.show("check");
    this.deletePanel.preview = CHECK_REMOVAL;
    this.deleted = {
      project: "check",
      commit: "check",
      restore: "git checkout check -- projects/check",
      waiting_nodes: ["gpu-box"],
      closed_pull_requests: [],
    };
    this.syncPanel.show("check");
    this.syncPanel.status.data = {
      sync: {
        linked: true,
        settings: { repo: "example/check" },
        state: "failing",
        error: "Check",
        progress: null,
        last_poll: null,
        next_poll: null,
        tickets: 1,
        conflicts: 1,
        refused: [{ ticket: "CHK-1", issues: [1, 2], reason: "Check" }],
      },
    };
    const form = this.syncPanel.form(CHECK_LINK);
    const would = {
      import: 1,
      export: 1,
      match: 0,
      refused: [],
      left: [],
      github_only: [],
      outside: [],
    };
    form.check = views.linkCheck(form.text, would);
    form.problems = new Map([["people", ["Check"]]]);
    this.syncPanel.form("check").message = { text: "Check", error: true };
  }

  // ── Data ───────────────────────────────────────────────────────────────────

  /** The project whose page is shown, if one is. */
  projectShown() {
    return this.page.kind === "project" ? this.page.slug : null;
  }

  /** The panels follow the project shown. */
  showProject() {
    const slug = this.projectShown();
    this.syncPanel.show(slug);
    this.pause.moveTo(slug);
    this.deletePanel.show(slug);
  }

  /** @param {Page} page */
  projectPathOf(page) {
    return page.kind === "project" ? projectPath(page.slug) : null;
  }

  /** @param {string} key */
  fileState(key) {
    let state = this.files[key];
    if (state === undefined) {
      state = {
        problems: [],
        preview: null,
        confirm: [],
        confirmed: new Set(),
        message: null,
        reviewing: false,
        saving: false,
        seq: 0,
      };
      this.files[key] = state;
    }
    return state;
  }

  /** The schema's settings: the engine's, or the contract's until it answers. */
  schemaSettings() {
    return /** @type {readonly SettingInfo[]} */ (this.schema.data?.settings ?? SETTINGS);
  }

  /** The global settings as `config.toml` sets them (what a project inherits). */
  globalSettings() {
    return this.editors.global?.base.settings ?? this.settings.data?.settings;
  }

  /** After a load: takes the files as the engine has them, keeping the edits. */
  sync() {
    if (this.settings.data !== undefined) {
      this.editors.global = followFile(this.editors.global, "global", this.settings.data);
      this.newProject.setNodes(Object.keys(this.settings.data.effective?.nodes ?? { self: {} }));
    }
    const page = this.page;
    if (page.kind === "project" && this.project.data?.version !== undefined) {
      const key = editorKey(page);
      this.editors[key] = followFile(this.editors[key], "project", this.project.data);
    }
    this.wake?.();
  }

  /**
   * Reads the text of each file whose version isn't read yet. Only an engine
   * on loopback has its files here, and only a text with the engine's
   * version is its file: otherwise no line is shown.
   */
  async readFiles() {
    // Until the client has its config, which engine it reaches isn't known:
    // nothing is read (and no missing text is kept for the version).
    const url = this.client.config?.url;
    if (url === undefined) return;
    for (const editor of Object.values(this.editors)) {
      const { file, version } = editor.base;
      if (file === undefined || this.texts[file]?.version === version) continue;
      const text = isLoopbackUrl(url) ? await readTextFile(file).catch(() => null) : null;
      this.texts[file] = { version, text: localFileText(text, version, url) };
    }
  }

  /** @param {Page} page */
  open(page, cx) {
    this.commitEdit(cx);
    this.page = page;
    this.adding = null;
    this.project.moveTo(this.projectPathOf(page));
    this.showProject();
    this.deleted = null;
    if (page.kind === "project") {
      cx.spawn(async (cx) => {
        await Promise.all([this.project.reload(), this.syncPanel.status.reload()]);
        this.sync();
        cx.notify();
      });
    }
    cx.notify();
  }

  /** The new project's board opens, and its settings are shown here (§3.1). */
  projectCreated(slug, cx) {
    this.notice = { text: `Created ${slug}`, error: false };
    if (this.page.kind === "new-project") this.open({ kind: "project", slug }, cx);
    if (checking()) return;
    run("tab.new", {
      name: `Board · ${slug}`,
      mod: BOARD_MOD,
      props: {
        project: slug,
        ...(this.configPath !== null && { client_toml: this.configPath }),
      },
    });
  }

  /** Its page and its edits go; how to put it back stays until another page opens. */
  projectDeleted(result, cx) {
    const page = /** @type {Page} */ ({ kind: "project", slug: result.project });
    if (this.projectShown() === result.project) this.open({ kind: "engine" }, cx);
    delete this.editors[editorKey(page)];
    delete this.syncPanel.forms[result.project];
    this.deleted = result;
    void this.projects.reload().then(() => cx.notify());
    cx.notify();
  }

  /** Whether closing the tab would lose something. */
  unsaved() {
    return this.dirtyKeys().length > 0 || this.newProject.dirty() || this.syncPanel.dirty();
  }

  /** @param {Page} page */
  editorOf(page) {
    return this.editors[editorKey(page)];
  }

  dirtyKeys() {
    return Object.keys(this.editors).filter((key) => {
      const editor = this.editors[key];
      return editor !== undefined && isDirty(editor);
    });
  }

  // ── Editing ────────────────────────────────────────────────────────────────

  /**
   * Changes the current file's draft and has the engine check it.
   *
   * @param {(editor: SettingsEditor) => SettingsEditor} change
   */
  change(change, cx) {
    const key = editorKey(this.page);
    const editor = this.editors[key];
    if (editor === undefined) return;
    this.editors[key] = change(editor);
    this.notice = null;
    this.validate(key, cx);
    cx?.notify();
  }

  /** @param {string} path @param {unknown} value */
  setField(path, value, cx) {
    this.change((e) => editField(e, path, value, this.globalSettings()), cx);
  }

  /** Starts typing into a field. */
  startEdit(key, field, current, cx) {
    this.commitEdit(cx);
    this.editing = { key, path: field.path, type: field.info.type };
    this.input.set_value(editText(current, field.info.type));
    this.input.focus();
    cx.notify();
  }

  /** Takes what was typed (Enter, or leaving the field). */
  commitEdit(cx) {
    const editing = this.editing;
    if (editing === null) return;
    this.editing = null;
    const parsed = parseValue(this.input.value(), editing.type);
    const state = this.fileState(editing.key);
    state.problems = state.problems.filter((p) => p.field !== editing.path);
    if (!parsed.ok) {
      state.problems.push({ field: editing.path, message: parsed.message });
      cx?.notify();
      return;
    }
    const editor = this.editors[editing.key];
    if (editor === undefined) return;
    const now = getPath(editor.draft, editing.path);
    if (
      formatValue(now) === formatValue(parsed.value) &&
      (now === undefined) === (parsed.value === undefined)
    ) {
      cx?.notify();
      return;
    }
    this.editors[editing.key] = editField(
      editor,
      editing.path,
      parsed.value,
      this.globalSettings(),
    );
    if (cx) this.validate(editing.key, cx);
    cx?.notify();
  }

  /** @param {"node" | "profile" | "account" | "set"} what */
  startAdding(what, cx) {
    this.adding = what;
    this.nameInput.set_value("");
    this.nameInput.focus();
    cx.notify();
  }

  finishAdding(cx) {
    const what = this.adding;
    const editor = this.editors.global;
    if (what === null || editor === undefined) return;
    const result =
      what === "node"
        ? addNode(editor, this.nameInput.value())
        : what === "account"
          ? addAccount(editor, this.nameInput.value())
          : what === "set"
            ? addSet(editor, this.nameInput.value())
            : addProfile(editor, this.nameInput.value());
    if (!result.ok) {
      this.notice = { text: result.message, error: true };
      cx.notify();
      return;
    }
    this.adding = null;
    this.editors.global = result.editor;
    this.notice = null;
    this.validate("global", cx);
    cx.notify();
  }

  revert(cx) {
    const key = editorKey(this.page);
    const editor = this.editors[key];
    if (editor === undefined) return;
    this.editing = null;
    this.editors[key] = revertEditor(editor);
    delete this.files[key];
    cx.notify();
  }

  /** Asks for the sync's status when it is time to, and follows an unlink made elsewhere. */
  async pollSync(now, cx) {
    const asked = await this.syncPanel.poll(now);
    const { slug } = this.syncPanel;
    if (slug !== null && this.syncPanel.sync()?.linked === false) this.dropSyncEdits(slug, cx);
    if (asked) cx.notify();
  }

  /** Drops the edits of a project's `[sync]` settings: it isn't linked any more. */
  dropSyncEdits(slug, cx) {
    const key = editorKey({ kind: "project", slug });
    const isSync = (path) => path?.startsWith("sync.") === true;
    if (this.editing?.key === key && isSync(this.editing.path)) this.editing = null;
    const state = this.fileState(key);
    state.problems = state.problems.filter((p) => !isSync(p.field));
    const editor = this.editors[key];
    if (editor === undefined) return;
    const kept = dropSyncEdits(editor);
    if (kept === editor) return;
    this.editors[key] = kept;
    this.validate(key, cx);
    cx.notify();
  }

  // ── The engine's checks and saving ─────────────────────────────────────────

  /** @param {string} key */
  pathOfFile(key) {
    return key === "global" ? SETTINGS_PATH : projectPath(key.slice("project:".length));
  }

  /**
   * Has the engine check the edits as a write would (`dry_run`): problems
   * under the fields, the changes and diff for the review, and the elevated
   * settings to confirm.
   *
   * @param {string} key
   */
  validate(key, cx) {
    const state = this.fileState(key);
    const seq = ++state.seq;
    const editor = this.editors[key];
    if (editor === undefined || !isDirty(editor)) {
      state.problems = [];
      state.preview = null;
      state.confirm = [];
      state.message = null;
      state.reviewing = false;
      return;
    }
    if (checking()) return;
    cx.spawn(async (cx) => {
      const path = this.pathOfFile(key);
      let askedToConfirm = false;
      let answered = false;
      for (let attempt = 0; attempt < RESENDS && !answered; attempt++) {
        const current = this.editors[key];
        if (current === undefined) return;
        try {
          const answer = /** @type {any} */ (
            await this.client.request(
              "PATCH",
              path,
              writeBody(current, { dryRun: true, confirm: state.confirm }),
            )
          );
          if (seq !== state.seq) return;
          state.problems = [];
          state.message = null;
          state.preview = {
            changes: answer?.changes ?? [],
            diff: answer?.diff ?? "",
            warnings: answer?.warnings ?? [],
          };
          // What still needs confirming: the elevated settings of these changes.
          state.confirm = state.confirm.filter((s) =>
            state.preview?.changes.some((c) => c.setting === s || s.startsWith(`${c.setting}.`)),
          );
          answered = true;
        } catch (error) {
          if (seq !== state.seq) return;
          const refusal = readRefusal(error);
          if (refusal.kind === "confirm" && !askedToConfirm) {
            // Ask the person, and see the rest of the change meanwhile.
            askedToConfirm = true;
            state.confirm = [...new Set([...state.confirm, ...refusal.settings])];
            continue;
          }
          if (refusal.kind === "conflict") {
            // Changed elsewhere, but none of the edited settings: check the
            // same change on the new version without asking (D117).
            const step = onConflict({ attempt, sent: current, current, conflict: refusal });
            if (step.action === "resend") {
              this.editors[key] = step.sent;
              continue;
            }
            if (step.action === "keep-changing") {
              this.keepChanging(key, step.current, cx);
              break;
            }
          }
          this.refused(key, refusal, cx);
          answered = true;
        }
      }
      cx.notify();
    });
  }

  /**
   * The file kept changing elsewhere through every resend (D117): the
   * editor follows its newest version, and the review closes, so **Review**
   * checks the change afresh instead of waiting on a check that isn't coming.
   *
   * @param {string} key
   * @param {SettingsEditor | undefined} editor The editor on the newest version.
   */
  keepChanging(key, editor, cx) {
    const state = this.fileState(key);
    if (editor !== undefined) this.editors[key] = editor;
    state.preview = null;
    state.reviewing = false;
    this.notice = { text: KEEP_CHANGING_TEXT, error: true };
    cx.spawn(async (cx) => {
      await (key === "global" ? this.settings.reload() : this.project.reload());
      this.sync();
      cx.notify();
    });
  }

  /**
   * @param {string} key
   * @param {import("./settings.js").Refusal} refusal
   */
  refused(key, refusal, cx) {
    const state = this.fileState(key);
    state.preview = null;
    switch (refusal.kind) {
      case "problems":
        state.problems =
          refusal.problems.length > 0 ? refusal.problems : [{ message: refusal.message }];
        state.message = null;
        break;
      case "confirm":
        state.confirm = [...new Set([...state.confirm, ...refusal.settings])];
        break;
      case "conflict": {
        const editor = this.editors[key];
        if (editor !== undefined) this.editors[key] = rebaseOnConflict(editor, refusal);
        // Only edited settings that changed too leave the review, for the
        // conflict view; other changes are sent again before this (D117).
        if ((this.editors[key]?.conflicts.length ?? 0) > 0) state.reviewing = false;
        // The effective values follow with the next read.
        cx.spawn(async (cx) => {
          await (key === "global" ? this.settings.reload() : this.project.reload());
          this.sync();
          cx.notify();
        });
        break;
      }
      case "message":
        state.message = refusal.message;
        break;
    }
  }

  /** **Review**: the change, checked afresh, before saving. */
  review(cx) {
    this.commitEdit(cx);
    const key = editorKey(this.page);
    const editor = this.editors[key];
    if (editor === undefined || !isDirty(editor)) {
      this.notice = { text: "No changes", error: false };
      cx.notify();
      return;
    }
    const state = this.fileState(key);
    state.reviewing = true;
    this.validate(key, cx);
    cx.notify();
  }

  /** @param {string} key */
  saveBlocker(key) {
    const editor = this.editors[key];
    const state = this.fileState(key);
    if (editor === undefined || !isDirty(editor)) return "No changes";
    if (state.saving) return "Saving…";
    if (editor.conflicts.length > 0) return "Settle the settings changed elsewhere first";
    if (state.problems.length > 0) return "The engine refused the change";
    if (state.message !== null) return state.message;
    if (state.preview === null) return "Checking…";
    if (state.confirm.some((s) => !state.confirmed.has(s)))
      return "Confirm the elevated settings first";
    return null;
  }

  save(cx) {
    const key = editorKey(this.page);
    const editor = this.editors[key];
    const state = this.fileState(key);
    const blocker = this.saveBlocker(key);
    if (editor === undefined || blocker !== null) {
      if (blocker !== null) this.notice = { text: blocker, error: blocker !== "No changes" };
      cx.notify();
      return;
    }
    state.saving = true;
    cx.notify();
    const confirm = state.confirm.filter((s) => state.confirmed.has(s));
    cx.spawn(async (cx) => {
      /** The editor whose patch is written; edits typed meanwhile stay in `this.editors`. */
      let sent = editor;
      for (let attempt = 0; attempt < RESENDS; attempt++) {
        let answer;
        try {
          answer = /** @type {any} */ (
            await this.client.request("PATCH", this.pathOfFile(key), writeBody(sent, { confirm }))
          );
        } catch (error) {
          const refusal = readRefusal(error);
          if (refusal.kind === "conflict") {
            // Changed elsewhere, but none of the settings being saved: the
            // same change goes on the new version without asking (D117).
            const step = onConflict({
              attempt,
              sent,
              current: this.editors[key],
              conflict: refusal,
            });
            if (step.action === "resend") {
              if (step.current !== undefined) this.editors[key] = step.current;
              sent = step.sent;
              continue;
            }
            if (step.action === "keep-changing") {
              state.saving = false;
              this.keepChanging(key, step.current, cx);
              break;
            }
          }
          state.saving = false;
          this.refused(key, refusal, cx);
          break;
        }
        this.editors[key] = afterSave(sent, this.editors[key] ?? sent, answer);
        // Checks of the edits on the old version are answered no more.
        state.seq++;
        delete this.files[key];
        this.notice = { text: savedText(answer), error: false };
        if (!checking())
          notify({ title: "Settings saved", body: savedText(answer), level: "info" });
        // What was typed while saving is checked on the new version.
        this.validate(key, cx);
        await Promise.all([
          key === "global" ? this.settings.reload() : this.project.reload(),
          this.nodes.reload(),
          this.health.reload(),
        ]);
        this.sync();
        break;
      }
      cx.notify();
    });
  }

  /** **Check now** (§3.1): every node checked afresh. */
  checkNodes(cx) {
    if (this.checkingNodes || checking()) return;
    this.checkingNodes = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        this.nodes.data = await this.client.request("POST", NODES_CHECK_PATH);
        this.notice = { text: "Nodes checked", error: false };
      } catch (error) {
        this.notice = {
          text:
            readRefusal(error).kind === "message"
              ? String(/** @type {any} */ (error).message)
              : "Check failed",
          error: true,
        };
      } finally {
        this.checkingNodes = false;
        cx.notify();
      }
    });
  }

  /** **Clear** (§7.11): the account is available again before its reset. */
  clearMark(name, cx) {
    if (this.clearing !== null || checking()) return;
    this.clearing = name;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.client.request("POST", clearAccountPath(name));
        this.notice = { text: `Cleared ${name}: it is available again`, error: false };
      } catch (error) {
        this.notice = {
          text: `Couldn't clear ${name}: ${/** @type {any} */ (error)?.message ?? error}`,
          error: true,
        };
      }
      await this.accounts.reload();
      this.clearing = null;
      cx.notify();
    });
  }

  // ── Closing ────────────────────────────────────────────────────────────────

  requestClose(cx) {
    switch (closeAction({ dirty: this.unsaved(), asking: this.asking })) {
      case "ask":
        this.asking = true;
        break;
      case "keep-editing":
        this.asking = false;
        break;
      case "close":
        this.closeTab();
        break;
    }
    cx.notify();
  }

  discardAndClose(cx) {
    for (const key of Object.keys(this.editors)) {
      const editor = this.editors[key];
      if (editor !== undefined) this.editors[key] = revertEditor(editor);
    }
    this.newProject.clear();
    this.syncPanel.clear();
    this.asking = false;
    cx.notify();
    this.closeTab();
  }

  closeTab() {
    if (checking()) return;
    const tab = ownTab(focused(), panes());
    if (tab !== null) run("tab.close", { id: tab, confirmed: true });
    else this.notice = { text: "Nothing unsaved: close the tab", error: false };
  }

  key(e, cx) {
    const command = e.modifiers.platform || e.modifiers.control;
    if (e.key === "s" && command) {
      cx.stop_propagation();
      if (this.page.kind === "new-project") return this.newProject.create(cx);
      const state = this.fileState(editorKey(this.page));
      if (state.reviewing) this.save(cx);
      else this.review(cx);
      return;
    }
    if (!this.handle.is_focused()) return;
    if (e.key === "escape") {
      cx.stop_propagation();
      const state = this.fileState(editorKey(this.page));
      if (state.reviewing) {
        state.reviewing = false;
        cx.notify();
      } else {
        this.requestClose(cx);
      }
    }
  }

  // ── Drawing ────────────────────────────────────────────────────────────────

  render() {
    const t = theme();
    const key = editorKey(this.page);
    const state = this.fileState(key);
    const editor = this.editors[key];
    return v_flex()
      .id("board-settings")
      .track_focus(this.handle)
      .size_full()
      .bg(t.canvas)
      .text_color(t.foreground)
      .text_size(TEXT)
      .on_key_down((e, cx) => this.key(e, cx))
      .child(this.toolbar(t))
      .child(
        h_flex()
          .flex_1()
          .min_h(0)
          .child(this.sideList(t))
          .child(
            v_flex()
              .id("settings-page")
              .flex_1()
              .min_w(0)
              .overflow_y_scrollbar()
              .p(16)
              .gap(14)
              .children(this.deleted === null ? [] : [deletedLines(this.deleted)])
              .children(checking() ? this.everyPage(t) : [this.pageContent(t, this.page)]),
          ),
      )
      .when(editor !== undefined && editor.conflicts.length > 0, (el) =>
        el.child(this.conflictPanel(t, key, /** @type {SettingsEditor} */ (editor))),
      )
      .when(state.reviewing, (el) => el.child(this.reviewPanel(t, key)))
      .when(this.asking && this.unsaved(), (el) => el.child(this.askBar(t)));
  }

  /** `herdr-app check` goes through every page. */
  everyPage(t) {
    return [
      ...GLOBAL_PAGES.map((p) => this.pageContent(t, /** @type {Page} */ ({ kind: p.kind }))),
      this.pageContent(t, { kind: "new-project" }),
      this.pageContent(t, { kind: "project", slug: "check" }),
      // Its chips are the New project page's.
      this.syncPanel.linkForm(t, this.syncPanel.form(CHECK_LINK), ["people"]),
    ];
  }

  /** Revert and Review… are for the settings files: the New project page has its own Create. */
  toolbar(t) {
    const status = this.client.state.status;
    const key = editorKey(this.page);
    const editor = this.editors[key];
    const dirty = editor !== undefined && isDirty(editor);
    const state = this.fileState(key);
    return h_flex()
      .h(TOOLBAR_H)
      .flex_none()
      .px(10)
      .gap(8)
      .items_center()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .child(
        div()
          .font_semibold()
          .child(`Settings · ${pageTitle(this.page, this.projects.data)}`),
      )
      .when(this.unsaved(), (el) =>
        el.child(div().text_color(t.muted).text_size(SMALL).child("• unsaved")),
      )
      .when(this.notice !== null, (el) =>
        el.child(
          div()
            .text_size(SMALL)
            .text_color(this.notice?.error ? t.blocked : t.muted)
            .truncate()
            .child(this.notice?.text ?? ""),
        ),
      )
      .child(div().flex_1())
      .when(status !== "live", (el) =>
        el.child(
          div()
            .text_color(t.muted)
            .text_size(SMALL)
            .child(STATUS_TEXT[status] ?? status),
        ),
      )
      .when(this.page.kind !== "new-project", (el) =>
        el
          .child(
            button(t, "revert", "Revert", (_e, cx) => this.revert(cx), {
              disabled: !dirty || state.saving,
            }),
          )
          .child(
            button(t, "review", "Review…", (_e, cx) => this.review(cx), {
              primary: true,
              disabled: !dirty || state.saving,
              tooltip: "Review the changes before saving (⌘S)",
            }),
          ),
      )
      .child(button(t, "close", "Close", (_e, cx) => this.requestClose(cx)));
  }

  sideList(t) {
    const current = pageKey(this.page);
    /** @param {Page} page @param {string} title */
    const item = (page, title) => {
      const on = pageKey(page) === current;
      const editor = this.editorOf(page);
      const dirty =
        page.kind === "new-project"
          ? this.newProject.dirty()
          : page.kind === "project" &&
            ((editor !== undefined && isDirty(editor)) || this.syncPanel.dirty(page.slug));
      return div()
        .id(`page-${pageKey(page)}`)
        .px(10)
        .py(5)
        .rounded(5)
        .truncate()
        .bg(on ? t.selected : t.chrome)
        .text_color(on ? t.foreground : t.muted)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.open(page, cx))
        .child(dirty ? `${title} •` : title);
    };
    const projects = this.projects.data?.projects ?? [];
    return v_flex()
      .id("settings-side")
      .w(SIDE_W)
      .flex_none()
      .p(8)
      .gap(2)
      .bg(t.chrome)
      .border_r(1)
      .border_color(t.border)
      .overflow_y_scrollbar()
      .children(GLOBAL_PAGES.map((p) => item(/** @type {Page} */ ({ kind: p.kind }), p.title)))
      .child(div().pt(12).pb(4).px(10).text_size(SMALL).text_color(t.dim).child("PROJECTS"))
      .children(projects.map((p) => item({ kind: "project", slug: p.slug }, p.name ?? p.slug)))
      .when(projects.length === 0, (el) =>
        el.child(
          div()
            .px(10)
            .text_size(SMALL)
            .text_color(t.dim)
            .child(this.projects.error?.message ?? "None"),
        ),
      )
      .child(item({ kind: "new-project" }, "New project"));
  }

  /** @param {Page} page */
  pageContent(t, page) {
    if (page.kind === "new-project") return this.newProject.render(t);
    const editor = this.editorOf(page);
    if (editor === undefined) return this.placeholder(t, page);
    const key = editorKey(page);
    const state = this.fileState(key);
    switch (page.kind) {
      case "engine":
        return this.enginePage(t, key, editor, state);
      case "nodes":
        return this.nodesPage(t, key, editor, state);
      case "profiles":
        return this.profilesPage(t, key, editor, state);
      case "accounts":
        return this.accountsPage(t, key, editor, state);
      case "permissions":
        return this.permissionsPage(t, key, editor, state);
      case "project":
        return this.projectPage(t, key, editor, state, page);
    }
  }

  /** @param {Page} page */
  placeholder(t, page) {
    const state = this.client.state;
    const resource = page.kind === "project" ? this.project : this.settings;
    const text =
      resource.error?.message ??
      (state.status !== "live" && state.status !== "starting"
        ? (state.error ?? STATUS_TEXT[state.status])
        : "Loading…");
    return div()
      .p(20)
      .text_color(resource.error ? t.blocked : t.dim)
      .child(text);
  }

  /** The problems no field takes, the refusal's message, and where the file is. */
  pageHeader(t, editor, state, shown) {
    const others = otherProblems(state.problems, shown);
    return v_flex()
      .gap(4)
      .when(editor.base.file !== undefined, (el) =>
        el.child(div().text_size(SMALL).text_color(t.dim).child(`File: ${editor.base.file}`)),
      )
      .when(state.message !== null, (el) => el.child(problemLine(t, state.message ?? "")))
      .children(
        others.map((p) => problemLine(t, p.field ? `${p.field}: ${p.message}` : p.message)),
      );
  }

  enginePage(t, key, editor, state) {
    const fields = plainFields(this.schemaSettings(), "global");
    const health = this.health.data;
    const pending = restartNotice(this.settings.data?.restart_pending);
    return v_flex()
      .gap(12)
      .child(heading(t, "Engine"))
      .child(
        v_flex()
          .gap(4)
          .child(
            h_flex()
              .gap(8)
              .child(div().text_color(t.muted).child("Status"))
              .child(
                div()
                  .text_color(health?.status === "ok" ? t.done : t.blocked)
                  .child(health?.status ?? this.health.error?.message ?? "…"),
              )
              .when(health?.version !== undefined, (el) =>
                el.child(
                  div().text_color(t.dim).text_size(SMALL).child(`version ${health.version}`),
                ),
              ),
          )
          .children(healthProblems(health).map((text) => problemLine(t, text))),
      )
      .when(pending.length > 0, (el) =>
        el.child(
          v_flex()
            .p(10)
            .gap(4)
            .rounded(6)
            .border(1)
            .border_color(t.accent)
            .bg(t.surface)
            .children(pending.map((line) => div().child(line)))
            .child(div().text_size(SMALL).text_color(t.muted).child(RESTART_HOW)),
        ),
      )
      .child(
        this.pageHeader(
          t,
          editor,
          state,
          fields.map((f) => f.path),
        ),
      )
      .children(
        sections(fields).map(([title, list]) =>
          v_flex()
            .gap(6)
            .child(subheading(t, title))
            .children(
              list.map((field) =>
                this.fieldRow(t, key, editor, state, field, builtinBelow(field.path, field.info)),
              ),
            ),
        ),
      );
  }

  nodesPage(t, key, editor, state) {
    const schema = this.schemaSettings();
    const names = nodeNames(editor);
    const declared = getPath(editor.draft, "nodes") !== undefined;
    const live = /** @type {any[]} */ (this.nodes.data?.nodes ?? []);
    const shown = names.map((n) => `nodes.${n}`);
    return v_flex()
      .gap(12)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(heading(t, "Nodes"))
          .child(div().flex_1())
          .child(
            button(
              t,
              "check-nodes",
              this.checkingNodes ? "Checking…" : "Check now",
              (_e, cx) => this.checkNodes(cx),
              {
                disabled: this.checkingNodes,
                tooltip: "Check every node now, readiness included",
              },
            ),
          )
          .child(button(t, "add-node", "Add node", (_e, cx) => this.startAdding("node", cx))),
      )
      .when(this.adding === "node", (el) => el.child(this.addBar(t, "Add node", "node")))
      .when(!declared, (el) =>
        el.child(
          div()
            .text_size(SMALL)
            .text_color(t.dim)
            .child(
              "config.toml declares no nodes: this machine is the only one (self). Editing a node declares it.",
            ),
        ),
      )
      .child(this.pageHeader(t, editor, state, shown))
      .children(
        names.map((name) => {
          const node = live.find((n) => n.node === name);
          const status = nodeStatus(node);
          const fields = namedFields(schema, "global", "nodes", name);
          const effective = getPath(editor.base.effective, `nodes.${name}`);
          return card(t, `node-${name}`)
            .child(
              h_flex()
                .gap(8)
                .items_center()
                .child(div().font_semibold().child(name))
                .child(
                  div()
                    .text_size(SMALL)
                    .text_color(t[status.tone] ?? t.muted)
                    .child(status.text),
                )
                .child(div().flex_1())
                .when(declared, (el) =>
                  el.child(
                    button(
                      t,
                      `remove-node-${name}`,
                      "Remove",
                      (_e, cx) => this.change((e) => removeNode(e, name), cx),
                      {
                        danger: true,
                      },
                    ),
                  ),
                ),
            )
            .children(
              [...(node?.problems ?? []), ...(node?.warnings ?? [])].map((p) =>
                problemLine(t, typeof p === "string" ? p : (p?.message ?? JSON.stringify(p))),
              ),
            )
            .children(
              problemsFor(state.problems, `nodes.${name}`)
                .filter((p) => p.field === `nodes.${name}`)
                .map((p) => problemLine(t, p.message)),
            )
            .children(
              fields.map((field) =>
                this.fieldRow(t, key, editor, state, field, {
                  value:
                    getPath(effective, field.path.split(".").slice(2).join(".")) ??
                    field.info.default,
                  source: "builtin",
                }),
              ),
            );
        }),
      );
  }

  profilesPage(t, key, editor, state) {
    const schema = this.schemaSettings();
    const names = profileNames(editor);
    return v_flex()
      .gap(12)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(heading(t, "Agent profiles"))
          .child(div().flex_1())
          .child(
            button(t, "add-profile", "Add profile", (_e, cx) => this.startAdding("profile", cx)),
          ),
      )
      .when(this.adding === "profile", (el) => el.child(this.addBar(t, "Add profile", "profile")))
      .child(
        this.pageHeader(
          t,
          editor,
          state,
          names.map((n) => `agents.${n}`),
        ),
      )
      .children(
        names.map((name) => this.profileCard(t, key, editor, state, schema, name, undefined)),
      );
  }

  /** The account pool (§7.11): the accounts in order with their marks, and the tiers. */
  accountsPage(t, key, editor, state) {
    const schema = this.schemaSettings();
    const names = accountNames(editor);
    const rows = accountRows(this.accounts.data, new Date());
    const order = schema.find((info) => info.setting === "pool.order");
    const tiers = tierFields(schema, editor);
    const own = (/** @type {Field} */ field) =>
      this.fieldRow(t, key, editor, state, field, builtinBelow(field.path, field.info));
    const exact = (/** @type {string} */ path) =>
      problemsFor(state.problems, path)
        .filter((p) => p.field === path)
        .map((p) => problemLine(t, p.message));
    return v_flex()
      .gap(12)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(heading(t, "Accounts"))
          .child(div().flex_1())
          .child(
            button(t, "add-account", "Add account", (_e, cx) => this.startAdding("account", cx)),
          ),
      )
      .when(this.adding === "account", (el) => el.child(this.addBar(t, "Add account", "account")))
      .when(names.length === 0, (el) =>
        el.child(
          div()
            .text_size(SMALL)
            .text_color(t.dim)
            .child(
              "No account pool: runs use their profiles as they are. Add an account to start one.",
            ),
        ),
      )
      .children(
        [this.accounts.error?.message, this.accounts.data?.problem]
          .filter((text) => typeof text === "string")
          .map((text) => problemLine(t, text)),
      )
      .child(
        this.pageHeader(t, editor, state, [
          "pool.order",
          ...names.map((n) => `accounts.${n}`),
          ...(names.length > 0 ? tiers.map(({ tier }) => `tiers.${tier}`) : []),
        ]),
      )
      .when(names.length > 0 && order !== undefined, (el) =>
        el.child(own({ path: "pool.order", info: /** @type {SettingInfo} */ (order) })),
      )
      .children(
        names.map((name) =>
          this.accountCard(
            t,
            name,
            rows.find((r) => r.name === name),
          )
            .children(exact(`accounts.${name}`))
            .children(namedFields(schema, "global", "accounts", name).map(own)),
        ),
      )
      .when(names.length > 0, (el) =>
        el.child(heading(t, "Models by tier")).children(
          tiers.map(({ tier, fields }) =>
            v_flex()
              .gap(6)
              .child(subheading(t, tier))
              .children(exact(`tiers.${tier}`))
              .children(fields.map(own)),
          ),
        ),
      );
  }

  /**
   * An account's card without its fields: its state and Clear, and Remove.
   *
   * @param {string} name
   * @param {import("./lib/account-views.js").AccountRow | undefined} row Undefined until it is saved.
   */
  accountCard(t, name, row) {
    const mark = row?.mark ?? null;
    return card(t, `account-${name}`)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(div().font_semibold().child(name))
          .child(
            div()
              .text_size(SMALL)
              .text_color(t.muted)
              .child(row === undefined ? "not saved yet" : `${row.about} · ${row.running}`),
          )
          .child(div().flex_1())
          .child(
            button(
              t,
              `remove-account-${name}`,
              "Remove",
              (_e, cx) => this.change((e) => removeAccount(e, name), cx),
              { danger: true },
            ),
          ),
      )
      .when(mark !== null, (el) =>
        el.child(
          h_flex()
            .gap(8)
            .items_center()
            .child(
              div()
                .id(`mark-${name}`)
                .text_size(SMALL)
                .text_color(t.blocked)
                .when(row?.message != null, (el) => el.tooltip(row?.message ?? ""))
                .child(`⏸ ${mark}`),
            )
            .child(
              button(
                t,
                `clear-account-${name}`,
                this.clearing === name ? "Clearing…" : "Clear",
                (_e, cx) => this.clearMark(name, cx),
                {
                  disabled: this.clearing !== null,
                  tooltip: "Make the account available again before its reset",
                },
              ),
            ),
        ),
      )
      .when(row !== undefined && mark === null, (el) =>
        el.child(div().text_size(SMALL).text_color(t.done).child("available")),
      );
  }

  /** The permission sets (§7.12): what each adds, and which projects pre-approve it. */
  permissionsPage(t, key, editor, state) {
    const names = setNames(editor);
    return v_flex()
      .gap(12)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(heading(t, "Permissions"))
          .child(div().flex_1())
          .child(button(t, "add-set", "Add set", (_e, cx) => this.startAdding("set", cx))),
      )
      .child(
        div()
          .text_size(SMALL)
          .text_color(t.muted)
          .child(
            "What a ticket can ask for beyond its run's sandbox. A set needs your sign-off for each run, unless the ticket's project pre-approves it in its own settings; every implementation run gets the set named default.",
          ),
      )
      .when(this.adding === "set", (el) => el.child(this.addBar(t, "Add set", "set")))
      .child(
        this.pageHeader(
          t,
          editor,
          state,
          names.map((n) => `permissions.${n}`),
        ),
      )
      .when(names.length === 0, (el) =>
        el.child(div().text_color(t.dim).child("No permission sets in config.toml")),
      )
      .children(names.map((name) => this.setCard(t, key, editor, state, name)));
  }

  /** One permission set: the projects that pre-approve it, its fields and Remove. */
  setCard(t, key, editor, state, name) {
    const path = `permissions.${name}`;
    const projects = this.approvedBy(name);
    return card(t, `set-${name}`)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(div().font_semibold().child(name))
          .when(projects.length > 0, (el) =>
            el.child(
              div()
                .text_size(SMALL)
                .text_color(t.muted)
                .child(`pre-approved by ${projects.join(", ")}`),
            ),
          )
          .child(div().flex_1())
          .child(
            button(
              t,
              `remove-set-${name}`,
              "Remove",
              (_e, cx) => this.change((e) => setSetting(e, path, undefined), cx),
              { danger: true },
            ),
          ),
      )
      .children(
        problemsFor(state.problems, path)
          .filter((p) => p.field === path)
          .map((p) => problemLine(t, p.message)),
      )
      .children(
        namedFields(this.schemaSettings(), "global", "permissions", name).map((field) =>
          this.fieldRow(t, key, editor, state, field, builtinBelow(field.path, field.info)),
        ),
      );
  }

  /** The projects that pre-approve a permission set. @param {string} name */
  approvedBy(name) {
    return this.sets.data?.sets.find((s) => s.name === name)?.approved_by ?? [];
  }

  /** @param {Extract<Page, { kind: "project" }>} page */
  projectPage(t, key, editor, state, page) {
    const schema = this.schemaSettings();
    const global = this.globalSettings();
    const fields = plainFields(schema, "project");
    const nodes = cloneNodes(editor, this.settings.data?.effective);
    const profiles = profileNames(editor, global);
    const shown = [
      ...fields.map((f) => f.path),
      ...nodes.map((n) => `nodes.${n}`),
      ...profiles.map((n) => `agents.${n}`),
    ];
    const below = (field) => projectBelow(field.path, field.info, global);
    const row = (field) => this.fieldRow(t, key, editor, state, field, below(field));
    const isSync = (field) => field.path.startsWith("sync.");
    const syncRows = fields.filter((f) => isSync(f) && f.path !== LINKED_REPO).map(row);
    const sync = [subheading(t, "Issue sync"), this.syncPanel.render(t, page.slug, syncRows)];
    // Opened on its issue sync (§3.1), the page starts with it.
    const syncFirst = page.section === "sync";
    return v_flex()
      .gap(12)
      .child(heading(t, `Project · ${editor.base.settings?.name ?? key.slice("project:".length)}`))
      .child(this.pageHeader(t, editor, state, shown))
      .children(syncFirst ? sync : [])
      .children(
        sections(fields.filter((field) => !isSync(field))).map(([title, list]) =>
          v_flex().gap(6).child(subheading(t, title)).children(list.map(row)),
        ),
      )
      .children(syncFirst ? [] : sync)
      .child(subheading(t, "Pause and delete"))
      .child(this.projectActions(t))
      .child(subheading(t, "Clones (per node)"))
      .children(
        nodes.flatMap((name) =>
          namedFields(schema, "project", "nodes", name).map((field) =>
            this.fieldRow(t, key, editor, state, field, { value: null, source: "builtin" }),
          ),
        ),
      )
      .child(subheading(t, "Agent profiles"))
      .children(
        profiles.map((name) => this.profileCard(t, key, editor, state, schema, name, global)),
      );
  }

  /** Pause or Resume, and Delete (§7.1). */
  projectActions(t) {
    const paused = this.project.data?.paused;
    const note = this.pause.note(t, paused);
    const button = this.pause.button(t, paused);
    return v_flex()
      .id("project-actions")
      .gap(8)
      .children(note === null ? [] : [note])
      .children(button === null ? [] : [h_flex().child(button)])
      .child(this.deletePanel.render(t));
  }

  /**
   * One profile: where it comes from, its fields, and its buttons (Remove
   * on the global page; Override and Remove override on a project's).
   */
  profileCard(t, key, editor, state, schema, name, global) {
    const current = profileOf(editor, name, global);
    const isProject = editor.file === "project";
    const builtin =
      current.source === "builtin" || (!isProject && current.own && isBuiltinName(name));
    const fields = namedFields(schema, editor.file, "agents", name);
    const readOnly = isProject && !current.own;
    return card(t, `profile-${name}`)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(div().font_semibold().child(name))
          .child(chip(t, SOURCE_TEXT[current.source], current.own))
          .child(div().flex_1())
          .when(isProject && !current.own, (el) =>
            el.child(
              button(t, `override-${name}`, "Override for this project", (_e, cx) =>
                this.change((e) => overrideProfile(e, name, global), cx),
              ),
            ),
          )
          .when(current.own, (el) =>
            el.child(
              button(
                t,
                `remove-profile-${name}`,
                isProject ? "Remove override" : builtin ? "Reset to built-in" : "Remove",
                (_e, cx) => this.change((e) => setSetting(e, `agents.${name}`, undefined), cx),
                { danger: !isProject && !builtin },
              ),
            ),
          ),
      )
      .children(
        problemsFor(state.problems, `agents.${name}`)
          .filter((p) => p.field === `agents.${name}`)
          .map((p) => problemLine(t, p.message)),
      )
      .children(
        fields.map((field) => {
          const fieldName = field.path.split(".").slice(2).join(".");
          const below = current.own
            ? { value: field.info.default, source: /** @type {const} */ ("builtin") }
            : {
                value: getPath(current.profile, fieldName) ?? field.info.default,
                source: current.source,
              };
          return this.fieldRow(t, key, editor, state, field, below, { readOnly });
        }),
      );
  }

  /**
   * One setting: its name, its value (a control by type), where the value
   * comes from, and the engine's problems with it.
   *
   * @param {Field} field
   * @param {{ value: unknown; source: import("./settings.js").Source }} below
   * @param {{ readOnly?: boolean }} [options]
   */
  fieldRow(t, key, editor, state, field, below, options = {}) {
    const { path, info } = field;
    const current = fieldValue(editor, path, below);
    const problems = problemsFor(state.problems, path);
    const label = labelOf(path);
    const editable = info.editable && options.readOnly !== true;
    return h_flex()
      .gap(10)
      .items_start()
      .child(
        v_flex()
          .w(LABEL_W)
          .flex_none()
          .child(
            div()
              .child(label)
              .tooltip(
                `${path}: takes effect ${TAKES_EFFECT_TEXT[info.takes_effect] ?? info.takes_effect}`,
              ),
          )
          .when(info.elevated, (el) =>
            el.child(div().text_size(SMALL).text_color(t.blocked).child("needs confirmation")),
          ),
      )
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(4)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .flex_wrap()
              .child(editable ? this.control(t, key, field, current) : readOnlyValue(t, current))
              .child(chip(t, SOURCE_TEXT[current.source], current.own))
              .when(editable && current.own, (el) =>
                el.child(
                  link(
                    t,
                    `unset-${path}`,
                    "unset",
                    "Take it out of the file: the value below applies",
                    (_e, cx) => this.setField(path, undefined, cx),
                  ),
                ),
              ),
          )
          .when(!info.editable, (el) =>
            el.child(
              div()
                .text_size(SMALL)
                .text_color(t.dim)
                .child(
                  stayInFilesText(
                    info,
                    editor.base.file,
                    settingLine(this.texts[editor.base.file ?? ""]?.text, path),
                  ),
                ),
            ),
          )
          .children(problems.map((p) => problemLine(t, p.message))),
      );
  }

  /** The control for a field by its type. */
  control(t, key, field, current) {
    const { path, info } = field;
    if (info.type === "boolean") {
      return chips(
        t,
        [true, false].map((v) => ({
          id: `${path}-${v}`,
          label: String(v),
          on: chipOn(info.type, current.value, v),
          click: (_e, cx) => this.setField(path, v, cx),
        })),
      );
    }
    if (info.type === "enum" && info.values) {
      return chips(
        t,
        info.values.map((v) => ({
          id: `${path}-${v}`,
          label: v,
          on: chipOn(info.type, current.value, v),
          click: (_e, cx) => this.setField(path, v, cx),
        })),
      );
    }
    if (info.type === "enum[]" && info.values) {
      const list = Array.isArray(current.value) ? current.value : [];
      return chips(
        t,
        info.values.map((v) => ({
          id: `${path}-${v}`,
          label: v,
          on: chipOn(info.type, current.value, v),
          click: (_e, cx) => this.setField(path, toggled(list, v), cx),
        })),
      );
    }
    if (this.editing?.key === key && this.editing.path === path) {
      return div().w(320).child(Input.new(this.input));
    }
    const shown = editText(current.value, info.type);
    const text = current.own ? shown : shown || "not set";
    return div()
      .id(`edit-${path}`)
      .min_w(160)
      .px(8)
      .py(3)
      .rounded(4)
      .border(1)
      .border_color(t.input)
      .bg(t.background)
      .text_color(current.own ? t.foreground : t.dim)
      .cursor_text()
      .tooltip(`${info.type}; click to edit, empty to take it out of the file`)
      .on_click((_e, cx) => this.startEdit(key, field, current.own ? current.value : undefined, cx))
      .child(text === "" ? "(empty)" : text);
  }

  /** @param {string} title @param {"node" | "profile" | "account" | "set"} what */
  addBar(t, title, what) {
    return h_flex()
      .gap(8)
      .items_center()
      .child(div().text_color(t.muted).child(title))
      .child(div().w(260).child(Input.new(this.nameInput)))
      .child(
        button(t, `add-${what}-ok`, "Add", (_e, cx) => this.finishAdding(cx), { primary: true }),
      )
      .child(
        button(t, `add-${what}-cancel`, "Cancel", (_e, cx) => {
          this.adding = null;
          cx.notify();
        }),
      );
  }

  /** The settings changed underneath, with both values: Keep mine or Take theirs. */
  conflictPanel(t, key, editor) {
    return v_flex()
      .flex_none()
      .p(12)
      .gap(6)
      .bg(t.surface)
      .border_t(1)
      .border_color(t.blocked)
      .child(div().font_semibold().child("Changed elsewhere while you edited"))
      .children(
        editor.conflicts.map((c) =>
          div()
            .text_size(SMALL)
            .child(
              `${c.setting}: yours ${formatValue(c.mine) || "(not set)"}, theirs ${formatValue(c.theirs) || "(not set)"}`,
            ),
        ),
      )
      .child(
        h_flex()
          .gap(8)
          .child(
            button(
              t,
              "keep-mine",
              "Keep mine",
              (_e, cx) => {
                this.editors[key] = keepMine(editor);
                this.validate(key, cx);
                cx.notify();
              },
              { primary: true },
            ),
          )
          .child(
            button(t, "take-theirs", "Take theirs", (_e, cx) => {
              this.editors[key] = takeTheirs(editor);
              this.validate(key, cx);
              cx.notify();
            }),
          ),
      );
  }

  /** Every change with its old and new value, what it needs, the diff and the confirmations. */
  reviewPanel(t, key) {
    const state = this.fileState(key);
    const preview = state.preview;
    const blocker = this.saveBlocker(key);
    return v_flex()
      .id("settings-review")
      .flex_none()
      .max_h(360)
      .overflow_y_scrollbar()
      .p(12)
      .gap(8)
      .bg(t.surface)
      .border_t(1)
      .border_color(t.accent)
      .child(div().font_semibold().child("Review the change"))
      .child(
        preview === null
          ? div()
              .text_color(t.dim)
              .child(
                state.problems.length > 0 || state.message
                  ? "The engine refused the change: see the fields"
                  : "Checking…",
              )
          : v_flex()
              .gap(3)
              .children(preview.changes.map((c) => div().text_size(SMALL).child(changeLine(c))))
              .children(preview.warnings.map((w) => problemLine(t, w.message)))
              .when(preview.diff !== "", (el) =>
                el.child(
                  div()
                    .mt(4)
                    .p(8)
                    .rounded(4)
                    .bg(t.background)
                    .font_family("monospace")
                    .text_size(SMALL)
                    .children(
                      preview.diff.split("\n").map((line) =>
                        div()
                          .text_color(
                            line.startsWith("+")
                              ? t.done
                              : line.startsWith("-")
                                ? t.blocked
                                : t.muted,
                          )
                          .child(line === "" ? " " : line),
                      ),
                    ),
                ),
              ),
      )
      .children(
        state.confirm.map((setting) =>
          h_flex()
            .id(`confirm-${setting}`)
            .gap(8)
            .items_start()
            .cursor_pointer()
            .on_click((_e, cx) => {
              if (state.confirmed.has(setting)) state.confirmed.delete(setting);
              else state.confirmed.add(setting);
              cx.notify();
            })
            .child(div().child(state.confirmed.has(setting) ? "☑" : "☐"))
            .child(
              v_flex()
                .child(div().font_semibold().child(`Confirm ${setting}`))
                .child(
                  div()
                    .text_size(SMALL)
                    .text_color(t.muted)
                    .child(
                      confirmText(
                        setting,
                        getPath(this.editors[key]?.draft, setting),
                        this.approvedBy(setting.replace(/^permissions\./, "")),
                      ),
                    ),
                ),
            ),
        ),
      )
      .child(
        h_flex()
          .gap(8)
          .child(
            button(t, "save", state.saving ? "Saving…" : "Save", (_e, cx) => this.save(cx), {
              primary: true,
              disabled: blocker !== null,
              tooltip: blocker ?? "Write the change (⌘S)",
            }),
          )
          .child(
            button(t, "back", "Back to editing", (_e, cx) => {
              state.reviewing = false;
              cx.notify();
            }),
          ),
      );
  }

  askBar(t) {
    return h_flex()
      .flex_none()
      .p(10)
      .gap(8)
      .items_center()
      .bg(t.surface)
      .border_t(1)
      .border_color(t.blocked)
      .child(div().flex_1().child("Unsaved settings: drop them and close?"))
      .child(
        button(t, "discard", "Drop and close", (_e, cx) => this.discardAndClose(cx), {
          danger: true,
        }),
      )
      .child(
        button(t, "keep-editing", "Keep editing", (_e, cx) => {
          this.asking = false;
          cx.notify();
        }),
      );
  }
}

// ── Pieces ────────────────────────────────────────────────────────────────────

/** @param {Page} page @param {any} projects */
function pageTitle(page, projects) {
  if (page.kind === "new-project") return "New project";
  if (page.kind !== "project") return GLOBAL_PAGES.find((p) => p.kind === page.kind)?.title ?? "";
  return projects?.projects?.find((p) => p.slug === page.slug)?.name ?? page.slug;
}

/** @param {string} name */
function isBuiltinName(name) {
  return ["implementer", "reviewer", "planner", "chat"].includes(name);
}

/** A field's label: its path without the node's, profile's, account's or permission set's part. */
function labelOf(/** @type {string} */ path) {
  const parts = path.split(".");
  if (parts[0] === "tiers") return parts.slice(2).join(" ");
  const named =
    parts.length > 2 && ["agents", "nodes", "accounts", "permissions"].includes(parts[0] ?? "");
  return named ? parts.slice(2).join(".") : path;
}

/**
 * The plain fields in sections: the file's own settings, then each table.
 *
 * @param {Field[]} fields
 * @returns {[string, Field[]][]}
 */
function sections(fields) {
  /** @type {Map<string, Field[]>} */
  const groups = new Map();
  for (const field of fields) {
    const parts = field.path.split(".");
    const title = parts.length === 1 ? "General" : `[${parts.slice(0, -1).join(".")}]`;
    groups.set(title, [...(groups.get(title) ?? []), field]);
  }
  return [...groups];
}

/** The problems `/v1/health` lists, one line each. */
function healthProblems(health) {
  const problems = health?.problems;
  if (problems === null || typeof problems !== "object") return [];
  return Object.entries(problems).flatMap(([kind, list]) =>
    Array.isArray(list)
      ? list.map((p) => {
          const where = p?.path ?? p?.node ?? p?.forge ?? kind;
          const field = p?.field ? ` (${p.field})` : "";
          return `${where}${field}: ${p?.message ?? ""}`;
        })
      : [],
  );
}

function savedText(answer) {
  const parts = ["Saved"];
  const checking = Array.isArray(answer?.checking) ? answer.checking : [];
  if (checking.length > 0) parts.push(`checking ${checking.join(", ")}…`);
  for (const w of answer?.warnings ?? []) parts.push(w.message);
  const pending = restartNotice(answer?.restart_pending);
  if (pending.length > 0) parts.push("restart the engine to use what waits for it");
  return parts.join("; ");
}

function heading(t, text) {
  return div().text_size(16).font_semibold().text_color(t.foreground).child(text);
}

function subheading(t, text) {
  return div().pt(6).text_size(SMALL).font_semibold().text_color(t.muted).child(text);
}

function card(t, id) {
  return v_flex().id(id).p(10).gap(6).rounded(6).border(1).border_color(t.border).bg(t.surface);
}

function problemLine(t, text) {
  return div().text_size(SMALL).text_color(t.blocked).child(text);
}

function readOnlyValue(t, current) {
  return div()
    .px(8)
    .py(3)
    .text_color(current.own ? t.foreground : t.dim)
    .child(formatValue(current.value) || "not set");
}

function link(t, id, label, tooltip, onClick) {
  return div()
    .id(id)
    .text_size(SMALL)
    .text_color(t.muted)
    .cursor_pointer()
    .hover((s) => s.text_color(t.foreground))
    .tooltip(tooltip)
    .on_click((e, cx) => {
      cx.stop_propagation();
      onClick(e, cx);
    })
    .child(label);
}

function chip(t, label, on) {
  return div()
    .px(8)
    .py(2)
    .rounded(10)
    .border(1)
    .border_color(on ? t.accent : t.border)
    .bg(on ? t.selected : t.background)
    .text_color(on ? t.foreground : t.muted)
    .text_size(SMALL)
    .child(label);
}

/**
 * @param {{ id: string; label: string; on: boolean; click: (e: any, cx: any) => void }[]} items
 */
function chips(t, items) {
  return h_flex()
    .gap(4)
    .flex_wrap()
    .children(
      items.map((item) =>
        chip(t, item.label, item.on)
          .id(item.id)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((e, cx) => {
            cx.stop_propagation();
            item.click(e, cx);
          }),
      ),
    );
}

/**
 * @param {{ primary?: boolean; danger?: boolean; disabled?: boolean; tooltip?: string }} [options]
 */
function button(t, id, label, onClick, options = {}) {
  const { primary = false, danger = false, disabled = false, tooltip } = options;
  return div()
    .id(id)
    .flex_none()
    .px(10)
    .py(3)
    .rounded(5)
    .text_size(SMALL)
    .bg(primary ? t.solid : t.raised)
    .text_color(danger ? t.blocked : primary ? t.solid_foreground : t.foreground)
    .when(tooltip !== undefined, (el) => el.tooltip(tooltip))
    .when(disabled, (el) => el.opacity(0.45))
    .when(!disabled, (el) =>
      el
        .cursor_pointer()
        .hover((s) => (primary ? s.opacity(0.9) : s.bg(t.hover)))
        .on_click((e, cx) => {
          cx.stop_propagation();
          onClick(e, cx);
        }),
    )
    .child(label);
}
