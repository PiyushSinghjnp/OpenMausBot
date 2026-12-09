import { z } from "zod";
import { WEB_PUSH_ROUTE } from "../../shared/web-push.ts";
import type { SessionRegistry } from "../sessions.ts";
import { WebPush, webPushPreferences, webPushRegistration } from "../web-push.ts";
import { PASS, type RouteHandler } from "./table.ts";

export function createWebPushRoutes(push: WebPush, live: (session: string) => boolean): RouteHandler {
  return async ({ path, method, auth, req, res, json, readBody }) => {
    if (path !== WEB_PUSH_ROUTE && path !== `${WEB_PUSH_ROUTE}/presence`) return PASS;
    res.setHeader("Cache-Control", "no-store");
    if (auth.kind !== "session" || auth.via !== "cookie" || !auth.scopes.includes("client")) {
      return json(res, 403, { error: "Pair this browser to enable Web Push" });
    }
    const id = auth.session.id;
    if (!live(id)) return json(res, 401, { error: "Session expired" });
    if (path === WEB_PUSH_ROUTE && method === "GET") return json(res, 200, push.status(id));
    if (path === WEB_PUSH_ROUTE && method === "DELETE") {
      push.forget(id);
      return json(res, 200, { ok: true });
    }
    if (method !== "PUT") return json(res, 405, { error: "Method not allowed" });
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return json(res, 415, { error: "JSON required" });
    const body = await readBody(req, 4096);
    if (!live(id)) return json(res, 401, { error: "Session expired" });
    if (path !== WEB_PUSH_ROUTE) {
      const parsed = webPushPreferences.extend({ active: z.boolean() }).strict().safeParse(body);
      if (!parsed.success) return json(res, 400, { error: "Invalid presence" });
      push.presence(id, parsed.data);
      return json(res, 200, { ok: true });
    }
    const parsed = webPushRegistration.safeParse(body);
    if (!parsed.success) return json(res, 400, { error: "Invalid Web Push subscription" });
    if (!push.register(id, parsed.data)) return json(res, 409, { error: "Web Push subscription unavailable" });
    return json(res, 200, { ok: true });
  };
}

export function createWorkspaceWebPush(dataDir: string, sessions: Pick<SessionRegistry, "isLive" | "onSessionRevoked">) {
  const live = (id: string) => sessions.isLive(id);
  const push = new WebPush(dataDir, live);
  sessions.onSessionRevoked((id) => {
    try { push.forget(id); } catch { console.error("Web Push subscription could not be removed"); }
  });
  return {
    routes: createWebPushRoutes(push, live),
    notify(notification: unknown, reaches: (session: string) => boolean) {
      void push.offer(notification, reaches).catch(() => console.error("Web Push delivery failed"));
    },
  };
}
