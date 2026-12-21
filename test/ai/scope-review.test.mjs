import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { launchAi, sampleOperations } from './helpers.mjs'

const turn = (summary, operations, extra = {}) => ({ summary, operations, ...extra })
const tool = (name, args) => ({ toolCalls: [{ name, arguments: args }] })
const versionPath = '/api/projects/1/versions/1'

async function runInfo(session, result) {
  assert.equal(result.status, 200, result.text)
  return (await session.apiV('/runs/' + result.runId)).value.run
}

test('T04 同会话收缩、切换服务和分支只外发相容的最近历史', async t => {
  const session = await launchAi()
  t.after(() => session.close())
  const first = await session.createProvider({}, 'quick')
  const second = await session.createProvider({ name: '第二服务' }, 'quick')
  const thread = await session.createThread(first, 'ask')
  async function ask(tid, provider, key, overrides = {}) {
    session.fake.enqueue({ text: 'assistant-' + key })
    const result = await session.startRun(tid, session.runBody(provider, 'req-scope-' + key, {
      mode: 'ask', text: 'user-' + key, ...overrides
    }))
    assert.equal((await runInfo(session, result)).status, 'completed')
    return JSON.stringify(session.fake.requests.at(-1).body.messages)
  }
  await ask(thread.id, first, 'wide-private', { scope: 'version' })
  const narrow = await ask(thread.id, first, 'narrow-safe')
  assert.doesNotMatch(narrow, /wide-private/)
  const widened = await ask(thread.id, first, 'wide-again', { scope: 'version' })
  assert.match(widened, /narrow-safe/)
  assert.doesNotMatch(widened, /wide-private/)
  const switched = await ask(thread.id, second, 'second-service', { scope: 'version' })
  assert.doesNotMatch(switched, /wide-private|narrow-safe|wide-again/)
  const switchedBack = await ask(thread.id, first, 'first-again', { scope: 'version' })
  assert.doesNotMatch(switchedBack, /wide-private|narrow-safe|wide-again|second-service/)

  const original = (await session.apiV('/threads/' + thread.id + '/messages')).value.items
  const forkPoint = original.find(message => message.parts.some(part => part.text === 'user-wide-again'))
  const branch = (await session.apiV('/threads', 'POST', { parentMessageId: forkPoint.id })).value.thread
  const local = (await session.apiV('/threads/' + branch.id + '/messages')).value.items
  assert.ok(local.some(message => message.parts.some(part => part.text === 'assistant-wide-private')))
  assert.doesNotMatch(JSON.stringify(local), /server-history-context/)
  const branchNarrow = await ask(branch.id, first, 'fork-narrow')
  assert.match(branchNarrow, /narrow-safe/)
  assert.doesNotMatch(branchNarrow, /wide-private/)
  const otherBranch = (await session.apiV('/threads', 'POST', { parentMessageId: forkPoint.id })).value.thread
  const branchSwitched = await ask(otherBranch.id, second, 'fork-service')
  assert.doesNotMatch(branchSwitched, /wide-private|narrow-safe/)
  const afterSwitch = original.find(message => message.parts.some(part => part.text === 'user-first-again'))
  const switchedBranch = (await session.apiV('/threads', 'POST', { parentMessageId: afterSwitch.id })).value.thread
  const branchFirst = await ask(switchedBranch.id, first, 'fork-first-after-switch', { scope: 'version' })
  assert.doesNotMatch(branchFirst, /wide-private|narrow-safe|wide-again|second-service/)
})

