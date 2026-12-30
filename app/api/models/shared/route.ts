import { sharedModels, sharedModelsPeerOnly } from "@/lib/shared-models-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

// GET /api/models/shared - what this computer knows of its device group's one
// set of models (API keys, custom providers, model choices), and its own
// sign-ins as current access tokens, never a refresh token (lib/shared-models.ts).
// Only for another computer of the group.
export async function GET(req: Request) {
  const refusal = sharedModelsPeerOnly(req);
  if (refusal) return refusal;
  try {
    const answer = await sharedModels().answer();
    if (!answer) return Response.json({ error: "Not found" }, { status: 404, headers: NO_STORE });
    return Response.json(answer, { headers: NO_STORE });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500, headers: NO_STORE });
  }
}

// POST /api/models/shared - another computer of the group has news: ask now.
export async function POST(req: Request) {
  const refusal = sharedModelsPeerOnly(req);
  if (refusal) return refusal;
  sharedModels().syncSoon();
  return Response.json({ ok: true }, { headers: NO_STORE });
}
