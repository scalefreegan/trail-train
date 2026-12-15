import fs from 'node:fs/promises'
import path from 'node:path'
import { test, expect, type Page } from './trail-train'

/**
 * Settings → Calendar lists every calendar the account can see (the last
 * sync writes them into google-cal.json) and lets each be switched on or off.
 * The switches write config/profile.json's calendar_ids — the list
 * scripts/sync-google-cal.mjs reads — and nothing else decides it.
 */

const profilePath = () => {
  const root = process.env.TRAIL_TEST_PROJECT_ROOT
  if (!root) throw new Error('TRAIL_TEST_PROJECT_ROOT is unset — global setup did not run')
  return path.join(root, 'config', 'profile.json')
}
/** Settings, on the Calendar tab. */
async function openCalendarSettings(page: Page) {
  await page.goto('/')
  await page.getByRole('button', { name: /settings/i }).click()
  await page.getByRole('tab', { name: 'Calendar', exact: true }).click()
  return page.getByRole('region', { name: 'Settings', exact: true })
}
const saved = (settings: ReturnType<Page['getByRole']>) => settings.getByRole('status').getByText('saved ✓')

const readIds = async () => JSON.parse(await fs.readFile(profilePath(), 'utf8')).calendar_ids as string[]

test.describe.configure({ mode: 'serial' })

// the project root is shared with every other spec — leave it as found
let original = ''
test.beforeAll(async () => { original = await fs.readFile(profilePath(), 'utf8') })
test.afterAll(async () => { await fs.writeFile(profilePath(), original) })

test('each account calendar is a switch; switching one on and another off is what the sync will read', async ({ page, trouble }) => {
  const settings = await openCalendarSettings(page)
  const group = settings.getByRole('group', { name: 'calendars the coach reads' })

  const own = group.getByRole('checkbox', { name: /My calendar/ })
  const family = group.getByRole('checkbox', { name: 'Family' })
  const work = group.getByRole('checkbox', { name: 'Work' })
  await expect(group.getByRole('checkbox')).toHaveCount(3)
  // profile.json says "primary" — that is the account's own calendar
  await expect(own).toBeChecked()
  await expect(family).not.toBeChecked()
  await expect(work).not.toBeChecked()
  // the only calendar that is on cannot be switched off
  await expect(own).toBeDisabled()

  await family.check()
  await expect(own).toBeEnabled()
  await own.uncheck()
  await expect(family).toBeDisabled()

  // the fixture's "kid duty" marker has a space, which the dialog refuses to
  // save — take it off so the save goes through
  await settings.getByRole('button', { name: 'kid duty ×' }).click()
  // the first calendar sync after the save fails: the save stands, the
  // page keeps the edit unsaved and says so, and saving again retries the sync
  let syncs = 0
  await page.route('**/api/calendar-sync', async (route) => {
    syncs += 1
    if (syncs === 1) await route.fulfill({ json: { ok: false, error: 'token expired' } })
    else await route.continue()
  })
  await settings.getByRole('button', { name: 'save', exact: true }).click()
  await expect(settings.getByRole('status').getByText(/saved, but the calendar did not sync: token expired/)).toBeVisible()
  await expect.poll(readIds).toEqual(['fixture-family-calendar'])
  await expect(page.getByRole('tab', { name: 'Calendar · unsaved' })).toBeVisible()
  await settings.getByRole('button', { name: 'save', exact: true }).click()
  await expect(saved(settings)).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Calendar', exact: true })).toBeVisible()
  expect(syncs).toBe(2)
  expect(trouble.pageErrors).toEqual([])
})

test('a save that never touched the switches leaves the list alone; an empty list is refused', async ({ page, request }) => {
  const before = await readIds()
  const get = await (await request.get('/api/settings')).json()
  // the suite's server is not behind the accounts gate (no TRAIL_GATED)
  expect(get.gated).toBe(false)
  expect(get.calendar.calendar_ids).toEqual(before)
  expect(get.calendar.available).toHaveLength(3)

  const calendar = { childcare_markers: [], calendar_keywords: get.calendar.calendar_keywords }
  const untouched = await request.put('/api/settings', { data: { calendar } })
  expect(untouched.status()).toBe(200)
  expect(await readIds()).toEqual(before)

  const empty = await request.put('/api/settings', { data: { calendar: { ...calendar, calendar_ids: [] } } })
  expect(empty.status()).toBe(400)
  expect((await empty.json()).error).toMatch(/at least one calendar/)
  expect(await readIds()).toEqual(before)

  // a calendar the account list does not carry still gets a row to switch off
  const extra = await request.put('/api/settings', { data: { calendar: { ...calendar, calendar_ids: ['primary', 'fixture-shared-calendar'] } } })
  expect(extra.status()).toBe(200)
  const group = (await openCalendarSettings(page)).getByRole('group', { name: 'calendars the coach reads' })
  await expect(group.getByRole('checkbox')).toHaveCount(4)
  await expect(group.getByRole('checkbox', { name: /fixture-shared-calendar/ })).toBeChecked()
})

test('"primary" and the account\'s own id are one calendar: stored once, one row, and it is the last one on', async ({ page, request }) => {
  const calendar = { childcare_markers: [], calendar_keywords: {} }
  const both = await request.put('/api/settings', { data: { calendar: { ...calendar, calendar_ids: ['primary', 'fixture-own-calendar', 'primary'] } } })
  expect(both.status()).toBe(200)
  expect(await readIds()).toEqual(['primary'])

  // a hand-edited file can still hold both — the dialog reads them as one
  const profile = JSON.parse(await fs.readFile(profilePath(), 'utf8'))
  profile.calendar_ids = ['primary', 'fixture-own-calendar']
  await fs.writeFile(profilePath(), JSON.stringify(profile, null, 2))

  const settings = await openCalendarSettings(page)
  const group = settings.getByRole('group', { name: 'calendars the coach reads' })
  await expect(group.getByRole('checkbox')).toHaveCount(3)
  await expect(group.getByRole('checkbox', { name: /My calendar/ })).toBeChecked()
  await expect(group.getByRole('checkbox', { name: /My calendar/ })).toBeDisabled()
  await expect(group.getByText('at least one stays on')).toBeVisible()

  // switching one on and back off is not a change: the save sends no list
  await group.getByRole('checkbox', { name: 'Work' }).check()
  await group.getByRole('checkbox', { name: 'Work' }).uncheck()
  let synced = false
  page.on('request', (r) => { if (r.url().includes('/api/calendar-sync')) synced = true })
  const put = page.waitForRequest((r) => r.url().includes('/api/settings') && r.method() === 'PUT')
  await settings.getByRole('button', { name: 'save', exact: true }).click()
  expect((await put).postDataJSON().calendar).not.toHaveProperty('calendar_ids')
  expect(await readIds()).toEqual(['primary', 'fixture-own-calendar'])
  // and nothing the calendar sync reads moved, so no sync was spent
  await expect(saved(settings)).toBeVisible()
  expect(synced).toBe(false)
})
