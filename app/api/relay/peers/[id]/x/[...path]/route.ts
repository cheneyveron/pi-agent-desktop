import { NextResponse } from "next/server";
import { isApiRequestAllowed } from "@/lib/request-security";
import { PEER_DROP_RESPONSE_HEADERS, PeerUnavailableError } from "@/lib/relay/peer-proxy";
import { forwardablePeerPath, forwardedRequestHeaders } from "@/lib/relay/peer-forward";
import { requestRelayPeer } from "@/lib/relay/runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY = 64 * 1024 * 1024;

// ANY /api/relay/peers/<computer id>/x/api/... - the same API call, answered by
// another computer of this device account. The page uses it to list that
// computer's sessions beside this one's (docs/remote-relay.md, "One sidebar").
// The call travels through the encrypted relay with this computer's key, and the
// other computer treats it as a request from a computer of its account: never as
// a local one, so what only its own window may do stays refused.
async function forward(req: Request, { params }: { params: Promise<{ id: string; path: string[] }> }) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  const { id, path } = await params;
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return NextResponse.json({ error: "Unknown computer" }, { status: 404 });
  const target = forwardablePeerPath(path, new URL(req.url).search);
  if (!target) return NextResponse.json({ error: "This path is not forwarded to another computer." }, { status: 404 });

  let body: Uint8Array | undefined;
  if (req.method !== "GET" && req.method !== "HEAD") {
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (declared > MAX_BODY) return NextResponse.json({ error: "Request body too large" }, { status: 413 });
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (bytes.length > MAX_BODY) return NextResponse.json({ error: "Request body too large" }, { status: 413 });
    if (bytes.length > 0) body = bytes;
  }

  try {
    const answer = await requestRelayPeer(id, { method: req.method, url: target, headers: forwardedRequestHeaders(req.headers) }, body, req.signal);
    if (!answer) return NextResponse.json({ error: "That computer is not in this device group.", reason: "removed" }, { status: 404 });
    const headers = new Headers();
    for (const [name, value] of answer.headers) {
      const lower = name.toLowerCase();
      // A redirect would send the page to an address of the other computer.
      if (PEER_DROP_RESPONSE_HEADERS.has(lower) || lower === "location") continue;
      try {
        headers.append(name, value);
      } catch { /* a header the Fetch API refuses */ }
    }
    if (!headers.has("cache-control")) headers.set("Cache-Control", "no-store");
    return new Response(answer.body, { status: answer.status >= 300 && answer.status < 400 ? 502 : answer.status, headers });
  } catch (error) {
    if (req.signal.aborted) return new Response(null, { status: 499 });
    const reason = error instanceof PeerUnavailableError ? error.reason : "failed";
    return NextResponse.json(
      { error: reason === "offline" ? "The other computer is offline." : reason === "removed" ? "The other computer is not in this device group." : "Could not reach the other computer.", reason },
      { status: 502, headers: { "Cache-Control": "no-store" } },
    );
  }
}

export { forward as GET, forward as POST, forward as PUT, forward as PATCH, forward as DELETE };
