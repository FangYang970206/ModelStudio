import { readUIMessageStream, parseJsonEventStream, uiMessageChunkSchema } from 'ai'

export class ApiError extends Error {
  constructor(message, { status = 0, code = 'network_error', details = null, retryable = false } = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
    this.retryable = retryable
  }
}

const csrf = () => document.querySelector('meta[name="modelstudio-ai-csrf"]')?.content || ''

function parseError(status, value, fallback) {
  if (value && typeof value === 'object' && typeof value.message === 'string') {
    return new ApiError(value.message, { status, code: value.code || 'api_error', details: value.details ?? null, retryable: !!value.retryable })
  }
  return new ApiError(fallback, { status, code: 'http_' + status })
}

async function readResponseError(response, fallback) {
  const text = await response.text().catch(() => '')
  try { return parseError(response.status, JSON.parse(text), fallback) } catch { return parseError(response.status, null, fallback) }
}

export async function apiRequest({ scope = 'A', pid, vid, path, method = 'GET', body, form, signal, raw = false }) {
  const base = scope === 'A' ? '/api/ai' : '/api/projects/' + pid + '/versions/' + vid + '/ai'
  const headers = { 'X-ModelStudio-CSRF': csrf() }
  const init = { method, headers, signal }
  if (form) init.body = form
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body) }
  let response
  try { response = await fetch(base + path, init) }
  catch (error) {
    if (error?.name === 'AbortError') throw error
    throw new ApiError('无法连接本机 ModelStudio 服务，请确认服务仍在运行。', { code: 'network_error', retryable: true })
  }
  if (raw) {
    if (!response.ok) throw await readResponseError(response, '请求失败。')
    return response
  }
  let value
  try { value = await response.json() } catch { value = null }
  if (!response.ok) throw parseError(response.status, value, '请求失败（' + response.status + '）。')
  return value
}

export const apiA = (path, options = {}) => apiRequest({ scope: 'A', path, ...options })
export const apiV = (snapshot, path, options = {}) => apiRequest({ scope: 'V', pid: snapshot.projectId, vid: snapshot.versionId, path, ...options })

export async function streamRun({ pid, vid, tid, body, signal, onUpdate, onRunId }) {
  const response = await fetch('/api/projects/' + pid + '/versions/' + vid + '/ai/threads/' + encodeURIComponent(tid) + '/runs', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ModelStudio-CSRF': csrf() }, body: JSON.stringify(body), signal
  })
  if (!response.ok) throw await readResponseError(response, '发送失败。')
  const type = String(response.headers.get('content-type') || '')
  const runId = response.headers.get('x-modelstudio-run-id') || null
  if (runId) onRunId?.(runId)
  if (type.includes('application/json')) {
    const value = await response.json()
    if (value.run?.id) onRunId?.(value.run.id)
    return { duplicate: true, runId: value.run?.id || null, run: value.run || null, streamError: null }
  }
  if (!response.body) throw new ApiError('服务端没有返回可读取的事件流。', { code: 'empty_stream', status: 502 })
  let streamError = null, lastMessage = null
  try {
    const chunks = parseJsonEventStream({ stream: response.body, schema: uiMessageChunkSchema }).pipeThrough(new TransformStream({
      transform(chunk, controller) {
        if (!chunk.success) throw chunk.error
        controller.enqueue(chunk.value)
      }
    }))
    const stream = readUIMessageStream({ stream: chunks, onError: error => { streamError = error } })
    for await (const message of stream) { lastMessage = message; onUpdate?.(message) }
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    streamError = streamError || error
  }
  return { duplicate: false, runId, lastMessage, streamError }
}

/** 把 AI SDK UIMessage 快照转换为面板的只读展示片段；不保存也不信任 HTML。 */
export function displayPartsFromUIMessage(message) {
  const parts = []
  for (const part of message?.parts || []) {
    if (part.type === 'text') { if (part.text) parts.push({ type: 'text', text: part.text }); continue }
    if (part.type === 'dynamic-tool' || String(part.type).startsWith('tool-')) {
      const name = part.toolName || String(part.type).slice(5)
      let status = 'running'
      if (part.state === 'output-available' || part.state === 'result') status = 'done'
      else if (part.state === 'output-error' || part.state === 'output-denied') status = 'error'
      parts.push({ type: 'tool', toolName: name, toolCallId: part.toolCallId, status, summary: liveSummary(name, part.output ?? part.errorText), input: part.input })
    }
  }
  return parts
}
function liveSummary(name, value) {
  if (value === undefined) return '正在执行…'
  if (typeof value === 'object' && value?.error) return (value.error.code || '错误') + '：' + (value.error.reason || value.error.message || '')
  if (typeof value === 'string') return value.slice(0, 220)
  if (name === 'propose_changes') return '已返回待审草稿；本轮完成后由服务端签发卡片。'
  if (name === 'get_model') return '已读取模型 ' + (value.model?.id || '') + '（' + (value.model?.fields?.length || 0) + ' 个字段）'
  if (name === 'get_table_mapping') return '已读取 ' + (value.table?.name || '表映射')
  if (name === 'load_skill') return '已加载技能 ' + (value.name || value.skillId || '')
  if (name === 'validate_model' || name === 'preview_changes') return value.ok ? '校验通过：' + (value.changes?.length || 0) + ' 项差异' : '校验未通过'
  if (Array.isArray(value.items)) return '已返回 ' + value.items.length + ' 项'
  return '已返回结果'
}

export function errorText(error) {
  if (!error) return '未知错误'
  if (error instanceof ApiError) return error.message
  if (error?.name === 'AbortError') return '请求已取消'
  return error.message || '请求失败'
}
