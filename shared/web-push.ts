export const WEB_PUSH_ROUTE = "/api/web-push";
export const WEB_PUSH_ID = /^[a-zA-Z0-9_-]{1,128}$/;

export interface WebPushStatus {
  publicKey: string;
  registered: boolean;
}
