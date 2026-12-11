import { test, expect, setActiveRace, MM } from './trail-train'
import type { Page } from '@playwright/test'

/**
 * The fuel tab shows one batch at a time, and keeps the detail one click down.
 *
 * What is under test is that the page is short by default and nothing was
 * lost: every batch is reachable, every leg opens to what it carries, and
 * every card's reasoning opens in place.
 */

test.beforeEach(async ({ request }) => { await setActiveRace(request, MM.slug, 'train') })
test.afterAll(async ({ request }) => { await setActiveRace(request, MM.slug, 'train') })

const SHOTS = process.env.FUEL_SHOTS

async function openFuelTab(page: Page) {
  await page.goto('/')
  await page.getByRole('tab', { name: /^fuel$/i }).click()
  await expect(page.locator('.plan-headline')).toBeVisible()
}

const batchButton = (page: Page, name: string) =>
  page.getByRole('group', { name: 'Fuel plan sections' }).getByRole('button', { name, exact: true })

test('the plan opens on its answer and on race day, one batch at a time', async ({ page }) => {
  await openFuelTab(page)
  await expect(page.locator('.plan-headline')).toContainText(/Eat \d+ g of carbs an hour/)
  await expect(page.locator('.plan-headline')).toContainText(/Drink \d+ mL an hour/)

  await expect(batchButton(page, 'Race day')).toHaveAttribute('aria-pressed', 'true')
  for (const name of ['Caffeine', 'Before', 'Drop bags', 'If it goes wrong', 'After']) {
    await expect(batchButton(page, name)).toHaveAttribute('aria-pressed', 'false')
  }

  // race day is on screen; the other batches' content is not
  await expect(page.locator('.leg-row').first()).toBeVisible()
  await expect(page.getByText('If the stomach turns')).toHaveCount(0)
  await expect(page.getByText('Caffeine taper')).toHaveCount(0)
  await expect(page.getByText('First 60 minutes')).toHaveCount(0)
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/fuel-race.png`, fullPage: true })
})

test('a leg is one line and opens to what to carry and how to fill', async ({ page }) => {
  await openFuelTab(page)
  const rows = page.locator('.leg-row')
  expect(await rows.count()).toBeGreaterThan(2)
  await expect(page.locator('.leg-row .station-more')).toHaveCount(0)

  const row = rows.nth(1)
  const toggle = row.getByRole('button').first()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  const more = row.locator('.station-more')
  await expect(more.getByText(/^Leave .* at .*, reach .* at /)).toBeVisible()
  await expect(more.getByText(/Eat:/)).toBeVisible()
  await expect(more.getByText(/g of carbohydrate/)).toBeVisible()
  await expect(more.getByText(/Drink:/)).toBeVisible()
  await expect(more.getByText(/M is a flask of mix/)).toBeVisible()
  await toggle.click()
  await expect(page.locator('.leg-row .station-more')).toHaveCount(0)

  await page.getByRole('button', { name: 'open all' }).click()
  await expect(page.locator('.leg-row .station-more')).toHaveCount(await rows.count())
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/fuel-legs-open.png`, fullPage: true })
  await page.getByRole('button', { name: 'close all' }).click()
  await expect(page.locator('.leg-row .station-more')).toHaveCount(0)

  // the race-wide totals the old stat strip held are still on this batch
  await expect(page.getByText(/Whole race: about [\d.]+ kg of carbohydrate, \d+ gels/)).toBeVisible()
  await expect(page.getByText(/\d+ blok packs, \d+ salt tabs, \d+ scoops of mix/)).toBeVisible()
})

test('a card says what to do, and its reasoning opens in place', async ({ page }) => {
  await openFuelTab(page)
  await batchButton(page, 'If it goes wrong').click()
  await expect(batchButton(page, 'If it goes wrong')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.leg-row')).toHaveCount(0)

  await expect(page.getByText('If the stomach turns')).toBeVisible()
  await expect(page.getByText(/Drop the next caffeine dose first/i)).toBeVisible()
  await expect(page.getByText(/Cheapest thing first/)).toHaveCount(0)
  // each why is named for its card, so two cards' "why" can be told apart
  const why = page.getByRole('button', { name: 'why in that order: If the stomach turns' })
  await expect(why).toHaveAttribute('aria-expanded', 'false')
  await why.click()
  await expect(why).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByText(/Cheapest thing first/)).toBeVisible()
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/fuel-wrong.png`, fullPage: true })
})

test('every batch holds what its section held before', async ({ page }) => {
  await openFuelTab(page)

  await batchButton(page, 'Caffeine').click()
  await expect(page.getByText(/caffeinated gels?, the first at/)).toBeVisible()
  await expect(page.getByText('Nothing before nightfall')).toBeVisible()
  // the dose list is closed until asked for
  await expect(page.getByText(/on the way out|mid-leg/)).toHaveCount(0)
  await page.getByRole('button', { name: /^all \d+ doses/ }).click()
  await expect(page.getByText(/on the way out|mid-leg/).first()).toBeVisible()
  await page.getByRole('button', { name: 'how to read this chart' }).click()
  await expect(page.getByText(/Single-compartment decay/)).toBeVisible()
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/fuel-caffeine.png`, fullPage: true })

  await batchButton(page, 'Before').click()
  await expect(page.getByText('Check the Tailwind flavor')).toBeVisible()
  await expect(page.getByText('Caffeine taper')).toBeVisible()
  await expect(page.getByText('Race morning')).toBeVisible()

  await batchButton(page, 'Drop bags').click()
  await expect(page.getByText(/Buy list with spares/)).toBeVisible()
  await expect(page.getByText('Check the Tailwind flavor')).toBeVisible()
  await expect(page.getByRole('region', { name: 'Drop bags' })).toBeVisible()
  await expect(page.getByText('Vest at start')).toBeVisible()
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/fuel-bags.png`, fullPage: true })

  await batchButton(page, 'After').click()
  await expect(page.getByText('First 60 minutes')).toBeVisible()
  await expect(page.getByText('Two things to watch')).toBeVisible()

  // on every batch: the disclaimer, and the provenance behind a click
  await expect(page.getByText(/Not medical advice/)).toBeVisible()
  await expect(page.getByText(/planFuel/)).toHaveCount(0)
  await page.getByRole('button', { name: 'where these numbers come from' }).click()
  await expect(page.getByText(/planFuel/)).toBeVisible()
})

test('on a phone the legs fit without sideways scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openFuelTab(page)
  const table = page.locator('.race-table')
  await expect(table.locator('.leg-row').first()).toBeVisible()
  await page.getByRole('button', { name: 'open all' }).click()
  const overflow = await table.evaluate((el) => el.scrollWidth - el.clientWidth)
  expect(overflow, 'the leg table must not scroll sideways at 390px').toBeLessThanOrEqual(1)
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/fuel-phone.png`, fullPage: true })
})
