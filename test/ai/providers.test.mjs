import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { rmSync } from 'node:fs'
import { launchAi } from './helpers.mjs'

test('凭据引用、敏感头与能力缓存：浏览器和数据库元数据均不保存临时 Key 明文', async () => {
  const { apiA, fake, createProvider, close, dbFile } = await launchAi()
  try {
    const created = await createProvider({ name: '临时凭据服务', authMode: 'ephemeral', apiKey: 'ephemeral-secret-123' }, 'full')
    assert.equal(created.authMode, 'ephemeral')
    assert.equal(created.secretConfigured, true)
    assert.equal(JSON.stringify(created).includes('ephemeral-secret-123'), false)
    const fetched = await apiA('/providers/' + created.id)
    assert.equal(JSON.stringify(fetched.value).includes('ephemeral-secret-123'), false)
    const sql = new DatabaseSync(dbFile, { readOnly: true })
    const row = sql.prepare('SELECT * FROM ai_providers WHERE id=?').get(created.id)
    assert.equal(row.secret_ref, null)
    assert.equal(String(row.options_json).includes('ephemeral-secret-123'), false)
    sql.close()
    assert.equal(fake.state.requests.filter(item => item.method === 'POST').every(item => item.headers.authorization === 'Bearer ephemeral-secret-123'), true)
    const listed = await apiA('/providers/' + created.id + '/models', 'POST', {})
    assert.equal(listed.status, 200)
    assert.deepEqual(listed.value.models.map(item => item.id), ['fake-model'])
    assert.equal(fake.state.requests.filter(item => item.method === 'GET').at(-1).path, '/v1/models')

    const cached = await apiA('/providers/' + created.id + '/test', 'POST', { model: 'fake-model', mode: 'quick' })
    assert.equal(cached.value.cached, true)
    assert.equal(cached.value.mode, 'full')

    const renamed = await apiA('/providers/' + created.id, 'PATCH', { name: '改名后仍保留内存凭据' })
    assert.equal(renamed.value.provider.name, '改名后仍保留内存凭据')
    assert.equal(renamed.value.provider.secretConfigured, true)
    const stillCached = await apiA('/providers/' + created.id + '/test', 'POST', { model: 'fake-model', mode: 'full' })
    assert.equal(stillCached.value.cached, true)
    assert.equal(stillCached.value.checks.structured.status, 'pass')
    const structured = fake.requests.findLast(request => request.method === 'POST').body.response_format
    assert.equal(structured.type, 'json_schema')
    assert.equal(structured.json_schema.strict, true)
    assert.deepEqual(structured.json_schema.schema.required, ['status', 'count'])
    assert.equal(structured.json_schema.schema.properties.count.type, 'integer')

    const optionChanged = await apiA('/providers/' + created.id, 'PATCH', { options: { maxSteps: 9 } })
    assert.equal(optionChanged.value.provider.options.maxSteps, 9)
    const afterOption = await apiA('/providers/' + created.id + '/test', 'POST', { model: 'fake-model', mode: 'quick' })
    assert.equal(afterOption.value.cached, false)
    assert.equal(afterOption.value.checks.basic.status, 'pass')
    assert.deepEqual(Object.keys(afterOption.value.checks), ['basic'])

    const changedKey = await apiA('/providers/' + created.id, 'PATCH', { apiKey: 'new-secret-456' })
    assert.equal(changedKey.value.provider.secretConfigured, true)
    const afterKey = await apiA('/providers/' + created.id + '/test', 'POST', { model: 'fake-model', mode: 'full' })
    assert.equal(afterKey.value.cached, false)
    const lastChat = fake.state.requests.filter(item => item.method === 'POST').at(-1)
    assert.equal(lastChat.headers.authorization, 'Bearer new-secret-456')
  } finally { await close() }
})

