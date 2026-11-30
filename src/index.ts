export { Session } from "./session.ts";
import { PAUSED_MARKER } from "./session.ts";

const json = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers });

const sessionSocketRoute = /^\/api\/sessions\/([^/]+)\/?$/;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Shared-secret gate for every /api route. With ACCESS_TOKEN set, requests need it as a bearer token or as the cookie
 * that /api/login sets (browsers cannot add headers to a WebSocket). Without it, only local development is allowed.
 */
function isAuthorized(request: Request, env: Env, url: URL): boolean {
  const want = env.ACCESS_TOKEN;
  if (!want) return LOCAL_HOSTS.has(url.hostname);
  if (request.headers.get("authorization") === `Bearer ${want}`) return true;
  return (request.headers.get("cookie") ?? "").split(/;\s*/).includes(`access=${want}`);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/login") {
      const key = url.searchParams.get("key");
      if (!env.ACCESS_TOKEN || key !== env.ACCESS_TOKEN) return json({ error: "Unauthorized" }, 401);
      return new Response(null, {
        status: 302,
        headers: {
          location: "/",
          "set-cookie": `access=${key}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=604800`,
        },
      });
    }
    if (!isAuthorized(request, env, url)) return json({ error: "Unauthorized" }, 401);

    if (url.pathname === "/api/sessions" || url.pathname === "/api/sessions/") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, { Allow: "POST" });
      }
      const sessionId = crypto.randomUUID();
      return json({ sessionId, url: `/sessions/${sessionId}` }, 201);
    }

    // Local debugging only: run a command in a session's VM without going through the model.
    const vmMatch = /^\/api\/vm\/([^/]+)\/(exec|pause)$/.exec(url.pathname);
    if (vmMatch !== null && request.method === "POST") {
      try {
        return await env.SESSIONS.getByName(vmMatch[1]).fetch(request);
      } catch (error) {
        // A successful pause ends its instance on purpose; its result is in the abort reason.
        const message = error instanceof Error ? error.message : String(error);
        const at = message.indexOf(PAUSED_MARKER);
        if (at === -1) throw error;
        try {
          return json({ ok: true, ...JSON.parse(message.slice(at + PAUSED_MARKER.length)) }, 200);
        } catch {
          return json({ ok: true, paused: true }, 200);
        }
      }
    }

    const sessionMatch = sessionSocketRoute.exec(url.pathname);
    if (sessionMatch !== null) {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
      }
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
      }
      // Demo-only surface: authenticate and rate limit before exposing model-backed rooms publicly.
      return env.SESSIONS.getByName(sessionMatch[1]).fetch(request);
    }

    return json({ error: "Not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
