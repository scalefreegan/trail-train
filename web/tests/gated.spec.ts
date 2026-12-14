import fs from 'node:fs/promises'
import path from 'node:path'
import { test, expect, type Page } from './trail-train'
import { makeProjectRoot, startServer } from './launch.mjs'

/**
 * Behind the accounts gate (TRAIL_GATED=1): Connect buttons in place of the
 * terminal steps, the account section, and what happens when the session ends.
 * A second server on its own root; the gate itself is route-mocked, and no
 * resync or chat request reaches the server.
 */

declare global {
  interface Window { __TRAIL_GATED__?: boolean }
}

let base = ''
let root = ''
let stop: () => Promise<void> = async () => {}

test.beforeAll(async () => {
  root = await makeProjectRoot()
  // no ring snapshot: the "never synced" side of the cards
  await fs.rm(path.join(root, 'web', 'public', 'oura.json'))
  const server = await startServer({ root, extraEnv: { TRAIL_GATED: '1' } })
  base = server.baseURL
  stop = server.stop
})
test.afterAll(async () => {
  await stop()
  await fs.rm(root, { recursive: true, force: true })
})

type Gate = { linked?: Record<string, boolean>; unavailable?: string[]; owner?: boolean; calls: string[] }

/** Stand in for gate/app.mjs: its JSON endpoints, and a stub sign-in page. */
async function mockGate(page: Page, { linked = {}, unavailable = [], owner = false, calls }: Gate) {
  // what the dev server writes into the page when gated
  await page.addInitScript(() => {
    window.__TRAIL_GATED__ = true
    // this browser is already theirs, so nothing the harness stored is wiped
    if (localStorage.getItem('trail-train.person') == null) localStorage.setItem('trail-train.person', 'ui-runner@example.com')
  })
  await page.route('**/__gate/**', async (route) => {
    const url = new URL(route.request().url())
    calls.push(`${route.request().method()} ${url.pathname}${url.search}`)
    if (url.pathname === '/__gate/me') {
      return route.fulfill({ json: { email: 'ui-runner@example.com', owner, dailyAgentRuns: 10 } })
    }
    if (url.pathname === '/__gate/connections') {
      return route.fulfill({
        json: Object.fromEntries(['strava', 'oura', 'google'].map((s) => [s, {
          connected: !!linked[s], available: !unavailable.includes(s),
        }])),
      })
    }
    if (url.pathname === '/__gate/logout') return route.fulfill({ json: { ok: true } })
    return route.fulfill({ contentType: 'text/html', body: '<title>ui sign in</title><h1>ui sign in</h1>' })
  })
}

const card = (page: Page, name: string) => page.getByRole('region', { name, exact: true })

test('connections offer Connect and Reconnect instead of terminal steps', async ({ page, trouble }) => {
  await mockGate(page, { linked: { strava: true }, calls: [] })
  await page.goto(`${base}/#/settings/connections`)

  await expect(card(page, 'Strava').getByRole('link', { name: 'Reconnect Strava' }))
    .toHaveAttribute('href', '/__gate/connect/strava')
  await expect(card(page, 'Oura ring').getByRole('link', { name: 'Connect Oura' }))
    .toHaveAttribute('href', '/__gate/connect/oura')
  await expect(card(page, 'Google Calendar').getByRole('link', { name: 'Connect Google Calendar' }))
    .toHaveAttribute('href', '/__gate/connect/google')

  // a snapshot with no linked account behind it is not "connected"
  await expect(card(page, 'Google Calendar')).toContainText('not linked')
  await expect(card(page, 'Strava')).not.toContainText('not linked')

  const panel = page.getByRole('tabpanel')
  await expect(panel).not.toContainText(/npm run|\.config\/|terminal|claude -p/)
  await expect(panel.getByRole('button', { name: /setup steps/ })).toHaveCount(0)
  expect(trouble.pageErrors).toEqual([])
})

test('a linked source with nothing pulled yet says so', async ({ page }) => {
  await mockGate(page, { linked: { oura: true }, calls: [] })
  await page.goto(`${base}/#/settings/connections`)
  const oura = card(page, 'Oura ring')
  await expect(oura).toContainText('not synced yet')
  await expect(oura).toContainText('Linked, with nothing pulled yet. Resync from the top bar.')
  await expect(oura.getByRole('link', { name: 'Reconnect Oura' })).toBeVisible()
})

