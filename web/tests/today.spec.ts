import { test, expect, setActiveRace, MM } from './trail-train'

/**
 * The today view — the app's opening screen — and the trends view behind it.
 *
 * What is under test is the PROGRESSION: the opening screen carries the
 * coach's short brief and nothing from the long readout, and each deeper
 * layer (the reasoning, a session's details, the trends, the full readout in
 * the rail) appears only when asked for.
 */

test.use({ startView: 'today' })

test.beforeEach(async ({ request }) => { await setActiveRace(request, MM.slug, 'train') })
test.afterAll(async ({ request }) => { await setActiveRace(request, MM.slug, 'train') })

const headline = 'Easy hour today. The week is on plan.'

test('a fresh page opens on today: the brief, seven days, three readings, and no readout', async ({ page, trouble }) => {
  await page.goto('/')
  await expect(page.getByRole('tab', { name: /^today$/i })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('heading', { level: 1, name: headline })).toBeVisible()

  // the week: seven rows from the fixture, today first, one marked key
  const week = page.getByRole('region', { name: 'The week ahead' })
  await expect(week.locator('.today-row')).toHaveCount(7)
  await expect(week.locator('.today-row').first()).toContainText('Today')
  await expect(week.locator('.today-row').first()).toContainText('Easy hour')
  await expect(week.locator('.today-row').nth(3)).toContainText(/Tin Cup Ridge long\s*key/i)

  // the three readings, in words
  const stand = page.getByRole('region', { name: 'Where you stand' })
  await expect(stand.getByText('Last 7 days')).toBeVisible()
  await expect(stand.getByText('Training load')).toBeVisible()
  await expect(stand.getByText('Recovery')).toBeVisible()
  // the fixture ring recorded last night and the calendar is fresh
  await expect(stand.getByText(/readiness/)).toBeVisible()
  await expect(page.getByText('Needs you')).toHaveCount(0)

  // what the opening screen leaves out: the long readout (the rail is shut),
  // the race strip's management actions, and the reasoning until asked
  await expect(page.getByText(/Keep the next two weeks boring/)).toBeHidden()
  await expect(page.getByRole('button', { name: /review…/i })).toHaveCount(0)
  await expect(page.getByText('Why the coach says this')).toHaveCount(0)
  await expect(page.getByText(/Start at 06:00 and hold/)).toHaveCount(0)

  expect(trouble.all(), 'the today view must load without complaint').toEqual([])
})

test('the reasoning and a session\'s details open and close in place', async ({ page }) => {
  await page.goto('/')
  const why = page.getByRole('button', { name: 'Show the reasoning' })
  await expect(why).toHaveAttribute('aria-expanded', 'false')
  await why.click()
  await expect(page.getByText('Load on plan.')).toBeVisible()
  await expect(page.getByText('Climbing is the one to watch.')).toBeVisible()
  await page.getByRole('button', { name: 'Hide the reasoning' }).click()
  await expect(page.getByText('Load on plan.')).toHaveCount(0)

  // only the key day offers details
  await expect(page.getByRole('button', { name: 'Session details' })).toHaveCount(1)
  await page.getByRole('button', { name: 'Session details' }).click()
  await expect(page.getByText('Start at 06:00 and hold an all-day effort. Fuel at 300 kcal an hour.')).toBeVisible()
  await page.getByRole('button', { name: 'Hide details' }).click()
  await expect(page.getByText(/Start at 06:00 and hold/)).toHaveCount(0)
})

test('ask the coach opens the rail with the cursor in its input, for this visit only', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: headline })).toBeVisible()
  const input = page.getByPlaceholder('ask the coach…')
  await expect(input).toBeHidden()
  await page.getByRole('button', { name: 'Ask the coach' }).click()
  await expect(input).toBeFocused()
  await expect(page.getByText(/Keep the next two weeks boring/)).toBeVisible()

  // the training tab's own rail preference (open by default) was not touched…
  expect(await page.evaluate(() => localStorage.getItem('rail.open'))).toBeNull()
  // …and a reload brings today back with the rail shut again
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: headline })).toBeVisible()
  await expect(input).toBeHidden()
})

test('trends groups every reading under load, recovery and plan, and comes back to today', async ({ page, trouble }) => {
  await page.goto('/')
  await page.getByRole('region', { name: 'Where you stand' }).getByRole('button', { name: 'See trends' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Trends' })).toBeVisible()
  // trends is today's detail page: the today tab stays the selected one
  await expect(page.getByRole('tab', { name: /^today$/i })).toHaveAttribute('aria-selected', 'true')

  const load = page.getByRole('group', { name: 'Load' })
  for (const label of ['7d distance', '7d vert', 'acute : chronic']) await expect(load.getByText(label, { exact: true })).toBeVisible()
  const recovery = page.getByRole('group', { name: 'Recovery' })
  for (const label of ['readiness', 'hrv', 'resting hr', "last night's sleep"]) await expect(recovery.getByText(label, { exact: true })).toBeVisible()
  await expect(recovery.getByText('Recorded last night')).toBeVisible()
  const plan = page.getByRole('group', { name: 'Against plan' })
  await expect(plan.getByText('block vs plan', { exact: true })).toBeVisible()
  await expect(plan.getByText(/trajectory — /i)).toBeVisible()
  // every tile drew a line, not the "no data" placeholder
  await expect(page.locator('.trend-tiles svg')).toHaveCount(8)

  // a reload stays on trends; back returns to today
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: 'Trends' })).toBeVisible()
  await page.getByRole('button', { name: /back to today/i }).click()
  await expect(page.getByRole('heading', { level: 1, name: headline })).toBeVisible()
  expect(trouble.all(), 'the trends view must load without complaint').toEqual([])
})

test('the plan link lands on the training tab, where the vitals band no longer is', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'See the six-week plan' }).click()
  await expect(page.getByRole('tab', { name: /^training$/i })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByText(/the road ahead — \d+ days/i)).toBeVisible()
  await expect(page.getByText('acute : chronic', { exact: true })).toHaveCount(0)
  await expect(page.getByText(/trajectory — /i)).toHaveCount(0)
  // the race strip is back on this tab
  await expect(page.getByRole('button', { name: /review…/i })).toBeVisible()
})

test('a readout written before the brief existed falls back to its first two sentences', async ({ page }) => {
  await page.route('**/coach.json*', async (route) => {
    const res = await route.fetch()
    const body = await res.json()
    delete body.brief
    await route.fulfill({ response: res, json: body })
  })
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: 'Where you stand' })).toBeVisible()
  await expect(page.locator('.today-summary')).toHaveText('Load is where the plan wants it and recovery has held for three weeks. Keep the next two weeks boring: vert without intensity, and protect the down week.')
  await expect(page.getByText(/written before the short brief existed/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Show the reasoning' })).toHaveCount(0)
  await expect(page.getByText(/No day-by-day week yet/)).toBeVisible()
})

test('with no race, today still opens and offers no race plan', async ({ page, request, trouble }) => {
  await setActiveRace(request, null)
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: headline })).toBeVisible()
  await expect(page.getByRole('tablist', { name: 'view' }).getByRole('tab')).toHaveCount(2)
  await expect(page.getByRole('button', { name: 'Race plan' })).toHaveCount(0)
  await expect(page.getByText('Next race')).toHaveCount(0)
  expect(trouble.all()).toEqual([])
})

test('today fits a phone without a horizontal scroll', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: headline })).toBeVisible()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow, 'the today view must not scroll sideways on a phone').toBeLessThanOrEqual(0)
  await page.getByRole('region', { name: 'Where you stand' }).getByRole('button', { name: 'See trends' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Trends' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
})
