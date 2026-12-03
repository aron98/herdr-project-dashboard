/**
 * The web board's shell (§3.4). The pages (Home, Board, Ticket, Draft, Agent,
 * Workflow, Settings) and sign-in come with the later M11 issues.
 */
export function App() {
  return (
    <div class="shell">
      <header class="bar">
        <span class="brand">Herdr Board</span>
      </header>
      <main class="page" data-testid="page">
        <h1>Herdr Board</h1>
        <p>The web board is starting up.</p>
      </main>
    </div>
  );
}
