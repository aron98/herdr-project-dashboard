/**
 * The web board's shell (§3.4): the sign-in page until the browser has a
 * session (§13.2), then the board. The pages (Home, Board, Ticket, Draft,
 * Agent, Workflow, Settings) come with the later M11 issues.
 */
import { useEffect, useState } from "preact/hooks";
import { checkSession, type SessionState, signIn, signOut } from "./session.ts";

export function App() {
  const [state, setState] = useState<SessionState | "checking">("checking");
  useEffect(() => {
    checkSession().then(setState);
  }, []);
  const signedIn = state === "signed-in";
  return (
    <div class="shell">
      <header class="bar">
        <span class="brand">Herdr Board</span>
        {signedIn && (
          <button
            type="button"
            class="sign-out"
            onClick={async () => {
              await signOut().catch(() => {});
              setState(await checkSession());
            }}
          >
            Sign out
          </button>
        )}
      </header>
      <main class="page" data-testid="page">
        {state === "checking" && <p>Connecting to the engine…</p>}
        {state === "signed-out" && <SignIn onSignedIn={() => setState("signed-in")} />}
        {typeof state === "object" && (
          <p role="alert" class="problem">
            {state.error}
          </p>
        )}
        {signedIn && (
          <>
            <h1>Herdr Board</h1>
            <p>The web board is starting up.</p>
          </>
        )}
      </main>
    </div>
  );
}

/** The sign-in page: asks for the human token once (§3.4). */
function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [token, setToken] = useState("");
  const [problem, setProblem] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  return (
    <form
      class="sign-in"
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        const failed = await signIn(token.trim());
        setBusy(false);
        if (failed === undefined) onSignedIn();
        else setProblem(failed);
      }}
    >
      <h1>Sign in</h1>
      <p>
        Paste the human token. It is in <code>~/.config/herdr-board/token</code> on the machine the
        engine runs on. The browser keeps a session, not the token.
      </p>
      <label for="token">Human token</label>
      <input
        id="token"
        name="token"
        type="password"
        autocomplete="off"
        spellcheck={false}
        required
        value={token}
        onInput={(event) => setToken(event.currentTarget.value)}
      />
      {problem && (
        <p role="alert" class="problem">
          {problem}
        </p>
      )}
      <button type="submit" disabled={busy || token.trim() === ""}>
        Sign in
      </button>
    </form>
  );
}
