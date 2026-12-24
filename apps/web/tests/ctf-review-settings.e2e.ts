/** Native contest settings over the real Web Host; no model or remote target calls. */
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it, onTestFailed, onTestFinished } from 'vitest'
import { launchWebScaffold } from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

it('saves shared review budgets in the assembled contest page and retains invalid drafts', async () => {
  const anchor = fileURLToPath(new URL('../../../packages/bundle/ze-ctf/package.json', import.meta.url))
  const scaffold = await launchWebScaffold({
    extraOverlayPath: [
      fileURLToPath(new URL('../../../packages/bundle/ze-ctf/cordis.patch.yml', import.meta.url)),
      fileURLToPath(new URL('./pin-browse-picker.overlay.yml', import.meta.url)),
    ],
    extraInstallAnchors: [anchor],
  })
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  onTestFailed(() => saveFailureShot(page, 'web-ctf-review-settings'))
  const workspace = join(scaffold.workspaceCwd, 'contest-settings')
  await mkdir(workspace)
  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  await page.getByRole('button', { name: 'Contest platform', exact: true }).click({ timeout: 20_000 })
  await page.getByLabel('Coordinator workspace', { exact: true }).fill(workspace)
  await page.getByRole('button', { name: 'Load scheduling settings', exact: true }).click()
  const phase = page.getByLabel('Time per phase (minutes)', { exact: true })
  const steps = page.getByLabel('Initial decision-step review threshold', { exact: true })
  await expect.poll(() => phase.inputValue()).toBe('5')
  expect(await steps.inputValue()).toBe('60')
  await phase.fill('10')
  await steps.fill('80')
  await page.getByRole('button', { name: 'Save and apply', exact: true }).click()
  await page.getByText('Saved and applied', { exact: true }).waitFor()
  await phase.scrollIntoViewIfNeeded()
  await page.screenshot({ path: fileURLToPath(new URL('../../../.artifacts/review-settings-wide.png', import.meta.url)) })
  const saved = await readFile(join(workspace, '.ze-scheduler-policy.json'), 'utf8')
  const savedPolicy: unknown = JSON.parse(saved)
  expect(savedPolicy).toMatchObject({ phaseMs: 600_000, initialSteps: 80, maxQuestionCalls: 0 })
  await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('[data-sidebar-drawer][data-sidebar-collapsed]').waitFor({ state: 'attached' })
  const minimum = page.getByLabel('Minimum dynamic step interval', { exact: true })
  await minimum.fill('121')
  await page.getByRole('button', { name: 'Save and apply', exact: true }).click()
  await page.getByRole('alert').waitFor()
  await page.screenshot({ path: fileURLToPath(new URL('../../../.artifacts/review-settings-narrow.png', import.meta.url)) })
  expect(await minimum.inputValue()).toBe('121')
  expect(await readFile(join(workspace, '.ze-scheduler-policy.json'), 'utf8')).toBe(saved)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})