test('环境变量凭据与敏感自定义头只在服务端解析，响应不含值', async () => {
  const env = { ...process.env, MODELSTUDIO_AI_TEST_KEY: 'secret-env-xyz', MODELSTUDIO_AI_HEADER: 'header-secret-abc' }
  const { apiA, fake, createProvider, close } = await launchAi({ env })
  try {
    const provider = await createProvider({
      name: '环境变量服务', authMode: 'env',
      options: { headers: [{ name: 'X-Tenant', value: 'tenant-1' }, { name: 'X-API-Key', secretRef: 'MODELSTUDIO_AI_HEADER' }] }
    }, 'full')
    const publicValue = (await apiA('/providers/' + provider.id)).value
    const text = JSON.stringify(publicValue)
    assert.equal(text.includes('secret-env-xyz'), false)
    assert.equal(text.includes('header-secret-abc'), false)
    assert.equal(text.includes('tenant-1'), true)
    assert.deepEqual(publicValue.provider.options.headers[1], { name: 'X-API-Key', secretRef: 'MODELSTUDIO_AI_HEADER' })
    const posts = fake.state.requests.filter(item => item.method === 'POST')
    assert.ok(posts.length >= 4)
    for (const request of posts) {
      assert.equal(request.headers.authorization, 'Bearer secret-env-xyz')
      assert.equal(request.headers['x-tenant'], 'tenant-1')
      assert.equal(request.headers['x-api-key'], 'header-secret-abc')
    }
    assert.equal(fake.requests.filter(item => item.method === 'GET').length, 0)
  } finally { await close() }
})

test('重启清空临时 Key、保留历史名称快照；删除服务不删除会话与模型', async () => {
  const env = { ...process.env }
  let session = await launchAi({ env })
  const { apiA, apiV, fake, createProvider, createThread, runBody } = session
  const provider = await createProvider({ name: '重启前服务', authMode: 'ephemeral', apiKey: 'memory-only-secret' }, 'full')
  const thread = await createThread(provider, 'ask')
  fake.enqueue({ text: '重启前的回答。' })
  const first = await session.startRun(thread.id, runBody(provider, 'req-restart-0001', { mode: 'ask', text: '只读测试重启前会话', attachments: [] }))
  await first.text
  assert.equal(first.status, 200)
  const beforeDelete = await apiV('/runs/' + first.runId)
  assert.equal(beforeDelete.value.run.status, 'completed')
  const deleted = await apiA('/providers/' + provider.id, 'DELETE')
  assert.equal(deleted.value.ok, true)
  const history = await apiV('/threads/' + thread.id)
  assert.equal(history.value.thread.providerId, null)
  assert.equal(history.value.thread.providerName, '重启前服务')
  assert.equal(history.value.thread.providerMissing, true)
  const messages = await apiV('/threads/' + thread.id + '/messages')
  assert.ok(messages.value.items.some(item => item.role === 'assistant' && item.parts.some(part => part.text?.includes('重启前的回答'))))
  const failedSend = await session.startRun(thread.id, runBody(provider, 'req-deleted-provider-1', { mode: 'ask', text: '重新选择服务', attachments: [] }))
  assert.equal(failedSend.status, 404)
  const models = await apiA('/providers/' + provider.id + '/models', 'POST', {})
  assert.equal(models.status, 404)
  const folder = session.folder, dbFile = session.dbFile
  const fakeServer = session.fake
  await session.close({ keepFake: true })
  session = await launchAi({ folder, dbFile, fakeServer, env })
  try {
    const secondProvider = await session.createProvider({ name: '重启后服务', authMode: 'ephemeral', apiKey: 'after-restart' }, 'full')
    const val = await session.apiA('/providers/' + secondProvider.id)
    assert.equal(val.value.provider.secretConfigured, true)
    const newThread = await session.createThread(secondProvider, 'ask')
    session.fake.enqueue({ text: '重启后的回答。' })
    const second = await session.startRun(newThread.id, session.runBody(secondProvider, 'req-restart-0002', { mode: 'ask', text: '重启后新会话', attachments: [] }))
    await second.text
    assert.equal((await session.apiV('/runs/' + second.runId)).value.run.status, 'completed')
    const oldMessages = await session.apiV('/threads/' + thread.id + '/messages')
    assert.ok(oldMessages.value.items.some(item => item.role === 'assistant' && item.parts.some(part => part.text?.includes('重启前的回答'))))
  } finally { await session.close(); try { rmSync(folder, { recursive: true, force: true }) } catch {} }
})

test('缺少凭据的环境变量服务拒绝真实调用但不泄露其他环境变量', async () => {
  const env = { ...process.env }
  delete env.MODELSTUDIO_AI_MISSING_KEY
  const { apiA, createProvider, close } = await launchAi({ env })
  try {
    const provider = await createProvider({ name: '缺变量服务', authMode: 'env', secretRef: 'MODELSTUDIO_AI_MISSING_KEY' }, null)
    const caps = await apiA('/providers/' + provider.id + '/capabilities?model=fake-model')
    assert.equal(caps.value.capabilities, null)
    const tested = await apiA('/providers/' + provider.id + '/test', 'POST', { model: 'fake-model', mode: 'full' })
    assert.equal(tested.status, 200)
    assert.equal(tested.value.checks.basic.status, 'failed')
    assert.equal(tested.value.checks.basic.code, 'credential_missing')
    assert.equal(JSON.stringify(tested.value).includes('PATH'), false)
  } finally { await close() }
})

