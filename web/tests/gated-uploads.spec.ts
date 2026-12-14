import fs from 'node:fs/promises'
import { test, expect, MM, openSwitcher, raceAction, type Page } from './trail-train'
import { makeProjectRoot, startServer } from './launch.mjs'

/**
 * A friend's backend deletes an upload once a request has used it, and answers
 * the upload with a path inside their own root (relative). The dialogs must not
 * send that path again: they drop it and ask for the file. The owner's paths
 * are absolute and stay.
 *
 * Every endpoint that could spend an agent run or write a race is stood in for.
 */

let base = ''
let root = ''
let stop: () => Promise<void> = async () => {}

test.beforeAll(async () => {
  root = await makeProjectRoot()
  const server = await startServer({ root })
  base = server.baseURL
  stop = server.stop
})
test.afterAll(async () => {
  await stop()
  await fs.rm(root, { recursive: true, force: true })
})

const FRIEND_PATH = '.trail/uploads/trail-train-intake-upload-x'
const sse = (events: [string, unknown][]) => ({
  status: 200,
  contentType: 'text/event-stream',
  body: events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(''),
})
const failed = sse([['error', { message: 'fixui agent gave up' }], ['done', { ok: false, error: 'fixui agent gave up' }]])

/** Uploads answer with `dir/<name>`. */
async function standIns(page: Page, dir: string) {
  await page.route('**/api/race-intake/upload', (route) => {
    const name = decodeURIComponent(route.request().headers()['x-filename'])
    return route.fulfill({ json: { name, path: `${dir}/${name}`, bytes: 2048 } })
  })
}

const file = (name: string) => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.from('fixui') })

/** The app with the 100-miler on screen, as the one being trained for. */
async function openApp(page: Page) {
  expect((await page.request.post(`${base}/api/race/activate`, { data: { slug: MM.slug, mode: 'train' } })).ok()).toBe(true)
  await page.goto(`${base}/`)
}

async function openNewRace(page: Page) {
  await openApp(page)
  const menu = await openSwitcher(page)
  await menu.getByRole('menuitem', { name: /New race…/ }).click()
  return page.getByRole('dialog', { name: 'new race' })
}

test('a new race whose run failed asks for the used files again, also after reopening', async ({ page }) => {
  await standIns(page, FRIEND_PATH)
  const sent: string[][] = []
  await page.route('**/api/race-intake', (route) => {
    sent.push((route.request().postDataJSON() as { uploads: { path: string }[] }).uploads.map((u) => u.path))
    return route.fulfill(failed)
  })
  let dialog = await openNewRace(page)
  await dialog.getByPlaceholder('https://www.sanjuansoftie.com/').fill('https://example.com/fixui')
  await dialog.getByLabel('uploads · PDF, GPX, KML, HTML').setInputFiles(file('manual.pdf'))
  await expect(dialog.getByRole('button', { name: 'remove' })).toBeVisible()
  const run = () => dialog.getByRole('button', { name: /run|intake/i }).last().click()
  await run()
  await expect(dialog.getByText('fixui agent gave up').first()).toBeVisible()
  await expect(dialog.getByRole('status')).toContainText('Add manual.pdf again')
  await expect(dialog.getByRole('button', { name: 'remove' })).toHaveCount(0)

  await page.reload()
  dialog = await openNewRace(page)
  await expect(dialog.getByRole('status')).toContainText('Add manual.pdf again')
  await run()
  await expect(dialog.getByText('fixui agent gave up').first()).toBeVisible()
  expect(sent).toEqual([[`${FRIEND_PATH}/manual.pdf`], []])

  await dialog.getByLabel('uploads · PDF, GPX, KML, HTML').setInputFiles(file('manual.pdf'))
  await expect(dialog.getByRole('status')).toHaveCount(0)
})

