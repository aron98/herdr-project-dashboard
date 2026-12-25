/**
 * An HTTPS proxy in front of a plain HTTP port, as `tailscale serve` is: it
 * ends TLS and passes the bytes on, `Host` and all, WebSockets included.
 * Tests add the headers a proxy would (or an attacker) to their requests.
 */
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { createServer } from "node:tls";

export interface HttpsProxy {
  port: number;
  stop(): void;
}

/** Listens on 127.0.0.1; `target` is the port of the server behind it, asked at each connection. */
export function httpsProxy(
  files: { cert: string; key: string },
  target: () => number,
  port = 0,
): Promise<HttpsProxy> {
  const open = new Set<{ destroy(): unknown }>();
  const server = createServer(
    { cert: readFileSync(files.cert), key: readFileSync(files.key) },
    (client) => {
      const behind = connect(target(), "127.0.0.1");
      for (const [socket, other] of [
        [client, behind],
        [behind, client],
      ] as const) {
        open.add(socket);
        socket.on("error", () => other.destroy());
        socket.on("close", () => {
          open.delete(socket);
          other.destroy();
        });
      }
      client.pipe(behind);
      behind.pipe(client);
    },
  );
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve({
        port: (server.address() as { port: number }).port,
        stop: () => {
          server.close();
          for (const socket of open) socket.destroy();
        },
      });
    });
  });
}
