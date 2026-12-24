/**
 * The Accounts section of the Settings page (§3.4, §7.11): the pool in
 * `[pool] order` with each account's usage-limit mark and **Clear**
 * (`GET /v1/accounts`, never `env` values), and the settings of the
 * accounts, `[pool]` and `[tiers.*]` in the page's editor (§12.5).
 */
import type { AccountsView, SettingInfo } from "@herdr-board/core";
import {
  ACCOUNTS_PATH,
  accountRows,
  clearAccountPath,
  poolOrderWith,
  poolOrderWithout,
} from "@herdr-board/core/account-views";
import { isSettingsTable, valueAt } from "@herdr-board/core/settings-editor";
import { useEffect, useRef, useState } from "preact/hooks";
import { ApiFailure, post } from "./api.ts";
import { useResource } from "./resource.ts";
import { Field, Section, type SettingsEditor } from "./settings-editor.tsx";
import { accountFields, pathFor, tierFields } from "./settings-form.ts";
import { NamedTables } from "./settings-sections.tsx";

const TIERS = ["light", "standard", "strong"] as const;

/** A new account's first value: what it must say (§12.1). */
const FRESH = { provider: "anthropic", kind: "subscription", harness: "claude" };

export function AccountsSection({
  revision,
  now,
  editor,
  fields,
  onSessionEnded,
}: {
  revision: number;
  now: Date;
  editor: SettingsEditor;
  fields: SettingInfo[] | null;
  onSessionEnded: () => void;
}) {
  const { data, error, reload } = useResource<AccountsView>(
    ACCOUNTS_PATH,
    revision,
    onSessionEnded,
  );
  const [clearing, setClearing] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const clear = async (name: string) => {
    setClearing(name);
    setProblem(null);
    try {
      await post(clearAccountPath(name));
    } catch (thrown) {
      if (thrown instanceof ApiFailure && thrown.signedOut) onSessionEnded();
      setProblem(
        `Couldn't clear ${name}: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
      );
    }
    await reload();
    setClearing(null);
  };

  // `/settings#accounts` (the Accounts row, the inbox's item): the section is
  // there only once loaded, and what stands above it moves it, so the page
  // goes to it when both have.
  const section = useRef<HTMLElement>(null);
  const ready = data !== null && editor.data !== null && fields !== null;
  useEffect(() => {
    if (ready && location.hash === "#accounts") section.current?.scrollIntoView();
  }, [ready]);

  return (
    <section id="accounts" ref={section} aria-labelledby="accounts-heading" data-testid="accounts">
      <h2 id="accounts-heading">Accounts</h2>
      {(error || problem) && (
        <p role="alert" class="problem">
          {problem ?? error?.message}
        </p>
      )}
      {data?.problem && <p class="problem">{data.problem}</p>}
      {data === null && !error && <p class="muted">Loading…</p>}
      {data !== null && data.accounts.length === 0 && (
        <p class="muted" data-testid="no-pool">
          No account pool: runs use their profiles as they are. Add an account to start one.
        </p>
      )}
      {data !== null && data.accounts.length > 0 && (
        <ol class="accounts" data-testid="account-list">
          {accountRows(data, now).map((row) => (
            <li key={row.name} data-testid={`account-${row.name}`}>
              <strong>{row.name}</strong>
              <span class="muted">{row.about}</span>
              <span class="muted">{row.running}</span>
              {row.mark === null ? (
                <span class="account-state">available</span>
              ) : (
                <>
                  <span class="account-state out" title={row.message ?? undefined}>
                    ⏸ {row.mark}
                  </span>
                  <button
                    type="button"
                    disabled={clearing !== null}
                    aria-label={`Clear ${row.name}`}
                    onClick={() => clear(row.name)}
                  >
                    {clearing === row.name ? "Clearing…" : "Clear"}
                  </button>
                </>
              )}
            </li>
          ))}
        </ol>
      )}
      {editor.data !== null && fields !== null && <PoolSettings editor={editor} fields={fields} />}
    </section>
  );
}

/** The accounts, `[pool] order` and the tiers as settings (§12.5). */
function PoolSettings({ editor, fields }: { editor: SettingsEditor; fields: SettingInfo[] }) {
  const order = editor.value("pool.order");
  const before = valueAt(editor.data?.settings, "pool.order");
  const orderInfo = fields.find((info) => info.setting === "pool.order");
  const providers = providersOf(editor);
  // `[pool] order` lists every account once (§7.11): it follows Add and Remove.
  return (
    <>
      <Section id="account-settings" title="Account settings">
        <NamedTables
          editor={editor}
          section="accounts"
          noun="account"
          fields={accountFields(fields)}
          fresh={FRESH}
          order={Array.isArray(order) ? order.map(String) : []}
          onAdd={(name) => editor.set("pool.order", poolOrderWith(order, name, before))}
          onRemove={(name) => editor.set("pool.order", poolOrderWithout(order, name))}
        />
        {orderInfo && providers.length > 0 && (
          <div class="fields">
            <Field editor={editor} info={orderInfo} path="pool.order" label="pool.order" />
          </div>
        )}
      </Section>
      {providers.length > 0 && (
        <Section id="tiers" title="Models by tier">
          {TIERS.map((tier) => (
            <div key={tier} class="fields">
              <h3>{tier}</h3>
              {providers.flatMap((provider) =>
                tierFields(fields, tier).map((info) => {
                  const path = pathFor(info, provider);
                  return (
                    <Field
                      key={path}
                      editor={editor}
                      info={info}
                      path={path}
                      label={path.split(".").slice(2).join(" ")}
                    />
                  );
                }),
              )}
            </div>
          ))}
        </Section>
      )}
    </>
  );
}

/** The providers a tier may name: those of the accounts, as edited, and those it names already. */
function providersOf(editor: SettingsEditor): string[] {
  const settings = editor.data?.settings;
  const names = new Set<string>();
  const accounts = valueAt(settings, "accounts");
  const units = [
    ...Object.keys(isSettingsTable(accounts) ? accounts : {}).map((name) => `accounts.${name}`),
    ...Object.keys(editor.edits).filter((unit) => unit.startsWith("accounts.")),
  ];
  for (const unit of units) {
    const provider = editor.value(`${unit}.provider`);
    // A name being typed may not be an id yet; a dot in it would split the path.
    if (typeof provider === "string" && /^[a-z0-9][a-z0-9_-]*$/.test(provider)) {
      names.add(provider);
    }
  }
  for (const tier of TIERS) {
    const entries = valueAt(settings, `tiers.${tier}`);
    if (isSettingsTable(entries)) for (const provider of Object.keys(entries)) names.add(provider);
  }
  return [...names].sort();
}