test('a restored draft holding a file that is gone says to add it again, not the server path', async ({ page }) => {
  await standIns(page, FRIEND_PATH)
  await page.route('**/api/race-intake', (route) => route.fulfill({
    status: 400,
    json: { error: `uploads[].path must be a file from /api/race-intake/upload: ${FRIEND_PATH}/old.pdf — an upload is deleted once it has been used; add the file again` },
  }))
  await page.addInitScript((path) => {
    localStorage.setItem('bc.newRaceDraft', JSON.stringify({
      siteUrl: 'https://example.com/fixui', uploads: [{ name: 'old.pdf', path, bytes: 5 }],
    }))
  }, `${FRIEND_PATH}/old.pdf`)
  const dialog = await openNewRace(page)
  await dialog.getByRole('button', { name: /run|intake/i }).last().click()
  await expect(dialog.getByRole('status')).toContainText('Add old.pdf again')
  await expect(dialog.getByRole('button', { name: 'remove' })).toHaveCount(0)
  await expect(dialog).not.toContainText(FRIEND_PATH)
})

test('the owner\'s uploads stay for a retry', async ({ page }) => {
  await standIns(page, '/tmp/fixui-upload')
  await page.route('**/api/race-intake', (route) => route.fulfill(failed))
  const dialog = await openNewRace(page)
  await dialog.getByPlaceholder('https://www.sanjuansoftie.com/').fill('https://example.com/fixui')
  await dialog.getByLabel('uploads · PDF, GPX, KML, HTML').setInputFiles(file('manual.pdf'))
  await dialog.getByRole('button', { name: /run|intake/i }).last().click()
  await expect(dialog.getByText('fixui agent gave up').first()).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'remove' })).toBeVisible()
  await expect(dialog.getByRole('status')).toHaveCount(0)
})

test('a tune-up refused after its GPX was used asks for the file again', async ({ page }) => {
  await standIns(page, FRIEND_PATH)
  const posts: unknown[] = []
  await page.route('**/api/races', (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    posts.push((route.request().postDataJSON() as { gpx?: unknown }).gpx ?? null)
    return route.fulfill({ status: 409, json: { error: 'fixui that name is taken' } })
  })
  await openApp(page)
  await raceAction(page, /Add tune-up…/).click()
  const dialog = page.getByRole('dialog', { name: 'add tune-up' })
  await dialog.getByLabel('name').fill('fixui tune-up')
  await dialog.getByLabel('date').fill(new Date().toISOString().slice(0, 10))
  await dialog.getByLabel('distance mi').fill('31')
  await dialog.getByLabel('gain ft').fill('4000')
  await dialog.getByLabel('course gpx — optional').setInputFiles(file('course.gpx'))
  await expect(dialog.getByText(/course\.gpx · 2 kB/)).toBeVisible()
  const add = dialog.getByRole('button', { name: /^add tune-up$/i })
  await add.click()
  await expect(dialog.getByText('fixui that name is taken')).toBeVisible()
  await expect(dialog.getByRole('status')).toContainText('Add course.gpx again')
  await add.click()
  await expect.poll(() => posts.length).toBe(2)
  expect(posts).toEqual([{ path: `${FRIEND_PATH}/course.gpx` }, null])
})

test('a refresh that used its documents does not send them again', async ({ page }) => {
  await standIns(page, FRIEND_PATH)
  const sent: number[] = []
  await page.route('**/api/race-intake/refresh', (route) => {
    sent.push((route.request().postDataJSON() as { uploads: unknown[] }).uploads.length)
    return route.fulfill(failed)
  })
  await openApp(page)
  await raceAction(page, /Refresh from sources…/).click()
  const dialog = page.getByRole('dialog', { name: new RegExp(`refresh from sources · ${MM.name}`, 'i') })
  await dialog.locator('input[type=file]').setInputFiles(file('manual.pdf'))
  await expect(dialog.getByText('manual.pdf · 2 KB')).toBeVisible()
  const run = dialog.getByRole('button', { name: /refresh|run|re-read/i }).last()
  await run.click()
  await expect(dialog.getByRole('status')).toContainText('Add manual.pdf again')
  await run.click()
  await expect.poll(() => sent.length).toBe(2)
  expect(sent).toEqual([1, 0])
})
