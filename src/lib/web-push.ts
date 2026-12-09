import { useEffect } from "react";
import { WEB_PUSH_ID, WEB_PUSH_ROUTE } from "../../shared/web-push";
import { finishedNotificationsEnabled, notificationSoundsEnabled, reportNotificationsEnabled } from "./notification-preferences";

export const WEB_PUSH_CHANGED = "omb-web-push-changed";
const SCRIPT = "/web-push-sw.js";

export function supportsWebPush(): boolean {
  return typeof window !== "undefined" && window.isSecureContext && !window.ogb
    && typeof PushManager !== "undefined" && typeof Notification !== "undefined" && "serviceWorker" in navigator
    && (window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true);
}

export function webPushRequest<T>(path = WEB_PUSH_ROUTE, method = "GET", body?: unknown): Promise<T> {
  return fetch(path, {
    method,
    credentials: "same-origin",
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive: true }),
  }).then((response) => {
    if (!response.ok) throw new Error("Web Push request failed");
    return response.json() as Promise<T>;
  });
}

export async function prepareWebPush(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration("/");
  const worker = existing?.active ?? existing?.waiting ?? existing?.installing;
  if (worker && new URL(worker.scriptURL).pathname !== SCRIPT) throw new Error("A different service worker is already installed");
  await navigator.serviceWorker.register(SCRIPT, { scope: "/" });
  return navigator.serviceWorker.ready;
}

export function decodeWebPushKey(key: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
}

export const webPushPreferences = () => ({
  finished: finishedNotificationsEnabled(), reports: reportNotificationsEnabled(), silent: !notificationSoundsEnabled(),
});

export function useWebPushForeground(connected: boolean) {
  useEffect(() => {
    if (!connected || !supportsWebPush()) return;
    let disposed = false;
    let subscribed = false;
    const update = () => {
      if (subscribed) void webPushRequest(`${WEB_PUSH_ROUTE}/presence`, "PUT", {
        active: document.visibilityState === "visible", ...webPushPreferences(),
      }).catch(() => {});
    };
    const check = () => {
      void navigator.serviceWorker.getRegistration("/").then(async (worker) => {
        const subscription = await worker?.pushManager.getSubscription();
        if (disposed) return;
        subscribed = Boolean(subscription);
        update();
      }).catch(() => {});
    };
    check();
    const timer = window.setInterval(update, 20_000);
    document.addEventListener("visibilitychange", update);
    window.addEventListener(WEB_PUSH_CHANGED, check);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener(WEB_PUSH_CHANGED, check);
    };
  }, [connected]);
}

export function webPushThread(hash: string) {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const botId = params.get("push-bot");
  const threadId = params.get("push-thread");
  return botId && threadId && WEB_PUSH_ID.test(botId) && WEB_PUSH_ID.test(threadId) ? { botId, threadId } : null;
}
