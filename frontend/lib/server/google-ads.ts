import { createServiceClient } from "./supabase"
import { decrypt, encrypt } from "./crypto"
import { getGoogleClientId, getGoogleClientSecret, getGoogleDeveloperToken } from "./platform"

const OAUTH_BASE  = "https://oauth2.googleapis.com"
// Configurável via env GOOGLE_ADS_API_VERSION no Easypanel (ex: v26, v27)
const GADS_VERSION_START = parseInt((process.env.GOOGLE_ADS_API_VERSION ?? "v21").replace("v", ""), 10)
// Cache da versão resolvida para evitar retries desnecessários no mesmo processo
let _resolvedVersion: number | null = null

// ─── OAuth helpers ────────────────────────────────────────────────────────────

// Um único fluxo OAuth pede Google Ads + GA4 juntos — evita duas conexões
// separadas para a mesma conta Google.
const GOOGLE_OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/adwords",
  "https://www.googleapis.com/auth/analytics.readonly",
  "https://www.googleapis.com/auth/tagmanager.edit.containers",
  "https://www.googleapis.com/auth/tagmanager.publish",
].join(" ")

export async function getGoogleOAuthUrl(state: string, redirectUri: string): Promise<string> {
  const clientId = await getGoogleClientId()
  if (!clientId) throw new Error("Google Client ID não configurado. Configure em Admin → Configurações.")
  const params = new URLSearchParams({
    client_id:     clientId,
    redirect_uri:  redirectUri,
    response_type: "code",
    scope:         GOOGLE_OAUTH_SCOPES,
    access_type:   "offline",
    prompt:        "consent",
    state,
  })
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`
}

export async function exchangeGoogleCode(code: string, redirectUri: string) {
  const [clientId, clientSecret] = await Promise.all([getGoogleClientId(), getGoogleClientSecret()])
  const res = await fetch(`${OAUTH_BASE}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" }),
  })
  const data = await res.json()
  if (data.error) throw new Error(data.error_description ?? data.error)
  return data as { access_token: string; refresh_token: string; expires_in: number }
}

export async function refreshGoogleToken(refreshToken: string): Promise<string> {
  const [clientId, clientSecret] = await Promise.all([getGoogleClientId(), getGoogleClientSecret()])
  const res = await fetch(`${OAUTH_BASE}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret, grant_type: "refresh_token" }),
  })
  const data = await res.json()
  if (data.error) throw new Error(data.error_description ?? data.error)
  return data.access_token
}

// ─── Error extraction ─────────────────────────────────────────────────────────

function extractGadsError(status: number, data: any, label: string): string {
  const gadsErrors = data?.error?.details?.find((d: any) =>
    d["@type"]?.includes("GoogleAdsFailure")
  )?.errors ?? []

  const codes = gadsErrors.map((e: any) => {
    const codeEntry = Object.entries(e.errorCode ?? {})[0]
    return codeEntry ? `${codeEntry[0]}:${codeEntry[1]}` : null
  }).filter(Boolean)

  // location.fieldPathElements aponta o campo exato que falhou (ex: "operations[0].create.network_settings")
  // — sem isso, um fieldError:REQUIRED só diz "algum campo obrigatório falta", e tanto o agente quanto quem
  // lê o log ficam adivinhando qual. Isso foi a causa raiz do agente tentar "corrigir" o nome da campanha
  // repetidamente num erro que era estrutural, não de nomenclatura.
  const fieldPaths = gadsErrors.map((e: any) => {
    const els = e.location?.fieldPathElements
    if (!Array.isArray(els) || !els.length) return null
    return els.map((el: any) => el.index !== undefined ? `${el.fieldName}[${el.index}]` : el.fieldName).join(".")
  }).filter(Boolean)

  const deepMsg = gadsErrors[0]?.message
  const topMsg  = data?.error?.message ?? JSON.stringify(data).slice(0, 400)
  const msg     = deepMsg ? `${deepMsg} (${topMsg})` : topMsg
  const codeStr = codes.length ? ` [${codes.join(", ")}]` : ""
  const pathStr = fieldPaths.length ? ` — campo: ${fieldPaths.join(", ")}` : ""

  console.error(`[google-ads] ${label} ${status}:`, JSON.stringify(data))
  return `${msg}${codeStr}${pathStr}`
}

// ─── Version-aware fetch helper ───────────────────────────────────────────────

async function gadsRequest(
  path: string,
  method: "GET" | "POST",
  extraHeaders: Record<string, string>,
  body?: string,
): Promise<any> {
  const start = _resolvedVersion ?? GADS_VERSION_START
  let version = start

  while (version <= 30) {
    const url = `https://googleads.googleapis.com/v${version}${path}`
    const res = await fetch(url, { method, headers: extraHeaders, body })
    let data: any
    try {
      data = await res.json()
    } catch {
      const text = await res.text().catch(() => "")
      console.error(`[google-ads] v${version} non-JSON ${res.status} (${path}):`, text.slice(0, 400))
      if (res.status === 404) { version++; continue }
      throw new Error(`Google Ads API ${res.status}: ${text.slice(0, 300)}`)
    }
    if (!res.ok) {
      const isUnsupported = (data?.error?.details ?? []).some((d: any) =>
        d.errors?.some((e: any) => e.errorCode?.requestError === "UNSUPPORTED_VERSION")
      )
      if (isUnsupported) {
        console.warn(`[google-ads] v${version} unsupported, trying v${version + 1}`)
        version++
        continue
      }
      throw new Error(extractGadsError(res.status, data, `v${version}${path}`))
    }
    if (version !== start) {
      console.log(`[google-ads] resolved version: v${version} (was v${start})`)
      _resolvedVersion = version
    }
    return data
  }
  throw new Error(`Nenhuma versão Google Ads API suportada (tentei v${start}–v30). Acesse developers.google.com/google-ads/api/docs/release-notes para ver a versão atual e configure GOOGLE_ADS_API_VERSION no Easypanel.`)
}

// ─── API request helper ───────────────────────────────────────────────────────

async function gadsPost(path: string, body: unknown, accessToken: string, managerCustomerId?: string) {
  const devToken = await getGoogleDeveloperToken()
  const headers: Record<string, string> = {
    "Content-Type":    "application/json",
    "Authorization":   `Bearer ${accessToken}`,
    "developer-token": devToken,
  }
  if (managerCustomerId) headers["login-customer-id"] = managerCustomerId
  return gadsRequest(path, "POST", headers, JSON.stringify(body))
}

