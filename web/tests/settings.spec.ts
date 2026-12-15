import fs from 'node:fs/promises'
import path from 'node:path'
import { test, expect, openDashboard, type Page } from './trail-train'

/**
 * Settings is a page (#/settings/<tab>), not a dialog: five tabs, one save
 * across them, and a Connections tab that took over from the setup drawer at
 * the foot of the training tab. Leaving with unsaved edits asks first, by
 * any route out — the back link, the browser's back button, a view tab.
 */

const settingsRegion = (page: Page) => page.getByRole('region', { name: 'Settings', exact: true })
const settingsTab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true })

async function openSettings(page: Page) {
  await page.getByRole('button', { name: /settings/i }).click()
  await expect(settingsRegion(page)).toBeVisible()
}

const profilePath = () => {
  const root = process.env.TRAIL_TEST_PROJECT_ROOT
  if (!root) throw new Error('TRAIL_TEST_PROJECT_ROOT is unset — global setup did not run')
  return path.join(root, 'config', 'profile.json')
}

test.describe.configure({ mode: 'serial' })

// The fixture profile carries a "kid duty" marker, which the server refuses
// to save (markers are single words) — so every save from the page would be
// refused until it is gone. Take it off for these specs, and put the profile
// back as found: the project root is shared with every other spec.
let original = ''
test.beforeAll(async () => { original = await fs.readFile(profilePath(), 'utf8') })
test.afterAll(async () => { await fs.writeFile(profilePath(), original) })
test.beforeEach(async () => {
  const profile = JSON.parse(original)
  profile.childcare_markers = (profile.childcare_markers ?? []).filter((m: string) => !/\s/.test(m))
  await fs.writeFile(profilePath(), JSON.stringify(profile, null, 2))
})

/** What the server holds, read straight from the settings endpoint. */
async function stored(page: Page) {
  return (await (await page.request.get('/api/settings')).json()).preferences
}