test('coming back from a connect says how it went on that card and cleans the address', async ({ page }) => {
  await mockGate(page, { calls: [] })
  await page.goto(`${base}/?connected=google#/settings/connections/google`)
  await expect(card(page, 'Google Calendar').getByRole('alert'))
    .toHaveText('Google Calendar is connected. Resync from the top bar to pull your data.')
  await expect(page).toHaveURL(`${base}/#/settings/connections/google`)

  await page.goto(`${base}/?connect_error=strava&reason=denied#/settings/connections/strava`)
  await expect(card(page, 'Strava').getByRole('alert')).toHaveText('Strava was not connected: access was declined.')
  await expect(page.getByRole('alert')).toHaveCount(1)
  await expect(page).toHaveURL(`${base}/#/settings/connections/strava`)
  await page.reload()
  await expect(card(page, 'Strava')).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('a reconnect that did not take says the old link still works, not that it is gone', async ({ page }) => {
  await mockGate(page, { linked: { strava: true }, calls: [] })
  await page.goto(`${base}/?connect_error=strava&reason=denied#/settings/connections/strava`)
  const strava = card(page, 'Strava')
  await expect(strava.getByRole('alert'))
    .toHaveText('Strava was not reconnected: access was declined. Your existing link still works.')
  await expect(strava).toContainText('Strava account linked.')
  await expect(strava).not.toContainText('was not connected')
})

test('a provider the owner has not set up is not offered', async ({ page }) => {
  await mockGate(page, { unavailable: ['oura', 'google'], calls: [] })
  await page.goto(`${base}/#/settings/connections`)
  const oura = card(page, 'Oura ring')
  await expect(oura).toContainText('not available')
  await expect(oura).toContainText('Not available on this Trail Train yet — ask its owner.')
  await expect(oura.getByRole('link')).toHaveCount(0)
  // synced before: the data stays, with no way offered to reconnect
  const calendar = card(page, 'Google Calendar')
  await expect(calendar).toContainText('Not available on this Trail Train yet — ask its owner.')
  await expect(calendar).not.toContainText(/connect again|reconnect/i)
  await expect(calendar.getByRole('link')).toHaveCount(0)
  await expect(card(page, 'Strava').getByRole('link', { name: 'Connect Strava' })).toBeVisible()
})

test('the today view offers the same button where it says the ring is missing', async ({ page }) => {
  await mockGate(page, { calls: [] })
  await page.goto(`${base}/`)
  await page.getByRole('tablist', { name: 'view' }).getByRole('tab', { name: /today/i }).click()
  const notice = page.getByRole('group', { name: 'ring connection' })
  await notice.getByRole('button', { name: /show how to connect/i }).click()
  await expect(notice.getByRole('link', { name: 'Connect Oura' })).toHaveAttribute('href', '/__gate/connect/oura')
  await expect(notice).not.toContainText(/npm run|terminal/)
})

test('the owner is sent to the gate page that says what is missing', async ({ page }) => {
  await mockGate(page, { unavailable: ['oura'], owner: true, calls: [] })
  await page.goto(`${base}/#/settings/connections`)
  const oura = card(page, 'Oura ring')
  await expect(oura).toContainText('Not available on this Trail Train yet. Set up Oura')
  await expect(oura).not.toContainText('ask its owner')
  await expect(oura.getByRole('link', { name: 'Set up Oura' })).toHaveAttribute('href', '/__gate/connect/oura')
})

test('the owner behind the gate keeps the commands and file names, beside the buttons', async ({ page }) => {
  await mockGate(page, { owner: true, linked: { strava: true }, calls: [] })
  await page.route('**/coach.json*', (route) => route.fulfill({ status: 404, json: {} }))
  await page.goto(`${base}/#/settings/connections`)
  const panel = page.getByRole('tabpanel')
  const oura = card(page, 'Oura ring')
  await expect(oura.getByRole('link', { name: 'Connect Oura' })).toBeVisible()
  await expect(panel).toContainText('this machine')
  // an unused source opens its steps by itself
  await expect(oura).toContainText('npm run auth:oura')
  const coach = card(page, 'Claude coach')
  await expect(coach).toContainText('npm run coach')

  await page.goto(`${base}/#/settings/athlete`)
  await expect(page.getByRole('tabpanel')).toContainText('config/profile.json')
  await page.goto(`${base}/#/settings/goals`)
  await expect(page.getByRole('tabpanel')).toContainText('(config/goals.json)')

  await page.goto(`${base}/`)
  await page.getByRole('tablist', { name: 'view' }).getByRole('tab', { name: /training/i }).click()
  await expect(page.locator('aside')).toContainText('npm run coach')
})

test('a friend sees no file names in settings or the coach rail', async ({ page }) => {
  await mockGate(page, { calls: [] })
  await page.route('**/coach.json*', (route) => route.fulfill({ status: 404, json: {} }))
  for (const tab of ['athlete', 'goals', 'connections']) {
    await page.goto(`${base}/#/settings/${tab}`)
    await expect(page.getByRole('tabpanel')).toBeVisible()
    await expect(page.getByRole('tabpanel')).not.toContainText(/config\/|npm run|claude -p/)
  }
  await page.goto(`${base}/`)
  await page.getByRole('tablist', { name: 'view' }).getByRole('tab', { name: /training/i }).click()
  await expect(page.locator('aside')).toContainText('hit resync in the top bar')
  await expect(page.locator('aside')).not.toContainText(/npm run|claude -p/)
})

test('the today view offers no steps for a provider that cannot be connected', async ({ page }) => {
  await mockGate(page, { unavailable: ['oura'], calls: [] })
  await page.goto(`${base}/`)
  await page.getByRole('tablist', { name: 'view' }).getByRole('tab', { name: /today/i }).click()
  const notice = page.getByRole('group', { name: 'ring connection' })
  await expect(notice).toContainText('Not available on this Trail Train yet — ask its owner.')
  await expect(notice).toContainText('Not available')
  await expect(notice.getByRole('button', { name: /show how to/i })).toHaveCount(0)
  await expect(notice.getByRole('link')).toHaveCount(0)
})

test('a stale calendar points at settings, not at a script', async ({ page }) => {
  await mockGate(page, { calls: [] })
  await page.route('**/google-cal.json*', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), fetched_at: '2020-01-01T00:00:00Z' } })
  })
  await page.goto(`${base}/`)
  await page.getByRole('tablist', { name: 'view' }).getByRole('tab', { name: /training/i }).click()
  const stale = page.getByRole('link', { name: /reconnect google/ })
  await expect(stale).toHaveAttribute('href', '#/settings/connections/google')
  await expect(stale).toHaveAttribute('title', /Settings → Connections/)
  await expect(stale).not.toHaveAttribute('title', /node scripts/)
})

