/**
 * Service worker de la BORNE de pointage QR — portée `/borne` uniquement : il ne
 * voit ni le reste de l'application, ni les appels `/api/`. Son seul rôle est
 * de permettre à la borne de redémarrer sans internet (coupure de courant,
 * rechargement de la tablette pendant une panne).
 *
 * Gabarit : scripts/kiosk-sw.mjs y injecte la version et la liste des fichiers
 * au build et écrit dist/borne-sw.js. Chaque build a donc son propre cache.
 */
const CACHE_PREFIX = 'nexusrh-borne-'
const CACHE = CACHE_PREFIX + '__VERSION__'
const ASSETS = __ASSETS__
const PAGE = '/borne'
/** Réseau présent mais muet : au-delà, la page en cache est servie. */
const NAVIGATION_TIMEOUT_MS = 8000

/**
 * Tout ou rien : une page en cache sans ses scripts donnerait un écran blanc.
 * Un échec annule l'installation ; la version précédente reste en service et le
 * navigateur réessaie à la visite suivante.
 */
async function precache() {
  const cache = await caches.open(CACHE)
  try {
    await Promise.all(ASSETS.map(async (url) => {
      const res = await fetch(url)
      if (!res.ok) throw new Error('Ressource indisponible : ' + url)
      await cache.put(url, res)
    }))
    const page = await fetch(PAGE, { cache: 'no-store' })
    if (!page.ok) throw new Error('Page de la borne indisponible')
    // Déploiement en cours : la page peut venir d'une autre version que ce script.
    const html = await page.clone().text()
    const used = html.match(/\/assets\/[\w.-]+/g) || []
    if (used.length === 0 || used.some((url) => !ASSETS.includes(url))) throw new Error('Versions différentes')
    await cache.put(PAGE, page)
  } catch (err) {
    await caches.delete(CACHE)
    throw err
  }
}

async function fromCache(key) {
  const cache = await caches.open(CACHE)
  return cache.match(key)
}

/** Réseau d'abord (toujours la dernière version), copie locale en cas de panne. */
async function openPage(request) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Délai dépassé')), NAVIGATION_TIMEOUT_MS)
  })
  try {
    const res = await Promise.race([fetch(request), timeout])
    if (res.status < 500) return res
    return (await fromCache(PAGE)) || res
  } catch (err) {
    const cached = await fromCache(PAGE)
    if (cached) return cached
    throw err
  } finally {
    clearTimeout(timer)
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(precache().then(() => self.skipWaiting()))
})

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys()
    await Promise.all(names.filter((n) => n.startsWith(CACHE_PREFIX) && n !== CACHE).map((n) => caches.delete(n)))
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (request.mode === 'navigate') {
    if (url.pathname === PAGE) event.respondWith(openPage(request))
    return
  }
  // Noms hachés : un fichier en cache ne change jamais de contenu.
  if (ASSETS.includes(url.pathname)) {
    event.respondWith(fromCache(url.pathname).then((hit) => hit || fetch(request)))
  }
})