test('settings is a page of five tabs; arrows move between them, and back returns to the view', async ({ page, trouble }) => {
  await openDashboard(page)
  // the connections are no longer a fold at the foot of the training tab
  await expect(page.getByRole('group', { name: 'Connections' })).toHaveCount(0)

  await openSettings(page)
  await expect(page).toHaveURL(/#\/settings\/athlete$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeFocused()
  const tabs = page.getByRole('tablist', { name: 'settings sections' }).getByRole('tab')
  await expect(tabs).toHaveText(['Athlete', 'Goals', 'Coach notes', 'Calendar', 'Connections'])
  await expect(settingsTab(page, 'Athlete')).toHaveAttribute('aria-selected', 'true')
  // no view tab claims the screen while settings has it; the chip does
  await expect(page.getByRole('tablist', { name: 'view' }).getByRole('tab', { selected: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /settings/i })).toHaveAttribute('aria-current', 'page')
  // the training tab's race strip is not repeated here
  await expect(page.getByRole('button', { name: /archive/i })).toHaveCount(0)

  await settingsTab(page, 'Athlete').focus()
  await page.keyboard.press('ArrowDown')
  await expect(settingsTab(page, 'Goals')).toBeFocused()
  await expect(settingsTab(page, 'Goals')).toHaveAttribute('aria-selected', 'true')
  await expect(page).toHaveURL(/#\/settings\/goals$/)
  await expect(settingsRegion(page).getByText('goals · when no race is active')).toBeVisible()
  await page.keyboard.press('End')
  await expect(settingsTab(page, 'Connections')).toHaveAttribute('aria-selected', 'true')

  // a clean page leaves without asking
  await settingsRegion(page).getByRole('button', { name: '← Back' }).click()
  await expect(settingsRegion(page)).toHaveCount(0)
  await expect(page.getByText(/^the log$/i)).toBeVisible()
  await expect(page.getByRole('tabpanel', { name: /training/i })).toBeFocused()
  // Back stepped back rather than adding an entry: browser back leaves the app's
  // first page alone instead of reopening settings
  expect(page.url()).not.toContain('#/settings')
  await page.goBack()
  await expect(settingsRegion(page)).toHaveCount(0)
  expect(trouble.pageErrors).toEqual([])
})

test('edits on two tabs go out in one save, and leaving with them asks first', async ({ page, trouble }) => {
  const before = await stored(page)
  try {
    await openDashboard(page)
    await openSettings(page)
    const settings = settingsRegion(page)
    await settings.getByLabel('weekly rest day').fill('Friday-test')
    await settingsTab(page, 'Goals').click()
    await settings.getByLabel('training philosophy').fill('philosophy-test')
    await expect(page.getByRole('tab', { name: 'Athlete · unsaved' })).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Goals · unsaved' })).toBeVisible()
    await expect(settings.getByRole('status').getByText('unsaved changes · Athlete, Goals')).toBeVisible()

    // the back link asks; keeping the edits stays put
    page.once('dialog', (d) => d.dismiss())
    await settings.getByRole('button', { name: '← Back' }).click()
    await expect(settings).toBeVisible()
    // so does the browser's back button
    page.once('dialog', (d) => d.dismiss())
    await page.goBack()
    await expect(settings).toBeVisible()
    await expect(settings.getByLabel('training philosophy')).toHaveValue('philosophy-test')
    // and a view tab in the command bar
    page.once('dialog', (d) => d.dismiss())
    await page.getByRole('tablist', { name: 'view' }).getByRole('tab', { name: /^training$/i }).click()
    await expect(settings).toBeVisible()

    await settings.getByRole('button', { name: 'save', exact: true }).click()
    await expect(settings.getByRole('status').getByText('saved ✓')).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Goals', exact: true })).toBeVisible()
    const after = await stored(page)
    expect(after.weekly_rest_day).toBe('Friday-test')
    expect(after.training_philosophy).toBe('philosophy-test')

    // saved: leaving no longer asks (an unexpected dialog would fail here)
    page.on('dialog', (d) => { throw new Error(`unexpected dialog: ${d.message()}`) })
    await page.getByRole('tablist', { name: 'view' }).getByRole('tab', { name: /^training$/i }).click()
    await expect(settings).toHaveCount(0)
    await expect(page.getByText(/^the log$/i)).toBeVisible()
    expect(trouble.pageErrors).toEqual([])
  } finally {
    await page.request.put('/api/settings', {
      data: { preferences: { weekly_rest_day: before.weekly_rest_day ?? '', training_philosophy: before.training_philosophy ?? '' } },
    })
  }
})

test('a note typed but not added still goes out with the save', async ({ page }) => {
  await page.goto('/#/settings/notes')
  const settings = settingsRegion(page)
  await settings.getByLabel('new note text').fill('draft-note-test')
  await expect(page.getByRole('tab', { name: 'Coach notes · unsaved' })).toBeVisible()
  await settings.getByRole('button', { name: 'save', exact: true }).click()
  await expect(settings.getByRole('status').getByText('saved ✓')).toBeVisible()
  const note = (await stored(page)).context.temporary.find((t: { text: string }) => t.text === 'draft-note-test')
  expect(note).toBeTruthy()
  // it is listed as in force now, and the draft box is empty again
  await expect(settings.getByLabel('new note text')).toHaveValue('')
  const card = settings.locator('div', { has: page.getByRole('textbox', { name: /^temporary note \d+ text$/ }) })
    .filter({ has: page.locator('textarea', { hasText: 'draft-note-test' }) }).last()
  await card.getByRole('button', { name: 'delete' }).click()
  await settings.getByRole('button', { name: 'save', exact: true }).click()
  await expect(settings.getByRole('status').getByText('saved ✓')).toBeVisible()
  expect((await stored(page)).context.temporary.some((t: { text: string }) => t.text === 'draft-note-test')).toBe(false)
})

test('connections: each source says whether it works, when it synced and what it holds', async ({ page, trouble }) => {
  await page.goto('/#/settings/connections')
  const settings = settingsRegion(page)
  for (const name of ['Strava', 'Oura ring', 'Google Calendar', 'Claude coach']) {
    const card = settings.getByRole('region', { name })
    await expect(card.getByText('connected', { exact: true })).toBeVisible()
    await expect(card.getByText('last synced')).toBeVisible()
    // set up, so the steps wait behind a button
    await expect(card.getByRole('button', { name: 'Show setup steps' })).toBeVisible()
  }
  await expect(settings.getByText('4 of 4 connected')).toBeVisible()
  await expect(settings.getByRole('region', { name: 'Strava' }).getByText(/\d+ runs/)).toBeVisible()
  // the calendar card points at the switches on the Calendar tab
  await settings.getByRole('region', { name: 'Google Calendar' }).getByRole('button', { name: 'choose calendars' }).click()
  await expect(settingsTab(page, 'Calendar')).toHaveAttribute('aria-selected', 'true')
  await expect(settings.getByRole('group', { name: 'calendars the coach reads' })).toBeVisible()
  expect(trouble.pageErrors).toEqual([])
})

test('a calendar gone quiet says how to sign in again', async ({ page }) => {
  await page.route('**/google-cal.json*', async (route) => {
    const res = await route.fetch()
    const body = await res.json()
    body.fetched_at = new Date(Date.now() - 5 * 86_400_000).toISOString()
    await route.fulfill({ response: res, json: body })
  })
  await page.goto('/#/settings/connections')
  const card = settingsRegion(page).getByRole('region', { name: 'Google Calendar' })
  await expect(card.getByText('needs you', { exact: true })).toBeVisible()
  await expect(card.getByText(/Last synced 5 days ago/)).toBeVisible()
  await expect(card.getByText('npm run auth:google').first()).toBeVisible()
  await expect(settingsRegion(page).getByText('3 of 4 connected · 1 needs you')).toBeVisible()
})

test('a "not connected" strip lands on that source\'s card with its steps open', async ({ page }) => {
  await page.route('**/google-cal.json*', (route) => route.fulfill({ status: 404, body: '' }))
  // short enough that the calendar card starts below the fold
  await page.setViewportSize({ width: 1280, height: 480 })
  await openDashboard(page)
  const strip = page.getByText('◆ calendar not connected').locator('..')
  await strip.getByRole('button', { name: 'set up →' }).click()
  await expect(page).toHaveURL(/#\/settings\/connections\/google$/)
  const card = settingsRegion(page).getByRole('region', { name: 'Google Calendar' })
  await expect(card.getByText('not set up', { exact: true })).toBeVisible()
  await expect(card.getByRole('button', { name: 'Hide setup steps' })).toBeVisible()
  await expect(card.getByText('npm run auth:google')).toBeVisible()
  await expect(card).toBeInViewport()
  // choosing another tab afterwards keeps focus on that tab
  await settingsTab(page, 'Connections').focus()
  await page.keyboard.press('ArrowUp')
  await expect(settingsTab(page, 'Calendar')).toBeFocused()
  await page.waitForTimeout(100)
  await expect(settingsTab(page, 'Calendar')).toBeFocused()
})

test('settings fits a phone: the tabs become a row, nothing scrolls sideways', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 })
  for (const tab of ['athlete', 'goals', 'notes', 'calendar', 'connections']) {
    await page.goto(`/#/settings/${tab}`)
    await expect(settingsRegion(page)).toBeVisible()
    await expect(settingsRegion(page).getByText(/loading…|checking…/)).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), tab).toBe(true)
  }
})

