// 本地 OpenAI 兼容假服务。可编程队列只用于自动化测试，不包含任何真实凭据或业务数据。
import { createServer } from 'node:http'

const sse = (res, payload) => res.write('data: ' + JSON.stringify(payload) + '\n\n')
const chunk = (model, delta, finish = null) => ({
  id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 1, model,
  choices: [{ index: 0, delta, finish_reason: finish }]
})

export async function startFakeOpenAI({ models = ['fake-model'], models404 = false, noStreaming = false, noTools = false, noStructured = false, delay = 0 } = {}) {
  const state = { queue: [], requests: [], fails: [], hold: null, delay, noStreaming, noTools, noStructured, redirect: null }
  function nextFail() { return state.fails.shift() || null }
  function capabilityReply(body) {
    const text = JSON.stringify(body.messages || [])
    if (text.includes('capability_echo')) {
      const hasToolResult = (body.messages || []).some(message => message.role === 'tool')
      if (hasToolResult) return { text: 'TOOL_OK' }
      if (state.noTools) return { __fail: { status: 400, message: 'tools are not supported by this fake' } }
      return { toolCalls: [{ id: 'call_capability', name: 'capability_echo', arguments: { token: 'ping' } }] }
    }
    if (text.includes('Return the JSON object with status ok and count 1.')) {
      if (body.response_format?.type !== 'json_schema') return { __fail: { status: 400, message: 'fake capability probe requires response_format json_schema' } }
      return { text: JSON.stringify({ status: 'ok', count: 1 }) }
    }
    if (text.includes('流式连接正常')) {
      if (state.noStreaming && body.stream) return { __fail: { status: 400, message: 'stream is not supported' } }
      return { text: '流式连接正常。', streamChunks: ['流式', '连接', '正常。'] }
    }
    if (text.includes('连接测试')) return { text: '连接正常' }
    return null
  }
  function nextReply(body) {
    const failure = nextFail()
    if (failure) return { __fail: failure }
    if (state.noStructured && body.response_format?.type === 'json_schema') return { __fail: { status: 400, message: 'response_format json_schema is not supported' } }
    if (state.queue.length) {
      const item = state.queue.shift()
      return typeof item === 'function' ? item(body) : item
    }
    return capabilityReply(body) || { text: '（测试假服务未编排此请求的回复）' }
  }
  function sendFailure(res, failure) {
    res.statusCode = failure.status || 500
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ error: { message: failure.message || 'fake error', type: 'fake_error', code: 'fake' } }))
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'GET' && /\/models$/.test(url.pathname)) {
      state.requests.push({ method: 'GET', path: url.pathname, headers: req.headers })
      if (models404) { res.statusCode = 404; res.end(JSON.stringify({ error: { message: 'not found' } })); return }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ object: 'list', data: models.map(id => ({ id: typeof id === 'string' ? id : id.id, object: 'model' })) }))
      return
    }
    if (req.method !== 'POST' || !/\/chat\/completions$/.test(url.pathname)) {
      res.statusCode = 404
      res.end(JSON.stringify({ error: { message: 'not found' } }))
      return
    }
    const chunks = []
    for await (const part of req) chunks.push(part)
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { res.statusCode = 400; res.end('{}'); return }
    state.requests.push({ method: 'POST', path: url.pathname, headers: req.headers, body })
    if (state.redirect) { res.statusCode = 302; res.setHeader('Location', state.redirect); res.end(); return }
    if (state.hold) await state.hold
    if (state.delay) await new Promise(resolve => setTimeout(resolve, state.delay))
    const reply = nextReply(body)
    if (reply.__fail) { sendFailure(res, reply.__fail); return }
    const model = body.model || 'fake-model'
    const calls = (reply.toolCalls || []).map((call, index) => ({
      id: call.id || 'call_' + index + '_' + Date.now(), type: 'function', function: { name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments || {}) }
    }))
    if (body.stream && !reply.nonStream) {
      res.statusCode = 200
      res.setHeader('Content-Type', 'text/event-stream')
      res.setHeader('Cache-Control', 'no-cache')
      res.setHeader('Connection', 'keep-alive')
      res.flushHeaders?.()
      sse(res, chunk(model, { role: 'assistant', content: reply.text ? '' : null, ...(calls.length ? { tool_calls: calls.map((call, index) => ({ index, ...call, function: { name: call.function.name, arguments: '' } })) } : {}) }))
      if (reply.text) {
        const pieces = reply.streamChunks || (reply.text.match(/.{1,2}/gs) || [reply.text])
        for (const piece of pieces) {
          if (state.hold) await state.hold
          sse(res, chunk(model, { content: piece }))
        }
      }
      if (calls.length) for (const [index, call] of calls.entries()) sse(res, chunk(model, { tool_calls: [{ index, function: { arguments: call.function.arguments } }] }))
      if (reply.disconnectAfterChunks) { res.socket.end(); return }
      sse(res, chunk(model, {}, calls.length ? 'tool_calls' : (reply.finishReason || 'stop')))
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({
      id: 'chatcmpl-fake', object: 'chat.completion', created: 1, model,
      choices: [{ index: 0, message: { role: 'assistant', content: reply.text ?? null, ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: calls.length ? 'tool_calls' : (reply.finishReason || 'stop') }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    }))
  })
  // 假服务在一次浏览器验收期间会被能力检测、模型列表、多轮工具调用和页面刷新反复复用。
  // 保持连接足够长，避免 Node 默认 5 秒 keep-alive 关闭与 undici 复用发生竞争，造成假超时。
  server.keepAliveTimeout = 120000
  server.headersTimeout = 130000
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    state, baseUrl: 'http://127.0.0.1:' + port + '/v1',
    enqueue: (...items) => { state.queue.push(...items) },
    fail: (...items) => { state.fails.push(...items) },
    requests: state.requests,
    hold: promise => { state.hold = promise },
    release: () => { state.hold = null },
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve) })
  }
}
