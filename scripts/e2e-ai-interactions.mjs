// Browser regression on an isolated SQLite file and two named loopback providers.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { launchAi, sampleOperations } from '../test/ai/helpers.mjs'

const out = mkdtempSync(join(tmpdir(), 'modelstudio-ai-interactions-'))
const cache = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'ms-playwright')
const installed = cache && existsSync(cache) ? readdirSync(cache)
  .filter(name => /^chromium-\d+$/.test(name)).sort().reverse()
  .map(name => join(cache, name, 'chrome-win64', 'chrome.exe')).find(existsSync) : undefined
const executablePath = process.env.MODELSTUDIO_CHROMIUM || installed
let clock = Date.now()
const session = await launchAi({ now: () => clock })
const result = { checks: [], browserErrors: [] }
let browser, page
const revisionUrl = session.base + '/api/projects/1/versions/1'
const readVersion = async (url = revisionUrl) => (await fetch(url)).json()
const note = text => { result.checks.push(text); console.log('[AI 交互]', text) }

try {
  await session.createProvider({ name: '隔离测试服务一', isDefault: true })
  const second = await session.createProvider({ name: '隔离测试服务二' })
  browser = await chromium.launch({ executablePath, headless: true })
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(12000)
  page.on('pageerror', error => result.browserErrors.push(error.message))
  await page.goto(session.base)
  const openPanel = async () => {
    await page.waitForFunction(() => window.ModelStudioBridge)
    if (await page.locator('#aiPanel').isHidden()) await page.locator('#aiToggle').click()
    await page.locator('.composerInput').waitFor()
  }
  const waitForRun = async text => {
    await page.locator('.msg-assistant .msgBody').getByText(text, { exact: true }).waitFor()
    await page.locator('.stopBtn').waitFor({ state: 'hidden' })
  }
  const input = page.locator('.composerInput')
  const pickMode = mode => page.getByLabel('对话模式').selectOption(mode)
  const send = async ({ text, confirm = false } = {}) => {
    if (text) await input.fill(text)
    await page.getByRole('button', { name: '发送消息' }).click()
    if (confirm) await page.getByRole('button', { name: '确认并发送' }).click()
  }
  const showChanges = async () => {
    await page.getByRole('button', { name: '历史', exact: true }).click()
    await page.getByRole('button', { name: '变更记录', exact: true }).click()
    await page.locator('.changeHistoryItem').first().waitFor()
  }
  const posts = () => session.fake.state.requests.filter(request => request.method === 'POST')
  const before = await readVersion()
  await openPanel()
  await pickMode('plan')
  await input.fill('PLAN_HISTORY_SENTINEL 评审 @Intent 优先级')
  const requestCount = posts().length
  await input.evaluate(element => {
    element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true }))
    element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
  })
  assert.equal(await page.locator('.sendConfirm').count(), 0)
  assert.equal(posts().length, requestCount)
  assert.match(await input.inputValue(), /PLAN_HISTORY_SENTINEL/)
  session.fake.enqueue({ text: '先增加优先级，再建立联合索引。' })
  await send({ confirm: true })
  await waitForRun('先增加优先级，再建立联合索引。')
  const afterPlan = posts().length
  await page.getByRole('button', { name: '转为 Agent', exact: true }).click()
  assert.equal(await page.getByLabel('对话模式').inputValue(), 'agent')
  assert.match(await input.inputValue(), /先增加优先级，再建立联合索引/)
  assert.equal(posts().length, afterPlan)
  note('中文组合输入期间 Enter 不发送，Plan 转 Agent 预填后等待发送')

  const intent = before.data.models.find(model => model.id === 'Intent')
  const operations = [...sampleOperations,
    { type: 'create_model', id: 'PreviewAudit', name: 'PreviewAudit', domainName: before.domains[intent.domain], abs: false, fields: [{ name: 'verifiedIntent', type: '@Intent', many: false }] },
    { type: 'add_relation', from: 'PreviewAudit', to: 'Intent', kind: 0, note: '审查关系' }
  ]
  session.fake.enqueue({ toolCalls: [{ name: 'propose_changes', arguments: { summary: '第一份草稿', operations } }] }, { text: '草稿已备好。' })
  await send()
  await waitForRun('草稿已备好。')
  const draft = page.locator('.proposalCard.state-pending')
  await draft.waitFor()
  assert.match(await page.locator('.proposalBinding').innerText(), /第一份草稿/)
  const selection = () => page.evaluate(() => window.ModelStudioBridge.readSelection())
  const selectedBefore = await selection()
  await draft.getByRole('button', { name: '预览与差异' }).click()
  const preview = page.getByRole('dialog', { name: '只读变更预览' })
  await preview.waitFor()
  await preview.getByLabel('定位预览对象').selectOption('PreviewAudit')
  await preview.locator('[data-model-id="PreviewAudit"].focused').waitFor()
  assert.ok(await preview.locator('.wireReference').count())
  await preview.getByRole('button', { name: '逻辑关系图' }).click()
  assert.ok(await preview.locator('.previewWires > path').count())
  await preview.getByRole('button', { name: '物理表图' }).click()
  assert.ok(await preview.locator('[data-model-id="@relation"]').count())
  await preview.getByRole('button', { name: '放大预览图' }).click()
  assert.match(await preview.getByLabel('重置预览缩放').innerText(), /125%/)
  await page.screenshot({ path: join(out, 'preview.png') })
  await page.keyboard.press('Escape')
  await preview.waitFor({ state: 'hidden' })
  assert.deepEqual(await readVersion(), before)
  const selectedAfter = await selection()
  for (const key of ['tab', 'selectedModelId', 'dirty', 'revision', 'editEpoch']) assert.equal(selectedAfter[key], selectedBefore[key])
  note('模型图、逻辑关系图、物理表图支持局部缩放和新增对象定位，原画布与版本数据保持一致')

  session.fake.enqueue(
    { toolCalls: [{ name: 'propose_changes', arguments: { summary: '反向联合索引', operations: [
      { type: 'remove_index', modelId: 'Intent', columns: ['state', 'priority'] },
      { type: 'add_index', modelId: 'Intent', columns: ['priority', 'state'] }
    ] } }] },
    { text: '索引顺序已调整。' }
  )
  const outgoing = page.waitForRequest(request => request.method() === 'POST' && /\/runs$/.test(request.url()))
  await send({ text: '继续刚才的待审草稿，反转联合索引列序。' })
  const payload = (await outgoing).postDataJSON()
  assert.match(payload.parentProposalId, /^prop_/)
  await waitForRun('索引顺序已调整。')
  await page.locator('.proposalCard.state-superseded').waitFor()
  assert.match(await page.locator('.proposalBinding').innerText(), /反向联合索引/)
  assert.match(await draft.innerText(), /新增索引 Intent \[priority, state\]/)
  await draft.getByRole('button', { name: '应用到 V1', exact: true }).click()
  await page.waitForFunction(() => window.ModelStudioBridge.readSelection().revision === 2)
  note('普通后续消息携带父草稿 ID，生成反向联合索引且旧稿失效')

  const applied = await readVersion()
  const manuallyEdited = structuredClone(applied.data)
  manuallyEdited.models.find(model => model.id === 'Intent').fields.push({ name: 'manualNote', type: 'string', many: false })
  const editedResponse = await fetch(revisionUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: applied.revision, name: applied.name, domains: applied.domains, data: manuallyEdited }) })
  assert.equal(editedResponse.status, 200, await editedResponse.text())
  await page.evaluate(() => localStorage.setItem('modelstudio.ai.collapsed', '1'))
  await page.reload()
  await openPanel()
  await showChanges()
  const change = page.locator('.changeHistoryItem').filter({ hasText: '反向联合索引' })
  assert.equal(await change.getByRole('button', { name: '撤销本次修改' }).count(), 0)
  assert.match(await change.innerText(), /可恢复副本.*到期/)
  await change.getByRole('button', { name: '恢复为新版本' }).click()
  const restore = page.getByRole('dialog', { name: '恢复为新版本' })
  await restore.getByLabel('新版本名称').fill('恢复测试')
  await restore.getByRole('button', { name: '恢复为新版本' }).click()
  await page.waitForFunction(() => window.ModelStudioBridge.readSelection().versionName === '恢复测试')
  const restoredId = (await selection()).versionId
  assert.deepEqual((await readVersion(session.base + '/api/projects/1/versions/' + restoredId)).data, before.data)
  assert.ok((await readVersion()).data.models.find(model => model.id === 'Intent').fields.some(field => field.name === 'manualNote'))
  await page.getByRole('button', { name: /返回 V1/ }).click()
  await page.waitForFunction(() => window.ModelStudioBridge.readSelection().versionName === 'V1')
  clock += 31 * 86400000
  await showChanges()
  await change.getByText(/已到期/).waitFor()
  assert.equal(await change.getByRole('button', { name: '恢复为新版本' }).count(), 0)
  note('重开后显示恢复记录，手工修改受保护，快照可另存且到期后禁用')

  await page.getByRole('button', { name: '返回对话' }).click()
  await page.locator('.scopeToggle').click()
  session.fake.enqueue({ text: '已读取版本范围。' })
  await send({ text: 'WIDE_HISTORY_SENTINEL 评审版本', confirm: true })
  await waitForRun('已读取版本范围。')
  await input.fill('用户刚输入的文字')
  await page.locator('.scopeToggle').click()
  assert.equal(await input.inputValue(), '用户刚输入的文字')
  assert.equal(await page.locator('.contextChips .modelChip').count(), 0)
  session.fake.enqueue({ text: '已按选定范围回答。' })
  await send({ confirm: true })
  await waitForRun('已按选定范围回答。')
  assert.doesNotMatch(JSON.stringify(posts().at(-1).body.messages), /WIDE_HISTORY_SENTINEL/)
  await input.fill('切换服务后的输入')
  await page.getByLabel('模型服务', { exact: true }).selectOption(second.id)
  assert.equal(await input.inputValue(), '切换服务后的输入')
  session.fake.enqueue({ text: '已由第二服务回答。' })
  await send({ confirm: true })
  await waitForRun('已由第二服务回答。')
  assert.doesNotMatch(JSON.stringify(posts().at(-1).body.messages), /用户刚输入的文字/)
  note('范围收缩和切换服务另开无历史对话，同时保留当前输入')

  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 800 })
    await page.waitForFunction(() => window.ModelStudioBridge.isDrawerMode() &&
      document.querySelector('#aiPanel').getBoundingClientRect().width <= innerWidth + 1 &&
      document.documentElement.scrollWidth <= innerWidth + 1)
    const box = await page.getByRole('button', { name: '发送消息' }).boundingBox()
    assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.y + box.height <= 800)
  }
  const beforeStop = (await session.apiV('/changes')).value.items.length
  const postsBeforeStop = posts().length
  let release
  session.fake.hold(new Promise(resolve => { release = resolve }))
  session.fake.enqueue({ text: '迟到文本' })
  try {
    await send({ text: '停止/窄屏测试' })
    for (let poll = 0; poll < 100 && posts().length === postsBeforeStop; poll++) await delay(25)
    assert.ok(posts().length > postsBeforeStop)
    await page.getByRole('button', { name: '停止', exact: true }).click()
    await page.getByText('本轮已停止', { exact: true }).waitFor()
  } finally { session.fake.release(); release() }
  assert.equal(await page.getByText('迟到文本', { exact: true }).count(), 0)
  assert.equal((await session.apiV('/changes')).value.items.length, beforeStop)
  await page.screenshot({ path: join(out, 'narrow-stop.png') })
  note('390px、360px 发送可达且页面无横向溢出，停止后迟到文本不显示')
  assert.deepEqual(result.browserErrors, [])
  result.passed = true
} catch (error) {
  result.passed = false
  result.error = String(error.stack || error)
  await page?.screenshot({ path: join(out, 'failure.png') }).catch(() => {})
  throw error
} finally {
  writeFileSync(join(out, 'interactions.json'), JSON.stringify(result, null, 2))
  console.log('[AI 交互] 结果目录', out)
  await browser?.close()
  await session.close()
}
