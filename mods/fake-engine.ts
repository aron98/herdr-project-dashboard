/**
 * Loads a mod's view into the fake app (`fake-app.ts`) with an engine of
 * canned answers, for the tests that click through its forms.
 */

import { MODS_DIR } from "./build.js";
import { FakeCx, type FakeElement, given } from "./fake-app.js";

export interface Sent {
  method: string;
  path: string;
  body: unknown;
}

/** An engine's refusal, as the mods' client throws it (`BoardApiError`). */
export function refusal(code: string, message: string, details: Record<string, unknown> = {}) {
  return Object.assign(new Error(message), { code, details });
}

/** Answers by path for `GET`; the writes a view sends are kept, and answered by `onWrite`. */
export class FakeEngine {
  sent: Sent[] = [];
  onWrite: (sent: Sent) => unknown = () => ({});
  constructor(public answers: Record<string, unknown>) {}

  async get(path: string): Promise<unknown> {
    const answer = this.answers[path];
    if (answer === undefined) throw refusal("not_found", `no answer for ${path}`);
    return answer;
  }

  async request(method: string, path: string, body?: unknown): Promise<unknown> {
    if (method === "GET") return this.get(path);
    const sent = { method, path, body };
    this.sent.push(sent);
    return this.onWrite(sent);
  }
}

interface LoadedView {
  render(cx: FakeCx): FakeElement;
  // biome-ignore lint/suspicious/noExplicitAny: `main.js` is plain JavaScript outside `tsconfig.json`.
  [field: string]: any;
}

/** A mod's view opened with `props`, everything it shows read from `engine`. */
export async function openView(
  mod: string,
  props: Record<string, unknown>,
  engine: FakeEngine,
): Promise<LoadedView> {
  const { default: Mod } = await import(`${MODS_DIR}/${mod}/main.js`);
  const view: LoadedView = new Mod();
  given.props = props;
  try {
    view.init({}, new FakeCx());
  } finally {
    given.props = {};
  }
  view.client.get = (path: string) => engine.get(path);
  view.client.request = (method: string, path: string, body?: unknown) =>
    engine.request(method, path, body);
  for (const resource of view.client.resources) await resource.reload();
  return view;
}