// ─── Token management ─────────────────────────────────────────────────────────

async function getTokens(tenantId: string): Promise<{ accessToken: string; conn: any }> {
  const supabase = createServiceClient()
  const { data: conn } = await supabase
    .from("google_connections")
    .select("*")
    .eq("tenant_id", tenantId)
    .eq("is_active", true)
    .single()
  if (!conn) throw new Error("Conta Google Ads não conectada. Conecte em Configurações → Google Ads.")

  const refreshToken = decrypt(conn.refresh_token_encrypted)
  const accessToken  = await refreshGoogleToken(refreshToken)
  return { accessToken, conn }
}

// ─── Account discovery ────────────────────────────────────────────────────────

export async function listAccessibleCustomers(accessToken: string): Promise<{ resourceName: string; id: string }[]> {
  const devToken = await getGoogleDeveloperToken()
  const data = await gadsRequest("/customers:listAccessibleCustomers", "GET", {
    Authorization:    `Bearer ${accessToken}`,
    "developer-token": devToken,
  })
  return (data.resourceNames ?? []).map((r: string) => ({ resourceName: r, id: r.replace("customers/", "") }))
}


export async function getCustomerInfo(customerId: string, accessToken: string, loginCustomerId?: string) {
  const devToken = await getGoogleDeveloperToken()
  const base = { Authorization: `Bearer ${accessToken}`, "developer-token": devToken }

  // Try progressively: no login-customer-id → self → provided manager
  const attempts: Record<string, string>[] = [
    { ...base },
    { ...base, "login-customer-id": customerId },
    ...(loginCustomerId && loginCustomerId !== customerId
      ? [{ ...base, "login-customer-id": loginCustomerId }]
      : []),
  ]

  for (const headers of attempts) {
    try {
      const data = await gadsRequest(`/customers/${customerId}`, "GET", headers)
      if (data?.id || data?.resourceName) return data
    } catch (e: any) {
      console.warn(`[google-ads] getCustomerInfo ${customerId} (login=${headers["login-customer-id"] ?? "none"}):`, e.message)
    }
  }
  return null
}

// Preferred way to name sub-accounts under an MCC: one GAQL query against
// customer_client from the manager account returns descriptive_name for every
// child in the hierarchy at once, instead of guessing login-customer-id per account.
export async function getCustomerClientNames(
  topCustomerId: string,
  accessToken: string,
): Promise<Map<string, { name: string; currencyCode: string; isManager: boolean }>> {
  const query = `
    SELECT customer_client.id, customer_client.descriptive_name, customer_client.currency_code, customer_client.manager, customer_client.status
    FROM customer_client
    WHERE customer_client.status = 'ENABLED'
  `
  const result = new Map<string, { name: string; currencyCode: string; isManager: boolean }>()
  try {
    const data = await gadsPost(`/customers/${topCustomerId}/googleAds:search`, { query }, accessToken, topCustomerId)
    for (const r of data.results ?? []) {
      const cc = r.customerClient
      if (!cc?.id) continue
      result.set(String(cc.id), {
        name:         cc.descriptiveName || "",
        currencyCode: cc.currencyCode ?? "BRL",
        isManager:    !!cc.manager,
      })
    }
  } catch (e: any) {
    console.warn(`[google-ads] getCustomerClientNames from ${topCustomerId}:`, e.message)
  }
  return result
}

export async function createGoogleCampaign(tenantId: string, params: {
  name: string
  dailyBudget: number  // em reais
  channelType: "SEARCH" | "DISPLAY" | "PERFORMANCE_MAX"
}) {
  const { accessToken, conn } = await getTokens(tenantId)
  const customerId = conn.customer_id
  const mcc        = conn.manager_customer_id

  // 1. Criar orçamento diário
  // Nome do budget leva sufixo curto pra não colidir com DUPLICATE_NAME numa
  // retentativa (ex: agente tenta de novo com o mesmo nome de campanha depois
  // de um erro anterior — o budget da tentativa falha ficou órfão na conta).
  const budgetName = `${params.name} Budget ${Date.now().toString(36)}`
  const budgetRes = await gadsPost(
    `/customers/${customerId}/campaignBudgets:mutate`,
    { operations: [{ create: { name: budgetName, amountMicros: Math.round(params.dailyBudget * 1_000_000), deliveryMethod: "STANDARD" } }] },
    accessToken, mcc,
  )
  const budgetRn = budgetRes.results?.[0]?.resourceName
  if (!budgetRn) throw new Error("Falha ao criar orçamento da campanha")

  // 2. Criar campanha com lance automático
  const base: Record<string, any> = {
    name:                    params.name,
    status:                  "PAUSED",
    advertisingChannelType:  params.channelType,
    campaignBudget:          budgetRn,
    // Obrigatório desde a v24 da API (regulação de transparência de anúncios políticos
    // da UE) em TODA criação de campanha, mesmo fora da UE — sem isso a API rejeita com
    // fieldError:REQUIRED. É enum (EuPoliticalAdvertisingStatusEnum), não boolean — mandar
    // false/true dá "Invalid value". Clientes do GTPRO são negócios locais, nunca anúncio
    // político, então é sempre DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING.
    containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
  }

  // "Maximizar cliques" na interface do Google Ads é o campo targetSpend por baixo dos
  // panos (nome histórico da API, mantido por compatibilidade) — maximizeClicks não
  // existe como campo e a API rejeita com "Cannot find field".
  if (params.channelType === "SEARCH") {
    base.targetSpend = {}
    base.networkSettings = { targetGoogleSearch: true, targetSearchNetwork: true, targetContentNetwork: false }
  } else if (params.channelType === "PERFORMANCE_MAX") {
    base.maximizeConversionValue = {}
  } else {
    base.targetSpend = {}
  }

  const campaignRes = await gadsPost(
    `/customers/${customerId}/campaigns:mutate`,
    { operations: [{ create: base }] },
    accessToken, mcc,
  )
  return {
    resourceName: campaignRes.results?.[0]?.resourceName,
    customerId,
  }
}

// ─── Segmentação geográfica ────────────────────────────────────────────────────
// A API do Google Ads TEM endpoint de escrita pra isso (campaignCriteria:mutate com
// location.geoTargetConstant) — documentado oficialmente. Não é limitação da API,
// era só uma função que ainda não existia aqui.