test('T20 工具试算、提交、严格 JSON 和父草稿均校验直接修改与跨范围影响', async t => {
  const session = await launchAi()
  t.after(() => session.close())
  const full = await session.createProvider({}, 'full')
  const quick = await session.createProvider({ name: '纯 JSON' }, 'quick')
  const thread = await session.createThread(full)
  const blocked = [
    { operation: sampleOperations[0], modelIds: [] },
    { operation: { type: 'remove_model', modelId: 'Intent', cascade: true }, modelIds: ['Intent'] },
    { operation: { type: 'update_model', modelId: 'Intent', changes: { name: 'RenamedIntent' } }, modelIds: ['Intent'] },
    { operation: { type: 'add_relation', from: 'Intent', to: 'Policy', kind: 1 }, modelIds: ['Intent'] },
    { operation: { type: 'add_field', modelId: 'Intent', field: { name: 'outside', type: '@Policy', many: false } }, modelIds: ['Intent'] },
    { operation: { type: 'add_index', target: 'relation', columns: ['source_id'] }, modelIds: ['Intent'] }
  ]
  for (const [i, { operation, modelIds }] of blocked.entries()) {
    session.fake.enqueue(
      tool('preview_changes', { operations: [operation] }),
      tool('propose_changes', turn('越界操作', [operation])),
      { text: '等待调整范围。' }
    )
    const result = await session.startRun(thread.id, session.runBody(full, 'req-scope-tool-' + i, { modelIds }))
    assert.equal((result.text.match(/operation_out_of_scope/g) || []).length, 2)
    assert.deepEqual((await runInfo(session, result)).proposalIds, [])
  }
  const strictThread = await session.createThread(quick)
  const badReply = { text: JSON.stringify(turn('越界输出', sampleOperations)) }
  session.fake.enqueue(badReply, badReply)
  const rejected = await session.startRun(strictThread.id, session.runBody(quick, 'req-scope-json-blocked', { modelIds: [] }))
  assert.deepEqual((await runInfo(session, rejected)).proposalIds, [])
  assert.match(rejected.text, /授权范围外/)

  const create = [
    { type: 'create_domain', name: '新增模型测试' },
    { type: 'create_model', id: 'NewTicket', name: '新增工单', domainName: '新增模型测试', abs: false, fields: [] }
  ]
  session.fake.enqueue({ text: JSON.stringify(turn('新建工单', create)) })
  const created = await session.startRun(strictThread.id, session.runBody(quick, 'req-scope-json-create', { modelIds: [] }))
  const [newProposalId] = (await runInfo(session, created)).proposalIds
  assert.ok(newProposalId)
  session.fake.enqueue({ text: JSON.stringify(turn('增加工单状态', [
    { type: 'add_field', modelId: 'NewTicket', field: { name: 'status', type: 'string', many: false } }
  ])) })
  const revised = await session.startRun(strictThread.id, session.runBody(quick, 'req-scope-json-revise', { modelIds: [], parentProposalId: newProposalId }))
  assert.equal((await runInfo(session, revised)).proposalIds.length, 1)
  assert.match(JSON.stringify(session.fake.requests.at(-1).body.messages), /本轮修订的父草稿.*NewTicket/)
  assert.equal((await session.apiV('/proposals/' + newProposalId)).value.proposal.state, 'superseded')

  session.fake.enqueue(tool('propose_changes', turn('新增优先级', sampleOperations)), { text: '待审配置。' })
  const first = await session.startRun(thread.id, session.runBody(full, 'req-scope-parent-first'))
  const [parentId] = (await runInfo(session, first)).proposalIds
  const before = session.fake.requests.length
  const wrongScope = await session.startRun(thread.id, session.runBody(full, 'req-scope-parent-rejected', { modelIds: [], parentProposalId: parentId }))
  assert.equal(wrongScope.status, 409)
  assert.equal(JSON.parse(wrongScope.text).code, 'parent_context_changed')
  assert.equal(session.fake.requests.length, before)
  session.fake.enqueue(
    tool('preview_changes', { proposalId: parentId }),
    tool('propose_changes', turn('自行关联父草稿', create, { parentProposalId: parentId })),
    { text: '仍保留父草稿。' }
  )
  const unauthorized = await session.startRun(thread.id, session.runBody(full, 'req-scope-parent-guessed', { modelIds: [] }))
  assert.match(unauthorized.text, /out_of_scope/)
  assert.match(unauthorized.text, /parent_mismatch/)
  assert.deepEqual((await runInfo(session, unauthorized)).proposalIds, [])
  assert.equal((await session.apiV('/proposals/' + parentId)).value.proposal.state, 'pending')
  const version = await (await fetch(session.base + versionPath)).json()
  assert.equal(version.revision, 1)
})