test('a save the server refuses over a field on another tab shows that tab', async ({ page }) => {
  await page.goto('/#/settings/notes')
  const settings = settingsRegion(page)
  await settings.getByLabel('new note text').fill('refused-note-test')
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue()
    await route.fulfill({ status: 400, json: { error: 'calendar.childcare_markers: "kid duty" contains a space — markers match single words in event titles' } })
  })
  await settings.getByRole('button', { name: 'save', exact: true }).click()
  await expect(settingsTab(page, 'Calendar')).toHaveAttribute('aria-selected', 'true')
  await expect(settings.getByRole('status').getByText(/"kid duty" contains a space/)).toBeVisible()
  // nothing was lost: the draft note is still there to save
  await settingsTab(page, 'Coach notes · unsaved').click()
  await expect(settings.getByLabel('new note text')).toHaveValue('refused-note-test')
})

test('a draft saved before a failed calendar sync becomes a listed note, not a draft that could delete it', async ({ page }) => {
  await page.route('**/api/calendar-sync', (route) => route.fulfill({ json: { ok: false, error: 'token expired' } }))
  await page.goto('/#/settings/calendar')
  const settings = settingsRegion(page)
  await settings.getByRole('group', { name: 'calendars the coach reads' }).getByRole('checkbox', { name: 'Family' }).check()
  await settingsTab(page, 'Coach notes').click()
  await settings.getByLabel('new note text').fill('sync-fail-note-test')
  await settings.getByRole('button', { name: 'save', exact: true }).click()
  await expect(settings.getByRole('status').getByText(/the calendar did not sync: token expired/)).toBeVisible()
  await expect(settings.getByLabel('new note text')).toHaveValue('')
  await expect(settings.locator('textarea', { hasText: 'sync-fail-note-test' })).toHaveCount(1)
  await page.unroute('**/api/calendar-sync')
  // clean up: delete it and save (the calendar change goes out too, and syncs)
  const card = settings.locator('div', { has: page.locator('textarea', { hasText: 'sync-fail-note-test' }) }).last()
  await card.getByRole('button', { name: 'delete' }).click()
  await settings.getByRole('button', { name: 'save', exact: true }).click()
  await expect(settings.getByRole('status').getByText('saved ✓')).toBeVisible()
  expect((await stored(page)).context.temporary.some((t: { text: string }) => t.text === 'sync-fail-note-test')).toBe(false)
})

test('a save on one tab does not send the goals block it never touched', async ({ page }) => {
  await page.goto('/#/settings/athlete')
  const settings = settingsRegion(page)
  const before = (await stored(page)).weekly_rest_day ?? ''
  await settings.getByLabel('weekly rest day').fill('Tuesday-test')
  const put = page.waitForRequest((r) => r.url().includes('/api/settings') && r.method() === 'PUT')
  await settings.getByRole('button', { name: 'save', exact: true }).click()
  expect((await put).postDataJSON()).not.toHaveProperty('goals')
  await expect(settings.getByRole('status').getByText('saved ✓')).toBeVisible()
  await page.request.put('/api/settings', { data: { preferences: { weekly_rest_day: before } } })
})

test('ungated: a connect result is ignored and there is no account section', async ({ page }) => {
  await page.goto('/?connected=strava#/settings/connections/strava')
  await expect(page.getByRole('region', { name: 'Strava', exact: true })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'account' })).toHaveCount(0)
  await expect(page.getByRole('link', { name: /connect/i })).toHaveCount(0)
})