// GeoTargetConstantService.SuggestGeoTargetConstants — não é uma busca comum (GAQL),
// é um RPC dedicado que recebe nomes de lugar e devolve os geo_target_constant que
// batem. Precisa rodar antes de criar o critério: o nome em texto livre não é aceito
// direto na criação, só o resource_name do geo_target_constant.
export async function searchGoogleGeoLocations(tenantId: string, query: string, countryCode = "BR") {
  const { accessToken, conn } = await getTokens(tenantId)
  const data = await gadsPost(
    `/geoTargetConstants:suggest`,
    { locationNames: { names: [query] }, locale: "pt-BR", countryCode },
    accessToken, conn.manager_customer_id,
  )
  return (data.geoTargetConstantSuggestions ?? []).map((s: any) => ({
    resourceName: s.geoTargetConstant?.resourceName,
    name:         s.geoTargetConstant?.name,
    countryCode:  s.geoTargetConstant?.countryCode,
    targetType:   s.geoTargetConstant?.targetType,
    reach:        s.reach ? Number(s.reach) : null,
  })).filter((r: any) => r.resourceName)
}

export async function addCampaignLocations(tenantId: string, params: {
  campaignResourceName: string
  locations: { resourceName: string; negative?: boolean }[]
}) {
  const { accessToken, conn } = await getTokens(tenantId)
  const operations = params.locations.map(loc => ({
    create: {
      campaign: params.campaignResourceName,
      location: { geoTargetConstant: loc.resourceName },
      negative: !!loc.negative,
    },
  }))
  const customerId = params.campaignResourceName.split("/")[1]
  const res = await gadsPost(
    `/customers/${customerId}/campaignCriteria:mutate`,
    { operations },
    accessToken, conn.manager_customer_id,
  )
  return { created: res.results?.length ?? 0, resourceNames: (res.results ?? []).map((r: any) => r.resourceName) }
}

// ─── Ad Groups ────────────────────────────────────────────────────────────────

export async function createAdGroup(tenantId: string, params: {
  campaignResourceName: string  // "customers/123/campaigns/456"
  name: string
  cpcBidMicros?: number
}) {
  const { accessToken, conn } = await getTokens(tenantId)
  const customerId = conn.customer_id

  const create: Record<string, any> = {
    name:     params.name,
    campaign: params.campaignResourceName,
    status:   "ENABLED",
    type:     "SEARCH_STANDARD",
  }
  // Campanha com bid strategy targetSpend ("Maximizar cliques") exige lance por clique
  // no grupo de anúncios — sem isso a API rejeita com fieldError:REQUIRED. R$1,00 é só
  // um teto de segurança inicial, não influencia o gasto (isso é controlado pelo
  // orçamento da campanha); o usuário pode ajustar depois.
  create.cpcBidMicros = params.cpcBidMicros ?? 1_000_000

  const res = await gadsPost(
    `/customers/${customerId}/adGroups:mutate`,
    { operations: [{ create }] },
    accessToken, conn.manager_customer_id,
  )
  return { resourceName: res.results?.[0]?.resourceName, customerId }
}

export async function getAdGroups(tenantId: string, campaignId: string, datePreset = "last_7d") {
  const { accessToken, conn } = await getTokens(tenantId)
  const dateRange = DATE_RANGES[datePreset] ?? "LAST_7_DAYS"
  const query = `
    SELECT
      ad_group.id, ad_group.resource_name, ad_group.name, ad_group.status, ad_group.cpc_bid_micros,
      metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions
    FROM ad_group
    WHERE campaign.id = ${campaignId}
      AND segments.date DURING ${dateRange}
      AND ad_group.status != 'REMOVED'
  `
  const data = await gadsPost(`/customers/${conn.customer_id}/googleAds:search`, { query }, accessToken, conn.manager_customer_id)
  return (data.results ?? []).map((r: any) => {
    const ag = r.adGroup
    const m  = r.metrics
    return {
      id:           ag.id,
      resourceName: ag.resourceName,
      name:         ag.name,
      status:       ag.status,
      cpc_bid:      ag.cpcBidMicros ? Number(ag.cpcBidMicros) / 1_000_000 : null,
      impressions:  Number(m?.impressions ?? 0),
      clicks:       Number(m?.clicks ?? 0),
      spend:        (m?.costMicros ?? 0) / 1_000_000,
      conversions:  Number(m?.conversions ?? 0),
    }
  })
}

export async function updateAdGroupStatus(tenantId: string, adGroupResourceName: string, status: "ENABLED" | "PAUSED") {
  const { accessToken, conn } = await getTokens(tenantId)
  return gadsPost(
    `/customers/${conn.customer_id}/adGroups:mutate`,
    { operations: [{ update: { resourceName: adGroupResourceName, status }, updateMask: "status" }] },
    accessToken, conn.manager_customer_id,
  )
}

// ─── Keywords ─────────────────────────────────────────────────────────────────

export type KeywordMatchType = "EXACT" | "PHRASE" | "BROAD"
const MATCH_TYPES = new Set<KeywordMatchType>(["EXACT", "PHRASE", "BROAD"])

function normalizeMatchType(mt: string | undefined, fallback: KeywordMatchType): KeywordMatchType {
  const upper = (mt ?? "").toUpperCase() as KeywordMatchType
  return MATCH_TYPES.has(upper) ? upper : fallback
}

export async function createKeywords(tenantId: string, params: {
  adGroupResourceName: string
  keywords: { text: string; matchType?: string }[]
}) {
  const { accessToken, conn } = await getTokens(tenantId)
  if (!params.keywords?.length) throw new Error("Informe ao menos uma palavra-chave.")

  const operations = params.keywords.map(kw => ({
    create: {
      adGroup: params.adGroupResourceName,
      status:  "ENABLED",
      keyword: { text: kw.text, matchType: normalizeMatchType(kw.matchType, "PHRASE") },
    },
  }))
  const res = await gadsPost(
    `/customers/${conn.customer_id}/adGroupCriteria:mutate`,
    { operations },
    accessToken, conn.manager_customer_id,
  )
  return { created: res.results?.length ?? 0, resourceNames: (res.results ?? []).map((r: any) => r.resourceName) }
}

