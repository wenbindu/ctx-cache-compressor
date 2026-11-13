import app from "./index.html";
import { chatRoute, playgroundConfig } from "./chat";

const hostname = Bun.env.PLAYGROUND_HOST?.trim() || "127.0.0.1";
const port = parsePort(Bun.env.PLAYGROUND_PORT, 3000);
const rustBaseUrl = normalizeBaseUrl(
  Bun.env.RUST_BASE_URL?.trim() || "http://127.0.0.1:8080",
);

const server = Bun.serve({
  hostname,
  port,
  maxRequestBodySize: 2 * 1024 * 1024,
  routes: {
    "/": app,
    "/compressor": app,
    "/playground/health": () =>
      Response.json({ status: "ok", rust_base_url: rustBaseUrl }),
  },
  async fetch(request) {
    const url = new URL(request.url);
    // This debug process is local by default; reject cross-origin browser mutations.
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin) return Response.json({ error: "cross-origin request rejected" }, { status: 403 });
    try {
      if (url.pathname === "/playground/config" && request.method === "GET") return await playgroundConfig(rustBaseUrl);
      if (url.pathname === "/playground/chat" && request.method === "POST") return await chatRoute(request, rustBaseUrl);
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : "request failed" }, { status: 400 });
    }

    if (!isProxyPath(url.pathname)) {
      return Response.json({ error: "not found" }, { status: 404 });
    }

    const headers = new Headers(request.headers);
    headers.delete("host");

    try {
      return await fetch(`${rustBaseUrl}${url.pathname}${url.search}`, {
        method: request.method,
        headers,
        body: request.method === "GET" || request.method === "HEAD"
          ? undefined
          : request.body,
        redirect: "manual",
        signal: request.signal,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return Response.json(
        { error: `Rust service unavailable: ${message}` },
        { status: 502 },
      );
    }
  },
});

console.log(
  JSON.stringify({
    service: "ctx-cache-playground",
    address: server.url.href,
    rust_base_url: rustBaseUrl,
  }),
);

function isProxyPath(pathname: string): boolean {
  return pathname === "/health"
    || pathname === "/info"
    || pathname === "/sessions"
    || pathname.startsWith("/sessions/");
}

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

function parsePort(value: string | undefined, fallback: number): number {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : fallback;
}
