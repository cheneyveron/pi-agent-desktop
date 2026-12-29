import { NextResponse } from "next/server";
import { isLocalRequest } from "@/lib/remote-access";
import { isApiRequestAllowed } from "@/lib/request-security";
import { getRelayConnector, openRelayPeer } from "@/lib/relay/runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// POST /api/relay/peers/<computer id> - open another computer of this device account
// for the desktop window. Answers with a http://127.0.0.1:<port>/ address on this
// computer; what is loaded from it comes from the other computer through the
// encrypted relay. Only this computer's own window may ask: a phone, or a computer
// showing this one, switches on its own side.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  if (!isLocalRequest(req)) return NextResponse.json({ error: "Another computer can only be opened from this computer." }, { status: 403 });
  const { id } = await params;
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return NextResponse.json({ error: "Unknown computer" }, { status: 404 });
  try {
    const opened = await openRelayPeer(id);
    if (!opened) return NextResponse.json({ error: "That computer is not in this device group." }, { status: 404 });
    // `self`: this computer's id on the list, which the window passes to the other
    // computer's page so its sidebar knows where the person is sitting.
    return NextResponse.json({ ...opened, self: getRelayConnector()?.agentId ?? null }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
