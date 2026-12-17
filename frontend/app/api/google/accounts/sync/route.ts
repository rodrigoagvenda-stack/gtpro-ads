import { NextRequest } from "next/server"
import { getTenant, unauthorized } from "@/lib/server/auth"
import { syncGoogleConnections } from "@/lib/server/google-ads"

// Redescobre contas novas sob o MCC já conectado, reaproveitando o refresh token salvo —
// sem isso, cliente novo no Google Ads só aparecia no GTPRO refazendo o OAuth do zero.
export async function POST(req: NextRequest) {
  const tenant = await getTenant(req)
  if (!tenant) return unauthorized()
  try {
    const result = await syncGoogleConnections(tenant.tenant_id)
    return Response.json(result)
  } catch (e: any) {
    return Response.json({ error: e.message }, { status: 400 })
  }
}