export async function addNegativeKeywords(tenantId: string, params: {
  adGroupResourceName: string
  keywords: { text: string; matchType?: string }[]
}) {
  const { accessToken, conn } = await getTokens(tenantId)
  if (!params.keywords?.length) throw new Error("Informe ao menos uma palavra-chave negativa.")

  const operations = params.keywords.map(kw => ({
    create: {
      adGroup:  params.adGroupResourceName,
      negative: true,
      keyword:  { text: kw.text, matchType: normalizeMatchType(kw.matchType, "BROAD") },
    },
  }))
  const res = await gadsPost(
    `/customers/${conn.customer_id}/adGroupCriteria:mutate`,
    { operations },
    accessToken, conn.manager_customer_id,
  )
  return { created: res.results?.length ?? 0 }
}

export async function getKeywords(tenantId: string, adGroupId: string, datePreset = "last_7d") {
  const { accessToken, conn } = await getTokens(tenantId)
  const dateRange = DATE_RANGES[datePreset] ?? "LAST_7_DAYS"
  const query = `
    SELECT
      ad_group_criterion.criterion_id, ad_group_criterion.resource_name,
      ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type,
      ad_group_criterion.status, ad_group_criterion.quality_info.quality_score,
      metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.average_cpc
    FROM keyword_view
    WHERE ad_group.id = ${adGroupId}
      AND segments.date DURING ${dateRange}
      AND ad_group_criterion.status != 'REMOVED'
  `
  const data = await gadsPost(`/customers/${conn.customer_id}/googleAds:search`, { query }, accessToken, conn.manager_customer_id)
  return (data.results ?? []).map((r: any) => {
    const c = r.adGroupCriterion
    const m = r.metrics
    return {
      id:            c.criterionId,
      resourceName:  c.resourceName,
      text:          c.keyword?.text,
      matchType:     c.keyword?.matchType,
      status:        c.status,
      qualityScore:  c.qualityInfo?.qualityScore ?? null,
      impressions:   Number(m?.impressions ?? 0),
      clicks:        Number(m?.clicks ?? 0),
      spend:         (m?.costMicros ?? 0) / 1_000_000,
      conversions:   Number(m?.conversions ?? 0),
      avg_cpc:       (m?.averageCpc ?? 0) / 1_000_000,
    }
  })
}

// ─── Responsive Search Ads ──────────────────────────────────────────────────────

export async function createResponsiveSearchAd(tenantId: string, params: {
  adGroupResourceName: string
  headlines: string[]     // 3–15 headlines, max 30 chars each
  descriptions: string[]  // 2–4 descriptions, max 90 chars each
  finalUrl: string
  path1?: string
  path2?: string
}) {
  const { accessToken, conn } = await getTokens(tenantId)

  if (!params.headlines || params.headlines.length < 3)
    throw new Error("Responsive Search Ad exige no mínimo 3 headlines (máx. 30 caracteres cada).")
  if (!params.descriptions || params.descriptions.length < 2)
    throw new Error("Responsive Search Ad exige no mínimo 2 descriptions (máx. 90 caracteres cada).")
  const badHeadline = params.headlines.find(h => h.length > 30)
  if (badHeadline) throw new Error(`Headline "${badHeadline}" excede 30 caracteres (${badHeadline.length}).`)
  const badDesc = params.descriptions.find(d => d.length > 90)
  if (badDesc) throw new Error(`Description "${badDesc}" excede 90 caracteres (${badDesc.length}).`)
  if (!params.finalUrl) throw new Error("finalUrl é obrigatório para criar o anúncio.")

  const responsiveSearchAd: Record<string, any> = {
    headlines:    params.headlines.map(text => ({ text })),
    descriptions: params.descriptions.map(text => ({ text })),
  }
  if (params.path1) responsiveSearchAd.path1 = params.path1
  if (params.path2) responsiveSearchAd.path2 = params.path2

  const res = await gadsPost(
    `/customers/${conn.customer_id}/adGroupAds:mutate`,
    {
      operations: [{
        create: {
          adGroup: params.adGroupResourceName,
          status:  "PAUSED",
          ad:      { finalUrls: [params.finalUrl], responsiveSearchAd },
        },
      }],
    },
    accessToken, conn.manager_customer_id,
  )
  return { resourceName: res.results?.[0]?.resourceName }
}

export async function updateAdStatus(tenantId: string, adGroupAdResourceName: string, status: "ENABLED" | "PAUSED") {
  const { accessToken, conn } = await getTokens(tenantId)
  return gadsPost(
    `/customers/${conn.customer_id}/adGroupAds:mutate`,
    { operations: [{ update: { resourceName: adGroupAdResourceName, status }, updateMask: "status" }] },
    accessToken, conn.manager_customer_id,
  )
}

export async function getAdsByCampaign(tenantId: string, campaignId: string) {
  const { accessToken, conn } = await getTokens(tenantId)
  const query = `
    SELECT
      ad_group_ad.ad.resource_name, ad_group_ad.ad.final_urls, ad_group_ad.status,
      ad_group.id, ad_group.name, campaign.id, campaign.name
    FROM ad_group_ad
    WHERE campaign.id = ${campaignId} AND ad_group_ad.status != 'REMOVED'
  `
  const data = await gadsPost(`/customers/${conn.customer_id}/googleAds:search`, { query }, accessToken, conn.manager_customer_id)
  return (data.results ?? []).map((r: any) => ({
    ad_resource_name: r.adGroupAd?.ad?.resourceName,
    final_urls:       r.adGroupAd?.ad?.finalUrls ?? [],
    status:           r.adGroupAd?.status,
    ad_group_id:      r.adGroup?.id,
    ad_group_name:    r.adGroup?.name,
    campaign_id:      r.campaign?.id,
    campaign_name:    r.campaign?.name,
  }))
}

// Troca a URL final de um anúncio já existente. Vai direto em AdService (ads:mutate),
// não em AdGroupAdService (adGroupAds:mutate) — "ad" é campo imutável dentro de
// ad_group_ad, então só dá IMMUTABLE_FIELD se tentar atualizar por ali.
export async function updateAdFinalUrl(tenantId: string, adResourceName: string, finalUrl: string) {
  const { accessToken, conn } = await getTokens(tenantId)
  return gadsPost(
    `/customers/${conn.customer_id}/ads:mutate`,
    { operations: [{ update: { resourceName: adResourceName, finalUrls: [finalUrl] }, updateMask: "final_urls" }] },
    accessToken, conn.manager_customer_id,
  )
}

