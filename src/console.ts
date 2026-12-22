export const CONSOLE_CSP_HEADER =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'";

/**
 * Render the self-contained, zero-dependency read-only operator console HTML.
 * Talks exclusively to the public HTTP API routes (`/transfers`, `/cursors`, `/health`)
 * using a session-only bearer token entered in the login form.
 */
export function renderOperatorConsoleHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Parabola Operator Console</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 2rem; color: #111; background: #fafafa; }
    header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 1.5rem; }
    section { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 1rem 1.25rem; margin-bottom: 1.25rem; }
    input, button { font: inherit; padding: 0.4rem 0.65rem; border-radius: 6px; border: 1px solid #d1d5db; }
    button { background: #111827; color: #fff; cursor: pointer; border-color: #111827; }
    table { width: 100%; border-collapse: collapse; margin-top: 0.75rem; font-size: 0.9rem; }
    th, td { text-align: left; padding: 0.5rem; border-bottom: 1px solid #e5e7eb; }
    .muted { color: #6b7280; font-size: 0.85rem; }
  </style>
</head>
<body>
  <header>
    <h1>Parabola Operator Console</h1>
    <form id="auth-form" aria-label="API Authentication">
      <label for="token-input">Bearer Token</label>
      <input id="token-input" type="password" autocomplete="off" placeholder="Optional API token" />
      <button type="submit">Connect</button>
    </form>
  </header>
  <main>
    <section aria-labelledby="transfers-heading">
      <h2 id="transfers-heading">Transfers</h2>
      <label for="search-input">Filter</label>
      <input id="search-input" type="search" placeholder="Filter by key, phase, or recipient" />
      <div id="transfers-status" class="muted" role="status">Ready.</div>
      <table>
        <thead><tr><th>Key</th><th>Route</th><th>Amount</th><th>Phase</th><th>Burn</th><th>Mint</th></tr></thead>
        <tbody id="transfers-body"></tbody>
      </table>
    </section>
    <section aria-labelledby="cursors-heading">
      <h2 id="cursors-heading">Indexer Cursors</h2>
      <div id="cursors-body" class="muted">No cursors loaded.</div>
    </section>
  </main>
  <script>
    let apiToken = "";
    function headers() { return apiToken ? { authorization: "Bearer " + apiToken } : {}; }
    async function load() {
      const status = document.getElementById("transfers-status");
      const res = await fetch("/transfers", { headers: headers() });
      if (res.status === 401) { status.textContent = "Unauthorized — enter a valid bearer token."; return; }
      const data = await res.json();
      const q = (document.getElementById("search-input").value || "").toLowerCase();
      const rows = (data.transfers || []).filter((t) =>
        !q || JSON.stringify(t).toLowerCase().includes(q)
      );
      status.textContent = rows.length + " transfer(s)";
      const body = document.getElementById("transfers-body");
      body.replaceChildren(...rows.map((t) => {
        const tr = document.createElement("tr");
        const cells = [
          t.idempotencyKey,
          t.from + " -> " + t.to,
          t.amount,
          t.phase,
          t.burnTxHash || "-",
          t.mintTxHash || "-",
        ];
        for (const value of cells) {
          const td = document.createElement("td");
          td.textContent = String(value);
          tr.appendChild(td);
        }
        return tr;
      }));
    }
    document.getElementById("auth-form").addEventListener("submit", (e) => {
      e.preventDefault();
      apiToken = document.getElementById("token-input").value.trim();
      load();
    });
    document.getElementById("search-input").addEventListener("input", () => load());
    load();
  </script>
</body>
</html>`;
}
