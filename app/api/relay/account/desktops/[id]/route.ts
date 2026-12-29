import { NextResponse } from "next/server";
import { isLocalRequest } from "@/lib/remote-access";
import { isApiRequestAllowed } from "@/lib/request-security";
import { AccountError } from "@/lib/relay/account";
import { getRelayConnector } from "@/lib/relay/runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// DELETE /api/relay/account/desktops/[id] - take another computer off the account.
// It is cut off at the relay at once, and the account key and join token are replaced.
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  if (!isLocalRequest(req)) return NextResponse.json({ error: "Computers are removed from the account on this computer." }, { status: 403 });
  const connector = getRelayConnector();
  if (!connector) return NextResponse.json({ error: "Turn the relay on first." }, { status: 409 });
  try {
    await connector.removeDesktopFromAccount(id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: error instanceof AccountError ? 409 : 500 });
  }
}
