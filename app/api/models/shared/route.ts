import { buildSharedModelsBundle, sharedModelsRefusal } from "@/lib/shared-models-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

// GET /api/models/shared - this computer's sign-ins (current access tokens, never
// a refresh token), API keys, custom providers and model choices, for a computer
// of its device group that takes its models from here (lib/shared-models.ts).
export async function GET(req: Request) {
  const refusal = sharedModelsRefusal(req);
  if (refusal) return refusal;
  try {
    return Response.json(await buildSharedModelsBundle(), { headers: NO_STORE });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500, headers: NO_STORE });
  }
}
