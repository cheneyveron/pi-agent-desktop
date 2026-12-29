import { NextResponse } from "next/server";
import { isLocalRequest } from "@/lib/remote-access";
import { isApiRequestAllowed } from "@/lib/request-security";
import { getRelayConnector, relayFilesDir } from "@/lib/relay/runtime";
import { readAccountState } from "@/lib/relay/account";
import { readDevices, writeDevices } from "@/lib/relay/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// DELETE /api/relay/devices/[id] - forget a paired phone and close its sessions.
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  if (!isLocalRequest(req)) return NextResponse.json({ error: "Phones are removed on this computer." }, { status: 403 });
  const connector = getRelayConnector();
  if (connector) {
    try {
      return await connector.revokeDevice(id) ? NextResponse.json({ ok: true }) : NextResponse.json({ error: "No such phone." }, { status: 404 });
    } catch (error) {
      // On an account the phone comes off the shared list, which needs the relay.
      return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409 });
    }
  }
  // On an account the list is shared: taking a phone off it needs the relay connection.
  if (readAccountState(relayFilesDir())) {
    return NextResponse.json({ error: "Turn the relay on to remove a phone from the account." }, { status: 409 });
  }
  // The relay is off: still forget the key, so the phone stays out when it comes back on.
  const devices = readDevices(relayFilesDir());
  const remaining = devices.filter((device) => device.id !== id);
  if (remaining.length === devices.length) return NextResponse.json({ error: "No such phone." }, { status: 404 });
  writeDevices(relayFilesDir(), remaining);
  return NextResponse.json({ ok: true });
}
