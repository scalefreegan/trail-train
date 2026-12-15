import { test, expect, setActiveRace, switcherButton, raceActions, MM } from './trail-train'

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

  // a fresh brief carries no "written N days ago" notice
  await expect(page.getByText(/^Written /)).toHaveCount(0)

  // what the opening screen leaves out: the long readout (the rail is shut),
  // the race strip's management actions, and the reasoning until asked.
  // The strip only mounts once the race payload has resolved, so wait for
  // something else that needs that payload before calling it absent.
  await expect(page.getByRole('button', { name: 'Race plan' })).toBeVisible()
  // (the fixture race has been run; a race still ahead reads "Next race")
  await expect(page.getByText(/^(Next race|Race day has passed)$/)).toBeVisible()
  await expect(page.getByText(/Keep the next two weeks boring/)).toBeHidden()
  await expect(raceActions(page)).toHaveCount(0)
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
  // from the foot of the page, so there is a scroll position to lose
  const deeper = page.getByRole('button', { name: 'Trends', exact: true })
  await deeper.scrollIntoViewIfNeeded()
  await deeper.click()
  await expect(page.getByRole('heading', { level: 1, name: 'Trends' })).toBeVisible()
  // the link that was clicked is gone with the view it sat in: the new view
  // opens at its top with focus on the panel, not scrolled down with focus on <body>
  await expect(page.getByRole('tabpanel')).toBeFocused()
  expect(await page.evaluate(() => window.scrollY)).toBe(0)
  // trends is today's detail page: the today tab stays the selected one
  await expect(page.getByRole('tab', { name: /^today$/i })).toHaveAttribute('aria-selected', 'true')

  const load = page.getByRole('group', { name: 'Load' })
  for (const label of ['7d distance', '7d vert', 'acute : chronic']) await expect(load.getByText(label, { exact: true })).toBeVisible()
  const recovery = page.getByRole('group', { name: 'Recovery' })
  for (const label of ['readiness', 'hrv', 'resting hr', "last night's sleep"]) await expect(recovery.getByText(label, { exact: true })).toBeVisible()
  // the fixture ring's newest night is yesterday's, and the heading names it
  await expect(recovery.getByText(/^Latest night recorded: \w+ \d+$/)).toBeVisible()
  const plan = page.getByRole('group', { name: 'Against plan' })
  await expect(plan.getByText('block vs plan', { exact: true })).toBeVisible()
  await expect(plan.getByText(/trajectory — /i)).toBeVisible()
  // every tile drew a line, not the "no data" placeholder
  for (const [group, tiles] of [[load, 3], [recovery, 4], [plan, 1]] as const) {
    await expect(group.locator('.trend-tiles svg')).toHaveCount(tiles)
  }

  // back returns to today, at the top, with focus on the panel again
  await page.getByRole('button', { name: /back to today/i }).click()
  await expect(page.getByRole('heading', { level: 1, name: headline })).toBeVisible()
  await expect(page.getByRole('tabpanel')).toBeFocused()

  // trends is never the remembered view: a reload from it opens today
  await page.getByRole('region', { name: 'Where you stand' }).getByRole('button', { name: 'See trends' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Trends' })).toBeVisible()
  await page.reload()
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

  // following a link is not choosing an opening screen: a reload is today again…
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: headline })).toBeVisible()
  // …but clicking the tab is
  await page.getByRole('tab', { name: /^training$/i }).click()
  await page.reload()
  await expect(page.getByRole('tab', { name: /^training$/i })).toHaveAttribute('aria-selected', 'true')
})

test('the old stored tab does not keep anyone off today', async ({ page }) => {
  // what every existing install has in storage from before the today view
  await page.addInitScript(() => localStorage.setItem('view', 'training'))
  await page.goto('/')
  await expect(page.getByRole('tab', { name: /^today$/i })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('heading', { level: 1, name: headline })).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('view.v2'))).toBeNull()
})

