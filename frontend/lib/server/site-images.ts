// Lista imagens candidatas de um site do cliente, pra usar com create_google_image_asset
// sem precisar que o usuário já tenha a URL exata da imagem em mãos.

const IMAGE_EXT = /\.(jpe?g|png|webp)(\?|#|$)/i

function resolveUrl(src: string, baseUrl: string): string | null {
  try {
    return new URL(src, baseUrl).toString()
  } catch {
    return null
  }
}

export async function getWebsiteImages(siteUrl: string): Promise<{ url: string; alt: string | null }[]> {
  const res = await fetch(siteUrl, { headers: { "User-Agent": "Mozilla/5.0 (compatible; GTPRO/1.0)" } })
  if (!res.ok) throw new Error(`Não consegui acessar o site (${res.status}): ${siteUrl}`)
  const html = await res.text()

  const found = new Map<string, string | null>()

  // <img src="..." alt="...">
  const imgTagRegex = /<img\b[^>]*>/gi
  for (const tag of html.match(imgTagRegex) ?? []) {
    const srcMatch = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i)
    if (!srcMatch) continue
    const abs = resolveUrl(srcMatch[1], siteUrl)
    if (!abs || !IMAGE_EXT.test(abs)) continue
    const altMatch = tag.match(/\balt\s*=\s*["']([^"']*)["']/i)
    found.set(abs, altMatch?.[1] ?? null)
  }

  // <meta property="og:image" content="...">
  const ogMatches = html.matchAll(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/gi)
  for (const m of ogMatches) {
    const abs = resolveUrl(m[1], siteUrl)
    if (abs && IMAGE_EXT.test(abs) && !found.has(abs)) found.set(abs, "og:image")
  }

  return [...found.entries()].slice(0, 40).map(([url, alt]) => ({ url, alt }))
}
