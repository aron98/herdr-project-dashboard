# S1: Mods and HTTP

**Question:** can a Herdr app mod call the engine's API, long-poll it, and
stream from it? (Spec Q4, §13.1.)

**Setup:** a Bun test server on `127.0.0.1:7399` and a throwaway mod
(`spike-fetch`) opened as a dialog, which ran each check and posted its
results back to the server.

## Results

| Check | Result |
|---|---|
| `fetch` GET, JSON | ✓ works |
| `fetch` with `Authorization: Bearer …` | ✓ header arrives at the server |
| 2 MB response | ✓ works |
| Long poll, 3 s | ✓ works |
| Long poll, 60 s | ✗ the mod's `fetch` fails after **about 30 s** |
| Streaming (SSE) | ✗ not possible: the mod `fetch` response has only `text()` and `json()` |
| `WebSocket.connect` (module `websocket`) | ✓ works: read, write, close |
| WebSocket with `Authorization` or `Sec-WebSocket-Protocol` header | ✗ refused by the app: "may not set handshake-control or credential header" |
| Unreachable host | rejects with an error, as expected |

## Consequences for the spec

- The change feed by long poll must answer within **20 s** (not 25 s) to stay
  well under the ~30 s client timeout.
- Drop SSE as an option for mods. A **WebSocket change feed** is possible
  instead and avoids polling; keep long poll as the simple default.
- WebSocket authentication can't use headers. The client sends the token in
  its **first message**; the engine closes the socket if the first message
  isn't a valid token within 5 s. Tokens in URLs are avoided because URLs end
  up in logs.
