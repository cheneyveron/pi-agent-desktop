import { sharedSubagents, sharedSubagentsPeerOnly } from "@/lib/shared-subagents-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

// GET /api/subagents/shared - what this computer knows of its device group's
// shared subagent profiles and group-relevant agents/settings.json values.
// Only for another computer of the group.
export async function GET(req: Request) {
  const refusal = sharedSubagentsPeerOnly(req);
  if (refusal) return refusal;
  try {
    const answer = await sharedSubagents().answer();
    if (!answer) return Response.json({ error: "Not found" }, { status: 404, headers: NO_STORE });
    return Response.json(answer, { headers: NO_STORE });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500, headers: NO_STORE });
  }
}

// POST /api/subagents/shared - another computer of the group has news: ask now.
export async function POST(req: Request) {
  const refusal = sharedSubagentsPeerOnly(req);
  if (refusal) return refusal;
  sharedSubagents().syncSoon();
  return Response.json({ ok: true }, { headers: NO_STORE });
}
