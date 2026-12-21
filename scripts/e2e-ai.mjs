// 真实浏览器端到端样例（仅使用临时 SQLite、随机回环端口与本地假 OpenAI 服务）。
// 运行：node scripts/e2e-ai.mjs  （或 npm run test:e2e）
// 产物写入 docs/ai-evidence/：桌面/窄屏截图、离线导出验证结果、无密钥的运行摘要。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { zipSync, strToU8, unzipSync, strFromU8 } from 'fflate'
import { launchAi, sampleOperations } from '../test/ai/helpers.mjs'
import { createSQL, packageFormat, projectTables, tableSnapshot, validatePackage } from '../model.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const outDir = process.env.MODELSTUDIO_E2E_EVIDENCE_DIR ? resolve(process.env.MODELSTUDIO_E2E_EVIDENCE_DIR) : resolve(here, '..', 'docs', 'ai-evidence')
mkdirSync(outDir, { recursive: true })
const log = message => console.log('[AI E2E] ' + message)
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function downloadExport(page, selector, basename, directory = outDir) {
  await page.click('#exportMenu')
  const [download] = await Promise.all([page.waitForEvent('download'), page.click(selector)])
  const path = join(directory, basename)
  await download.saveAs(path)
  return path
}

async function importOffline(page, selector, path, expectedName) {
  await page.click('#importMenu')
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click(selector)])
  await chooser.setFiles(path)
  await page.waitForFunction(name => document.querySelector('#versions').selectedOptions[0]?.text === name, expectedName)
}

async function chooseIntent(page, input, prompt) {
  await input.fill(prompt)
  await input.press('End')
  await input.pressSequentially(' @Intent')
  await page.getByRole('listbox', { name: '选择引用模型' }).getByRole('option', { name: /^@.*\bIntent\b/ }).click()
  await page.waitForFunction(() => document.querySelector('.contextChips')?.innerText.includes('@Intent'))
}

