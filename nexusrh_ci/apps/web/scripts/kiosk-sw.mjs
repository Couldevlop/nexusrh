/**
 * Service worker de la borne QR : liste des fichiers à garder hors ligne, lue
 * dans le manifeste Vite (donc exacte à chaque build), et version du cache.
 */
import { createHash } from 'node:crypto'

/** Fichiers nécessaires à l'écran de la borne : entrée de l'application + page, dépendances comprises. */
export function kioskAssets(manifest) {
  const entries = Object.values(manifest)
  const entry = entries.find((e) => e.isEntry && /\.js$/.test(e.file))
  const page = entries.find((e) => /^assets\/KioskPage-[\w-]+\.js$/.test(e.file))
  if (!entry || !page) throw new Error('Entrée ou page KioskPage introuvable dans le manifeste Vite')
  const seen = new Set()
  const files = new Set()
  const visit = (e) => {
    if (seen.has(e)) return
    seen.add(e)
    for (const f of [e.file, ...(e.css ?? []), ...(e.assets ?? [])]) files.add(`/${f}`)
    for (const key of e.imports ?? []) if (manifest[key]) visit(manifest[key])
  }
  visit(entry)
  visit(page)
  return [...files].sort()
}

/** Remplit le gabarit. La version change dès que les fichiers, la page ou le script changent. */
export function buildKioskWorker(template, assets, indexHtml) {
  const list = JSON.stringify(assets)
  const version = createHash('sha256').update(template).update(list).update(indexHtml).digest('hex').slice(0, 16)
  const out = template.replace('__VERSION__', () => version).replace('__ASSETS__', () => list)
  if (/__[A-Z]+__/.test(out) || !out.includes(version)) throw new Error('Gabarit du service worker de la borne invalide')
  return out
}
