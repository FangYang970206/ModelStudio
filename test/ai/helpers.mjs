import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { studio } from '../../server.mjs'
import { startFakeOpenAI } from './fake-openai.mjs'

export async function launchAi({ fake: fakeOptions, fakeServer: injectedFake = null, env = process.env, now, backup = false, filePath, folder } = {}) {
  const ownFolder = !folder
  folder = folder || mkdtempSync(join(tmpdir(), 'modelstudio-ai-'))
  const dbFile = filePath || join(folder, 'studio.sqlite')
  const fakeServer = injectedFake || await startFakeOpenAI(fakeOptions)
  const server = studio(dbFile, { aiDir: folder, backup, env, now }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  const html = await (await fetch(base + '/')).text()
  const csrf = /name="modelstudio-ai-csrf" content="([^"]+)"/.exec(html)?.[1] || ''
  async function request(path, method = 'GET', body, { headers = {}, root = '/api/ai', rawResponse = false, omitCsrf = false } = {}) {
    const finalHeaders = { ...headers }
    if (!omitCsrf) finalHeaders['X-ModelStudio-CSRF'] = csrf
    if (body !== undefined && !(body instanceof FormData)) finalHeaders['Content-Type'] = 'application/json'
    const response = await fetch(base + root + path, { method, headers: finalHeaders, body: body === undefined ? undefined : (body instanceof FormData ? body : JSON.stringify(body)) })
    if (rawResponse) return response
    let value = null
    try { value = await response.json() } catch {}
    return { status: response.status, value, headers: response.headers }
  }
  const api = async (path, method = 'GET', body, options = {}) => (await request(path, method, body, options)).value
  const apiA = (path, method = 'GET', body, options = {}) => request(path, method, body, options)
  const apiV = (path, method = 'GET', body, options = {}) => request(path, method, body, { ...options, root: '/api/projects/1/versions/1/ai' })
  async function createProvider(input = {}, test = 'full', model = 'fake-model') {
    const response = await apiA('/providers', 'POST', {
      name: input.name || '测试服务', baseUrl: input.baseUrl || fakeServer.baseUrl, authMode: input.authMode || 'none',
      ...(input.authMode === 'env' || input.authMode === 'ephemeral' ? { secretRef: input.authMode === 'env' ? (input.secretRef || 'MODELSTUDIO_AI_TEST_KEY') : null } : {}),
      ...(input.authMode === 'ephemeral' ? { apiKey: input.apiKey || 'ephemeral-secret-123' } : {}),
      defaultModel: model, options: { allowInsecure: true, stream: true, timeoutMs: 5000, contextBudget: 32000, maxSteps: 8, ...(input.options || {}) },
      ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}), ...(input.extra || {})
    })
    if (response.status >= 400) throw new Error('create provider failed: ' + response.status + ' ' + JSON.stringify(response.value))
    const provider = response.value.provider
    if (test) {
      const tested = await apiA('/providers/' + provider.id + '/test', 'POST', { model, mode: test })
      if (tested.status !== 200) throw new Error('provider test failed: ' + JSON.stringify(tested.value))
    }
    return provider
  }
  async function createThread(provider, mode = 'agent') {
    const result = await apiV('/threads', 'POST', { mode, providerId: provider.id, model: provider.defaultModel || 'fake-model' })
    if (result.status >= 400) throw new Error('create thread failed: ' + JSON.stringify(result.value))
    return result.value.thread
  }
  function runBody(provider, requestId, overrides = {}) {
    return { requestId, revision: 1, mode: 'agent', providerId: provider.id, model: 'fake-model', text: '给 Intent 增加 priority 并建索引', scope: 'selected', modelIds: ['Intent'], domainNames: [], skillIds: [], attachments: [], parentProposalId: null, ...overrides }
  }
  async function startRun(tid, body) {
    const response = await fetch(base + '/api/projects/1/versions/1/ai/threads/' + tid + '/runs', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ModelStudio-CSRF': csrf }, body: JSON.stringify(body) })
    const text = await response.text()
    return { response, status: response.status, text, runId: response.headers.get('x-modelstudio-run-id'), contentType: response.headers.get('content-type') }
  }
  async function close({ keepFake = false } = {}) {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    if (!keepFake) await fakeServer.close()
    if (ownFolder && !keepFake) { try { rmSync(folder, { recursive: true, force: true }) } catch {} }
  }
  return { base, folder, dbFile, csrf, html, server, fake: fakeServer, apiA, apiV, api, request, createProvider, createThread, runBody, startRun, close }
}

export const sampleOperations = [
  { type: 'add_field', modelId: 'Intent', field: { name: 'priority', type: 'int', many: false } },
  { type: 'add_index', modelId: 'Intent', columns: ['state', 'priority'] }
]
