import { hasJsonContentType } from "@/lib/request-security";
import { sharedModels, sharedModelsPeerOnly, signOutForGroup } from "@/lib/shared-models-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

// POST /api/models/shared/sign-out  body: { provider }
// A computer of the group that borrows this computer's sign-in was told to sign
// out: the sign-in is the group's, so it goes where it lives.
export async function POST(req: Request) {
  const refusal = sharedModelsPeerOnly(req);
  if (refusal) return refusal;
  if (!sharedModels().isOn()) return Response.json({ error: "Not found" }, { status: 404, headers: NO_STORE });
  if (!hasJsonContentType(req)) return Response.json({ error: "Content-Type must be application/json" }, { status: 415, headers: NO_STORE });
  let provider: unknown;
  try {
    provider = (await req.json() as { provider?: unknown }).provider;
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400, headers: NO_STORE });
  }
  if (typeof provider !== "string" || !provider || provider.length > 256) return Response.json({ error: "provider is required" }, { status: 400, headers: NO_STORE });
  await signOutForGroup(provider);
  return Response.json({ ok: true }, { headers: NO_STORE });
}