function chromiumExecutable() {
  if (process.env.MODELSTUDIO_CHROMIUM && existsSync(process.env.MODELSTUDIO_CHROMIUM)) return process.env.MODELSTUDIO_CHROMIUM
  const local = process.env.LOCALAPPDATA
  if (local) {
    const cache = join(local, 'ms-playwright')
    if (existsSync(cache)) {
      const versions = readdirSync(cache).filter(name => name.startsWith('chromium-')).sort().reverse()
      for (const version of versions) for (const rel of ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe']) {
        const candidate = join(cache, version, rel)
        if (existsSync(candidate)) return candidate
      }
    }
  }
  for (const candidate of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

const SkillZip = zipSync({
  'quality-review/SKILL.md': strToU8([
    '---', 'name: quality-review', 'description: 审查建模命名、字段与索引质量。',
    '---', '', '先读取 references/rules.md。', '只给待审草稿，不直接修改版本。', ''
  ].join('\n')),
  'quality-review/references/rules.md': strToU8('# 审查规则\n\n- 字段与索引命名保持一致。\n- 新增联合索引时说明理由。\n\nSYNTHETIC_SKILL_RESOURCE_4A0F\n')
})
const keySentinel = 'SYNTHETIC_BEARER_4A0F'
const headerSentinel = 'SYNTHETIC_CUSTOM_HEADER_4A0F'
const chatSentinel = 'SYNTHETIC_CHAT_4A0F'
const remoteImage = 'https://example.invalid/SYNTHETIC_REMOTE_IMAGE_4A0F.png'

let session
let browser
let page
let offlineBrowser
let failed = false
const startedAt = new Date().toISOString()
const result = { startedAt, stages: {}, viewports: {}, screenshots: [], runtimeErrors: [], httpErrors: [] }
try {
  session = await launchAi({ env: { ...process.env, MODELSTUDIO_AI_E2E_HEADER: headerSentinel } })
  const provider = await session.createProvider({
    name: '本地假网关（端到端）', authMode: 'ephemeral', apiKey: keySentinel,
    options: { headers: [{ name: 'X-API-Key', secretRef: 'MODELSTUDIO_AI_E2E_HEADER' }] }
  }, 'full')
  browser = await chromium.launch({ headless: true, ...(chromiumExecutable() ? { executablePath: chromiumExecutable() } : {}) })
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.on('dialog', dialog => dialog.accept())
  page.on('pageerror', error => result.runtimeErrors.push(String(error?.message || error)))
  page.on('console', message => { if (message.type() === 'error') result.runtimeErrors.push(message.text().slice(0, 500)) })
  page.on('response', response => { if (response.status() >= 400) result.httpErrors.push({ status: response.status(), path: response.url().replace(session.base, '') }) })
  const markdownRequests = []
  await page.route('https://example.invalid/**', route => { markdownRequests.push(route.request().url()); return route.abort() })
  log('打开真实工作室页面并展开 AI 面板')
  await page.goto(session.base)
  await page.waitForSelector('#aiToggle:not([hidden])')
  await page.click('#aiToggle')
  await page.waitForSelector('.composer')
  await page.waitForFunction(() => document.querySelector('.composer select[aria-label="模型服务"]')?.value?.length > 0)
  result.stages.panelOpened = true

  log('在设置 → Skills 管理中通过 ZIP 预检并安装技能')
  await page.locator('.aiPanel .aiNav').getByRole('button', { name: /设置/ }).click()
  await page.getByRole('tab', { name: /Skills 管理/ }).click()
  await page.waitForSelector('.skillsPane .skillsToolbar')
  await page.locator('.skillsToolbar input[type=file]').first().setInputFiles({ name: 'quality-review.zip', mimeType: 'application/zip', buffer: Buffer.from(SkillZip) })
  await page.waitForSelector('.importPreview')
  assert.match(await page.locator('.importPreview').innerText(), /quality-review/)
  assert.match(await page.locator('.importPreview .importFiles').textContent(), /references\/rules\.md/)
  await page.locator('.importPreview select').first().selectOption('auto')
  await page.getByRole('button', { name: /确认安装所选技能/ }).click()
  await page.waitForSelector('.importPreview .notice.ok')
  const importResultText = await page.locator('.importPreview').innerText()
  assert.match(importResultText, /已安装 1 个技能，跳过 0 个/)
  assert.match(importResultText, /自动匹配/)
  await page.locator('.importPreview').getByRole('button', { name: /^关闭$/ }).click()
  const installed = (await session.apiA('/skills')).value.skills.find(item => item.name === 'quality-review')
  assert.ok(installed?.id)
  result.stages.skillImported = { name: installed.name, scope: installed.scope, trigger: 'auto' }
  log('技能已安装，返回对话并显式 / 选择技能、@ 引用 Intent')
  await page.locator('.aiPanel .aiNav').getByRole('button', { name: /返回对话/ }).click()
  await page.waitForSelector('.composerInput')
  const input = page.locator('.composerInput')
  const removeExpectation = page.getByRole('button', { name: /移除上下文模型 Expectation/ })
  if (await removeExpectation.count()) await removeExpectation.click()
  await page.locator('.composer select[aria-label="对话模式"]').selectOption('agent')
  await input.click()
  await input.fill('/quality')
  await page.waitForSelector('[role="listbox"][aria-label="选择技能"]')
  await input.press('Enter')
  await page.waitForFunction(() => document.querySelector('.composerInput')?.value === '')
  assert.match(await page.locator('.contextChips').innerText(), /\/quality-review/)
  result.stages.skillSelectedInComposer = true

  const firstProposalOperations = sampleOperations
  session.fake.enqueue(
    { toolCalls: [{ name: 'get_model', arguments: { modelId: 'Intent' } }] },
    { toolCalls: [{ name: 'load_skill', arguments: { skillId: installed.id } }] },
    { toolCalls: [{ name: 'read_skill_reference', arguments: { skillId: installed.id, path: 'references/rules.md' } }] },
    { toolCalls: [{ name: 'propose_changes', arguments: { summary: '为 Intent 增加优先级和联合索引', operations: firstProposalOperations } }] },
    { text: [
      '已按 quality-review 的规则生成待审草稿：给 Intent 增加 priority，并按 state、priority 建立联合索引。 ' + chatSentinel,
      '<script>window.syntheticMarkdownExecuted = true</script>',
      '<img src="' + remoteImage + '" onerror="window.syntheticMarkdownExecuted=true">',
      '![合成远程图片](' + remoteImage + ')',
      '[合成不安全链接](javascript:alert%281%29)'
    ].join('\n\n') }
  )
  await chooseIntent(page, input, '请按 quality-review 规则评审 @Intent，并给它增加 priority 字段、按 state 和 priority 建立联合索引。')
  assert.match(await page.locator('.contextChips').innerText(), /@Intent/)
  await input.press('Enter')
  await page.waitForSelector('.sendConfirm')
  const confirmText = await page.locator('.sendConfirm').innerText()
  assert.match(confirmText, /本地假网关/)
  assert.match(confirmText, /Agent/)
  await page.getByRole('button', { name: /确认并发送/ }).click()
  log('等待 Agent 多步工具完成并出现待审草稿')
  await page.waitForSelector('.proposalCard.state-pending', { timeout: 25000 })
  await page.waitForFunction(() => !document.querySelector('.stopBtn'))
  const proposalText = await page.locator('.proposalCard').innerText()
  assert.match(proposalText, /待审/)
  assert.match(proposalText, /字段 Intent\.priority/)
  assert.match(proposalText, /新增索引 Intent \[state, priority\]/)
  assert.match(await page.locator('.threadViewport').innerText(), /已按 quality-review/)
  const markdown = page.locator('.threadViewport .markdown').filter({ hasText: chatSentinel })
  assert.equal(await markdown.locator('script,img,a').count(), 0)
  assert.match(await markdown.innerText(), /图片未自动加载 · 合成远程图片/)
  assert.equal(await page.evaluate(() => window.syntheticMarkdownExecuted), undefined)
  assert.deepEqual(markdownRequests, [])
  const toolCards = await page.locator('.toolRecord').allInnerTexts()
  assert.ok(toolCards.some(text => text.includes('读取模型') && text.includes('Intent')))
  assert.ok(toolCards.some(text => text.includes('加载技能') || text.includes('读取技能')))
  assert.ok(toolCards.some(text => text.includes('提交待审草稿')))
  const upstream = session.fake.state.requests.filter(item => item.method === 'POST')
  assert.ok(upstream.some(item => item.body.messages.some(message => message.role === 'system' && message.content.includes('quality-review'))))
  assert.ok(upstream.some(item => item.body.messages.some(message => message.role === 'system' && message.content.includes('references/rules.md'))))
  assert.ok(upstream.some(item => item.body.messages.some(message => message.role === 'tool' && JSON.stringify(message.content).includes('SYNTHETIC_SKILL_RESOURCE_4A0F'))))
  assert.ok(upstream.every(item => item.headers.authorization === 'Bearer ' + keySentinel && item.headers['x-api-key'] === headerSentinel))
  result.stages.firstProposal = { state: 'pending', operations: firstProposalOperations.length, toolCards: toolCards.length, skillInstructionsReachedModel: true }

  log('打开差异和 SQL 预览，关闭后应用到新版本 V2')
  await page.getByRole('button', { name: /预览与差异/ }).click()
  await page.waitForSelector('.previewOverlay')
  await page.getByRole('tab', { name: 'SQL' }).click()
  assert.ok(await page.locator('.lineDiff .diffLine').count() > 20)
  assert.match(await page.locator('.previewOverlay').innerText(), /Intent/)
  await page.getByRole('button', { name: /关闭预览/ }).click()
  await page.getByRole('button', { name: /^应用到新版本$/ }).click()
  assert.equal(await page.getByLabel('新版本名称').inputValue(), 'V2')
  await page.getByRole('button', { name: '确认另存' }).click()
  await page.waitForFunction(() => window.ModelStudioBridge.readSelection().versionName === 'V2')
  await page.waitForFunction(() => document.querySelector('.applyBanner')?.innerText.includes('已应用到新版本 V2'))
  await wait(400)
  let snap = await page.evaluate(() => { const value = window.ModelStudioBridge.readSelection(); return { versionId: value.versionId, versionName: value.versionName, versionNames: value.versionNames, revision: value.revision, dirty: value.dirty } })
  assert.equal(snap.revision, 1)
  assert.deepEqual(snap.versionNames, ['V1', 'V2'])
  assert.equal(snap.dirty, false)
  const sourceV1 = await (await fetch(session.base + '/api/projects/1/versions/1')).json()
  assert.equal(sourceV1.data.models.find(model => model.id === 'Intent').fields.some(field => field.name === 'priority'), false)
  assert.equal(sourceV1.revision, 1)
  const versionV2 = await (await fetch(session.base + '/api/projects/1/versions/' + snap.versionId)).json()
  const intentV2 = versionV2.data.models.find(model => model.id === 'Intent')
  assert.equal(intentV2.fields.find(field => field.name === 'priority').type, 'int')
  assert.deepEqual(intentV2.keys.indexes, [['state', 'priority']])
  assert.equal(versionV2.revision, 1)
  const exportedJson = await downloadExport(page, '#exportJson', 'synthetic-v2.json', session.folder)
  const exportedExcel = await downloadExport(page, '#export', 'synthetic-v2.xlsx', session.folder)
  const exportedSql = await downloadExport(page, '#exportSQL', 'synthetic-v2.sql', session.folder)
  const offlineFile = await downloadExport(page, '#saveHtml', 'offline-roundtrip.html')
  const expectedPackage = JSON.parse(JSON.stringify({ format: packageFormat, name: versionV2.name, domains: versionV2.domains, data: versionV2.data, database: tableSnapshot(versionV2.data) }))
  const jsonText = readFileSync(exportedJson, 'utf8')
  const sqlText = readFileSync(exportedSql, 'utf8')
  const offlineHtml = readFileSync(offlineFile, 'utf8')
  const excelEntries = unzipSync(readFileSync(exportedExcel))
  const jsonPackage = JSON.parse(jsonText)
  validatePackage(jsonPackage)
  assert.deepEqual(jsonPackage, expectedPackage)
  assert.equal(sqlText, createSQL(projectTables(versionV2.data)))
  assert.equal(strFromU8(excelEntries['xl/workbook.xml']).match(/<sheet\s/g)?.length, 1)
  const sentinels = [keySentinel, headerSentinel, 'MODELSTUDIO_AI_E2E_HEADER', chatSentinel, remoteImage, 'syntheticMarkdownExecuted', 'SYNTHETIC_SKILL_RESOURCE_4A0F', session.csrf, provider.id, session.fake.baseUrl]
  for (const value of sentinels) {
    assert.ok(value)
    for (const [label, file] of [['JSON', jsonText], ['SQL', sqlText], ['HTML', offlineHtml], ...Object.entries(excelEntries).map(([name, data]) => ['Excel ' + name, strFromU8(data)])]) {
      assert.equal(file.includes(value), false, label + ' 泄露 AI 测试哨兵')
    }
  }
  result.stages.exportPrivacy = { formats: ['JSON', 'Excel', 'SQL', 'HTML'], sentinelCount: sentinels.length, passiveMarkdownRequests: markdownRequests.length }
  result.stages.appliedToNewVersion = { name: 'V2', revision: 1, sourceV1Unchanged: true, targetFieldsAndIndexesVerified: true }
  await page.screenshot({ path: join(outDir, 'desktop-applied-v2.png') })
  result.screenshots.push('desktop-applied-v2.png')

  log('返回 V1，打开历史会话验证持久化与已应用状态')
  await page.locator('.applyBanner').getByRole('button', { name: /^返回\s*(?:V1|原版本)$/ }).click()
  await page.waitForFunction(() => window.ModelStudioBridge.readSelection().versionName === 'V1')
  await wait(500)
  await page.locator('.aiPanel .aiNav').getByRole('button', { name: /历史/ }).click()
  await page.waitForSelector('.historyView .threadItem')
  assert.equal(await page.locator('.historyView .threadItem').count(), 1)
  await page.locator('.historyView .threadOpen').first().click()
  await page.waitForSelector('.proposalCard')
  await page.waitForFunction(() => document.querySelector('.proposalCard')?.innerText.includes('已应用'))
  assert.match(await page.locator('.threadViewport').innerText(), /已按 quality-review/)
  assert.ok((await page.locator('.toolRecord').count()) >= 3)
  result.stages.historyAfterReturn = { threadVisibleOnV1: true, messagesRestored: true, proposalShowsApplied: true }

  log('在同一会话生成第二份草稿，应用到 V1 并撤销')
  session.fake.enqueue(
    { toolCalls: [{ name: 'propose_changes', arguments: { summary: '原位为 Intent 增加优先级和索引', operations: sampleOperations } }] },
    { text: '已生成用于原位审查的第二份草稿。' }
  )
  await page.locator('.composer select[aria-label="对话模式"]').selectOption('agent')
  await input.click()
  await chooseIntent(page, input, '请为 @Intent 再生成一份应用到当前版本的待审草稿。')
  await input.press('Enter')
  if (await page.locator('.sendConfirm').count()) await page.getByRole('button', { name: /确认并发送/ }).click()
  await page.waitForSelector('.proposalCard.state-pending', { timeout: 25000 })
  await page.waitForFunction(() => !document.querySelector('.stopBtn'))
  const pendingCard = page.locator('.proposalCard.state-pending').last()
  assert.match(await pendingCard.innerText(), /原位为 Intent 增加优先级和索引/)
  await pendingCard.getByRole('button', { name: /^应用到 V1$/ }).click()
  await page.waitForFunction(() => document.querySelector('.applyBanner')?.innerText.includes('已应用到 V1'))
  await page.waitForFunction(() => window.ModelStudioBridge.readSelection().revision === 2)
  await wait(500)
  const appliedV1 = await (await fetch(session.base + '/api/projects/1/versions/1')).json()
  assert.equal(appliedV1.revision, 2)
  assert.deepEqual(appliedV1.data.models.find(model => model.id === 'Intent').keys.indexes, [['state', 'priority']])
  await page.getByRole('button', { name: /撤销本次修改/ }).click()
  await page.waitForFunction(() => document.querySelector('.applyBanner')?.innerText.includes('本次修改已撤销'))
  await page.waitForFunction(() => window.ModelStudioBridge.readSelection().revision === 3)
  await wait(500)
  const undoneV1 = await (await fetch(session.base + '/api/projects/1/versions/1')).json()
  assert.equal(undoneV1.revision, 3)
  assert.equal(undoneV1.data.models.find(model => model.id === 'Intent').fields.some(field => field.name === 'priority'), false)
  assert.equal(undoneV1.data.models.find(model => model.id === 'Intent').keys?.indexes?.some(index => index.join(',') === 'state,priority') || false, false)
  assert.match(await page.locator('.applyBanner').innerText(), /不会倒退|原提案不能再次应用/)
  result.stages.appliedToCurrentAndUndone = { appliedRevision: 2, afterUndoRevision: 3, contentRestored: true, undoIsNewRevision: true }
  await page.screenshot({ path: join(outDir, 'desktop-chat.png') })
  result.screenshots.push('desktop-chat.png')

  log('验证桌面分隔条拖动与左右方向键宽度调节')
  const widthBefore = await page.evaluate(() => window.ModelStudioBridge.getPanelWidth())
  assert.equal(widthBefore, 400)
  const resizeHandle = page.locator('#aiResizer')
  assert.equal(await resizeHandle.isVisible(), true)
  const handleBox = await resizeHandle.boundingBox()
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(handleBox.x + handleBox.width / 2 - 64, handleBox.y + handleBox.height / 2, { steps: 6 })
  await page.mouse.up()
  await page.waitForFunction(() => window.ModelStudioBridge.getPanelWidth() === 464)
  const widthAfterDrag = await page.evaluate(() => window.ModelStudioBridge.getPanelWidth())
  assert.equal(await page.locator('#aiPanel').evaluate(element => Math.round(element.getBoundingClientRect().width)), widthAfterDrag)
  await resizeHandle.focus()
  await page.keyboard.press('ArrowRight')
  assert.equal(await page.evaluate(() => window.ModelStudioBridge.getPanelWidth()), widthAfterDrag - 16)
  await page.keyboard.press('ArrowLeft')
  assert.equal(await page.evaluate(() => window.ModelStudioBridge.getPanelWidth()), widthAfterDrag)
  await page.keyboard.press('Home')
  assert.equal(await page.evaluate(() => window.ModelStudioBridge.getPanelWidth()), 320)
  await page.keyboard.press('End')
  const maxKeyboardWidth = await page.evaluate(() => window.ModelStudioBridge.getPanelWidth())
  assert.ok(maxKeyboardWidth >= 480 && maxKeyboardWidth <= 640)
  assert.equal(await resizeHandle.getAttribute('aria-valuenow'), String(maxKeyboardWidth))
  await page.evaluate(() => window.ModelStudioBridge.setPanelWidth(400))
  await page.waitForFunction(() => window.ModelStudioBridge.getPanelWidth() === 400)
  assert.equal(await page.locator('#aiPanel').evaluate(element => Math.round(element.getBoundingClientRect().width)), 400)
  result.stages.panelResize = { dragDelta: 64, keyboardStep: 16, min: 320, max: maxKeyboardWidth, restored: 400 }

  log('导出离线 HTML，验证不含 AI 引导/资源且断网可打开')
  // 模板与脚本里保留了“从在线页剥离 AI 标记”的实现文字；检查真正的标记而非内联源码字符串。
  const offlineMarkup = offlineHtml.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '')
  assert.equal(offlineMarkup.includes('modelstudio-ai-csrf'), false)
  assert.equal(offlineMarkup.includes('id="aiBoot"'), false)
  assert.equal(offlineHtml.includes('/ai-assets/'), false)
  assert.equal(/id="aiPanel"|id="aiBackdrop"|id="aiReturn"/.test(offlineMarkup), false)
  offlineBrowser = await chromium.launch({ headless: true, ...(chromiumExecutable() ? { executablePath: chromiumExecutable() } : {}) })
  const offlineContext = await offlineBrowser.newContext({ viewport: { width: 1280, height: 800 } })
  const externalRequests = []
  await offlineContext.route(/^https?:\/\//, route => { externalRequests.push(route.request().url()); return route.abort() })
  const offlinePage = await offlineContext.newPage()
  const offlineErrors = []
  offlinePage.on('pageerror', error => offlineErrors.push(String(error?.message || error)))
  await offlinePage.goto('file:///' + offlineFile.replaceAll('\\', '/'))
  await offlinePage.waitForSelector('#view')
  await wait(400)
  const offlineState = await offlinePage.evaluate(() => ({
    title: document.title,
    bridge: typeof window.ModelStudioBridge,
    aiPanel: !!document.querySelector('#aiPanel'),
    aiToggleHidden: document.querySelector('#aiToggle')?.hidden ?? null,
    aiBootEnabled: (() => { try { return window.aiBoot?.enabled ?? null } catch { return 'unavailable' } })(),
    text: document.body.innerText.slice(0, 300)
  }))
  assert.equal(offlineState.bridge, 'undefined')
  assert.equal(offlineState.aiPanel, false)
  await offlinePage.waitForFunction(() => document.querySelector('#versions').selectedOptions[0]?.text === 'V2')
  await importOffline(offlinePage, '#importJson', exportedJson, 'V2 (2)')
  const jsonRoundTrip = await downloadExport(offlinePage, '#exportJson', 'synthetic-json-roundtrip.json', session.folder)
  const jsonRestored = JSON.parse(readFileSync(jsonRoundTrip, 'utf8'))
  assert.deepEqual(jsonRestored, { ...expectedPackage, name: 'V2 (2)' })
  await importOffline(offlinePage, '#importExcel', exportedExcel, 'V2 (3)')
  const excelRoundTrip = await downloadExport(offlinePage, '#exportJson', 'synthetic-excel-roundtrip.json', session.folder)
  const excelRestored = JSON.parse(readFileSync(excelRoundTrip, 'utf8'))
  assert.deepEqual(excelRestored, { ...expectedPackage, name: 'V2 (3)' })
  const sqlRoundTrip = await downloadExport(offlinePage, '#exportSQL', 'synthetic-roundtrip.sql', session.folder)
  assert.equal(readFileSync(sqlRoundTrip, 'utf8'), sqlText)
  await offlinePage.click('#addMenu')
  await offlinePage.click('#create')
  await offlinePage.getByRole('textbox', { name: '模型名称' }).fill('OfflineSyntheticModel')
  await offlinePage.getByRole('button', { name: '保存模型' }).click()
  await offlinePage.waitForSelector('#modelDialog', { state: 'hidden' })
  const editedHtml = await downloadExport(offlinePage, '#saveHtml', 'synthetic-offline-edited.html', session.folder)
  const editedPage = await offlineContext.newPage()
  editedPage.on('pageerror', error => offlineErrors.push(String(error?.message || error)))
  await editedPage.goto('file:///' + editedHtml.replaceAll('\\', '/'))
  await editedPage.waitForSelector('#view')
  const editedJson = await downloadExport(editedPage, '#exportJson', 'synthetic-offline-edited.json', session.folder)
  assert.ok(JSON.parse(readFileSync(editedJson, 'utf8')).data.models.some(model => model.name === 'OfflineSyntheticModel'))
  assert.equal(JSON.stringify(externalRequests), '[]')
  assert.equal(offlineErrors.length, 0)
  result.stages.offlineHtml = { externalRequests: externalRequests.length, noAiBootstrap: true, noAiPanelOrBridge: true, offlineErrors }
  result.stages.appliedExportRoundTrip = { appliedRevision: versionV2.revision, jsonReimport: true, excelReimport: true, worksheets: 1, exactSQL: true, offlineEditExport: true }
  await offlinePage.screenshot({ path: join(outDir, 'offline-standalone.png') })
  result.screenshots.push('offline-standalone.png')
  await offlineContext.close()
  await offlineBrowser.close()
  offlineBrowser = null

  log('检查桌面与窄屏布局、发送按钮可达、抽屉 Esc 与键盘焦点圈')
  for (const [width, height] of [[1440, 900], [1024, 768], [390, 844], [360, 800]]) {
    await page.setViewportSize({ width, height })
    await wait(350)
    const metrics = await page.evaluate(() => {
      const host = document.querySelector('#aiPanel')
      const rect = host.getBoundingClientRect()
      const send = document.querySelector('.sendBtn')?.getBoundingClientRect()
      const backdrop = document.querySelector('#aiBackdrop')
      const panelButtons = [...document.querySelectorAll('#aiPanel .aiNav button, #aiPanel .sendBtn')].filter(element => element.offsetParent !== null)
      return {
        innerWidth, innerHeight,
        hostHidden: host.hidden || getComputedStyle(host).display === 'none',
        host: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height), right: Math.round(rect.right), bottom: Math.round(rect.bottom) },
        hostClass: host.className,
        drawer: window.ModelStudioBridge.isDrawerMode(),
        backdropHidden: backdrop.hidden,
        documentScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        horizontalOverflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - innerWidth,
        hostHorizontalOverflow: host.scrollWidth - host.clientWidth,
        send: send ? { x: Math.round(send.x), y: Math.round(send.y), width: Math.round(send.width), height: Math.round(send.height), right: Math.round(send.right), bottom: Math.round(send.bottom), visible: send.width > 0 && send.height > 0 } : null,
        controlsInside: panelButtons.every(element => { const r = element.getBoundingClientRect(); return r.left >= -1 && r.right <= innerWidth + 1 && r.top >= -1 && r.bottom <= innerHeight + 1 }),
        navButtonCount: panelButtons.length
      }
    })
    assert.equal(metrics.hostHidden, false, width + 'px 主机隐藏')
    assert.ok(metrics.host.width <= metrics.innerWidth + 1, width + 'px 主机超过视口')
    assert.ok(metrics.host.x >= -1 && metrics.host.right <= metrics.innerWidth + 1, width + 'px 主机越出视口')
    assert.ok(metrics.horizontalOverflow <= 1, width + 'px 页面级横向溢出 ' + metrics.horizontalOverflow)
    assert.ok(metrics.hostHorizontalOverflow <= 1, width + 'px 面板内横向溢出 ' + metrics.hostHorizontalOverflow)
    assert.ok(metrics.send?.visible, width + 'px 发送按钮不可见')
    assert.ok(metrics.send.x >= 0 && metrics.send.right <= metrics.innerWidth && metrics.send.y >= 0 && metrics.send.bottom <= metrics.innerHeight, width + 'px 发送按钮被遮挡或超出视口')
    assert.equal(metrics.controlsInside, true, width + 'px 主要控件越出视口')
    if (width === 1440) {
      assert.equal(metrics.drawer, false)
      assert.equal(metrics.backdropHidden, true)
    } else {
      assert.equal(metrics.drawer, true)
      assert.equal(metrics.backdropHidden, false)
    }
    result.viewports[width + 'x' + height] = metrics
    const name = width === 1440 ? 'desktop-chat-1440.png' : width === 1024 ? 'narrow-1024.png' : width === 390 ? 'narrow-390-chat.png' : 'narrow-360-chat.png'
    if (width !== 1440) { await page.screenshot({ path: join(outDir, name) }); result.screenshots.push(name) }
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await wait(350)
  await page.locator('.composerInput').focus()
  await page.keyboard.press('Shift+Tab')
  let outsideFocus = 0
  for (let index = 0; index < 70; index++) {
    await page.keyboard.press('Tab')
    if (!(await page.evaluate(() => !!document.activeElement?.closest('#aiPanel')))) outsideFocus++
  }
  assert.equal(outsideFocus, 0, '抽屉 Tab 焦点应被限制在 AI 面板内')
  await page.locator('.composerInput').focus()
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.querySelector('#aiPanel')?.hidden === true && document.querySelector('#aiToggle')?.getAttribute('aria-expanded') === 'false')
  await page.click('#aiToggle')
  await page.waitForFunction(() => document.querySelector('#aiPanel')?.hidden === false)
  await wait(250)
  result.stages.drawerKeyboard = { tabTrap: true, escapeCloses: true, reopenViaToggle: true, focusLoopsChecked: 70 }
  log('所有浏览器检查通过；保存证据摘要')

  // 清理非预期运行错误；保留验收过程中的预期 HTTP 错误列表供检查。
  assert.deepEqual(result.runtimeErrors, [])
  assert.deepEqual(result.httpErrors.filter(item => !item.path.includes('favicon')), [])
  result.passed = true
  result.completedAt = new Date().toISOString()
  writeFileSync(join(outDir, 'e2e-result.json'), JSON.stringify(result, null, 2))
  log('PASS：技能导入 → Agent 草稿 → 新版本 → 历史恢复 → 原位应用/撤销 → 离线导出 → 桌面/窄屏/键盘。证据目录：' + outDir)
} catch (error) {
  failed = true
  result.passed = false
  result.error = { message: String(error?.message || error), stack: String(error?.stack || '').slice(0, 4000) }
  result.completedAt = new Date().toISOString()
  if (session) {
    result.fakeRequestSummary = session.fake.state.requests.map(item => ({ method: item.method, path: item.path, model: item.body?.model || null, messages: item.body?.messages?.length || null }))
    result.remainingFakeQueue = session.fake.state.queue.length
    console.error('[AI E2E] 假服务请求摘要：' + JSON.stringify(result.fakeRequestSummary.slice(-12)))
  }
  try { writeFileSync(join(outDir, 'e2e-result.json'), JSON.stringify(result, null, 2)) } catch {}
  if (page) {
    try { await page.screenshot({ path: join(outDir, 'failure.png') }); result.screenshots.push('failure.png') } catch {}
    try { console.error('[AI E2E] 页面文本尾部：\n' + (await page.locator('#aiPanel').innerText()).slice(-1600)) } catch {}
  }
  console.error('[AI E2E] FAIL：' + (error?.stack || error))
  process.exitCode = 1
} finally {
  await offlineBrowser?.close().catch(() => {})
  await browser?.close().catch(() => {})
  if (session) await session.close().catch(() => {})
  if (failed) log('已保留失败截图与 e2e-result.json，便于复核后重跑脚本。')
}
