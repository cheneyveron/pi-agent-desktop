import { sharedModelsRefusal, sharedModelsStoreText } from "@/lib/shared-models-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET /api/models/shared/store - this computer's downloaded model catalogs
// (models-store.json), asked for only when its hash in `/api/models/shared` changed.
export async function GET(req: Request) {
  const refusal = sharedModelsRefusal(req);
  if (refusal) return refusal;
  return Response.json({ text: sharedModelsStoreText() }, { headers: { "Cache-Control": "no-store" } });
}
