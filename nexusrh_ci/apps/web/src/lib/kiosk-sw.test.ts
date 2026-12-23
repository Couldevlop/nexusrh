/**
 * Service worker de la borne QR : liste de fichiers issue du manifeste Vite, et
 * comportement du script généré, exécuté dans un environnement factice.
 */
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
// @ts-expect-error — module JS de build (scripts/), sans déclaration de types
import { buildKioskWorker, kioskAssets } from '../../scripts/kiosk-sw.mjs'

const template = readFileSync(join(__dirname, '..', '..', 'scripts', 'borne-sw.template.js'), 'utf8')
const build = buildKioskWorker as (t: string, assets: string[], html: string) => string
const listAssets = kioskAssets as (manifest: Record<string, object>) => string[]

const ASSETS = ['/assets/KioskPage-b.js', '/assets/index-a.css', '/assets/index-a.js']
const HTML = '<link href="/assets/index-a.css"><script src="/assets/index-a.js"></script>'
const ORIGIN = 'https://app.nexusrh.test'

type Net = (input: unknown) => Promise<Response>
interface FakeEvent {
  request?: { url: string; method: string; mode: string }
  waitUntil?: (p: Promise<unknown>) => void
  respondWith?: (p: Promise<Response>) => void
}

/** Exécute le script généré avec des caches en mémoire. */
function boot(net: Net, stores = new Map<string, Map<string, Response>>()) {
  const handlers: Record<string, (e: FakeEvent) => void> = {}
  const caches = {
    open: (name: string) => {
      const m = stores.get(name) ?? new Map<string, Response>()
      stores.set(name, m)
      return Promise.resolve({
        put: (k: string, v: Response) => { m.set(k, v); return Promise.resolve() },
        match: (k: string) => Promise.resolve(m.get(k)?.clone()),
      })
    },
    keys: () => Promise.resolve([...stores.keys()]),
    delete: (n: string) => Promise.resolve(stores.delete(n)),
  }
  const self = {
    location: { origin: ORIGIN },
    skipWaiting: () => Promise.resolve(),
    clients: { claim: vi.fn(() => Promise.resolve()) },
    addEventListener: (type: string, h: (e: FakeEvent) => void) => { handlers[type] = h },
  }
  const run = new Function('self', 'caches', 'fetch', build(template, ASSETS, HTML)) as (...args: unknown[]) => void
  run(self, caches, net)
  const lifecycle = async (type: string) => {
    let done: Promise<unknown> = Promise.resolve()
    handlers[type]!({ waitUntil: (p) => { done = p } })
    await done
  }
  /** Réponse du service worker, ou `null` s'il laisse passer la requête. */
  const request = (path: string, mode = 'cors', method = 'GET'): Promise<Response> | null => {
    const answers: Array<Promise<Response>> = []
    handlers.fetch!({
      request: { url: path.startsWith('http') ? path : ORIGIN + path, mode, method },
      respondWith: (p) => { answers.push(p) },
    })
    return answers[0] ?? null
  }
  return { lifecycle, request, stores }
}

const online = (html = HTML): Net => (input) => Promise.resolve(new Response(input === '/borne' ? html : `contenu ${input as string}`))
const down: Net = () => Promise.reject(new TypeError('Failed to fetch'))

describe('liste des fichiers hors ligne', () => {
  const manifest = {
    'index.html': { file: 'assets/index-a.js', isEntry: true, css: ['assets/index-a.css'], imports: ['_vendor.js'], dynamicImports: ['k', 'p'] },
    '_vendor.js': { file: 'assets/vendor-v.js' },
    k: { file: 'assets/KioskPage-b.js', imports: ['index.html', '_icon.js'] },
    '_icon.js': { file: 'assets/icon-i.js' },
    p: { file: 'assets/PayrollPage-p.js' },
  }
  it('entrée, page et dépendances ; jamais les autres pages', () => {
    expect(listAssets(manifest)).toEqual([
      '/assets/KioskPage-b.js', '/assets/icon-i.js', '/assets/index-a.css', '/assets/index-a.js', '/assets/vendor-v.js',
    ])
  })
  it('page de la borne absente du build : échec explicite', () => {
    expect(() => listAssets({ 'index.html': manifest['index.html'] })).toThrow(/KioskPage/)
  })
  it('la version change avec les fichiers ou la page', () => {
    const base = build(template, ASSETS, HTML)
    expect(build(template, ASSETS, HTML)).toBe(base)
    expect(build(template, [...ASSETS, '/assets/x.js'], HTML)).not.toBe(base)
    expect(build(template, ASSETS, `${HTML} `)).not.toBe(base)
  })
})

describe('service worker de la borne', () => {
  it('après installation, la page et ses fichiers répondent sans réseau', async () => {
    let net = online()
    const sw = boot((i) => net(i))
    await sw.lifecycle('install')
    net = down
    expect(await (await sw.request('/borne', 'navigate'))!.text()).toBe(HTML)
    expect(await (await sw.request('/assets/index-a.js'))!.text()).toBe('contenu /assets/index-a.js')
  })

  it('en ligne, la page vient toujours du réseau ; serveur en panne (502) → copie locale', async () => {
    let net = online()
    const sw = boot((i) => net(i))
    await sw.lifecycle('install')
    net = () => Promise.resolve(new Response('nouvelle version'))
    expect(await (await sw.request('/borne', 'navigate'))!.text()).toBe('nouvelle version')
    net = () => Promise.resolve(new Response('Bad Gateway', { status: 502 }))
    expect(await (await sw.request('/borne', 'navigate'))!.text()).toBe(HTML)
  })

  it('n’intercepte ni l’API, ni les écritures, ni les autres pages, ni un autre site', () => {
    const sw = boot(online())
    expect(sw.request('/api/public/attendance-kiosk/session')).toBeNull()
    expect(sw.request('/api/public/attendance-kiosk/scan', 'cors', 'POST')).toBeNull()
    expect(sw.request('/dashboard', 'navigate')).toBeNull()
    expect(sw.request('/assets/PayrollPage-p.js')).toBeNull()
    expect(sw.request('https://ailleurs.test/assets/index-a.js')).toBeNull()
  })

  it('page d’une autre version ou fichier manquant : installation annulée, aucun cache partiel', async () => {
    const mixed = boot(online('<script src="/assets/index-NOUVEAU.js"></script>'))
    await expect(mixed.lifecycle('install')).rejects.toThrow(/Versions différentes/)
    expect(mixed.stores.size).toBe(0)
    const missing = boot((i) => Promise.resolve(new Response('', { status: i === '/assets/index-a.css' ? 404 : 200 })))
    await expect(missing.lifecycle('install')).rejects.toThrow(/indisponible/)
    expect(missing.stores.size).toBe(0)
  })

  it('activation : anciennes versions de la borne supprimées, autres caches intacts', async () => {
    const stores = new Map([['nexusrh-borne-ancien', new Map<string, Response>()], ['autre', new Map<string, Response>()]])
    const sw = boot(online(), stores)
    await sw.lifecycle('install')
    await sw.lifecycle('activate')
    const names = [...stores.keys()]
    expect(names).toHaveLength(2)
    expect(names).toContain('autre')
    expect(names).not.toContain('nexusrh-borne-ancien')
  })
})
