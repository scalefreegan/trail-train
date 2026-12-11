import { test, expect, setActiveRace, openRaceTab, MM } from './trail-train'

/**
 * The race tab leads with answers and keeps the detail one click down.
 *
 * What is under test is that nothing was lost in the tidy-up: every number
 * the old ten-column station table and the model check's paragraphs printed
 * can still be reached — by opening a station, opening a check, or "adjust".
 */

test.beforeEach(async ({ request }) => { await setActiveRace(request, MM.slug, 'train') })
test.afterAll(async ({ request }) => { await setActiveRace(request, MM.slug, 'train') })

const SHOTS = process.env.RACE_SHOTS

test('the plan opens on the finish, with the tuning as a sentence until asked', async ({ page }) => {
  await page.goto('/')
  await openRaceTab(page)
  const plan = page.getByRole('group', { name: 'Race-day plan' })

  await expect(plan.getByRole('heading', { name: /^expected finish/i })).toBeVisible()
  await expect(plan.getByText(/on course, .* of it stopped/i)).toBeVisible()
  await expect(plan.getByText('your goal', { exact: true })).toBeVisible()

  // the controls are behind "adjust", and say what they do in words
  await expect(plan.getByText(/^Tuned for a \+/)).toBeVisible()
  await expect(plan.getByRole('slider')).toHaveCount(0)
  const adjust = plan.getByRole('button', { name: 'adjust' })
  await expect(adjust).toHaveAttribute('aria-expanded', 'false')
  await adjust.click()
  const knobs = plan.getByRole('group', { name: 'Plan tuning' })
  await expect(knobs.getByRole('slider', { name: /race-day margin/i })).toBeVisible()
  // the name and its value are set apart, not run together
  const gap = await knobs.locator('.plan-knob > label > span').first().evaluate((el) => getComputedStyle(el).columnGap)
  expect(gap).toBe('8px')
  await expect(knobs.getByRole('slider', { name: /early hold-back/i })).toBeVisible()
  await expect(knobs.getByRole('spinbutton', { name: /goal, hours/i })).toBeVisible()

  // a control still drives the plan: a 20 h goal moves the goal card
  await knobs.getByRole('spinbutton', { name: /goal, hours/i }).fill('20')
  await expect(plan.locator('.plan-card').first()).toContainText('20h 00m')
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/plan-adjust.png`, fullPage: true })

  await plan.getByRole('button', { name: 'done' }).click()
  await expect(plan.getByRole('slider')).toHaveCount(0)
})

test('a station is one line, and opens to its arrivals, split and stop', async ({ page }) => {
  await page.goto('/')
  await openRaceTab(page)
  const plan = page.getByRole('group', { name: 'Race-day plan' })
  const rows = plan.locator('.station-row')
  await expect(rows.first()).toBeVisible()
  expect(await rows.count()).toBeGreaterThan(2)
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/plan-closed.png`, fullPage: true })

  // closed: no notes, no detail
  await expect(plan.locator('.station-more')).toHaveCount(0)

  // the second station (the first with a split into it) opens in place
  const row = rows.nth(1)
  const toggle = row.getByRole('button').first()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  const more = row.locator('.station-more')
  await expect(more.getByText('arrival', { exact: true })).toBeVisible()
  await expect(more.getByText(/best .* expected .* worst/i)).toBeVisible()
  await expect(more.getByText('split into here', { exact: true })).toBeVisible()
  await expect(more.getByText(/pace \d+:\d\d/)).toBeVisible()
  await expect(more.getByRole('spinbutton', { name: /^stop at /i })).toBeVisible()

  // the stop override lives here now, and still moves the row
  await more.getByRole('spinbutton', { name: /^stop at /i }).fill('33')
  await expect(row.locator('.col-stop')).toHaveText('33 min')
  await expect(plan.getByRole('button', { name: /reset 1 custom stop/i })).toBeVisible()
  await plan.getByRole('button', { name: /reset 1 custom stop/i }).click()
  await expect(row.locator('.col-stop')).not.toHaveText('33 min')

  await toggle.click()
  await expect(plan.locator('.station-more')).toHaveCount(0)

  // "open all" opens every station at once, "close all" shuts them
  await plan.getByRole('button', { name: 'open all' }).click()
  await expect(plan.locator('.station-more')).toHaveCount(await rows.count())
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/plan-open-all.png`, fullPage: true })
  await plan.getByRole('button', { name: 'close all' }).click()
  await expect(plan.locator('.station-more')).toHaveCount(0)

  // the range beside each ETA can be hidden and brought back
  await expect(plan.locator('.eta-range').first()).toBeVisible()
  await plan.getByRole('button', { name: 'hide range' }).click()
  await expect(plan.locator('.eta-range')).toHaveCount(0)
  await plan.getByRole('button', { name: 'show range' }).click()
  await expect(plan.locator('.eta-range').first()).toBeVisible()

  // where the numbers came from is a click away, not a wall of capitals
  await expect(plan.getByText(/^Pace\./)).toHaveCount(0)
  await plan.getByRole('button', { name: 'How this was computed' }).click()
  await expect(plan.getByText(/Fitted to/)).toBeVisible()
  await expect(plan.getByText(/Race-day margin \+/)).toBeVisible()
})

test('the model check answers first and keeps its evidence behind each line', async ({ page }) => {
  await page.goto('/')
  await openRaceTab(page)
  const check = page.getByRole('group', { name: 'Model check' })
  const lines = check.locator('.disclose-head')
  await expect(lines.first()).toBeVisible()
  expect(await lines.count()).toBeGreaterThanOrEqual(3)
  for (const line of await lines.all()) await expect(line).toHaveAttribute('aria-expanded', 'false')

  // nothing of the evidence shows until asked
  await expect(check.getByText(/back-test · median error by distance/i)).toHaveCount(0)
  await expect(check.getByText('projection band', { exact: true })).toHaveCount(0)

  await check.getByRole('button', { name: /see the range/i }).click()
  await expect(check.getByText('projection band', { exact: true })).toBeVisible()

  await check.getByRole('button', { name: /see the back-test/i }).click()
  await expect(check.getByText(/back-test · median error by distance/i)).toBeVisible()
  await expect(check.getByText('by climb rate', { exact: true })).toBeVisible()

  await check.getByRole('button', { name: /all inputs/i }).click()
  await expect(check.locator('.disclose-body').last()).toBeVisible()
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/model-open.png`, fullPage: true })
})

test('climbs start closed, sit last, and open on request', async ({ page }) => {
  await page.goto('/')
  await openRaceTab(page)
  const climbs = page.getByRole('group', { name: 'Climbs' })
  const toggle = climbs.getByRole('button', { name: 'Climbs' })
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByText(/climb readiness — you vs/i)).toBeHidden()
  await toggle.click()
  await expect(page.getByText(/climb readiness — you vs/i)).toBeVisible()

  // the choice is remembered across a reload
  await page.reload()
  await openRaceTab(page)
  await expect(page.getByRole('group', { name: 'Climbs' }).getByRole('button', { name: 'Climbs' })).toHaveAttribute('aria-expanded', 'true')
})

test('on a phone the station rows fit without sideways scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await openRaceTab(page)
  const table = page.locator('.race-table')
  await expect(table.locator('.station-row').first()).toBeVisible()
  const overflow = await table.evaluate((el) => el.scrollWidth - el.clientWidth)
  expect(overflow, 'the station table must not scroll sideways at 390px').toBeLessThanOrEqual(1)
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/plan-phone.png`, fullPage: true })
})
