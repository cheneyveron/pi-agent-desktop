import { NextResponse } from "next/server";
import { isLocalRequest } from "@/lib/remote-access";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { AccountError } from "@/lib/relay/account";
import { getRelayConnector } from "@/lib/relay/runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// POST /api/relay/account/requests/[id]  body: { action: "approve" | "deny" }
// Allow or turn away a computer that asked to join this account with the join token.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  if (!isLocalRequest(req)) return NextResponse.json({ error: "Computers are allowed onto the account on this computer." }, { status: 403 });
  if (!hasJsonContentType(req)) return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  const connector = getRelayConnector();
  if (!connector) return NextResponse.json({ error: "Turn the relay on first." }, { status: 409 });
  try {
    const body = await req.json() as { action?: unknown };
    if (body.action !== "approve" && body.action !== "deny") return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    const done = body.action === "approve" ? await connector.approveJoin(id) : await connector.denyJoin(id);
    return done ? NextResponse.json({ ok: true }) : NextResponse.json({ error: "No such request." }, { status: 404 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: error instanceof AccountError ? 409 : 500 });
  }
}
