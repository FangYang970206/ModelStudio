// Browser regression on an isolated SQLite file and two named loopback providers.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from 'playwright'
import { launchAi, sampleOperations } from '../test/ai/helpers.mjs'

const out = mkdtempSync(join(tmpdir(), 'modelstudio-ai-interactions-'))
const cache = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'ms-playwright')
const installed = cache && existsSync(cache) ? readdirSync(cache)
  .filter(name => /^chromium-\d+$/.test(name)).sort().reverse()
  .map(name => join(cache, name, 'chrome-win64', 'chrome.exe')).find(existsSync) : undefined
const executablePath = process.env.MODELSTUDIO_CHROMIUM || installed
let clock = Date.now()
const session = await launchAi({ now: () => clock, fake: { models: ['fake-model', 'another-model'] } })
const result = { checks: [], browserErrors: [] }
let browser, page
const revisionUrl = session.base + '/api/projects/1/versions/1'
const readVersion = async (url = revisionUrl) => (await fetch(url)).json()
const note = text => { result.checks.push(text); console.log('[AI 交互]', text) }

try {
  const first = await session.createProvider({ name: '隔离测试服务一', isDefault: true })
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
  const send = async ({ text } = {}) => {
    if (text) await input.fill(text)
    await page.getByRole('button', { name: '发送消息' }).click()
  }
  const showChanges = async () => {
    await page.getByRole('button', { name: '历史', exact: true }).click()
    await page.getByRole('button', { name: '变更记录', exact: true }).click()
    await page.locator('.changeHistoryItem').first().waitFor()
  }
  const posts = () => session.fake.state.requests.filter(request => request.method === 'POST')
  const before = await readVersion()
  await openPanel()
  assert.equal(await page.locator('.quickPrompts, .modeSelect, .scopePill').count(), 0)
  assert.equal(await page.getByRole('button', { name: '引用模型', exact: true }).count(), 0)
  assert.equal(await page.getByRole('button', { name: '选择技能', exact: true }).count(), 0)
  await input.pressSequentially('看看@')
  const options = page.getByRole('listbox', { name: '选择引用模型' }).getByRole('option')
  await options.nth(1).waitFor()
  assert.equal(await options.first().getAttribute('aria-selected'), 'true')
  const expected = (await options.nth(1).locator('b').innerText()).trim()
  await input.press('ArrowDown')
  await page.locator('#ai-suggestion-1[aria-selected="true"]').waitFor()
  assert.equal(await options.nth(1).getAttribute('aria-selected'), 'true')
  await input.press('ArrowUp')
  await page.locator('#ai-suggestion-0[aria-selected="true"]').waitFor()
  assert.equal(await options.first().getAttribute('aria-selected'), 'true')
  await input.press('ArrowDown')
  await input.press('Enter')
  assert.equal(await input.inputValue(), '看看' + expected + ' ')
  assert.equal(await page.locator('.contextChips').count(), 0)
  assert.equal(posts().some(request => /看看/.test(JSON.stringify(request.body.messages))), false)
  await input.fill('PLAN_HISTORY_SENTINEL 评审 @Intent 优先级')
  const requestCount = posts().length
  await input.evaluate(element => {
    element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true }))
    element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
  })
  assert.equal(await page.getByRole('dialog', { name: '确认发送给模型服务' }).count(), 0)
  assert.equal(posts().length, requestCount)
  assert.match(await input.inputValue(), /PLAN_HISTORY_SENTINEL/)
  const filePicker = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: '添加附件' }).click()
  const chooser = await filePicker
  assert.equal(await chooser.element().getAttribute('accept'), null)
  const textFiles = [
    { name: 'schema.sql', buffer: Buffer.from('SELECT 1;') },
    { name: 'settings.yaml', buffer: Buffer.from('enabled: true') },
    { name: 'Dockerfile', buffer: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('FROM scratch\n中文', 'utf16le')]) },
    { name: 'requirements.custom', buffer: Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x20, 0x47, 0x42, 0x4b]) },
    { name: 'temporary.csv', buffer: Buffer.from('REMOVED_ATTACHMENT_SENTINEL') }
  ]
  await chooser.setFiles([...textFiles, { name: 'fake.txt', buffer: Buffer.from([0, 1, 2]) }]
    .map(file => ({ ...file, mimeType: 'application/octet-stream' })))
  await page.locator('.composerError').getByText(/无法读取为文本：fake.txt/).waitFor()
  assert.equal(await page.locator('.attachChip').count(), 5)
  await page.getByRole('button', { name: '移除附件 temporary.csv' }).click()
  session.fake.enqueue({ text: '先增加优先级，再建立联合索引。' })
  await input.press('Enter')
  await waitForRun('先增加优先级，再建立联合索引。')
  const requestText = JSON.stringify(posts().at(-1).body.messages)
  for (const content of ['SELECT 1;', 'enabled: true', 'FROM scratch', '中文 GBK']) assert.ok(requestText.includes(content), content)
  assert.doesNotMatch(requestText, /REMOVED_ATTACHMENT_SENTINEL|fake\.txt/)
  const historyAttachment = page.locator('.attachmentView').filter({ hasText: 'Dockerfile' })
  await historyAttachment.locator('summary').click()
  assert.match(await historyAttachment.locator('pre').innerText(), /FROM scratch\n中文/)
  for (const { name } of textFiles.slice(0, 4)) await page.getByRole('button', { name: '移除附件 ' + name }).click()
  note('混选文本和二进制文件时保留可读附件，UTF-8、UTF-16、GBK 正文进入所选模型并可展开查看')
  assert.equal(await page.locator('.proposalCard').count(), 0)
  note('方向键和 Enter 选择引用，消息不提前发送，输入区不显示引用标签，计划正常回答')

  const intent = before.data.models.find(model => model.id === 'Intent')
  const operations = [...sampleOperations,
    { type: 'create_model', id: 'PreviewAudit', name: 'PreviewAudit', domainName: before.domains[intent.domain], abs: false, fields: [{ name: 'verifiedIntent', type: '@Intent', many: false }] },
    { type: 'add_relation', from: 'PreviewAudit', to: 'Intent', kind: 0, note: '审查关系' }
  ]
  session.fake.enqueue({ toolCalls: [{ name: 'propose_changes', arguments: { summary: '第一份草稿', operations } }] }, { text: '草稿已备好。' })
  await send({ text: '请给 @Intent 加 priority，并建立索引和测试模型。' })
  await waitForRun('草稿已备好。')
  const draft = page.locator('.proposalCard.state-pending')
  await draft.waitFor()
  assert.match(await page.locator('.bindingChip').innerText(), /第一份草稿/)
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

  const draftId = (await session.apiV('/threads')).value.threads[0].id
  const firstProposalId = (await session.apiV('/threads/' + draftId + '/messages')).value.runs.flatMap(run => run.proposalIds)[0]
  session.fake.enqueue(
    { toolCalls: [{ name: 'propose_changes', arguments: { summary: '反向联合索引', parentProposalId: firstProposalId, operations: [
      { type: 'remove_index', modelId: 'Intent', columns: ['state', 'priority'] },
      { type: 'add_index', modelId: 'Intent', columns: ['priority', 'state'] }
    ] } }] },
    { text: '索引顺序已调整。' }
  )
  const outgoing = page.waitForRequest(request => request.method() === 'POST' && /\/runs$/.test(request.url()))
  await send({ text: '继续刚才的待审草稿，反转联合索引列序。' })
  const payload = (await outgoing).postDataJSON()
  assert.equal(payload.parentProposalId, firstProposalId)
  assert.deepEqual(payload.modelIds, [])
  assert.equal(payload.mode, undefined)
  assert.equal(payload.scope, undefined)
  await waitForRun('索引顺序已调整。')
  await page.locator('.proposalCard.state-superseded').waitFor()
  assert.match(await page.locator('.bindingChip').innerText(), /反向联合索引/)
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
  assert.match(await change.innerText(), /可恢复副本/)
  await change.getByRole('button', { name: '恢复为新版本' }).click()
  const restore = page.getByRole('dialog', { name: '恢复为新版本' })
  await restore.getByLabel('新版本名称').fill('恢复测试')
  await restore.getByRole('button', { name: '创建版本' }).click()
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
  await page.getByRole('button', { name: '历史', exact: true }).click()
  await page.getByRole('button', { name: /^PLAN_HISTORY_SENTINEL/ }).click()
  assert.equal(await page.locator('.contextChips .modelChip').count(), 0)
  assert.equal(await input.inputValue(), '')
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('tab', { name: '新增服务' }).click()
  await page.getByLabel('服务名称').fill('隔离测试服务二')
  await page.getByLabel('服务地址').fill(session.fake.baseUrl)
  await page.getByLabel('默认模型 ID').fill('fake-model')
  assert.equal(await page.getByLabel('鉴权方式').inputValue(), 'none')
  assert.equal(await page.getByLabel('临时 API Key').count(), 0)
  await page.getByRole('button', { name: '保存服务' }).click()
  await page.getByRole('button', { name: '测试连接' }).click()
  await page.getByText('连接成功。').waitFor()
  assert.equal(posts().at(-1).headers.authorization, undefined)
  const second = (await session.apiA('/providers')).value.providers.find(item => item.name === '隔离测试服务二')
  await page.getByLabel('鉴权方式').selectOption('ephemeral')
  await page.getByLabel('临时 API Key').fill('synthetic-company-key')
  assert.equal(await page.getByLabel('允许通过 HTTP 发送凭据').count(), 0)
  await page.getByRole('button', { name: '保存服务' }).click()
  await page.getByRole('button', { name: '测试连接' }).click()
  await page.getByText('连接成功。').waitFor()
  assert.equal(posts().at(-1).headers.authorization, 'Bearer synthetic-company-key')
  await page.locator('.advancedBox summary').click()
  page.once('dialog', dialog => dialog.accept())
  await page.getByRole('button', { name: '检测模型能力' }).click()
  await page.getByText('完整检测已完成。').waitFor()

  await page.getByRole('button', { name: '返回对话' }).click()
  await input.fill('切换服务后的输入')
  await page.getByRole('button', { name: '选择模型', exact: true }).click()
  await page.getByLabel('模型服务', { exact: true }).selectOption(second.id)
  await page.getByRole('button', { name: 'another-model' }).click()
  assert.match(await page.getByRole('button', { name: '选择模型', exact: true }).innerText(), /another-model/)
  assert.equal(await input.inputValue(), '切换服务后的输入')
  session.fake.enqueue({ text: '已由第二服务回答。' })
  await input.press('Enter')
  await waitForRun('已由第二服务回答。')
  assert.equal(posts().at(-1).body.model, 'another-model')
  assert.equal(posts().at(-1).headers.authorization, 'Bearer synthetic-company-key')
  assert.doesNotMatch(JSON.stringify(posts().at(-1).body.messages), /PLAN_HISTORY_SENTINEL/)
  note('重开会话不会恢复历史引用，HTTP 可直接保存并使用 API Key，模型菜单可切换服务和型号')

  const narrowFiles = Array.from({ length: 12 }, (_, i) => ({
    name: `build-output-from-test-run-${i + 1}.log`, mimeType: 'text/plain',
    buffer: Buffer.from(i === 0 ? 'x'.repeat(300 * 1024) : '构建日志')
  }))
  await page.locator('.composerBar input[type=file]').setInputFiles(narrowFiles)
  await page.locator('.attachChip').nth(narrowFiles.length - 1).waitFor()
  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 800 })
    await page.waitForFunction(() => window.ModelStudioBridge.isDrawerMode() &&
      document.querySelector('#aiPanel').getBoundingClientRect().width <= innerWidth + 1 &&
      document.documentElement.scrollWidth <= innerWidth + 1)
    assert.ok(await page.locator('.threadViewport').evaluate(element => element.scrollWidth <= element.clientWidth + 1))
    await page.getByRole('button', { name: '设置', exact: true }).locator('svg').waitFor()
    const picker = page.getByRole('button', { name: '选择模型', exact: true })
    await picker.click()
    const menu = await page.getByRole('group', { name: '选择模型与服务' }).boundingBox()
    assert.ok(menu && menu.x >= 0 && menu.x + menu.width <= width)
    await page.keyboard.press('Escape')
    const box = await page.getByRole('button', { name: '发送消息' }).boundingBox()
    assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.y + box.height <= 800)
    assert.ok(await page.locator('.contextChips').evaluate(element => element.scrollHeight > element.clientHeight))
  }
  const postsBeforeOversize = posts().length
  await send({ text: '读取这些构建日志' })
  await page.locator('.errorBanner').getByText(/超过上下文预算/).waitFor()
  assert.equal(posts().length, postsBeforeOversize)
  assert.equal(await input.inputValue(), '读取这些构建日志')
  assert.equal(await page.locator('.attachChip').count(), narrowFiles.length)
  for (const { name } of narrowFiles) await page.getByRole('button', { name: '移除附件 ' + name }).click()
  note('窄屏可滚动查看多份附件，超出上下文预算时保留输入和附件，未调用模型')

  const beforeStop = (await session.apiV('/changes')).value.items.length
  const postsBeforeStop = posts().length
  let release
  session.fake.hold(new Promise(resolve => { release = resolve }))
  session.fake.enqueue({ text: '迟到文本' })
  try {
    await send({ text: '停止/窄屏测试' })
    for (let poll = 0; poll < 100 && posts().length === postsBeforeStop; poll++) await delay(25)
    assert.ok(posts().length > postsBeforeStop)
    await page.getByRole('button', { name: '停止生成', exact: true }).click()
    await page.locator('.msg-assistant').last().getByText('已停止', { exact: true }).first().waitFor()
  } finally { session.fake.release(); release() }
  assert.equal(await page.getByText('迟到文本', { exact: true }).count(), 0)
  assert.equal((await session.apiV('/changes')).value.items.length, beforeStop)
  await page.screenshot({ path: join(out, 'narrow-stop.png') })
  note('390px、360px 发送可达且页面无横向溢出，停止后迟到文本不显示')

  const legacyThread = await session.createThread(first, 'ask')
  session.fake.enqueue({ text: '旧会话只读取了 Intent。' })
  const legacy = await session.startRun(legacyThread.id, session.runBody(first, 'legacy-selected-0001', {
    revision: (await readVersion()).revision, mode: 'ask', text: '旧会话引用 @Intent'
  }))
  assert.equal(legacy.status, 200)
  await page.getByRole('button', { name: '历史', exact: true }).click()
  await page.getByRole('button', { name: /^旧会话引用/ }).click()
  await page.getByText('旧会话只读取了 Intent。').waitFor()
  const beforeSend = posts().length
  session.fake.enqueue({ text: '已查看这个版本的设计。' })
  await send({ text: '查看这个版本的设计。' })
  await waitForRun('已查看这个版本的设计。')
  assert.equal(await page.getByRole('dialog', { name: '确认发送给模型服务' }).count(), 0)
  assert.equal(posts().length, beforeSend + 1)
  note('新建会话、切换服务和打开旧会话后均可直接发送')

  const fixture = await readVersion()
  for (const [id, name] of [['Order', '订单'], ['OrderLine', '订单 明细']]) {
    fixture.data.models.push({ id, name, domain: 0, abs: false, fields: [] })
  }
  const created = await fetch(revisionUrl, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fixture)
  })
  assert.equal(created.status, 200)
  await page.reload()
  await openPanel()
  await input.pressSequentially('@订单')
  await page.getByRole('option').filter({ hasText: '@订单 明细' }).click()
  await input.pressSequentially('检查')
  await page.locator('.composerBar input[type=file]').setInputFiles({
    name: 'original.txt', mimeType: 'text/plain', buffer: Buffer.from('MODELSTUDIO_ORIGINAL_ATTACHMENT')
  })
  await page.locator('.attachChip').getByText('original.txt').waitFor()
  const watchRun = () => page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/runs'))
  session.fake.enqueue({ text: '引用和附件已接收。' })
  const firstRun = watchRun()
  await input.press('Enter')
  assert.deepEqual((await firstRun).postDataJSON().modelIds, ['OrderLine'])
  await waitForRun('引用和附件已接收。')
  await page.reload()
  await openPanel()
  await page.getByRole('button', { name: '历史', exact: true }).click()
  await page.locator('.threadOpen').filter({ hasText: '订单 明细' }).click()
  await waitForRun('引用和附件已接收。')
  await input.fill('保留在草稿中的问题')
  await page.locator('.composerBar input[type=file]').setInputFiles({
    name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('MODELSTUDIO_DRAFT_ATTACHMENT')
  })
  await page.locator('.attachChip').getByText('draft.txt').waitFor()
  session.fake.enqueue({ text: '已重新生成。' })
  const retry = watchRun()
  await page.locator('.msg-assistant').last().getByRole('button', { name: '重新生成' }).click()
  assert.deepEqual((await retry).postDataJSON().attachments.map(file => file.name), ['original.txt'])
  await waitForRun('已重新生成。')
  const retryMessages = JSON.stringify(posts().at(-1).body.messages)
  assert.match(retryMessages, /MODELSTUDIO_ORIGINAL_ATTACHMENT/)
  assert.doesNotMatch(retryMessages, /MODELSTUDIO_DRAFT_ATTACHMENT/)
  assert.equal(await input.inputValue(), '保留在草稿中的问题')
  assert.equal(await page.locator('.attachChip').textContent(), 'draft.txt×')
  note('同前缀 @ 引用准确；重新打开历史再生成时沿用原附件并保留当前草稿')

  const longThread = await session.createThread(first, 'ask')
  await session.apiV('/threads/' + longThread.id, 'PATCH', { title: '长会话分页测试' })
  const historyDb = new DatabaseSync(session.dbFile)
  try {
    const insert = historyDb.prepare('INSERT INTO ai_messages(id,thread_id,seq,role,parts_json,status,created_at) VALUES(?,?,?,?,?,?,?)')
    for (let seq = 1; seq <= 202; seq++) {
      insert.run('history-test-' + seq, longThread.id, seq, seq % 2 ? 'user' : 'assistant',
        JSON.stringify([{ type: 'text', text: '测试历史 ' + seq }]), 'completed', new Date().toISOString())
    }
  } finally { historyDb.close() }
  await page.getByRole('button', { name: '历史', exact: true }).click()
  await page.locator('.threadOpen').filter({ hasText: '长会话分页测试' }).click()
  await page.getByText('测试历史 202', { exact: true }).waitFor()
  assert.equal(await page.getByText('测试历史 1', { exact: true }).count(), 0)
  const loadEarlier = page.getByRole('button', { name: '加载更早消息' })
  await loadEarlier.click()
  await page.getByText('测试历史 3', { exact: true }).waitFor()
  await loadEarlier.click()
  await page.getByText('测试历史 1', { exact: true }).waitFor()
  assert.equal(await loadEarlier.count(), 0)
  assert.equal(await page.locator('.msg').count(), 202)
  session.fake.enqueue({ text: '分页后继续对话。' })
  await send({ text: '继续回答' })
  await waitForRun('分页后继续对话。')
  assert.equal(await page.getByText('测试历史 1', { exact: true }).count(), 1)
  note('窄屏会话可向前加载两页，继续发送后保留已加载消息')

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