test('修订生成后连接中断，父草稿仍可应用，子草稿和残缺历史不得使用', async t => {
  const session = await launchAi()
  t.after(() => session.close())
  const provider = await session.createProvider({}, 'full')
  const thread = await session.createThread(provider)
  session.fake.enqueue(tool('propose_changes', turn('第一份草稿', sampleOperations)), { text: '第一份草稿已完成。' })
  const first = await session.startRun(thread.id, session.runBody(provider, 'req-parent-network-first'))
  const [parentId] = (await runInfo(session, first)).proposalIds
  const gate = Promise.withResolvers()
  session.fake.enqueue(() => {
    session.fake.hold(gate.promise)
    return tool('propose_changes', turn('第二份草稿', [
      { type: 'add_field', modelId: 'Intent', field: { name: 'newField', type: 'int', many: false } }
    ]))
  }, { text: 'PARTIAL_CHILD_SENTINEL', disconnectAfterChunks: true })
  const ongoing = session.startRun(thread.id, session.runBody(provider, 'req-parent-network-failure', {
    text: 'FAILED_CHILD_SENTINEL', parentProposalId: parentId
  }))
  try {
    let pendingRun
    for (let i = 0; i < 100; i++) {
      pendingRun = (await session.apiV('/threads/' + thread.id + '/runs?requestId=req-parent-network-failure')).value?.run
      if (pendingRun?.proposalIds.length) break
      await delay(10)
    }
    assert.equal(pendingRun?.status, 'running')
    assert.equal(pendingRun.proposalIds.length, 1)
    const draft = (await session.apiV('/proposals/' + pendingRun.proposalIds[0])).value.proposal
    assert.equal(draft.state, 'pending')
    assert.equal(draft.canApply, false)
  } finally {
    session.fake.release()
    gate.resolve()
  }
  const failed = await ongoing
  const failedRun = await runInfo(session, failed)
  assert.equal(failedRun.status, 'failed')
  const [childId] = failedRun.proposalIds
  assert.ok(childId)
  const child = (await session.apiV('/proposals/' + childId)).value.proposal
  assert.equal(child.state, 'discarded')
  assert.equal(child.canApply, false)
  const parent = (await session.apiV('/proposals/' + parentId)).value.proposal
  assert.equal(parent.state, 'pending')
  assert.equal(parent.canApply, true)
  session.fake.enqueue({ text: '继续解释。' })
  const next = await session.startRun(thread.id, session.runBody(provider, 'req-parent-network-next', {
    mode: 'ask', text: '请继续'
  }))
  assert.equal((await runInfo(session, next)).status, 'completed')
  const messages = JSON.stringify(session.fake.requests.at(-1).body.messages)
  assert.match(messages, /第一份草稿已完成/)
  assert.doesNotMatch(messages, /PARTIAL_CHILD_SENTINEL|FAILED_CHILD_SENTINEL/)
})

test('T08 50 项技能只发送选定及加载的正文，重复工具调用去重，必选超预算不外发', async t => {
  const session = await launchAi()
  t.after(() => session.close())
  const provider = await session.createProvider({}, 'full')
  const thread = await session.createThread(provider, 'ask')
  const ids = new Map()
  for (let i = 0; i < 50; i++) {
    const name = ['chosen-guide', 'matched-guide', 'constructor'][i] || 'unrelated-guide-' + i
    const result = await session.apiA('/skills', 'POST', {
      scope: 'global', ownerId: '', name, description: '技能候选 ' + i,
      body: 'SKILL_BODY_' + String(i).padStart(2, '0'), trigger: i === 0 ? 'manual' : 'auto'
    })
    assert.equal(result.status, 201)
    ids.set(i, result.value.skill.id)
  }
  session.fake.enqueue(tool('load_skill', { skillId: ids.get(1) }), tool('load_skill', { skillId: ids.get(1) }), { text: '已读取所需资料。' })
  const result = await session.startRun(thread.id, session.runBody(provider, 'req-fifty-skills', {
    mode: 'ask', text: '使用 matched-guide 检查', skillIds: [ids.get(0), ids.get(0)]
  }))
  assert.equal((await runInfo(session, result)).status, 'completed')
  const first = JSON.stringify(session.fake.requests.at(-3).body.messages)
  const last = JSON.stringify(session.fake.requests.at(-1).body.messages)
  assert.equal((first.match(/SKILL_BODY_00/g) || []).length, 1)
  assert.doesNotMatch(first, /SKILL_BODY_01/)
  assert.match(first, /unrelated-guide-49/)
  assert.equal((last.match(/SKILL_BODY_01/g) || []).length, 1)
  assert.doesNotMatch(last, /SKILL_BODY_(0[2-9]|[1-4][0-9])/)
  assert.match(result.text, /alreadyLoaded/)

  const basic = await session.createProvider({ name: '仅普通对话' }, 'quick')
  session.fake.enqueue({ text: '已按匹配技能检查。' })
  const automatic = await session.startRun(thread.id, session.runBody(basic, 'req-fifty-skills-plain', {
    mode: 'ask', text: '使用 matched-guide 检查', skillIds: [ids.get(0)]
  }))
  assert.equal((await runInfo(session, automatic)).status, 'completed')
  const plain = JSON.stringify(session.fake.requests.at(-1).body.messages)
  assert.equal((plain.match(/SKILL_BODY_00/g) || []).length, 1)
  assert.equal((plain.match(/SKILL_BODY_01/g) || []).length, 1)
  assert.doesNotMatch(plain, /SKILL_BODY_(0[2-9]|[1-4][0-9])/)

  const constrained = await session.createProvider({ name: '有限预算', options: { contextBudget: 4096 } }, 'full')
  const mandatory = await session.apiA('/skills', 'POST', {
    scope: 'global', ownerId: '', name: 'mandatory-budget', description: '必选技能', body: '长'.repeat(8000), trigger: 'always'
  })
  assert.equal(mandatory.status, 201)
  const before = session.fake.requests.length
  const overflow = await session.startRun(thread.id, session.runBody(constrained, 'req-required-budget', { mode: 'ask' }))
  assert.equal(overflow.status, 422)
  assert.equal(JSON.parse(overflow.text).code, 'context_budget_exceeded')
  assert.match(overflow.text, /必选/)
  assert.equal(session.fake.requests.length, before)
})