test('完整检测区分能力不支持；快速检测只测基本对话；模型列表失败仍可手填模型', async () => {
  const limited = await launchAi({ fake: { noStreaming: true, noTools: true, noStructured: true, models: ['m1', 'm2'], models404: true } })
  try {
    const provider = await limited.createProvider({ name: '受限服务' }, null, 'm1')
    const quick = await limited.apiA('/providers/' + provider.id + '/test', 'POST', { model: 'm1', mode: 'quick' })
    assert.equal(quick.value.checks.basic.status, 'pass')
    assert.deepEqual(Object.keys(quick.value.checks), ['basic'])
    const full = await limited.apiA('/providers/' + provider.id + '/test', 'POST', { model: 'm1', mode: 'full', force: true })
    assert.equal(full.value.checks.basic.status, 'pass')
    assert.equal(full.value.checks.stream.status, 'unsupported')
    assert.equal(full.value.checks.tool.status, 'unsupported')
    assert.equal(full.value.checks.toolResult.status, 'unsupported')
    assert.equal(full.value.checks.structured.status, 'unsupported')
    assert.equal(full.value.checks.stream.code, 'protocol_error')
    assert.equal(limited.fake.requests.at(-1).body.response_format.type, 'json_schema')
    const thread = await limited.createThread(provider)
    limited.fake.enqueue({ text: JSON.stringify({ summary: '纯 JSON 降级', operations: [{ type: 'add_field', modelId: 'Intent', field: { name: 'priority', type: 'int', many: false } }] }) })
    const run = await limited.startRun(thread.id, limited.runBody(provider, 'req-unsupported-schema', { model: 'm1' }))
    assert.equal(run.status, 200)
    const state = (await limited.apiV('/runs/' + run.runId)).value.run
    assert.equal(state.status, 'completed')
    assert.equal(state.proposalIds.length, 1)
    assert.equal(limited.fake.requests.at(-1).body.response_format, undefined)
    const list = await limited.apiA('/providers/' + provider.id + '/models', 'POST', {})
    assert.equal(list.status, 502)
    assert.equal(list.value.code, 'upstream_not_found')
    const rawText = JSON.stringify(list.value)
    assert.equal(rawText.includes('fake error'), false)
  } finally { await limited.close() }
})

test('能力检测遵守配置的输出预算，正文耗尽预算时给出专项提示', async t => {
  const { apiA, fake, createProvider, close } = await launchAi()
  t.after(close)
  const provider = await createProvider({ options: { maxOutputTokens: 384 } }, null)
  fake.enqueue({ text: '', finishReason: 'length' }, { text: '', finishReason: 'length' })
  const endpoint = '/providers/' + provider.id + '/test'
  const full = await apiA(endpoint, 'POST', { mode: 'full' })
  for (const check of ['basic', 'stream']) {
    assert.equal(full.value.checks[check].status, 'failed')
    assert.equal(full.value.checks[check].code, 'probe_output_limit')
    assert.match(full.value.checks[check].message, /输出预算/)
  }
  assert.equal(full.value.checks.structured.status, 'pass')
  assert.equal(fake.requests[0].body.max_tokens, 384)
  assert.equal(fake.requests[1].body.max_tokens, 384)
})

