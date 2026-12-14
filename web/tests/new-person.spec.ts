import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
import { test, expect, openSwitcher } from './trail-train'
import { startServer } from './launch.mjs'
import { ensureRoot } from '../../gate/roots.mjs'

/**
 * A person who has just been let in through the accounts gate: their root is
 * what the gate builds on first sign-in (gate/roots.mjs ensureRoot — config
 * examples, no races, no snapshots), and nothing has synced yet. What they
 * see must be true of them: no made-up sync time or block week, a coach that
 * says what it needs instead of going quiet, and a session the gate ends
 * noticed without a click. The gate itself is route-mocked; nothing reaches a
 * real coach (the chat is refused before any spawn).
 */

declare global {
  interface Window { __TRAIL_GATED__?: boolean; __hmrSocket?: WebSocket }
}

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
let base = ''
let home = ''
let stop: () => Promise<void> = async () => {}

test.beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'trail-train-new-person-'))
  const { root } = await ensureRoot({ home, id: 'abcdef012345', checkout: CHECKOUT })
  const server = await startServer({ root, extraEnv: { TRAIL_GATED: '1' } })
  base = server.baseURL
  stop = server.stop
})
test.afterAll(async () => {
  await stop()
  await fs.rm(home, { recursive: true, force: true })
})

type Gate = { signedIn: boolean; owner: boolean }

/** Stand in for gate/app.mjs, as gated.spec.ts does; flip `signedIn` to end the session. */
async function mockGate(page: Page, gate: Gate = { signedIn: true, owner: false }) {
  await page.addInitScript(() => {
    window.__TRAIL_GATED__ = true
    if (localStorage.getItem('trail-train.person') == null) localStorage.setItem('trail-train.person', 'new@example.com')
  })
  await page.route('**/__gate/**', (route) => {
    const p = new URL(route.request().url()).pathname
    if (p === '/__gate/me') {
      return gate.signedIn
        ? route.fulfill({ json: { email: 'new@example.com', owner: gate.owner, dailyAgentRuns: 3 } })
        : route.fulfill({ status: 401, json: { code: 'signed_out', error: 'Sign in to Trail Train.' } })
    }
    if (p === '/__gate/connections') {
      return route.fulfill({ json: Object.fromEntries(['strava', 'oura', 'google'].map((s) => [s, { connected: false, available: true }])) })
    }
    return route.fulfill({ contentType: 'text/html', body: '<title>np sign in</title><h1>np sign in</h1>' })
  })
  return gate
}

test('the top bar says "not synced yet", with no block week, before the first sync', async ({ page }) => {
  await mockGate(page)
  await page.goto(`${base}/`)
  const bar = page.locator('header').first()
  await expect(bar.locator('.sync-status')).toHaveText('not synced yet')
  await expect(bar).not.toContainText(/synced \d/)
  await expect(bar).not.toContainText(/block week/i)
})

test('the coach says what it needs before the first sync, and flags nothing it cannot know', async ({ page }) => {
  await mockGate(page)
  await page.goto(`${base}/`)
  await expect(page.locator('#coach-input')).toBeVisible()
  await page.locator('#coach-input').fill('how does this week look?')
  await page.locator('#coach-input').press('Enter')
  await expect(page.getByText(
    'The coach needs your training first: connect Strava in Settings → Connections, then resync from the top bar.',
  )).toBeVisible()
  const rail = page.locator('aside')
  await expect(rail).not.toContainText(/sync:strava|npm run|strava\.json/)
  // asked once everything the rail reads has answered (the readout's own
  // "awaiting" state is the last of them), so an absent flag is not just early
  await expect(rail).toContainText('No agent readout for this snapshot yet')
  await expect(page.locator('header').first().locator('.sync-status')).toHaveText(/synced/)
  await expect(rail).not.toContainText(/behind block plan/i)
})

test('a session the gate ends goes to sign-in when the live connection drops, without a click', async ({ page }) => {
  // What the gate does to a person taken off the list: it closes the page's
  // HMR socket and refuses Vite's reconnect pings. The ping is refused here by
  // pointing it at a closed port; the socket is kept so the test can close it.
  // Vite pings from a SharedWorker when it can, out of reach of this patch,
  // and the real server would answer it (Vite then reloads, and the reload
  // signs out on its own) — so there is none, as if the ping were refused.
  await page.addInitScript(() => {
    Object.defineProperty(window, 'SharedWorker', { value: undefined, configurable: true })
    const Real = window.WebSocket
    window.WebSocket = class extends Real {
      constructor(url: string | URL, protocols?: string | string[]) {
        if (protocols === 'vite-ping') { super('ws://127.0.0.1:9/', protocols); return }
        super(url, protocols)
        if (protocols === 'vite-hmr') window.__hmrSocket = this
      }
    } as typeof WebSocket
  })
  const gate = await mockGate(page)
  await page.goto(`${base}/#/settings/goals`)
  await expect(page.getByRole('heading', { name: /goals/i }).first()).toBeVisible()
  await page.waitForFunction(() => window.__hmrSocket?.readyState === WebSocket.OPEN)

  gate.signedIn = false
  await page.evaluate(() => window.__hmrSocket!.close())
  await expect(page).toHaveURL(`${base}/__gate/login?next=${encodeURIComponent('/#/settings/goals')}`, { timeout: 5000 })
})

async function openNewRace(page: Page) {
  await page.goto(`${base}/`)
  const menu = await openSwitcher(page)
  await menu.getByRole('menuitem', { name: /New race…/ }).click()
  return page.getByRole('dialog', { name: 'new race' })
}

test("a friend's race intake says it reads only what it fetches, and shows nobody's race as the example", async ({ page }) => {
  await mockGate(page, { signedIn: true, owner: false })
  const dialog = await openNewRace(page)
  await expect(dialog.getByPlaceholder('https://your-race.example/')).toBeVisible()
  await expect(dialog).toContainText('cannot search the web')
  await expect(dialog).toContainText('A GPX you upload becomes the course.')
  await expect(dialog).not.toContainText("follows this page's own links")
})

test("the owner's race intake keeps its own copy", async ({ page }) => {
  await mockGate(page, { signedIn: true, owner: true })
  const dialog = await openNewRace(page)
  await expect(dialog).toContainText("the intake follows this page's own links")
  await expect(dialog).not.toContainText('cannot search the web')
})
