/**
 * Titres de la page d'accueil : chaque `h2` de `main` tient sur UNE ligne
 * à 1280×900 (hauteur ≤ 1,2 × interligne). Page servie par `pnpm dev` (Vite
 * seul suffit : la vitrine n'a pas besoin de l'API).
 */
import { test, expect } from '@playwright/test'

test.use({ viewport: { width: 1280, height: 900 } })

test('chaque h2 de la page d\'accueil tient sur une seule ligne', async ({ page }) => {
  await page.goto('/')
  await page.waitForSelector('main h2')
  const rows = await page.$$eval('main h2', (nodes) => nodes.map((el) => {
    const cs = getComputedStyle(el)
    const fontSize = parseFloat(cs.fontSize)
    const lh = cs.lineHeight === 'normal' ? fontSize * 1.2 : parseFloat(cs.lineHeight)
    return { text: (el.textContent ?? '').trim(), height: el.getBoundingClientRect().height, lh }
  }))
  expect(rows.length).toBeGreaterThan(8)
  for (const r of rows) expect(r.height, r.text).toBeLessThanOrEqual(r.lh * 1.2)
})