export async function saveGoogleConnections(
  tenantId: string,
  accessToken: string,
  refreshToken: string,
  customers: { id: string; name: string; currencyCode: string; isManager: boolean }[],
  managerCustomerId?: string,
) {
  const supabase = createServiceClient()
  // Deactivate existing
  await supabase.from("google_connections").update({ is_active: false }).eq("tenant_id", tenantId)

  const rows = customers.map((c, i) => ({
    tenant_id:               tenantId,
    customer_id:             c.id,
    customer_name:           c.name,
    currency_code:           c.currencyCode,
    access_token_encrypted:  encrypt(accessToken),
    refresh_token_encrypted: encrypt(refreshToken),
    manager_customer_id:     managerCustomerId ?? null,
    is_active:               i === 0,
    active:                  true,
  }))

  await supabase.from("google_connections").upsert(rows, { onConflict: "tenant_id,customer_id" })
  return rows
}

export async function getGoogleConnections(tenantId: string) {
  const supabase = createServiceClient()
  const { data } = await supabase
    .from("google_connections")
    .select("id,customer_id,customer_name,currency_code,is_active,manager_customer_id,created_at")
    .eq("tenant_id", tenantId)
    .eq("active", true)
    .order("is_active", { ascending: false })
  return data ?? []
}

// Reaproveita o refresh token já salvo pra redescobrir contas novas sob o mesmo MCC — sem
// isso, qualquer cliente novo adicionado no Google Ads só aparecia refazendo o OAuth do zero.
// NUNCA usa a mesma lógica de saveGoogleConnections (que reseta is_active pra sempre a
// primeira conta) — aqui só insere o que for novo, sem mexer na conta ativa atual.
export async function syncGoogleConnections(tenantId: string) {
  const supabase = createServiceClient()
  const { data: existing } = await supabase
    .from("google_connections")
    .select("customer_id, refresh_token_encrypted, manager_customer_id")
    .eq("tenant_id", tenantId)
    .eq("active", true)
    .order("created_at", { ascending: true })

  if (!existing?.length) throw new Error("Nenhuma conta Google Ads conectada ainda. Conecte via OAuth primeiro.")

  const managerCustomerId = existing[0].manager_customer_id
  if (!managerCustomerId) throw new Error("Conta sem MCC identificado — reconecte via OAuth pra identificar a raiz.")

  const refreshToken = decrypt(existing[0].refresh_token_encrypted)
  const accessToken   = await refreshGoogleToken(refreshToken)

  const nameMap = await getCustomerClientNames(managerCustomerId, accessToken)
  const known   = new Set(existing.map(e => e.customer_id))
  const newOnes = [...nameMap.entries()].filter(([id, info]) => !known.has(id) && !info.isManager)

  if (!newOnes.length) return { added: 0 }

  const rows = newOnes.map(([id, info]) => ({
    tenant_id:               tenantId,
    customer_id:             id,
    customer_name:           info.name || id,
    currency_code:           info.currencyCode,
    access_token_encrypted:  encrypt(accessToken),
    refresh_token_encrypted: encrypt(refreshToken),
    manager_customer_id:     managerCustomerId,
    is_active:               false,
    active:                  true,
  }))
  await supabase.from("google_connections").upsert(rows, { onConflict: "tenant_id,customer_id" })
  return { added: rows.length, accounts: rows.map(r => ({ customer_id: r.customer_id, customer_name: r.customer_name })) }
}

export async function switchGoogleConnection(tenantId: string, id: string) {
  const supabase = createServiceClient()
  await supabase.from("google_connections").update({ is_active: false }).eq("tenant_id", tenantId)
  await supabase.from("google_connections").update({ is_active: true }).eq("id", id).eq("tenant_id", tenantId)
}

// ─── Campaigns ────────────────────────────────────────────────────────────────

const DATE_RANGES: Record<string, string> = {
  last_7d:  "LAST_7_DAYS",
  last_14d: "LAST_14_DAYS",
  last_30d: "LAST_30_DAYS",
  last_90d: "LAST_90_DAYS",
  this_month: "THIS_MONTH",
  last_month: "LAST_MONTH",
}

export async function getGoogleCampaigns(tenantId: string, datePreset = "last_7d") {
  const { accessToken, conn } = await getTokens(tenantId)
  const dateRange = DATE_RANGES[datePreset] ?? "LAST_7_DAYS"

  const query = `
    SELECT
      campaign.id,
      campaign.name,
      campaign.status,
      campaign.advertising_channel_type,
      campaign.bidding_strategy_type,
      campaign.contains_eu_political_advertising,
      campaign.geo_target_type_setting.positive_geo_target_type,
      campaign.network_settings.target_search_network,
      campaign.network_settings.target_content_network,
      campaign_budget.amount_micros,
      campaign_budget.resource_name,
      metrics.impressions,
      metrics.clicks,
      metrics.cost_micros,
      metrics.conversions,
      metrics.conversions_value,
      metrics.ctr,
      metrics.average_cpc,
      metrics.search_impression_share
    FROM campaign
    WHERE segments.date DURING ${dateRange}
      AND campaign.status != 'REMOVED'
    ORDER BY metrics.cost_micros DESC
    LIMIT 100
  `

  const data = await gadsPost(
    `/customers/${conn.customer_id}/googleAds:search`,
    { query },
    accessToken,
    conn.manager_customer_id,
  )

  return (data.results ?? []).map((r: any) => {
    const c = r.campaign
    const b = r.campaignBudget
    const m = r.metrics
    const spend = (m?.costMicros ?? 0) / 1_000_000
    const conversions = Number(m?.conversions ?? 0)
    const convValue   = Number(m?.conversionsValue ?? 0)
    return {
      id:           c.id,
      name:         c.name,
      status:       c.status,
      channel_type: c.advertisingChannelType,
      bidding_strategy_type: c.biddingStrategyType,
      eu_political_advertising: c.containsEuPoliticalAdvertising,
      geo_target_type: c.geoTargetTypeSetting?.positiveGeoTargetType ?? null,
      search_partners: c.networkSettings?.targetSearchNetwork ?? null,
      display_network: c.networkSettings?.targetContentNetwork ?? null,
      budget:       b ? (b.amountMicros / 1_000_000) : null,
      budget_resource_name: b?.resourceName ?? null,
      impressions:  Number(m?.impressions ?? 0),
      clicks:       Number(m?.clicks ?? 0),
      spend,
      conversions,
      conv_value:   convValue,
      ctr:          Number(m?.ctr ?? 0),
      avg_cpc:      (m?.averageCpc ?? 0) / 1_000_000,
      roas:         spend > 0 ? convValue / spend : null,
      cpa:          conversions > 0 ? spend / conversions : null,
      currency:     conn.currency_code ?? "BRL",
    }
  })
}