test('the account section signs out', async ({ page }) => {
  const calls: string[] = []
  await mockGate(page, { calls })
  await page.goto(`${base}/#/settings/athlete`)
  const account = page.getByRole('region', { name: 'account' })
  await expect(account).toContainText('ui-runner@example.com')
  await expect(account).toContainText('10 AI runs a day')
  await account.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(`${base}/__gate/login`)
  expect(calls).toContain('POST /__gate/logout')
})

test('a session that has ended goes to sign-in and remembers the place', async ({ page }) => {
  await mockGate(page, { calls: [] })
  await page.route('**/api/settings*', (route) => route.fulfill({ status: 401, json: { code: 'signed_out' } }))
  await page.goto(`${base}/#/settings/goals`)
  await expect(page).toHaveURL(`${base}/__gate/login?next=${encodeURIComponent('/#/settings/goals')}`)
})

test('a spent daily allowance is said on the resync and in the chat', async ({ page }) => {
  const message = "Today's AI allowance is used up — it resets at midnight."
  const sse = (events: [string, unknown][]) => ({
    contentType: 'text/event-stream',
    body: events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(''),
  })
  await mockGate(page, { calls: [] })
  await page.route('**/api/refresh', (route) => route.fulfill(sse([
    ['step', { id: 'coach', status: 'start', label: 'running coach' }],
    ['log', { id: 'coach', line: `✗ ${message}`, stream: 'err' }],
    ['step', { id: 'coach', status: 'error' }],
    ['done', { ok: false, failed_at: 'coach' }],
  ])))
  await page.route('**/api/chat', (route) => route.fulfill(sse([['error', { message }], ['done', { ok: false }]])))

  await page.goto(`${base}/#/settings/connections`)
  // both mocked above: nothing syncs and nothing spawns
  await page.getByRole('button', { name: /resync/ }).click()
  await expect(page.getByText('coach failed · AI allowance used up')).toBeVisible()
  await expect(card(page, 'Claude coach')).toContainText(message)
  // the coach rail sits beside the views, not beside settings
  await page.getByRole('tablist', { name: 'view' }).getByRole('tab', { name: /training/i }).click()
  await expect(page.getByText(`No new readout: ${message}`)).toBeVisible()

  await page.locator('#coach-input').fill('ui question')
  await page.locator('#coach-input').press('Enter')
  await expect(page.getByText(message, { exact: true }).last()).toBeVisible()
})

test('no terminal commands are left on the training view', async ({ page }) => {
  await mockGate(page, { calls: [] })
  await page.route('**/coach.json*', (route) => route.fulfill({ status: 404, body: '' }))
  await page.route('**/strava.json*', (route) => route.fulfill({ status: 500, body: '' }))
  await page.goto(`${base}/`)
  await expect(page.getByText('No agent readout for this snapshot yet — hit resync in the top bar.')).toBeVisible()
  await expect(page.locator('body')).not.toContainText(/npm run|claude -p|node scripts/)
})

