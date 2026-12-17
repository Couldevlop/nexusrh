/**
 * Titres des 8 blocs animés de la page d'accueil : chacun tient sur UNE ligne
 * en bureau (hauteur ≤ 1,2 × interligne), en français, à 1280 et 1024 px.
 * Les sections plus anciennes de la page ne sont pas concernées par cette règle.
 * La page ne défile pas horizontalement. Page servie par `pnpm dev` (Vite seul
 * suffit : sans API, les offres affichent « Sur devis »).
 */
import { test, expect } from '@playwright/test'

const BLOCK_TITLES = [
  '#cycle h2', 'section.pds h2', '#problemes h2', '#avantages h2',
  '#modules h2', 'section.pc h2', 'section.lf h2', '#offres h2',
].join(', ')

test.use({ locale: 'fr-FR' })

for (const width of [1280, 1024]) {
  test(`les titres des blocs animés tiennent sur une ligne à ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/')
    await page.waitForSelector('#cycle h2')
    const rows = await page.$$eval(BLOCK_TITLES, (nodes) => nodes.map((el) => {
      const cs = getComputedStyle(el)
      const fontSize = parseFloat(cs.fontSize)
      const lh = cs.lineHeight === 'normal' ? fontSize * 1.2 : parseFloat(cs.lineHeight)
      return { text: (el.textContent ?? '').trim(), height: el.getBoundingClientRect().height, lh }
    }))
    expect(rows).toHaveLength(8)
    for (const r of rows) expect(r.height, r.text).toBeLessThanOrEqual(r.lh * 1.2)
    const { sw, iw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }))
    expect(sw, 'défilement horizontal').toBeLessThanOrEqual(iw)
  })
}