export async function toggleGoogleCampaign(tenantId: string, campaignId: string, enable: boolean) {
  const { accessToken, conn } = await getTokens(tenantId)
  const customerId = conn.customer_id
  const mcc        = conn.manager_customer_id
  const status     = enable ? "ENABLED" : "PAUSED"

  // 1. Atualiza a campanha
  await gadsPost(
    `/customers/${customerId}/campaigns:mutate`,
    { operations: [{ update: { resourceName: `customers/${customerId}/campaigns/${campaignId}`, status }, updateMask: "status" }] },
    accessToken, mcc,
  )

  // 2. Busca ad groups da campanha
  const agData = await gadsPost(
    `/customers/${customerId}/googleAds:search`,
    { query: `SELECT ad_group.id, ad_group.resource_name FROM ad_group WHERE campaign.id = ${campaignId} AND ad_group.status != 'REMOVED'` },
    accessToken, mcc,
  )
  const adGroups: { id: string; resourceName: string }[] = (agData.results ?? []).map((r: any) => ({
    id: r.adGroup.id,
    resourceName: r.adGroup.resourceName,
  }))

  if (!adGroups.length) return { ok: true, adGroups: 0 }

  // 3. Atualiza todos os ad groups
  await gadsPost(
    `/customers/${customerId}/adGroups:mutate`,
    { operations: adGroups.map(ag => ({ update: { resourceName: ag.resourceName, status }, updateMask: "status" })) },
    accessToken, mcc,
  )

  // 4. Busca e atualiza todos os anúncios da campanha
  const adsData = await gadsPost(
    `/customers/${customerId}/googleAds:search`,
    { query: `SELECT ad_group_ad.resource_name FROM ad_group_ad WHERE campaign.id = ${campaignId} AND ad_group_ad.status != 'REMOVED'` },
    accessToken, mcc,
  )
  const adResourceNames: string[] = (adsData.results ?? []).map((r: any) => r.adGroupAd.resourceName)

  if (adResourceNames.length) {
    await gadsPost(
      `/customers/${customerId}/adGroupAds:mutate`,
      { operations: adResourceNames.map(rn => ({ update: { resourceName: rn, status }, updateMask: "status" })) },
      accessToken, mcc,
    )
  }

  return { ok: true, adGroups: adGroups.length, ads: adResourceNames.length }
}

// budgetResourceName já vem completo (ex: "customers/123/campaignBudgets/456"), igual o
// campo budget_resource_name devolvido por getGoogleCampaigns — NÃO reembrulhar com
// customers/.../campaignBudgets/ de novo, senão duplica o prefixo e vira RESOURCE_NAME_MALFORMED.
export async function updateGoogleCampaignBudget(tenantId: string, budgetResourceName: string, amountMicros: number) {
  const { accessToken, conn } = await getTokens(tenantId)
  return gadsPost(
    `/customers/${conn.customer_id}/campaignBudgets:mutate`,
    { operations: [{ update: { resourceName: budgetResourceName, amountMicros }, updateMask: "amount_micros" }] },
    accessToken,
    conn.manager_customer_id,
  )
}

// ─── Insights ─────────────────────────────────────────────────────────────────

export async function getGoogleInsights(tenantId: string, datePreset = "last_7d") {
  const { accessToken, conn } = await getTokens(tenantId)
  const dateRange = DATE_RANGES[datePreset] ?? "LAST_7_DAYS"

  const query = `
    SELECT
      metrics.impressions,
      metrics.clicks,
      metrics.cost_micros,
      metrics.conversions,
      metrics.conversions_value,
      metrics.ctr,
      metrics.average_cpc,
      segments.date
    FROM customer
    WHERE segments.date DURING ${dateRange}
    ORDER BY segments.date DESC
  `

  const data = await gadsPost(
    `/customers/${conn.customer_id}/googleAds:search`,
    { query },
    accessToken,
    conn.manager_customer_id,
  )

  const results = data.results ?? []
  const totals = results.reduce((acc: any, r: any) => {
    const m = r.metrics
    acc.impressions  += Number(m?.impressions ?? 0)
    acc.clicks       += Number(m?.clicks ?? 0)
    acc.spend        += (m?.costMicros ?? 0) / 1_000_000
    acc.conversions  += Number(m?.conversions ?? 0)
    acc.conv_value   += Number(m?.conversionsValue ?? 0)
    return acc
  }, { impressions: 0, clicks: 0, spend: 0, conversions: 0, conv_value: 0 })

  const daily = results.map((r: any) => ({
    date:        r.segments?.date,
    impressions: Number(r.metrics?.impressions ?? 0),
    clicks:      Number(r.metrics?.clicks ?? 0),
    spend:       (r.metrics?.costMicros ?? 0) / 1_000_000,
    conversions: Number(r.metrics?.conversions ?? 0),
  }))

  return {
    ...totals,
    roas:    totals.spend > 0 ? totals.conv_value / totals.spend : null,
    ctr:     totals.impressions > 0 ? totals.clicks / totals.impressions : null,
    avg_cpc: totals.clicks > 0 ? totals.spend / totals.clicks : null,
    cpa:     totals.conversions > 0 ? totals.spend / totals.conversions : null,
    daily,
    currency: conn.currency_code ?? "BRL",
  }
}

// ─── Ajuste de lance por idade ─────────────────────────────────────────────────
// Suportado pela API via AdGroupCriterionService (ageRange + bidModifier). Não
// precisa saber o ID do criterio de antemão — a API resolve pelo enum de tipo.
// Se o criterio de idade já existir no grupo (criado automaticamente), precisa
// UPDATE; se não existir ainda, precisa CREATE — por isso lista antes de decidir.

const AGE_RANGE_TYPES = [
  "AGE_RANGE_18_24", "AGE_RANGE_25_34", "AGE_RANGE_35_44",
  "AGE_RANGE_45_54", "AGE_RANGE_55_64", "AGE_RANGE_65_UP", "AGE_RANGE_UNDETERMINED",
] as const