test('Base URL 校验拒绝凭据、片段、查询、完整端点和云元数据', async () => {
  const { apiA, fake, close } = await launchAi()
  try {
    for (const baseUrl of ['https://user:pass@example.com/v1', 'https://example.com/v1#frag', 'https://example.com/v1?x=1', 'https://example.com/v1/chat/completions', 'https://example.com/v1/models', 'file:///etc/passwd', 'not a url', 'http://metadata.google.internal/v1', 'http://169.254.169.254/v1']) {
      const response = await apiA('/providers', 'POST', { name: '坏地址' + Math.random(), baseUrl, authMode: 'none', defaultModel: 'x' })
      assert.ok([400].includes(response.status), baseUrl + ' -> ' + response.status)
      if (baseUrl.includes('metadata') || baseUrl.includes('169.254')) assert.equal(response.value.code, 'metadata_target')
    }
    const noCredPlain = await apiA('/providers', 'POST', { name: '明文敏感头', baseUrl: 'https://example.com/v1', authMode: 'none', defaultModel: 'x', options: { headers: [{ name: 'X-API-Key', value: 'plaintext' }] } })
    assert.equal(noCredPlain.status, 400)
    assert.equal(noCredPlain.value.code, 'sensitive_header')
    const reserved = await apiA('/providers', 'POST', { name: '保留请求头', baseUrl: 'https://example.com/v1', authMode: 'none', defaultModel: 'x', options: { headers: [{ name: 'Host', value: 'evil' }] } })
    assert.equal(reserved.status, 400)
    assert.equal(reserved.value.code, 'invalid_headers')
    const badRef = await apiA('/providers', 'POST', { name: '坏引用', baseUrl: 'https://example.com/v1', authMode: 'env', secretRef: 'PATH', defaultModel: 'x' })
    assert.equal(badRef.status, 400)
    assert.equal(badRef.value.code, 'invalid_secret_ref')
    const noDefault = await apiA('/providers', 'POST', { name: '无默认模型', baseUrl: fake.baseUrl, authMode: 'none', defaultModel: '' })
    assert.equal(noDefault.status, 201)
    const missingModel = await apiA('/providers/' + noDefault.value.provider.id + '/test', 'POST', { mode: 'quick' })
    assert.equal(missingModel.status, 400)
    assert.equal(missingModel.value.code, 'invalid_model')
    const unknownField = await apiA('/providers', 'POST', { name: 'x', baseUrl: fake.baseUrl, authMode: 'none', model: 'not-allowed' })
    assert.equal(unknownField.status, 400)
  } finally { await close() }
})

test('HTTP 服务直接获取模型和测试连接，兼容旧客户端和已有配置', async t => {
  const { apiA, fake, createProvider, close, dbFile } = await launchAi()
  t.after(close)
  const baseUrl = new URL(fake.baseUrl)
  baseUrl.hostname = 'localhost'
  const provider = await createProvider({ baseUrl: baseUrl.href, authMode: 'ephemeral', apiKey: 'test-http-key', options: { allowInsecure: false } }, null)
  assert.equal(provider.options.allowInsecure, undefined)
  const endpoint = '/providers/' + provider.id
  const initial = await apiA(endpoint + '/test', 'POST', { mode: 'quick' })
  assert.equal(initial.value.checks.basic.status, 'pass')
  const sql = new DatabaseSync(dbFile)
  try {
    const legacyOptions = { ...provider.options, allowInsecure: false }
    sql.prepare('UPDATE ai_providers SET options_json=? WHERE id=?').run(JSON.stringify(legacyOptions), provider.id)
  } finally { sql.close() }
  const models = await apiA(endpoint + '/models', 'POST', {})
  assert.equal(models.status, 200)
  assert.ok(models.value.models.some(model => model.id === 'fake-model'))
  const quick = await apiA(endpoint + '/test', 'POST', { mode: 'quick' })
  assert.equal(quick.value.checks.basic.status, 'pass')
  assert.equal(quick.value.cached, true)
  assert.equal(fake.requests.length, 2)
  for (const request of fake.requests) assert.equal(request.headers.authorization, 'Bearer test-http-key')
})

test('同源不跟随重定向且错误不回显上游响应体', async () => {
  const { apiA, fake, createProvider, close } = await launchAi()
  try {
    const provider = await createProvider({ name: '重定向服务', authMode: 'ephemeral', apiKey: 'redirect-secret' }, null)
    let redirected = false
    fake.state.redirect = 'https://evil.example/collect'
    // 能力检测的每一项都会把重定向归类为可读的失败，且不会访问目标站点。
    const tested = await apiA('/providers/' + provider.id + '/test', 'POST', { model: 'fake-model', mode: 'full' })
    assert.equal(tested.value.checks.basic.status, 'failed')
    assert.equal(tested.value.checks.basic.code, 'upstream_redirect')
    assert.equal(JSON.stringify(tested.value).includes('redirect-secret'), false)
    assert.equal(JSON.stringify(tested.value).includes('evil.example'), false)
    fake.state.redirect = null
    fake.state.requests.length = 0
    fake.fail({ status: 500, message: 'SENSITIVE-UPSTREAM-BODY' })
    const again = await apiA('/providers/' + provider.id + '/test', 'POST', { model: 'fake-model', mode: 'quick', force: true })
    assert.equal(again.value.checks.basic.status, 'failed')
    assert.equal(again.value.checks.basic.message, '模型服务暂时不可用，请稍后重试。')
    assert.equal(JSON.stringify(again.value).includes('SENSITIVE-UPSTREAM-BODY'), false)
    assert.equal(JSON.stringify(again.value).includes('redirect-secret'), false)
  } finally { await close() }
})