test('two days later the same readout says so: aged brief, shorter week, stale ring', async ({ page }) => {
  // the fixtures are anchored at launch; move the BROWSER two days on
  await page.clock.install({ time: Date.now() + 2 * 86_400_000 })
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: headline })).toBeVisible()
  await expect(page.getByRole('status').filter({ hasText: 'Written 2 days ago' })).toBeVisible()

  // the two days that have passed are gone from the week; what was day 3 is today
  const rows = page.getByRole('region', { name: 'The week ahead' }).locator('.today-row')
  await expect(rows).toHaveCount(5)
  await expect(rows.first()).toContainText('Today')
  await expect(rows.first()).toContainText('Easy, flat')

  // the ring's newest night is now three days old: not last night
  const stand = page.getByRole('region', { name: 'Where you stand' })
  await expect(stand.getByText('No data')).toBeVisible()
  await expect(stand.getByText(/Ring last recorded a night on/)).toBeVisible()
  // the calendar is only two days old, so the one notice is the ring…
  await expect(stand.getByText('Needs you')).toHaveCount(1)
  const ring = stand.getByRole('group', { name: 'ring connection' })
  await expect(ring.getByText(/Your ring has recorded nothing for 3 days/)).toBeVisible()
  // …and its steps open in place: still on today, no trip to the training tab
  await expect(ring.getByText('npm run auth:oura')).toHaveCount(0)
  await ring.getByRole('button', { name: 'Show how to reconnect the ring' }).click()
  await expect(ring.getByText(/Open the Oura app on your phone/)).toBeVisible()
  await expect(ring.getByText('npm run auth:oura').first()).toBeVisible()
  await expect(ring.getByRole('button', { name: 'Resync now' })).toBeVisible()
  await expect(page.getByRole('tab', { name: /^today$/i })).toHaveAttribute('aria-selected', 'true')
  await ring.getByRole('button', { name: 'Hide the steps' }).click()
  await expect(ring.getByText(/Open the Oura app on your phone/)).toHaveCount(0)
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
  await expect(page.getByRole('region', { name: 'Where you stand' }).first().getByRole('paragraph').first()).toHaveText('Load is where the plan wants it and recovery has held for three weeks. Keep the next two weeks boring: vert without intensity, and protect the down week.')
  await expect(page.getByText(/written before the short brief existed/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Show the reasoning' })).toHaveCount(0)
  await expect(page.getByText(/No day-by-day week yet/)).toBeVisible()
})

test('with no race, today still opens and offers no race plan', async ({ page, request, trouble }) => {
  await setActiveRace(request, null)
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: headline })).toBeVisible()
  // the absences below are only meaningful once the (empty) race payload has landed
  await expect(switcherButton(page)).toContainText(/no race/i)
  await expect(page.getByRole('tablist', { name: 'view' }).getByRole('tab')).toHaveCount(2)
  await expect(page.getByRole('button', { name: 'Race plan' })).toHaveCount(0)
  await expect(page.getByText('Next race')).toHaveCount(0)
  expect(trouble.all()).toEqual([])
})

