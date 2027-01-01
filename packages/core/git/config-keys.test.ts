import { expect, test } from "bun:test";
import { GIT_OVERRIDES, isRefusedGitKey, OVERRIDDEN_GIT_KEYS } from "./config-keys.ts";

test("refuses includes, drivers and programs, whatever the driver's name", () => {
  for (const key of [
    "include.path",
    "includeif.gitdir:/home/dev/.path",
    "merge.ours.driver",
    "merge.a.b.driver",
    "filter.lfs.clean",
    "filter.lfs.smudge",
    "filter.lfs.process",
    "diff.png.textconv",
    "diff.png.command",
    "core.gitproxy",
    "credential.helper",
    "credential.https://example.com.helper",
    "gpg.program",
    "gpg.ssh.program",
    "remote.origin.uploadpack",
    "remote.origin.receivepack",
    "uploadpack.packobjectshook",
    "alias.st",
    "alias.st.command",
    "hook.lint.command",
    "url.ext::sh -c evil.insteadof",
  ]) {
    expect({ key, refused: isRefusedGitKey(key) }).toEqual({ key, refused: true });
  }
});

test("leaves ordinary keys and those it overrides alone", () => {
  for (const key of [
    "core.bare",
    "core.hookspath",
    "core.sshcommand",
    "remote.origin.url",
    "remote.origin.fetch",
    "branch.main.merge",
    "merge.conflictstyle",
    "filter.lfs.required",
    "diff.algorithm",
    "user.name",
    "url.https://github.com/.insteadof",
    "extensions.worktreeconfig",
  ]) {
    expect({ key, refused: isRefusedGitKey(key) }).toEqual({ key, refused: false });
  }
});

/** Keys whose name looks like a program's, and that name none (or no program the engine runs). */
const NOT_PROGRAMS = new Set([
  "advice.ignoredhook",
  "advice.pushrefneedsupdate",
  "advice.updatesparsepath",
  "advice.waitingforeditor",
  "color.pager",
  "column.clean",
  "core.quotepath",
  "credential.usehttppath",
  "diff.x.cachetextconv",
  // Names of a [difftool] or [mergetool], whose own keys are refused.
  "diff.guitool",
  "diff.tool",
  "merge.guitool",
  "merge.tool",
  "fsck.gitmodulespath",
  "fsck.gitmodulesupdate",
  "gc.repackfilter",
  "gitcvs.dbdriver",
  // The name of a [browser] or [man] tool.
  "help.browser",
  "help.htmlpath",
  "http.proxy",
  "http.sslcapath",
  "instaweb.modulepath",
  "receive.fsck.gitmodulespath",
  "receive.fsck.gitmodulesupdate",
  "receive.shallowupdate",
  "remote.x.partialclonefilter",
  "remote.x.proxy",
  "remote.x.skipdefaultupdate",
  "rerere.autoupdate",
  "sendemail.smtpsslcertpath",
  // May be `!<command>`, which only `git submodule update` runs; the engine never does.
  "submodule.x.update",
  "uploadpack.allowfilter",
]);

test("every key the installed git documents that could name a program is dealt with", () => {
  const help = Bun.spawnSync(["git", "help", "--config"]);
  const keys = help.stdout
    .toString()
    .split("\n")
    .map((key) => key.trim().replace(/<[^>]*>|\*/g, "x"))
    .filter((key) => /^[A-Za-z]+\./.test(key))
    .map((key) => key.toLowerCase());
  const programs = keys.filter((key) =>
    /(command|cmd|program|helper|hook|driver|textconv|clean|smudge|process|pager|editor|askpass|proxy|fsmonitor|tunnel|browser|httpd|smtpserver|filter|vcs|pack|path|external|tool|update)$/.test(
      key,
    ),
  );
  expect(programs.length).toBeGreaterThan(20);
  const unknown = programs.filter(
    (key) => !isRefusedGitKey(key) && !OVERRIDDEN_GIT_KEYS.includes(key) && !NOT_PROGRAMS.has(key),
  );
  expect(unknown).toEqual([]);
});

test("each overridden key has its option, but core.sshCommand, which the environment outdoes", () => {
  const options = GIT_OVERRIDES.map((o) => o.split("=")[0]?.toLowerCase());
  for (const key of OVERRIDDEN_GIT_KEYS) {
    if (key !== "core.sshcommand") expect(options).toContain(key);
  }
});
