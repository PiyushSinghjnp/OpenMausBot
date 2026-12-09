import { t } from "./i18n";

export class LiveUnsupportedError extends Error {}

export const LIVE_MIC_CONSTRAINTS: MediaStreamConstraints = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
};

export async function requestLiveMicrophone(constraints: MediaStreamConstraints = LIVE_MIC_CONSTRAINTS): Promise<MediaStream> {
  const devices = globalThis.navigator?.mediaDevices;
  if (!devices?.getUserMedia) throw new LiveUnsupportedError(t("call.live.unsupported"));
  return devices.getUserMedia(constraints);
}
