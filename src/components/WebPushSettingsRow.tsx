import { useEffect, useState } from "react";
import { WEB_PUSH_ROUTE, type WebPushStatus } from "../../shared/web-push";
import { t } from "@/lib/i18n";
import { decodeWebPushKey, prepareWebPush, supportsWebPush, WEB_PUSH_CHANGED, webPushPreferences, webPushRequest } from "@/lib/web-push";
import { SettingRow } from "./SettingsPrimitives";

export function WebPushSettingsRow() {
  const supported = supportsWebPush();
  const [setup, setSetup] = useState<{ worker: ServiceWorkerRegistration; key: string } | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!supported) return;
    let disposed = false;
    void webPushRequest<WebPushStatus>().then(async (status) => {
      const worker = await prepareWebPush();
      const existing = await worker.pushManager.getSubscription();
      if (disposed) return;
      setEnabled(status.registered && Boolean(existing));
      setSetup({ worker, key: status.publicKey });
    }).catch(() => { if (!disposed) setFailed(true); });
    return () => { disposed = true; };
  }, [supported]);
  if (!supported) return null;

  const update = async () => {
    if (!setup || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      if (enabled) {
        await webPushRequest(WEB_PUSH_ROUTE, "DELETE");
        setEnabled(false);
        const existing = await setup.worker.pushManager.getSubscription();
        await existing?.unsubscribe();
      } else {
        // Safari requires subscribe() to run directly from the user's tap.
        const subscription = await setup.worker.pushManager.subscribe({
          userVisibleOnly: true, applicationServerKey: decodeWebPushKey(setup.key),
        });
        const { endpoint, keys } = subscription.toJSON();
        await webPushRequest(WEB_PUSH_ROUTE, "PUT", { endpoint, keys, ...webPushPreferences() });
        setEnabled(true);
      }
    } catch {
      setFailed(true);
    } finally {
      window.dispatchEvent(new Event(WEB_PUSH_CHANGED));
      setBusy(false);
    }
  };
  return (
    <SettingRow title={t("settings.webPush.title")} subtitle={t("settings.webPush.subtitle")}
      message={failed && <span role="status">{t("settings.webPush.failed")}</span>}>
      <button type="button" className="ui-button" disabled={!setup || busy} onClick={() => void update()}>
        {t(enabled ? "settings.webPush.disable" : "settings.webPush.enable")}
      </button>
    </SettingRow>
  );
}
