import { NextResponse } from "next/server";
import { isLocalRequest } from "@/lib/remote-access";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { AccountError, parseJoinToken, readAccountState, writePendingJoin } from "@/lib/relay/account";
import { getRelayConnector, relayFilesDir, restartRelayFromConfig, suggestedComputerName } from "@/lib/relay/runtime";
import { cleanDeviceName, readRelayConfig, writeRelayConfig } from "@/lib/relay/store";
import { getOwnVapidKeys } from "@/lib/web-push";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET /api/relay/account - the computers on this account, for a paired phone to switch
// between: names and public keys only. The phone asks a computer it already trusts
// (through the encrypted session), never the relay.
export async function GET() {
  const peers = getRelayConnector()?.accountPeers() ?? { self: "", desktops: [] };
  return NextResponse.json(peers, { headers: { "Cache-Control": "no-store" } });
}

function failure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return NextResponse.json({ error: message }, { status: error instanceof AccountError ? 409 : 500 });
}

// POST /api/relay/account  body: { action: "create" | "join" | "cancel-join" | "leave" | "rename", name?, token? }
// Which computers share an account is decided on this computer, never from a phone.
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  if (!isLocalRequest(req)) return NextResponse.json({ error: "The device account can only be changed on this computer." }, { status: 403 });
  if (!hasJsonContentType(req)) return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  try {
    const body = await req.json() as { action?: unknown; name?: unknown; token?: unknown };
    const name = cleanDeviceName(typeof body.name === "string" && body.name.trim() ? body.name : suggestedComputerName());
    const dir = relayFilesDir();
    const connector = getRelayConnector();

    if (body.action === "join") {
      const token = parseJoinToken(body.token);
      if (!token) return NextResponse.json({ error: "This is not a join token. Copy it again from a computer on the account." }, { status: 400 });
      if (readAccountState(dir)) return NextResponse.json({ error: "This computer is already on an account. Leave it first." }, { status: 409 });
      // The token names the relay too, so a new computer needs nothing else.
      const previous = readRelayConfig(dir);
      writeRelayConfig(dir, {
        enabled: true,
        url: token.relayUrl,
        entryUrl: token.entryUrl,
        ...(previous?.url === token.relayUrl && previous.adminToken ? { adminToken: previous.adminToken } : {}),
      });
      writePendingJoin(dir, { account: token.account, joinSecret: token.joinSecret, name, requestedAt: new Date().toISOString() });
      await restartRelayFromConfig();
      return NextResponse.json({ ok: true });
    }
    if (body.action === "cancel-join") {
      if (connector) connector.cancelJoin();
      else writePendingJoin(dir, null);
      return NextResponse.json({ ok: true });
    }
    if (!connector) return NextResponse.json({ error: "Turn the relay on first." }, { status: 409 });
    if (body.action === "create") {
      // One set of Web Push keys for the account, so a phone's single subscription serves every computer.
      await connector.createDeviceAccount(name, await getOwnVapidKeys());
      return NextResponse.json({ ok: true });
    }
    if (body.action === "leave") {
      await connector.leaveAccount();
      return NextResponse.json({ ok: true });
    }
    if (body.action === "rename") {
      await connector.renameSelf(name);
      return NextResponse.json({ ok: true });
    }
    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (error) {
    return failure(error);
  }
}
