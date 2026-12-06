import { test, expect, openDashboard, setActiveRace, switcherButton } from './trail-train'

/**
 * Flow 1 — generic load.
 *
 * No race active: the dashboard the athlete sees between races. Every panel
 * has to be on screen, built from the synthetic snapshots, with nothing in the
 * console. This is the flow that catches the class of bug the interactive
 * rounds kept finding first — a panel that throws on data it did not expect
 * and takes the page down with it (the <Trajectory> crash of round 1), or a
 * snapshot the dev server quietly 404s.
 */

test.beforeEach(async ({ request }) => {
  await setActiveRace(request, null)
})

test('the generic dashboard renders every panel with a clean console', async ({ page, trouble }) => {
  await openDashboard(page)

  await expect(page).toHaveTitle('Trail Train')

  // The training tab's panels, by their section tags (the vitals and the
  // trajectory live on the trends view now — today.spec.ts covers them). Deliberately NOT getByRole
  // ('heading'): the titles are rendered by a <SectionTag> span, and the only
  // <h1> in the app is the race hero, which generic mode does not have.
  await expect(page.getByText(/the road ahead — \d+ days/i)).toBeVisible()
  await expect(page.getByText(/^the log$/i)).toBeVisible()

  // The log is populated, not just present: its count only appears once
  // the Strava snapshot has been read and reduced.
  await expect(page.getByText(/^[1-9]\d* activities$/i)).toBeVisible()

  // The readings and the trajectory live on the trends view now. With no
  // race they run off the rolling window and the generic plan, so prove they
  // draw here too — the ring was read, every tile has a line, nothing threw.
  await page.getByRole('tab', { name: /^today$/i }).click()
  await page.getByRole('region', { name: 'Where you stand' }).getByRole('button', { name: 'See trends' }).click()
  await expect(page.getByText(/ring · \d+ nights · strava · \d+ runs/i)).toBeVisible()
  await expect(page.getByRole('group', { name: 'Load' }).getByText('7d distance', { exact: true })).toBeVisible()
  await expect(page.getByRole('group', { name: 'Recovery' }).getByText('resting hr', { exact: true })).toBeVisible()
  await expect(page.getByRole('group', { name: 'Against plan' }).getByText(/trajectory — last \d+ weeks/i)).toBeVisible()
  for (const [group, tiles] of [['Load', 3], ['Recovery', 4], ['Against plan', 1]] as const) {
    await expect(page.getByRole('group', { name: group }).locator('.trend-tiles svg')).toHaveCount(tiles)
  }

  // Generic mode, stated by the switcher chip itself.
  await expect(switcherButton(page)).toContainText(/no race/i)
  await expect(switcherButton(page)).toContainText(/generic/i)

  expect(trouble.all(), 'the generic dashboard must load without complaint').toEqual([])
})

test('the generic dashboard fits a phone without a horizontal scroll', async ({ page, trouble }) => {
  // 320 is the narrowest screen the app claims to support; the round-1 and
  // round-2 sweeps found real overflow at exactly this width.
  await page.setViewportSize({ width: 320, height: 800 })
  await openDashboard(page)

  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }))
  expect(scrollWidth, `page is ${scrollWidth - clientWidth}px wider than the viewport`).toBeLessThanOrEqual(clientWidth)

  expect(trouble.pageErrors).toEqual([])
})