export async function getAgeRangeCriteria(tenantId: string, adGroupId: string) {
  const { accessToken, conn } = await getTokens(tenantId)
  const query = `
    SELECT ad_group_criterion.resource_name, ad_group_criterion.age_range.type, ad_group_criterion.bid_modifier
    FROM ad_group_criterion
    WHERE ad_group.id = ${adGroupId} AND ad_group_criterion.type = 'AGE_RANGE'
  `
  const data = await gadsPost(`/customers/${conn.customer_id}/googleAds:search`, { query }, accessToken, conn.manager_customer_id)
  return (data.results ?? []).map((r: any) => ({
    resourceName: r.adGroupCriterion?.resourceName,
    age_range:    r.adGroupCriterion?.ageRange?.type,
    bid_modifier: r.adGroupCriterion?.bidModifier ?? 1.0,
  }))
}

export async function setAgeRangeBidModifier(tenantId: string, adGroupResourceName: string, ageRangeType: typeof AGE_RANGE_TYPES[number], bidModifier: number) {
  const { accessToken, conn } = await getTokens(tenantId)
  const adGroupId = adGroupResourceName.split("/").pop()!
  const existing = await getAgeRangeCriteria(tenantId, adGroupId)
  const match = existing.find((c: { age_range: string | undefined }) => c.age_range === ageRangeType)

  if (match) {
    return gadsPost(
      `/customers/${conn.customer_id}/adGroupCriteria:mutate`,
      { operations: [{ update: { resourceName: match.resourceName, bidModifier }, updateMask: "bid_modifier" }] },
      accessToken, conn.manager_customer_id,
    )
  }
  return gadsPost(
    `/customers/${conn.customer_id}/adGroupCriteria:mutate`,
    { operations: [{ create: { adGroup: adGroupResourceName, ageRange: { type: ageRangeType }, bidModifier } }] },
    accessToken, conn.manager_customer_id,
  )
}

// ─── Recursos da conta (assets) ─────────────────────────────────────────────────
// Sitelink, frase de destaque (callout) e snippet estruturado, vinculados no
// nível da conta (CustomerAsset) — aparecem em todas as campanhas elegíveis.

export async function createSitelinkAsset(tenantId: string, params: { linkText: string; finalUrl: string; description1?: string; description2?: string }) {
  const { accessToken, conn } = await getTokens(tenantId)
  const sitelinkAsset: Record<string, any> = { linkText: params.linkText }
  if (params.description1) sitelinkAsset.description1 = params.description1
  if (params.description2) sitelinkAsset.description2 = params.description2
  // final_urls é campo do recurso Asset (nível de cima), não de dentro de sitelinkAsset —
  // mandar ali dá "Invalid JSON payload received. Unknown name 'finalUrls'".
  const res = await gadsPost(
    `/customers/${conn.customer_id}/assets:mutate`,
    { operations: [{ create: { finalUrls: [params.finalUrl], sitelinkAsset } }] },
    accessToken, conn.manager_customer_id,
  )
  const assetRn = res.results?.[0]?.resourceName
  await gadsPost(
    `/customers/${conn.customer_id}/customerAssets:mutate`,
    { operations: [{ create: { asset: assetRn, fieldType: "SITELINK" } }] },
    accessToken, conn.manager_customer_id,
  )
  return { resourceName: assetRn }
}

export async function createCalloutAsset(tenantId: string, calloutText: string) {
  const { accessToken, conn } = await getTokens(tenantId)
  const res = await gadsPost(
    `/customers/${conn.customer_id}/assets:mutate`,
    { operations: [{ create: { calloutAsset: { calloutText } } }] },
    accessToken, conn.manager_customer_id,
  )
  const assetRn = res.results?.[0]?.resourceName
  await gadsPost(
    `/customers/${conn.customer_id}/customerAssets:mutate`,
    { operations: [{ create: { asset: assetRn, fieldType: "CALLOUT" } }] },
    accessToken, conn.manager_customer_id,
  )
  return { resourceName: assetRn }
}

export async function createStructuredSnippetAsset(tenantId: string, header: string, values: string[]) {
  const { accessToken, conn } = await getTokens(tenantId)
  const res = await gadsPost(
    `/customers/${conn.customer_id}/assets:mutate`,
    { operations: [{ create: { structuredSnippetAsset: { header, values } } }] },
    accessToken, conn.manager_customer_id,
  )
  const assetRn = res.results?.[0]?.resourceName
  await gadsPost(
    `/customers/${conn.customer_id}/customerAssets:mutate`,
    { operations: [{ create: { asset: assetRn, fieldType: "STRUCTURED_SNIPPET" } }] },
    accessToken, conn.manager_customer_id,
  )
  return { resourceName: assetRn }
}

export async function createCallAsset(tenantId: string, countryCode: string, phoneNumber: string) {
  const { accessToken, conn } = await getTokens(tenantId)
  const res = await gadsPost(
    `/customers/${conn.customer_id}/assets:mutate`,
    { operations: [{ create: { callAsset: { countryCode, phoneNumber } } }] },
    accessToken, conn.manager_customer_id,
  )
  const assetRn = res.results?.[0]?.resourceName
  await gadsPost(
    `/customers/${conn.customer_id}/customerAssets:mutate`,
    { operations: [{ create: { asset: assetRn, fieldType: "CALL" } }] },
    accessToken, conn.manager_customer_id,
  )
  return { resourceName: assetRn }
}

export async function createImageAsset(tenantId: string, params: { imageUrl: string; name?: string }) {
  const { accessToken, conn } = await getTokens(tenantId)
  const imgRes = await fetch(params.imageUrl)
  if (!imgRes.ok) throw new Error(`Não consegui baixar a imagem (${imgRes.status}): ${params.imageUrl}`)
  const buf = Buffer.from(await imgRes.arrayBuffer())
  const data = buf.toString("base64")

  const create: Record<string, any> = { imageAsset: { data } }
  if (params.name) create.name = params.name

  const res = await gadsPost(
    `/customers/${conn.customer_id}/assets:mutate`,
    { operations: [{ create }] },
    accessToken, conn.manager_customer_id,
  )
  const assetRn = res.results?.[0]?.resourceName
  // "IMAGE" não existe no AssetFieldTypeEnum — dá "Invalid value ... IMAGE". O valor
  // genérico pra imagem de marketing no nível da conta é MARKETING_IMAGE.
  await gadsPost(
    `/customers/${conn.customer_id}/customerAssets:mutate`,
    { operations: [{ create: { asset: assetRn, fieldType: "MARKETING_IMAGE" } }] },
    accessToken, conn.manager_customer_id,
  )
  return { resourceName: assetRn }
}

