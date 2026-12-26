/**
 * Phones keep a tab's old code running for days. Reload when a newer version is live.
 * Only call this when nothing would be lost (never while recording).
 */
const scriptIn = (doc: Document) =>
  doc.querySelector('script[type="module"][src*="/assets/"]')?.getAttribute('src') ?? null

export async function reloadIfOutdated(): Promise<boolean> {
  try {
    const current = scriptIn(document)
    const response = await fetch('/', { cache: 'no-store' })
    if (!current || !response.ok) return false
    const latest = scriptIn(new DOMParser().parseFromString(await response.text(), 'text/html'))
    if (!latest || latest === current) return false
    window.location.reload()
    return true
  } catch {
    return false // Offline: carry on with this version
  }
}
