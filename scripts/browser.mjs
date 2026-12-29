import { chromium } from 'playwright-core'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
export function browserExecutable() {
  const env = process.env
  if (env.CHROME_PATH) {
    if (!existsSync(env.CHROME_PATH)) throw Error('Invalid CHROME_PATH')
    return env.CHROME_PATH
  }
  const cache = env.PLAYWRIGHT_BROWSERS_PATH || (env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'ms-playwright'))
  const paths = [chromium.executablePath()]
  if (cache && existsSync(cache)) {
    for (const dir of readdirSync(cache)
      .filter(x => /^chromium_headless_shell-\d+$/.test(x))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
      paths.push(join(cache, dir, 'chrome-headless-shell-win64/chrome-headless-shell.exe'))
    }
  }
  for (const prefix of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean)) {
    paths.push(
      join(prefix, 'Google/Chrome/Application/chrome.exe'),
      join(prefix, 'Microsoft/Edge/Application/msedge.exe'),
    )
  }
  return paths.find(p => existsSync(p))
}
export async function browserTest(ctx, { root, sessionId, adapter, profile }) {
  const urls = []
  ctx.emit(ctx.webServer, 'webserver/entry-url', ctx.webServer.getOrigin(), urls)
  const origin = ctx.webServer.getOrigin()
  const url = urls.find(e => e.url.startsWith(origin))?.url
  assert(url, 'missing entry URL')
  const denied = await fetch(origin + '/api/dsh-smart-compact', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ action: 'providers' }),
  })
  assert([401, 403].includes(denied.status), 'unauthenticated endpoint was not blocked ' + denied.status)
  const executablePath = browserExecutable()
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--disable-background-networking', '--disable-sync'],
  })
  const page = await browser.newPage({ viewport: { width: 1320, height: 900 }, locale: 'zh-CN' })
  await page.route('**/*', route => {
    const u = new URL(route.request().url())
    return u.origin === origin || ['blob:', 'data:'].includes(u.protocol) ? route.continue() : route.abort()
  })
  const clean = x => x.replace(/token=[^&\s]+/gi, 'token=hidden').slice(0, 280)
  page.on('pageerror', e => console.error('pageerror', clean(e.message)))
  page.on('console', m => {
    if (m.type() === 'error' || /smart-compact|failed to load/i.test(m.text()))
      console.error('[client]', clean(m.text()))
  })
  page.on('response', r => {
    if (r.url().includes('smart-compact')) console.error('[http]', r.status(), new URL(r.url()).pathname)
  })
  const screenshot = label =>
    page.screenshot({ path: join(root, '.sandbox', profile + '-' + label + '.png') })
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    await page
      .getByRole('button', { name: '继续', exact: true })
      .first()
      .click({ timeout: 10500 })
      .catch(() => {})
    await page
      .getByText('本地压缩测试', { exact: true })
      .first()
      .click({ timeout: 7500 })
      .catch(() => {})
    const button = page.getByRole('button', { name: '智能上下文压缩', exact: true }).first()
    await button.waitFor({ timeout: 6500 }).catch(() => {})
    if (!(await button.isVisible())) {
      const body = await page.locator('body').innerText()
      console.error('DOM', clean(body))
      console.error('session listed', body.includes(sessionId))
    }
    await button.click({ timeout: 4000 })
    const modal = page.getByRole('dialog', { name: '智能上下文压缩' })
    const select = (label, value) =>
      modal.getByLabel(label, { exact: true }).selectOption(value, { timeout: 6000 })
    const btn = name => modal.getByRole('button', { name, exact: true })
    const agent = ctx.agents.get(sessionId)
    const status = () => ctx.smartCompact.getStatus(agent)
    const initial = status().total
    const effort = modal.getByLabel('思考强度', { exact: true })
    await effort.locator('option[value="follow"]').waitFor({ state: 'attached' })
    assert.equal(await effort.inputValue(), 'follow')
    await select('思考强度', 'high')
    assert.equal(await modal.getByLabel('服务商', { exact: true }).inputValue(), '')
    await select('设置范围', 'session')
    await btn('仅保存').click()
    await modal.getByText(/会话设置已保存/).waitFor({ timeout: 4000 })
    assert.equal(ctx.smartCompact.getSettings(agent).route, null)
    assert.equal(ctx.smartCompact.getSettings(agent).followEffort, 'high')
    await btn('重置').click()
    await modal.getByText(/会话设置已重置/).waitFor({ timeout: 4000 })
    await select('设置范围', 'once')
    await select('思考强度', '')
    await select('思考强度', 'follow')
    await select('服务商', 'mock')
    await select('服务商', '')
    await select('思考强度', 'follow')
    await select('服务商', 'mock2')
    const grant = modal.getByRole('checkbox', { name: /允许把脱敏历史/ })
    await grant.waitFor()
    assert(await btn('开始压缩').isDisabled())
    const fallback = modal.getByRole('checkbox', { name: /413/ })
    assert.equal(await fallback.count(), 0)
    await select('设置范围', 'session')
    await grant.check()
    assert(await grant.isChecked())
    const saving = page.waitForRequest(
      req => req.url() === origin + '/api/dsh-smart-compact' && req.postDataJSON()?.action === 'save',
    )
    await btn('仅保存').click()
    const payload = (await saving).postDataJSON()
    assert.equal(payload.sessionId === sessionId, true, 'Web selected a different session')
    assert.equal(payload.scope, 'session')
    assert.equal(payload.options?.allowCrossProvider, true, 'Consent missing from save request')
    await modal.getByText(/会话设置已保存/).waitFor({ timeout: 4000 })
    assert.equal(ctx.smartCompact.getSettings(agent).allowCrossProvider, true)
    await btn('撤销跨服务商授权').click({ timeout: 3500 })
    await modal.getByText(/已撤销/).waitFor({ timeout: 4000 })
    assert.equal(ctx.smartCompact.getSettings(agent).route, null)
    assert.equal(ctx.smartCompact.getSettings(agent).allowCrossProvider, false)
    assert.equal(await fallback.isChecked(), false)
    await fallback.check()
    await modal.getByText(/多次.*计费/).waitFor({ timeout: 3000 })
    await select('服务商', 'mock')
    await select('压缩后目标', '25')
    await btn('仅保存').click()
    await modal.getByText(/会话设置已保存/).waitFor({ timeout: 4000 })
    assert.equal(ctx.smartCompact.getSettings(agent).target, 25)
    assert.equal(ctx.smartCompact.getSettings(agent).compactOnPayloadTooLarge, true)
    await select('设置范围', 'global')
    assert.equal(await fallback.isChecked(), false)
    await select('设置范围', 'session')
    assert.equal(await fallback.isChecked(), true)
    assert.equal(ctx.smartCompact.getSettings(agent).allowCrossProvider, false)
    await btn('重置').click()
    await modal.getByText(/会话设置已重置/).waitFor({ timeout: 4000 })
    assert.equal(ctx.smartCompact.getSettings(agent).target, 20)
    assert.equal(ctx.smartCompact.getSettings(agent).compactOnPayloadTooLarge, false)
    await select('设置范围', 'global')
    await select('压缩后目标', '30')
    await btn('仅保存').click()
    await modal.getByText(/全局设置已保存/).waitFor({ timeout: 4000 })
    assert.equal(ctx.smartCompact.getSettings(agent).target, 30)
    await btn('重置').click()
    await modal.getByText(/全局设置已重置/).waitFor({ timeout: 4000 })
    await select('服务商', 'mock2')
    await grant.check()
    await fallback.check()
    await btn('仅保存').click()
    await modal.getByText(/全局设置已保存/).waitFor({ timeout: 4000 })
    assert.equal(ctx.smartCompact.getSettings(agent).allowCrossProvider, true)
    await select('设置范围', 'session')
    await select('压缩后目标', '25')
    await btn('仅保存').click()
    await modal.getByText(/会话设置已保存/).waitFor({ timeout: 4000 })
    await select('设置范围', 'global')
    await btn('重置').click()
    await modal.getByText(/全局设置已重置/).waitFor({ timeout: 4000 })
    const inherited = ctx.smartCompact.getSettings(agent)
    assert.equal(inherited.allowCrossProvider, false, 'Do not copy inherited consent')
    assert.equal(inherited.compactOnPayloadTooLarge, false, 'Do not copy inherited opt-in')
    assert.equal(inherited.target, 25)
    await select('设置范围', 'session')
    await btn('重置').click()
    await modal.getByText(/会话设置已重置/).waitFor({ timeout: 4000 })
    await select('设置范围', 'once')
    await select('服务商', 'mock')
    await select('压缩模型', 'demo/summary')
    await select('思考强度', 'high')
    assert.deepEqual(
      await modal
        .getByLabel('思考强度', { exact: true })
        .locator('option')
        .evaluateAll(opts => opts.map(o => o.value)),
      ['', 'medium', 'high', 'max'],
    )
    await select('压缩方式', 'deep')
    await modal.getByText('预估用量', { exact: true }).click()
    await modal.getByText(/预计首轮输入/).waitFor({ timeout: 5000 })
    assert.equal(adapter.calls.length, 0)
    await screenshot('preview')
    await page.setViewportSize({ width: 375, height: 720 })
    await page.emulateMedia({ colorScheme: 'dark' })
    assert(await modal.evaluate(d => d.scrollWidth <= d.clientWidth + 1))
    await screenshot('mobile')
    await page.setViewportSize({ width: 1320, height: 900 })
    await page.emulateMedia({ colorScheme: 'light' })
    adapter.hold = true
    try {
      await btn('开始压缩').click()
      await btn('停止压缩').waitFor({ timeout: 5000 })
      for (let i = 0; i < 100 && !adapter.calls.length; i++) await new Promise(r => setTimeout(r, 20))
      assert(adapter.calls.length > 0)
      await btn('停止压缩').click()
      await modal.getByText(/压缩已取消/).waitFor({ timeout: 5000 })
      assert.equal(await modal.locator('.sc-danger').count(), 0, 'Cancellation is a normal result')
      await btn('开始压缩').waitFor({ timeout: 6000 })
      assert.equal(status().total, initial)
      assert.equal(status().running, false)
      assert(adapter.calls.every(q => q.signal.aborted))
    } finally {
      adapter.hold = false
    }
    adapter.calls.length = 0
    await modal.getByText('开始压缩', { exact: true }).click()
    await modal.getByText(/压缩完成/).waitFor({ timeout: 10000 })
    await screenshot('success')
    assert.equal(ctx.smartCompact.getSettings(agent).route, null)
    await modal.getByRole('button', { name: '关闭' }).click()
    assert.equal(await modal.count(), 0)
  } catch (e) {
    await screenshot('error').catch(() => {})
    console.error('DOM before failure', clean((await page.locator('body').innerText()).slice(-480)))
    throw e
  } finally {
    await browser.close()
  }
}
