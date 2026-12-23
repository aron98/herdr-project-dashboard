/**
 * The git config keys that make git run a program or read another config
 * file (§7.12), by what the engine does about each before it runs git on a
 * project's clone: refuse the command, or override the key.
 *
 * Keys are as `git config --name-only --list` prints them: section and
 * variable in lower case, the subsection as written.
 */

/**
 * POSIX extended regular expressions (for `grep -E` on the node) of the keys
 * in a clone's own config that the engine refuses. A subsection may hold any
 * character, dots included.
 */
export const REFUSED_GIT_KEYS: readonly string[] = [
  // What an include pulls in could change between the check and the command.
  "include\\.path",
  "includeif\\..*",
  // Drivers: attributes in a commit pick any of them by name.
  "merge\\..*\\.driver",
  "filter\\..*\\.(clean|smudge|process)",
  "diff\\..*\\.(textconv|command)",
  "diff\\.external",
  // Many values, one per host: a -c adds to them.
  "core\\.gitproxy",
  "core\\.alternaterefscommand",
  // The commands that use the node's own credentials keep the helpers of
  // the node user's config, so the clone's can't be dropped with a -c.
  "credential\\.helper",
  "credential\\..*\\.helper",
  "gpg\\.program",
  "gpg\\..*\\.(program|defaultkeycommand)",
  "remote\\..*\\.(uploadpack|receivepack|vcs)",
  "uploadpack\\.packobjectshook",
  "gc\\.recentobjectshook",
  "hook\\..*\\.command",
  "alias\\..*",
  "url\\.ext::.*",
  "interactive\\.difffilter",
  "trailer\\..*\\.(command|cmd)",
  "tar\\..*\\.command",
  "(mergetool|difftool|guitool|man|browser)\\..*\\.(cmd|path)",
  "web\\.browser",
  "instaweb\\.(browser|httpd)",
  "imap\\.tunnel",
  "sendemail\\.(.*\\.)?(smtpserver|sendmailcmd|tocmd|cccmd|headercmd)",
];

/** {@link REFUSED_GIT_KEYS} as one anchored expression. */
export const REFUSED_GIT_KEYS_ERE = `^(${REFUSED_GIT_KEYS.join("|")})$`;

/** Whether the engine refuses to run git on a clone whose own config sets `key`. */
export function isRefusedGitKey(key: string): boolean {
  return new RegExp(REFUSED_GIT_KEYS_ERE).test(key);
}

/**
 * The options every git command of the engine runs with: `-c` takes
 * precedence over every config file, so the clone's own values of these keys
 * don't matter. Submodules are left alone, since a worktree's submodules
 * have config files of their own.
 */
export const GIT_OVERRIDES: readonly string[] = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.pager=cat",
  "core.editor=false",
  "sequence.editor=false",
  "core.askPass=",
  "protocol.ext.allow=never",
  "submodule.recurse=false",
  "fetch.recurseSubmodules=false",
  "diff.ignoreSubmodules=all",
];

/**
 * Keys that name a program and that the engine overrides, by `-c`
 * ({@link GIT_OVERRIDES}) or by the environment: `GIT_SSH_COMMAND` for
 * `core.sshcommand`, `GIT_PAGER` for `pager.<command>`.
 */
export const OVERRIDDEN_GIT_KEYS: readonly string[] = [
  "core.hookspath",
  "core.fsmonitor",
  "core.pager",
  "core.editor",
  "sequence.editor",
  "core.askpass",
  "core.sshcommand",
];