for (const owner of [true, false]) {
  test(`a synced source whose app is gone is not shown as connected (${owner ? 'owner' : 'friend'})`, async ({ page }) => {
    await mockGate(page, { owner, linked: { strava: true, google: true }, unavailable: ['google'], calls: [] })
    await page.route('**/google-cal.json*', async (route) => {
      const body = await (await route.fetch()).json()
      await route.fulfill({ json: { ...body, fetched_at: new Date().toISOString() } })
    })
    await page.goto(`${base}/#/settings/connections`)
    const calendar = card(page, 'Google Calendar')
    await expect(calendar).toContainText('last synced')
    await expect(calendar).toContainText('not available')
    await expect(calendar).toContainText('it cannot be refreshed until this is set up again')
    await expect(calendar.getByText('connected', { exact: true })).toHaveCount(0)
    if (owner) {
      await expect(calendar.getByRole('link', { name: 'Set up Google Calendar' })).toBeVisible()
      await expect(calendar).not.toContainText('ask its owner')
    } else {
      await expect(calendar).toContainText('ask its owner')
      await expect(calendar.getByRole('link')).toHaveCount(0)
    }
  })
}

test('a new friend\'s today points at connecting Strava, the first step, not at a resync that would fail', async ({ page }) => {
  await mockGate(page, { calls: [] })
  await page.route('**/strava.json*', (route) => route.fulfill({ status: 404, body: '' }))
  await page.route('**/coach.json*', (route) => route.fulfill({ status: 404, body: '' }))
  await page.goto(`${base}/`)
  await page.getByRole('tablist', { name: 'view' }).getByRole('tab', { name: /today/i }).click()
  const lede = page.locator('.today-lede')
  await expect(lede).toContainText('Connect Strava first, so the coach has your runs to read')
  await expect(lede).not.toContainText('Resync to have the coach read your training')
  await lede.getByRole('link', { name: 'Settings → Connections → Strava' }).click()
  await expect(page).toHaveURL(`${base}/#/settings/connections/strava`)
  await expect(card(page, 'Strava').getByRole('link', { name: 'Connect Strava' })).toBeVisible()
})

test('a friend who has linked Strava but not resynced is told to resync, not to connect', async ({ page }) => {
  await mockGate(page, { linked: { strava: true }, calls: [] })
  await page.route('**/strava.json*', (route) => route.fulfill({ status: 404, body: '' }))
  await page.route('**/coach.json*', (route) => route.fulfill({ status: 404, body: '' }))
  await page.goto(`${base}/`)
  await page.getByRole('tablist', { name: 'view' }).getByRole('tab', { name: /today/i }).click()
  const lede = page.locator('.today-lede')
  await expect(lede).toContainText('Strava is linked, with nothing pulled in yet. Resync to bring your runs in')
  await expect(lede).not.toContainText('Connect Strava first')
})

test('today says a calendar linked at the gate but not yet pulled is linked, as its settings card does', async ({ page }) => {
  await mockGate(page, { linked: { google: true }, calls: [] })
  await page.route('**/google-cal.json*', (route) => route.fulfill({ status: 404, body: '' }))
  await page.goto(`${base}/`)
  await page.getByRole('tablist', { name: 'view' }).getByRole('tab', { name: /today/i }).click()
  const notice = page.getByRole('group', { name: 'calendar connection' })
  await expect(notice).toContainText('Google Calendar is linked, with nothing pulled in yet. Resync to bring it in.')
  await expect(notice).toContainText('Not synced yet')
  await expect(notice).not.toContainText('No calendar is connected')
  await expect(notice.getByRole('button', { name: 'Resync now' })).toBeVisible()
})

test('a reconnect that did not take, on a link that is not syncing, does not say the link still works', async ({ page }) => {
  await mockGate(page, { linked: { google: true }, calls: [] })
  await page.route('**/google-cal.json*', (route) => route.fulfill({ status: 404, body: '' }))
  await page.goto(`${base}/?connect_error=google&reason=denied#/settings/connections/google`)
  await expect(card(page, 'Google Calendar').getByRole('alert'))
    .toHaveText('Google Calendar was not reconnected: access was declined. The link from before is still on file.')
})

test('a resync the server refuses outright says why in the top bar', async ({ page }) => {
  const why = 'Your Trail Train storage is full (1.0 GB of 1.0 GB). Ask the owner.'
  await mockGate(page, { calls: [] })
  await page.route('**/api/refresh', (route) => route.fulfill({ status: 507, json: { error: why } }))
  await page.goto(`${base}/#/settings/connections`)
  await page.getByRole('button', { name: /resync/ }).click()
  await expect(page.getByText(`· resync refused: ${why}`)).toBeVisible()
})
