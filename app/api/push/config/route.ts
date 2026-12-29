import { getVapidPublicKey } from "@/lib/web-push";
import { readRelayMark } from "@/lib/relay/mark";
import type { PushConfigResponse } from "@/lib/api-types";

export const dynamic = "force-dynamic";

// GET /api/push/config - VAPID public key for client-side push subscriptions.
// The private key never leaves the server. A phone on the relay gets the key its
// device account shares, so one subscription serves every computer of the account.
export async function GET(req: Request): Promise<Response> {
  const relay = readRelayMark(req);
  const publicKey = await getVapidPublicKey(Boolean(relay) && relay !== "forged");
  const body: PushConfigResponse = { publicKey };
  return Response.json(body);
}
