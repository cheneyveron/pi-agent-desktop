import { sharedModels, sharedModelsPeerOnly, sharedModelsStoreText } from "@/lib/shared-models-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

// GET /api/models/shared/store - this computer's downloaded model catalogs
// (models-store.json), asked for only when their hash in `/api/models/shared` is news.
export async function GET(req: Request) {
  const refusal = sharedModelsPeerOnly(req);
  if (refusal) return refusal;
  if (!sharedModels().isOn()) return Response.json({ error: "Not found" }, { status: 404, headers: NO_STORE });
  return Response.json({ text: sharedModelsStoreText() }, { headers: NO_STORE });
}
