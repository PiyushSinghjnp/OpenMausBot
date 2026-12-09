import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import webPush from "web-push";
import { WEB_PUSH_ROUTE } from "../shared/web-push.ts";
import { requiredScope, type RequestAuth } from "./request-auth.ts";
import type { RouteContext } from "./routes/table.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { createWebPushRoutes } from "./routes/web-push.ts";
import { WebPush } from "./web-push.ts";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(removeTempDir)); });
const alert = { kind: "done", botId: "bot_example", botName: "Example", threadId: "thread_1", body: "private answer" };
const prefs = { finished: true, reports: true, silent: false };
const device = () => ({
  endpoint: "https://web.push.apple.com/subscription",
  keys: { p256dh: webPush.generateVAPIDKeys().publicKey, auth: Buffer.alloc(16).toString("base64url") },
  ...prefs,
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "omb-web-push-"));
  dirs.push(dir);
  const sessions = new Set(["one", "two"]);
  const live = (session: string) => sessions.has(session);
  const send = vi.fn<typeof webPush.sendNotification>().mockResolvedValue({ statusCode: 201, body: "", headers: {} });
  let time = 0;
  const restart = () => new WebPush(dir, live, send, () => time);
  return { push: restart(), restart, send, live, sessions, advance: (ms: number) => { time += ms; } };
}

it("persists the subscription and VAPID identity while delivering content-free, scoped alerts", async () => {
  const { push, restart, send, sessions } = fixture();
  const initial = push.status("one");
  expect(initial.registered).toBe(false);
  const subscription = device();
  expect(push.register("one", subscription)).toBe(true);
  expect(push.register("two", subscription)).toBe(false);
  const restored = restart();
  expect(restored.status("one")).toEqual({ ...initial, registered: true });
  await restored.offer(alert, (session) => session === "two");
  expect(send).not.toHaveBeenCalled();
  await restored.offer(alert, (session) => session === "one");
  expect(send).toHaveBeenCalledOnce();
  const [target, payload] = send.mock.calls[0]!;
  expect(target.endpoint).toEqual(subscription.endpoint);
  expect(typeof payload).toBe("string");
  expect(JSON.parse(String(payload))).toMatchObject({ title: expect.any(String), botId: alert.botId, threadId: alert.threadId });
  expect(String(payload)).not.toContain(alert.body);
  sessions.delete("one");
  await restored.offer(alert, () => true);
  expect(send).toHaveBeenCalledOnce();
});

it("honors foreground presence and preferences, then removes subscriptions the provider expired", async () => {
  const { push, send, advance, restart } = fixture();
  push.register("one", device());
  push.presence("one", { active: true, ...prefs });
  await push.offer(alert, () => true);
  expect(send).not.toHaveBeenCalled();
  advance(60_001);
  push.presence("one", { active: false, ...prefs, reports: false, finished: false });
  await push.offer(alert, () => true);
  expect(send).not.toHaveBeenCalled();
  send.mockRejectedValueOnce({ statusCode: 410 });
  await push.offer({ ...alert, kind: "approval" }, () => true);
  expect(send).toHaveBeenCalledOnce();
  expect(restart().status("one").registered).toBe(false);
});

it("accepts paired browser sessions, refuses forged and off-network endpoints, and supports opt-out", async () => {
  expect(requiredScope("GET", WEB_PUSH_ROUTE)).toBe("client");
  expect(requiredScope("PUT", WEB_PUSH_ROUTE)).toBe("client");
  expect(requiredScope("PUT", `${WEB_PUSH_ROUTE}/presence`)).toBe("client");
  expect(requiredScope("POST", WEB_PUSH_ROUTE)).toBe("admin");
  const { push, live } = fixture();
  const handler = createWebPushRoutes(push, live);
  const session = { id: "one" } as Extract<RequestAuth, { kind: "session" }>["session"];
  const browser: RequestAuth = { kind: "session", via: "cookie", scopes: ["client"], session };
  const request = async (method: string, auth: RequestAuth, data?: unknown, path: string = WEB_PUSH_ROUTE) => {
    const json = vi.fn();
    await handler({
      path, method, auth, json, readBody: async () => data,
      req: { headers: { "content-type": "application/json" } }, res: { setHeader: vi.fn() },
    } as unknown as RouteContext);
    return json.mock.calls[0]!.slice(1);
  };
  expect((await request("GET", { ...browser, via: "bearer" }))[0]).toBe(403);
  expect((await request("GET", { ...browser, session: { ...session, id: "missing" } }))[0]).toBe(401);
  const subscription = device();
  for (const endpoint of ["http://127.0.0.1", "https://web.push.apple.com.invalid/1", "https://web.push.apple.com:8443/1", "https://web.push.apple.com@bad.example/1"]) {
    expect((await request("PUT", browser, { ...subscription, endpoint }))[0]).toBe(400);
  }
  expect((await request("PUT", browser, { ...subscription, session: "two" }))[0]).toBe(400);
  expect(await request("PUT", browser, subscription)).toEqual([200, { ok: true }]);
  expect(await request("PUT", browser, { ...prefs, active: true }, `${WEB_PUSH_ROUTE}/presence`)).toEqual([200, { ok: true }]);
  const status = await request("GET", browser);
  expect(status).toEqual([200, { publicKey: expect.any(String), registered: true }]);
  expect(JSON.stringify(status)).not.toContain(subscription.endpoint);
  expect(await request("DELETE", browser)).toEqual([200, { ok: true }]);
  expect(push.status("one").registered).toBe(false);
});

it("shows a background banner and opens the correct chat from a service-worker click", async () => {
  const handlers = new Map<string, (event: Record<string, unknown>) => void>();
  const showNotification = vi.fn().mockResolvedValue(undefined);
  const openWindow = vi.fn().mockResolvedValue(undefined);
  const navigate = vi.fn().mockResolvedValue(null);
  runInNewContext(readFileSync(new URL("../public/web-push-sw.js", import.meta.url), "utf8"), {
    URL, URLSearchParams,
    self: {
      location: { origin: "https://workspace.example" },
      registration: { showNotification },
      clients: { matchAll: async () => [{ url: "https://workspace.example/", navigate }], openWindow },
      addEventListener: (name: string, handler: (event: Record<string, unknown>) => void) => handlers.set(name, handler),
    },
  });
  const data = { botId: alert.botId, threadId: alert.threadId };
  let work: Promise<unknown> = Promise.resolve();
  const waitUntil = (promise: Promise<unknown>) => { work = promise; };
  handlers.get("push")!({ data: { json: () => ({ ...data, title: "Example finished", tag: "slot", silent: true }) }, waitUntil });
  await work;
  expect(showNotification).toHaveBeenCalledWith("Example finished", expect.objectContaining({ data, silent: true }));
  handlers.get("notificationclick")!({ notification: { close: vi.fn(), data }, waitUntil });
  await work;
  const expected = "https://workspace.example/#push-bot=bot_example&push-thread=thread_1";
  expect(navigate).toHaveBeenCalledWith(expected);
  expect(openWindow).toHaveBeenCalledWith(expected);
});
