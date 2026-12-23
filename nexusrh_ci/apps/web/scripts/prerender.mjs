/**
 * Étape de build : écrit dans dist/ les pages publiques pré-générées
 * (home.html, pages de contenu, legal/*.html), robots.txt, sitemap.xml,
 * llms.txt et llms-full.txt.
 * Prérequis : `vite build` (client → dist/) puis
 * `vite build --ssr src/prerender/entry.tsx --outDir dist-ssr`.
 * nginx.conf sert home.html sur `/`, <chemin>.html sur chaque page de contenu
 * et legal/<doc>.html sur `/legal/<doc>`.
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildPageHtml, chunkStyles, buildRobotsTxt, buildSitemap } from './seo-html.mjs'
import { buildKioskWorker, kioskAssets } from './kiosk-sw.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'dist')

const { getPages, renderPage, buildLlmsTxt, buildLlmsFullTxt, SITE_URL } = await import(pathToFileURL(join(root, 'dist-ssr', 'entry.js')).href)

const template = readFileSync(join(dist, 'index.html'), 'utf8')
const assets = readdirSync(join(dist, 'assets'))

// Les composants des pages publiques sont chargés à la demande (React.lazy) :
// on précharge leur chunk pour que le bundle reprenne la main sans délai.
function chunkFile(name) {
  const re = new RegExp(`^${name}-[\\w-]+\\.js$`)
  const file = assets.find((f) => re.test(f))
  if (!file) throw new Error(`Chunk ${name} introuvable dans dist/assets`)
  return `/assets/${file}`
}

// Feuilles de style des chunks (blocs de la page d'accueil, etc.) : sans elles le HTML
// pré-rendu s'afficherait sans mise en forme jusqu'à l'exécution du JS.
const manifest = JSON.parse(readFileSync(join(dist, '.vite', 'manifest.json'), 'utf8'))

const pages = getPages()
for (const page of pages) {
  const body = renderPage(page.path)
  if (!body.includes('<h1')) throw new Error(`Pré-rendu vide pour ${page.path}`)
  const html = buildPageHtml(template, page, body, {
    siteUrl: SITE_URL,
    preload: page.chunk ? [chunkFile(page.chunk)] : [],
    styles: page.chunk ? chunkStyles(manifest, page.chunk) : [],
  })
  const out = join(dist, page.file)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, html)
  console.log(`prerender: ${page.path} → dist/${page.file}`)
}

writeFileSync(join(dist, 'robots.txt'), buildRobotsTxt(SITE_URL, pages))
writeFileSync(join(dist, 'sitemap.xml'), buildSitemap(SITE_URL, pages, new Date().toISOString().slice(0, 10)))
console.log(`prerender: robots.txt + sitemap.xml (${pages.length} URL)`)

// Robots IA (llmstxt.org) : même contenu que les pages, assemblé par entry.tsx.
writeFileSync(join(dist, 'llms.txt'), buildLlmsTxt())
writeFileSync(join(dist, 'llms-full.txt'), buildLlmsFullTxt())
console.log('prerender: llms.txt + llms-full.txt')

// Borne QR : service worker (portée /borne) qui lui permet de redémarrer hors ligne.
const kioskFiles = kioskAssets(manifest)
writeFileSync(join(dist, 'borne-sw.js'), buildKioskWorker(
  readFileSync(join(root, 'scripts', 'borne-sw.template.js'), 'utf8'), kioskFiles, template,
))
console.log(`prerender: borne-sw.js (${kioskFiles.length} fichiers hors ligne)`)

// Le manifeste Vite n'a servi qu'à lier les feuilles de style et la borne : il ne doit pas être publié
// (nginx le servirait à /.vite/manifest.json et exposerait les chemins des sources).
try {
  rmSync(join(dist, '.vite'), { recursive: true, force: true })
  console.log('prerender: dist/.vite supprimé (manifeste non publié)')
} catch (err) {
  console.error('prerender: échec de suppression de dist/.vite', err)
  process.exitCode = 1
}