test('with no calendar and no ring, today says so as information and shows how to connect each in place', async ({ page }) => {
  await page.route('**/google-cal.json*', (route) => route.fulfill({ status: 404, body: '' }))
  await page.route('**/oura.json*', (route) => route.fulfill({ status: 404, body: '' }))
  await page.goto('/')
  const stand = page.getByRole('region', { name: 'Where you stand' })
  // never connected is not a warning
  await expect(stand.getByText('Needs you')).toHaveCount(0)
  const cal = stand.getByRole('group', { name: 'calendar connection' })
  const ring = stand.getByRole('group', { name: 'ring connection' })
  await expect(cal.getByText(/No calendar is connected/)).toBeVisible()
  await expect(ring.getByText(/No ring is connected/)).toBeVisible()

  await cal.getByRole('button', { name: 'Show how to connect the calendar' }).click()
  await expect(cal.getByText('npm run auth:google')).toBeVisible()
  await expect(cal.getByText(/publish it/)).toBeVisible()
  await ring.getByRole('button', { name: 'Show how to connect the ring' }).click()
  await expect(ring.getByText('npm run auth:oura')).toBeVisible()
  await expect(page.getByRole('tab', { name: /^today$/i })).toHaveAttribute('aria-selected', 'true')

  // the opened steps fit a phone-width column
  await page.setViewportSize({ width: 320, height: 800 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

test('a running sync never pushes settings off the bar: the mid stats give way, whole', async ({ page }) => {
  // Hold the sync open (and keep it off the real endpoint): the bar is
  // measured WHILE the status line and the step marks are on screen.
  let release = () => {}
  await page.route('**/api/refresh', async (route) => {
    await new Promise<void>((resolve) => { release = resolve })
    await route.abort('failed')
  })
  const settings = page.getByRole('button', { name: /settings/i })
  for (const width of [1201, 1240, 1288]) {
    await page.setViewportSize({ width, height: 700 })
    await page.goto('/')
    await expect(settings).toBeInViewport({ ratio: 1 })
    // generic mode's one stat, block week, comes with the Strava snapshot
    // (none is made up before it), so it is waited for, not counted at once
    await expect(page.locator('.commandbar-mid > div').first()).toBeVisible()

    await page.getByRole('button', { name: /resync$/i }).first().click()
    await expect(page.getByRole('button', { name: /syncing/i }).first()).toBeVisible()
    await expect(page.locator('.sync-status')).toBeVisible()
    await expect(settings).toBeInViewport({ ratio: 1 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    // the wordmark keeps to one line
    expect(await page.getByText('Trail Train', { exact: true }).first().evaluate((el) => el.getBoundingClientRect().height)).toBeLessThan(30)
    // no stat is left half-shown: each is fully on the bar's one row or fully below it
    const rows = await page.locator('.commandbar-mid > div').evaluateAll((els) => {
      const box = els[0].parentElement!.getBoundingClientRect()
      return els.map((el) => {
        const r = el.getBoundingClientRect()
        return r.top >= box.bottom - 1 || (r.right <= box.right + 1 && r.bottom <= box.bottom + 1)
      })
    })
    expect(rows.every(Boolean)).toBe(true)

    release()
    await expect(page.getByRole('button', { name: /resync$/i }).first()).toBeVisible()
  }
})

test('the ways down sit with the coach buttons, and each deeper view folds by kind of data', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: headline })).toBeVisible()
  // the three ways down are buttons in the lede, next to the coach's own
  const nav = page.getByRole('navigation', { name: 'Go deeper' })
  await expect(nav.getByRole('button')).toHaveText(['Trends', 'Plan and run log', 'Race plan'])
  const ask = await page.getByRole('button', { name: 'Ask the coach' }).boundingBox()
  const first = await nav.getByRole('button', { name: 'Trends' }).boundingBox()
  expect(first!.y - (ask!.y + ask!.height)).toBeLessThan(80)
  expect(first!.height).toBeGreaterThanOrEqual(40)

  // trends: three folds; closing one keeps its one-line summary and hides its tiles
  await nav.getByRole('button', { name: 'Trends' }).click()
  const load = page.getByRole('group', { name: 'Load' })
  const toggle = load.getByRole('button', { name: 'Load' })
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(load.getByText('7d distance')).toBeVisible()
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(load.getByText('7d distance')).toBeHidden()
  await expect(load.locator('.fold-summary')).toBeVisible()
  await expect(page.getByRole('group', { name: 'Recovery' }).getByText(/readiness/i).first()).toBeVisible()

  // remembered across a reload (trends itself is not, so come back to it)
  await page.reload()
  await page.getByRole('navigation', { name: 'Go deeper' }).getByRole('button', { name: 'Trends' }).click()
  await expect(page.getByRole('group', { name: 'Load' }).getByRole('button', { name: 'Load' })).toHaveAttribute('aria-expanded', 'false')

  // collapse all, then expand all
  await page.getByRole('button', { name: 'Collapse all' }).click()
  for (const name of ['Load', 'Recovery', 'Against plan']) {
    await expect(page.getByRole('group', { name, exact: true }).getByRole('button', { name, exact: true })).toHaveAttribute('aria-expanded', 'false')
  }
  await page.getByRole('button', { name: 'Expand all' }).click()
  await expect(page.getByRole('group', { name: 'Load' }).getByText('7d distance')).toBeVisible()

  // training: plan, log and connections fold separately
  await page.getByRole('button', { name: '← Back to today' }).click()
  await page.getByRole('navigation', { name: 'Go deeper' }).getByRole('button', { name: 'Plan and run log' }).click()
  const log = page.getByRole('group', { name: 'Run log' })
  await expect(log.getByText('the log')).toBeVisible()
  await log.getByRole('button', { name: 'Run log' }).click()
  await expect(log.getByText('the log')).toBeHidden()
  await expect(page.getByRole('group', { name: 'Plan', exact: true }).getByText(/the road ahead/i)).toBeVisible()

  // race: the plan and the model check fold separately
  await page.getByRole('tab', { name: /^race$/i }).click()
  await expect(page.getByRole('group', { name: 'Race-day plan' }).getByRole('button', { name: 'Race-day plan' })).toHaveAttribute('aria-expanded', 'true')
  await page.getByRole('button', { name: 'Collapse all' }).click()
  await expect(page.getByRole('group', { name: 'Race-day plan' }).getByRole('button', { name: 'Race-day plan' })).toHaveAttribute('aria-expanded', 'false')
})
