import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { launchAi } from './helpers.mjs'

test('上游鉴权、限流、超时和流中断产生可读终态，且 SDK 不重试', async t => {
  const session = await launchAi()
  t.after(() => session.close())
  const provider = await session.createProvider({ options: { timeoutMs: 1000 } }, 'full')
  const faults = [
    { code: 'auth_error', reply: { __fail: { status: 401, message: 'UPSTREAM_SECRET_SENTINEL' } } },
    { code: 'rate_limited', reply: { __fail: { status: 429, message: 'UPSTREAM_SECRET_SENTINEL' } } },
    { code: 'timeout', hold: true },
    { code: 'network_error', reply: { text: '已经收到的文本', disconnectAfterChunks: true } }
  ]
  for (const { code, reply, hold } of faults) {
    await t.test(code, async () => {
      const before = session.fake.requests.length
      const thread = await session.createThread(provider)
      const latch = Promise.withResolvers()
      if (hold) session.fake.hold(latch.promise)
      else session.fake.enqueue(reply)
      let result
      try { result = await session.startRun(thread.id, session.runBody(provider, 'req-fault-' + code)) }
      finally { session.fake.release(); latch.resolve() }
      assert.equal(result.status, 200)
      const { run } = (await session.apiV('/runs/' + result.runId)).value
      assert.equal(run.status, 'failed')
      assert.equal(run.errorCode, code)
      assert.match(run.errorMessage, /[\u4e00-\u9fff]/)
      assert.deepEqual(run.proposalIds, [])
      assert.match(result.text, /"type":"(?:abort|error)"/)
      assert.doesNotMatch(result.text, /UPSTREAM_SECRET_SENTINEL/)
      assert.equal(session.fake.requests.length - before, 1)
    })
  }
})

test('客户端断开阻塞请求后运行中断，无重试或迟到提案', async t => {
  const session = await launchAi()
  t.after(() => session.close())
  const provider = await session.createProvider({}, 'full')
  const thread = await session.createThread(provider)
  const latch = Promise.withResolvers()
  session.fake.hold(latch.promise)
  const before = session.fake.requests.length
  const controller = new AbortController()
  const id = 'req-client-disconnect'
  const version = '/api/projects/1/versions/1/ai'
  const path = '/threads/' + thread.id + '/runs'
  const response = fetch(session.base + version + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ModelStudio-CSRF': session.csrf },
    body: JSON.stringify(session.runBody(provider, id)), signal: controller.signal
  }).then(result => result.text())
  try {
    for (let i = 0; i < 100 && session.fake.requests.length === before; i++) await delay(20)
    assert.equal(session.fake.requests.length - before, 1)
    controller.abort()
    await assert.rejects(response, { name: 'AbortError' })
    let run
    for (let i = 0; i < 100; i++) {
      run = (await session.apiV(path + '?requestId=' + id)).value.run
      if (run?.status === 'interrupted') break
      await delay(20)
    }
    assert.equal(run?.status, 'interrupted')
    assert.deepEqual(run.proposalIds, [])
    assert.equal(session.fake.requests.length - before, 1)
  } finally { controller.abort(); session.fake.release(); latch.resolve() }
})

test('半段 JSON 只纠正一次，错误工具输入和残缺输出均无可应用提案', async t => {
  const session = await launchAi()
  t.after(() => session.close())
  const full = await session.createProvider({}, 'full')
  const thread = await session.createThread(full)
  session.fake.enqueue({ toolCalls: [{ name: 'propose_changes', arguments: { summary: '无合法操作', operations: 'wrong' } }] }, { text: '工具输入错误。' })
  const invalid = await session.startRun(thread.id, session.runBody(full, 'req-invalid-tool-input'))
  assert.equal(invalid.status, 200)
  assert.match(invalid.text, /tool-input-error|tool-output-error/)
  const invalidRun = (await session.apiV('/runs/' + invalid.runId)).value.run
  assert.notEqual(invalidRun.status, 'running')
  assert.deepEqual(invalidRun.proposalIds, [])

  const quick = await session.createProvider({ name: '纯 JSON 假网关' }, 'quick')
  const strictThread = await session.createThread(quick)
  const before = session.fake.requests.length
  session.fake.enqueue({ text: '{"summary":"半段输出","operations":[', finishReason: 'length' }, { text: '{"summary":', finishReason: 'length' })
  const incomplete = await session.startRun(strictThread.id, session.runBody(quick, 'req-incomplete-json'))
  assert.equal(incomplete.status, 200)
  assert.match(incomplete.text, /未创建任何草稿/)
  const incompleteRun = (await session.apiV('/runs/' + incomplete.runId)).value.run
  assert.equal(incompleteRun.errorCode, 'proposal_rejected')
  assert.deepEqual(incompleteRun.proposalIds, [])
  assert.equal(session.fake.requests.length - before, 2)
  const version = await (await fetch(session.base + '/api/projects/1/versions/1')).json()
  assert.equal(version.revision, 1)
})