// ─── Recomendações: consultar e aplicar automaticamente (ligar/desligar) ──────

export async function getRecommendationSubscriptions(tenantId: string) {
  const { accessToken, conn } = await getTokens(tenantId)
  // O campo é "type" (não "recommendation_type") — o tipo também já vem embutido no
  // resource_name (customers/{id}/recommendationSubscriptions/{type}), mas a API rejeita
  // com UNRECOGNIZED_FIELD se pedir "recommendation_subscription.recommendation_type".
  const query = `
    SELECT recommendation_subscription.resource_name, recommendation_subscription.type, recommendation_subscription.status
    FROM recommendation_subscription
  `
  const data = await gadsPost(`/customers/${conn.customer_id}/googleAds:search`, { query }, accessToken, conn.manager_customer_id)
  return (data.results ?? []).map((r: any) => ({
    recommendation_type: r.recommendationSubscription?.type,
    status:              r.recommendationSubscription?.status,
  }))
}

// ─── Recomendações: aplicar automaticamente (ligar/desligar) ──────────────────
// RecommendationSubscriptionService — assinatura por tipo de recomendação, só
// ENABLED ou PAUSED (não dá pra deletar, só pausar).

export async function setRecommendationAutoApply(tenantId: string, recommendationType: string, enabled: boolean) {
  const { accessToken, conn } = await getTokens(tenantId)
  const resourceName = `customers/${conn.customer_id}/recommendationSubscriptions/${recommendationType}`
  return gadsPost(
    `/customers/${conn.customer_id}/recommendationSubscriptions:mutateRecommendationSubscription`,
    {
      operations: [{
        update: { resourceName, status: enabled ? "ENABLED" : "PAUSED" },
        updateMask: "status",
      }],
    },
    accessToken, conn.manager_customer_id,
  )
}

// ─── Segmentação por local: Presença vs Presença ou interesse ─────────────────

export async function setCampaignGeoTargetType(tenantId: string, campaignResourceName: string, positive: "PRESENCE" | "PRESENCE_OR_INTEREST") {
  const { accessToken, conn } = await getTokens(tenantId)
  return gadsPost(
    `/customers/${conn.customer_id}/campaigns:mutate`,
    {
      operations: [{
        update: { resourceName: campaignResourceName, geoTargetTypeSetting: { positiveGeoTargetType: positive } },
        updateMask: "geo_target_type_setting.positive_geo_target_type",
      }],
    },
    accessToken, conn.manager_customer_id,
  )
}

// ─── Parceiros de pesquisa / Rede de Display (ligar/desligar) ─────────────────

export async function setCampaignNetworkSettings(tenantId: string, campaignResourceName: string, params: { searchPartners?: boolean; contentNetwork?: boolean }) {
  const { accessToken, conn } = await getTokens(tenantId)
  const networkSettings: Record<string, any> = {}
  const maskFields: string[] = []
  if (params.searchPartners !== undefined) {
    networkSettings.targetSearchNetwork = params.searchPartners
    maskFields.push("network_settings.target_search_network")
  }
  if (params.contentNetwork !== undefined) {
    networkSettings.targetContentNetwork = params.contentNetwork
    maskFields.push("network_settings.target_content_network")
  }
  return gadsPost(
    `/customers/${conn.customer_id}/campaigns:mutate`,
    { operations: [{ update: { resourceName: campaignResourceName, networkSettings }, updateMask: maskFields.join(",") }] },
    accessToken, conn.manager_customer_id,
  )
}

// ─── Anúncios políticos na UE (declaração em campanha já existente) ───────────

export async function updateCampaignEuPoliticalAdvertising(tenantId: string, campaignResourceName: string, contains: boolean) {
  const { accessToken, conn } = await getTokens(tenantId)
  return gadsPost(
    `/customers/${conn.customer_id}/campaigns:mutate`,
    {
      operations: [{
        update: {
          resourceName: campaignResourceName,
          containsEuPoliticalAdvertising: contains ? "CONTAINS_EU_POLITICAL_ADVERTISING" : "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
        },
        updateMask: "contains_eu_political_advertising",
      }],
    },
    accessToken, conn.manager_customer_id,
  )
}

// ─── Estratégia de lance: Maximizar cliques com teto de CPC ───────────────────

export async function setCampaignMaximizeClicks(tenantId: string, campaignResourceName: string, cpcCeilingReais?: number) {
  const { accessToken, conn } = await getTokens(tenantId)
  const targetSpend: Record<string, any> = {}
  // target_spend tem subcampos definidos — mandar updateMask "target_spend" (sem apontar o
  // subcampo) dá FIELD_HAS_SUBFIELDS. Precisa apontar o campo folha explicitamente.
  const updateMask = cpcCeilingReais
    ? "target_spend.cpc_bid_ceiling_micros"
    : "target_spend.target_spend_micros"
  if (cpcCeilingReais) targetSpend.cpcBidCeilingMicros = Math.round(cpcCeilingReais * 1_000_000)
  return gadsPost(
    `/customers/${conn.customer_id}/campaigns:mutate`,
    { operations: [{ update: { resourceName: campaignResourceName, targetSpend }, updateMask }] },
    accessToken, conn.manager_customer_id,
  )
}

// ─── Alerts check ─────────────────────────────────────────────────────────────

export async function checkGoogleAlerts(tenantId: string) {
  const campaigns = await getGoogleCampaigns(tenantId, "last_7d")
  const alerts: { type: string; message: string; campaign_id: string }[] = []

  for (const c of campaigns) {
    if (c.status !== "ENABLED") continue
    if (c.roas !== null && c.roas < 1 && c.spend > 50)
      alerts.push({ type: "low_roas", message: `Campanha "${c.name}" com ROAS de ${c.roas.toFixed(2)} (abaixo de 1)`, campaign_id: c.id })
    if (c.ctr !== null && c.ctr < 0.005 && c.impressions > 1000)
      alerts.push({ type: "low_ctr", message: `Campanha "${c.name}" com CTR baixo: ${(c.ctr * 100).toFixed(2)}%`, campaign_id: c.id })
  }
  return alerts
}
