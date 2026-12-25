/**
 * Self-built generic web lab fixture for Arona tests.
 * Starts a tiny local HTTP server hosting a randomized fake flag (no historical data).
 */
import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";

export interface WebLabServer {
  url: string;
  port: number;
  flag: string;
  stop(): Promise<void>;
}

export async function startWebLab(opts: { flag?: string } = {}): Promise<WebLabServer> {
  const flag = opts.flag ?? `flag{weblab_${randomBytes(6).toString("hex")}}`;
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    if (path === "/" || path === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "x-lab": "generic-web-lab", "x-hint": "robots.txt" });
      res.end("<!doctype html><html><body><h1>Generic Web Lab</h1><a href='/flag.txt'>notes</a></body></html>");
      return;
    }
    if (path === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("User-agent: *\nDisallow: /flag.txt\n");
      return;
    }
    if (path === "/flag.txt") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(`${flag}\n`);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found\n");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("web lab failed to bind");
  let stopped = false;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    flag,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
        try {
          (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        } catch {
          /* ignore */
        }
      });
    },
  };
}