test('T14 撤销点写入失败使当前写入和新版本创建原子回滚，同请求修复后可重试', async t => {
  const session = await launchAi()
  let sql
  t.after(async () => {
    try { sql?.close() } finally { await session.close() }
  })
  const provider = await session.createProvider({}, 'full')
  sql = new DatabaseSync(session.dbFile)
  for (const mode of ['current', 'new']) {
    const thread = await session.createThread(provider)
    const operations = mode === 'current' ? sampleOperations : [
      { type: 'add_field', modelId: 'Intent', field: { name: 'secondaryPriority', type: 'int', many: false } }
    ]
    session.fake.enqueue(tool('propose_changes', turn('故障注入测试', operations)), { text: '已生成待审草稿。' })
    const result = await session.startRun(thread.id, session.runBody(provider, 'req-rollback-' + mode, { revision: mode === 'new' ? 2 : 1 }))
    const run = await runInfo(session, result)
    const [id] = run.proposalIds
    assert.ok(id)
    const { proposal } = (await session.apiV('/proposals/' + id)).value
    const before = sql.prepare('SELECT id,revision,content FROM versions ORDER BY id').all()
    const changeCount = sql.prepare('SELECT count(*) AS count FROM ai_changes').get().count
    const action = {
      mode, requestId: 'act-rollback-' + mode, baseRevision: proposal.baseRevision, digest: proposal.digest,
      acknowledgedRisks: [], ...(mode === 'new' && { newVersionName: '故障后另存' })
    }
    sql.exec("CREATE TRIGGER injected_change_failure BEFORE INSERT ON ai_changes BEGIN SELECT RAISE(ABORT, 'injected_change_failure'); END")
    try {
      assert.equal((await session.apiV('/proposals/' + id + '/apply', 'POST', action)).status, 500)
      assert.deepEqual(sql.prepare('SELECT id,revision,content FROM versions ORDER BY id').all(), before)
      assert.equal(sql.prepare('SELECT count(*) AS count FROM ai_changes').get().count, changeCount)
      assert.equal(sql.prepare('SELECT request_id FROM ai_actions WHERE request_id=?').get(action.requestId), undefined)
      assert.equal((await session.apiV('/proposals/' + id)).value.proposal.state, 'pending')
    } finally {
      sql.exec('DROP TRIGGER injected_change_failure')
    }
    const recovered = await session.apiV('/proposals/' + id + '/apply', 'POST', action)
    assert.equal(recovered.status, 200)
    const replay = await session.apiV('/proposals/' + id + '/apply', 'POST', action)
    assert.equal(replay.status, 200)
    assert.equal(sql.prepare('SELECT count(*) AS count FROM ai_changes').get().count, changeCount + 1)
  }
})
