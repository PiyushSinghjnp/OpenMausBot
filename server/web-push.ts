import { createHash, ECDH } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import webPush from "web-push";
import { z } from "zod";
import { WEB_PUSH_ROUTE, type WebPushStatus } from "../shared/web-push.ts";
import { writeFileAtomic } from "./atomic.ts";
import { phonePushNotification } from "./phone-push.ts";
import { PASS, type RouteHandler } from "./routes/table.ts";

const MAX_DEVICES = 50;
const MAX_PER_HOUR = 60;
const HOUR = 60 * 60_000;
const FOREGROUND_MS = 60_000;
const CONTACT = "https://github.com/PiyushSinghjnp/OpenMausBot";
const preferences = z.object({ finished: z.boolean(), reports: z.boolean(), silent: z.boolean() });
const webPushNotification = z.object({
  kind: z.string(), botId: z.string(), botName: z.string(), threadId: z.string(), routine: z.literal(true).optional(),
});

function pushEndpoint(input: string): boolean {
  try {
    const url = new URL(input);
    return url.protocol === "https:" && !url.username && !url.password && !url.port && !url.hash
      && (url.hostname === "web.push.apple.com"
        || (url.hostname === "fcm.googleapis.com" && url.pathname.startsWith("/fcm/send/"))
        || url.hostname === "updates.push.services.mozilla.com");
  } catch {
    return false;
  }
}

const publicKey = z.string().regex(/^[\w-]{87}$/).refine((key) => {
  try {
    return ECDH.convertKey(key, "prime256v1", "base64url", "base64url", "uncompressed") === key;
  } catch {
    return false;
  }
});
const registration = preferences.extend({
  endpoint: z.string().max(2048).refine(pushEndpoint),
  keys: z.object({ p256dh: publicKey, auth: z.string().regex(/^[\w-]{22}$/) }).strict(),
}).strict();
const saved = z.object({
  keys: z.object({ publicKey, privateKey: z.string().regex(/^[\w-]{43}$/) }),
  devices: z.array(z.object({ session: z.string().min(1).max(128), subscription: registration })).max(MAX_DEVICES),
});
type Registration = z.output<typeof registration>;
type Device = z.output<typeof saved>["devices"][number];

export class WebPush {
  private readonly file: string;
  private readonly live: (session: string) => boolean;
  private readonly send: typeof webPush.sendNotification;
  private readonly now: () => number;
  private state: z.output<typeof saved> | undefined;
  private readonly foreground = new Map<string, number>();
  private readonly deliveries = new Map<string, { started: number; count: number; pausedUntil: number }>();

  constructor(
    dataDir: string,
    live: (session: string) => boolean,
    send = webPush.sendNotification,
    now = Date.now,
  ) {
    this.file = join(dataDir, "web-push.json");
    this.live = live;
    this.send = send;
    this.now = now;
    try {
      this.state = saved.parse(JSON.parse(readFileSync(this.file, "utf8")));
      this.state.devices = this.state.devices.filter(({ session }) => live(session));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Web Push settings could not be read");
    }
  }

  private save(devices: Device[]): void {
    const next = { keys: this.state?.keys ?? webPush.generateVAPIDKeys(), devices };
    writeFileAtomic(this.file, JSON.stringify(next), { mode: 0o600 });
    this.state = next;
  }

  status(session: string): WebPushStatus {
    if (!this.state) this.save([]);
    return { publicKey: this.state!.keys.publicKey, registered: this.state!.devices.some((item) => item.session === session) };
  }

  register(session: string, subscription: Registration): boolean {
    if (!this.live(session)) return false;
    const devices = (this.state?.devices ?? []).filter((item) => this.live(item.session));
    const current = devices.find((item) => item.session === session);
    if (current && JSON.stringify(current.subscription) === JSON.stringify(subscription)) return true;
    if (devices.some((item) => item.session !== session && item.subscription.endpoint === subscription.endpoint)) return false;
    if (!current && devices.length >= MAX_DEVICES) return false;
    this.save([...devices.filter((item) => item.session !== session), { session, subscription }]);
    return true;
  }

  presence(session: string, { active, ...settings }: z.output<typeof preferences> & { active: boolean }): void {
    const device = this.state?.devices.find((item) => item.session === session);
    if (!device) return;
    if (active) this.foreground.set(session, this.now());
    else this.foreground.delete(session);
    if (Object.entries(settings).some(([key, value]) => device.subscription[key as keyof typeof settings] !== value)) {
      this.register(session, { ...device.subscription, ...settings });
    }
  }

  forget(session: string): void {
    this.foreground.delete(session);
    this.deliveries.delete(session);
    if (this.state?.devices.some((device) => device.session === session)) {
      this.save(this.state.devices.filter((device) => device.session !== session));
    }
  }

  async offer(notification: unknown, reaches: (session: string) => boolean): Promise<void> {
    const state = this.state;
    if (!state?.devices.length) return;
    const details = webPushNotification.safeParse(notification);
    if (!details.success) return;
    const alert = phonePushNotification(details.data);
    if (!alert) return;
    const now = this.now();
    const topic = createHash("sha256").update(JSON.stringify([alert.kind, alert.threadId])).digest("base64url").slice(0, 32);
    await Promise.all(state.devices.map(async ({ session, subscription }) => {
      if (!this.live(session) || !reaches(session) || now - (this.foreground.get(session) ?? -Infinity) < FOREGROUND_MS) return;
      if (alert.kind === "done" && !(details.data.routine ? subscription.reports : subscription.finished)) return;
      let limit = this.deliveries.get(session);
      if (!limit || now - limit.started >= HOUR) {
        limit = { started: now, count: 0, pausedUntil: 0 };
        this.deliveries.set(session, limit);
      }
      if (limit.count >= MAX_PER_HOUR || limit.pausedUntil > now) return;
      limit.count++;
      const { endpoint, keys, silent } = subscription;
      try {
        await this.send({ endpoint, keys }, JSON.stringify({
          title: alert.title, botId: alert.botId, threadId: alert.threadId, tag: topic, silent,
        }), { TTL: 600, topic, timeout: 10_000, vapidDetails: { ...state.keys, subject: CONTACT } });
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) {
          if (this.state?.devices.some((item) => item.session === session && item.subscription.endpoint === endpoint)) this.forget(session);
        } else if (status === 429 || status === undefined || status >= 500) {
          limit.pausedUntil = this.now() + FOREGROUND_MS;
        }
      }
    }));
  }
}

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
      const parsed = preferences.extend({ active: z.boolean() }).strict().safeParse(body);
      if (!parsed.success) return json(res, 400, { error: "Invalid presence" });
      push.presence(id, parsed.data);
      return json(res, 200, { ok: true });
    }
    const parsed = registration.safeParse(body);
    if (!parsed.success) return json(res, 400, { error: "Invalid Web Push subscription" });
    if (!push.register(id, parsed.data)) return json(res, 409, { error: "Web Push subscription unavailable" });
    return json(res, 200, { ok: true });
  };
}
