import test from 'node:test'
import assert from 'node:assert/strict'
import { launchAi, sampleOperations } from './helpers.mjs'

function events(text) {
  const result = []
  for (const block of String(text).split('\n\n')) {
    const match = /^data: (.*)$/m.exec(block)
    if (!match || match[1] === '[DONE]') continue
    try { result.push(JSON.parse(match[1])) } catch {}
  }
  return result
}
function proposeTool(summary = '增加意图优先级和联合索引', operations = sampleOperations) {
  return { toolCalls: [{ name: 'propose_changes', arguments: { summary, operations } }] }
}
const V = '/api/projects/1/versions/1/ai'

test('统一助手在无工具时可答复、生成独立草稿或续改父草稿', async () => {
  const session = await launchAi({ fake: { noTools: true, noStructured: true } })
  try {
    const provider = await session.createProvider({}, null)
    const thread = await session.createThread(provider)
    async function run(requestId, text, output, parentProposalId = null) {
      session.fake.enqueue({ text: typeof output === 'string' ? output : JSON.stringify(output) })
      const result = await session.startRun(thread.id, session.runBody(provider, requestId, {
        mode: undefined, scope: undefined, text, parentProposalId
      }))
      assert.equal(result.status, 200)
      const detail = (await session.apiV('/runs/' + result.runId)).value.run
      assert.equal(detail.status, 'completed')
      assert.equal(detail.errorCode, null)
      return { result, detail }
    }
    const reply = await run('auto-answer-001', '先说明 @Intent 的结构。', '可以先查看它的字段与索引。')
    assert.match(reply.result.text, /可以先查看它的字段与索引/)
    assert.deepEqual(reply.detail.proposalIds, [])
    assert.equal(reply.detail.historyScope.scope, 'version')

    const followup = await run('auto-answer-002', '上一轮说了什么？', '上一轮建议查看字段与索引。')
    assert.deepEqual(followup.detail.proposalIds, [])
    assert.ok(session.fake.requests.at(-1).body.messages.some(message => message.role === 'assistant' && message.content === '可以先查看它的字段与索引。'))

    const first = await run('auto-draft-001', '为 @Intent 增加优先级字段。', {
      summary: '优先级', operations: [sampleOperations[0]], parentProposalId: null
    })
    const [parentId] = first.detail.proposalIds
    assert.ok(parentId)
    const next = await run('auto-revise-001', '继续草稿，补上索引。', {
      summary: '优先级和索引', operations: [sampleOperations[1]], parentProposalId: parentId
    }, parentId)
    const [revisedId] = next.detail.proposalIds
    assert.equal((await session.apiV('/proposals/' + parentId)).value.proposal.state, 'superseded')

    const independent = await run('auto-independent-001', '另起草稿，为 @Intent 加备注字段。', {
      summary: '备注', operations: [{ ...sampleOperations[0], field: { name: 'note', type: 'string', many: false } }], parentProposalId: null
    }, revisedId)
    const [independentId] = independent.detail.proposalIds
    assert.equal((await session.apiV('/proposals/' + revisedId)).value.proposal.state, 'pending')
    const draft = (await session.apiV('/proposals/' + independentId)).value.proposal
    assert.deepEqual(draft.operations.map(operation => operation.field.name), ['note'])
    assert.equal((await (await fetch(session.base + '/api/projects/1/versions/1')).json()).revision, 1)
  } finally { await session.close() }
})

test('无工具时将候选草稿与校验失败位置反馈给模型，修正后才创建草稿', async t => {
  const session = await launchAi({ fake: { noTools: true } })
  t.after(() => session.close())
  const provider = await session.createProvider({}, 'full')
  const thread = await session.createThread(provider)
  const draft = operations => '```modelstudio-proposal\n' + JSON.stringify({ summary: '增加字段和索引', operations, parentProposalId: null }) + '\n```'
  const invalid = draft([sampleOperations[0], { ...sampleOperations[1], columns: ['missingColumn'] }])
  session.fake.enqueue({ text: invalid }, { text: draft(sampleOperations) })
  const result = await session.startRun(thread.id, session.runBody(provider, 'auto-repair-001', { mode: undefined, scope: undefined }))
  assert.equal(result.status, 200)
  const run = (await session.apiV('/runs/' + result.runId)).value.run
  assert.equal(run.errorCode, null)
  const correction = session.fake.requests.at(-1).body
  assert.equal(correction.response_format, undefined)
  assert.equal(correction.messages.at(-2).role, 'assistant')
  assert.equal(correction.messages.at(-2).content, invalid)
  assert.match(correction.messages.at(-1).content, /第 2 个操作 · columns · 索引列不可用/)
  assert.equal(run.proposalIds.length, 1)
  const { proposal } = (await session.apiV('/proposals/' + run.proposalIds[0])).value
  assert.deepEqual(proposal.operations, sampleOperations)

  const before = session.fake.requests.length
  session.fake.enqueue({ text: invalid }, { text: invalid }, { text: invalid })
  const failure = await session.startRun(thread.id, session.runBody(provider, 'auto-repair-002', { mode: undefined, scope: undefined }))
  const failedRun = (await session.apiV('/runs/' + failure.runId)).value.run
  assert.equal(failedRun.errorCode, 'proposal_rejected')
  assert.deepEqual(failedRun.proposalIds, [])
  assert.equal(session.fake.requests.length - before, 3)
  assert.equal((await (await fetch(session.base + '/api/projects/1/versions/1')).json()).revision, 1)
})

test('多步工具校验返回错误再试算，选定范围校验成功后可以提交', async t => {
  const session = await launchAi()
  t.after(() => session.close())
  const provider = await session.createProvider()
  const thread = await session.createThread(provider)
  const validate = operations => ({ toolCalls: [{ name: 'validate_model', arguments: { operations } }] })
  session.fake.enqueue(
    validate([sampleOperations[0], { ...sampleOperations[1], columns: ['missingColumn'] }]),
    validate(sampleOperations),
    proposeTool(),
    { text: '修正了索引列，草稿已通过校验。' }
  )
  const callStart = session.fake.requests.length
  const result = await session.startRun(thread.id, session.runBody(provider, 'tool-repair-001'))
  const calls = session.fake.requests.slice(callStart)
  const lastToolResult = index => JSON.parse(calls[index].body.messages.filter(message => message.role === 'tool').at(-1).content)
  assert.equal(lastToolResult(1).error.opIndex, 1)
  const success = lastToolResult(2)
  assert.equal(success.ok, true)
  assert.ok(success.diffSummary.add > 0)
  assert.equal(success.changes, undefined)
  assert.match(events(result.text).filter(event => event.type === 'text-delta').map(event => event.delta).join(''), /修正了索引列/)
  const run = (await session.apiV('/runs/' + result.runId)).value.run
  assert.equal(run.proposalIds.length, 1)
  assert.equal((await (await fetch(session.base + '/api/projects/1/versions/1')).json()).revision, 1)
})

test('Agent 多步工具草稿：流式、历史持久化、重复请求、应用、幂等与撤销', async () => {
  const session = await launchAi()
  try {
    const provider = await session.createProvider({}, 'full')
    const thread = await session.createThread(provider, 'agent')
    const initial = await (await fetch(session.base + '/api/projects/1/versions/1')).json()
    session.fake.enqueue({ toolCalls: [{ name: 'get_model', arguments: { modelId: 'Intent' } }] }, proposeTool(), { text: '已给 Intent 增加 priority 与联合索引，见待审草稿。' })
    const body = session.runBody(provider, 'req-agent-flow-0001')
    const result = await session.startRun(thread.id, body)
    assert.equal(result.status, 200)
    assert.match(result.contentType, /text\/event-stream/)
    const streamed = events(result.text)
    assert.ok(streamed.some(event => event.type === 'tool-output-available' && event.output?.ok === true))
    assert.ok(streamed.some(event => event.type === 'text-delta'))
    assert.equal(streamed.at(-1).type, 'finish')
    const run = (await session.apiV('/runs/' + result.runId)).value.run
    assert.equal(run.status, 'completed')
    assert.equal(run.proposalIds.length, 1)
    const proposal = (await session.apiV('/proposals/' + run.proposalIds[0])).value.proposal
    assert.equal(proposal.state, 'pending')
    assert.equal(proposal.canApply, true)
    assert.equal(proposal.baseRevision, 1)
    assert.deepEqual(proposal.diff.summary, { add: 2, remove: 0, change: 1 })
    assert.ok(proposal.preview?.candidate?.data.models.find(model => model.id === 'Intent').keys.indexes[0].join(',') === 'state,priority')
    assert.ok(proposal.preview?.candidate?.database?.tables.find(table => table.id === 'Intent').indexes.length >= 1)
    assert.ok(proposal.diff.tables.sql.before.includes('CREATE TABLE') && proposal.diff.tables.sql.after.includes('"priority"'))

    const messages = (await session.apiV('/threads/' + thread.id + '/messages')).value
    assert.equal(messages.items.length, 2)
    assert.equal(messages.items[0].role, 'user')
    assert.equal(messages.items[1].status, 'completed')
    assert.ok(messages.items[1].parts.some(part => part.type === 'text' && part.text.includes('待审草稿')))
    assert.ok(messages.items[1].parts.some(part => part.type === 'tool' && part.toolName === 'get_model' && part.summary.includes('14 个字段')))
    assert.ok(messages.items[1].parts.some(part => part.type === 'references' && part.references.some(ref => ref.id === 'Intent')))
    const rawParts = JSON.stringify(messages.items.map(item => item.parts))
    assert.equal(rawParts.includes('intentMgmtMode'), false) // 工具原始输出不写入历史
    assert.equal(rawParts.includes('system'), false)

    const duplicate = await session.startRun(thread.id, body)
    assert.equal(duplicate.status, 200)
    assert.match(duplicate.contentType, /application\/json/)
    assert.equal(JSON.parse(duplicate.text).duplicate, true)
    assert.equal(JSON.parse(duplicate.text).run.id, result.runId)

    const changedBody = { ...body, text: '不同的请求文本' }
    const conflict = await session.startRun(thread.id, changedBody)
    assert.equal(conflict.status, 409)
    assert.equal(JSON.parse(conflict.text).code, 'request_id_conflict')

    const applyBody = { requestId: 'act-apply-0001', baseRevision: 1, digest: proposal.digest, mode: 'current', acknowledgedRisks: [] }
    const applied = await session.apiV('/proposals/' + proposal.id + '/apply', 'POST', applyBody)
    assert.equal(applied.status, 200)
    assert.equal(applied.value.revision, 2)
    assert.equal(applied.value.undoAvailable, true)
    const version = await (await fetch(session.base + '/api/projects/1/versions/1')).json()
    assert.equal(version.revision, 2)
    assert.deepEqual(version.data.models.find(model => model.id === 'Intent').keys, { pk: '', name: 'id', indexes: [['state', 'priority']] })
    assert.equal(version.data.models.find(model => model.id === 'Intent').fields.some(field => field.name === 'priority'), true)
    const replay = await session.apiV('/proposals/' + proposal.id + '/apply', 'POST', applyBody)
    assert.equal(replay.value.replayed, true)
    assert.equal(replay.value.changeId, applied.value.changeId)
    const secondApply = await session.apiV('/proposals/' + proposal.id + '/apply', 'POST', { ...applyBody, requestId: 'act-apply-0002' })
    assert.equal(secondApply.status, 409)
    assert.equal(secondApply.value.code, 'proposal_not_pending')
    const action = await session.apiV('/actions/act-apply-0001')
    assert.equal(action.value.action.changeId, applied.value.changeId)
    assert.equal(action.value.action.replayed, true)
    const proposalsAfterApply = (await session.apiV('/proposals/' + proposal.id)).value.proposal
    assert.equal(proposalsAfterApply.state, 'applied')
    assert.equal(proposalsAfterApply.preview?.candidate.data.models.find(model => model.id === 'Intent').fields.some(field => field.name === 'priority'), true)
    const historyAfterApply = (await session.apiV('/changes')).value.items
    assert.equal(historyAfterApply.length, 1)
    assert.equal(historyAfterApply[0].canUndoInPlace, true)
    assert.equal(historyAfterApply[0].canRestoreCopy, true)

    const undo = await session.apiV('/changes/' + applied.value.changeId + '/undo', 'POST', { requestId: 'act-undo-0001' })
    assert.equal(undo.status, 200)
    assert.equal(undo.value.revision, 3)
    assert.equal(undo.value.undone, true)
    const restored = await (await fetch(session.base + '/api/projects/1/versions/1')).json()
    assert.equal(restored.revision, 3)
    assert.equal(restored.data.models.find(model => model.id === 'Intent').fields.some(field => field.name === 'priority'), false)
    assert.equal(restored.data.models.find(model => model.id === 'Intent').keys, undefined)
    assert.deepEqual(restored.domains, initial.domains)
    assert.deepEqual(restored.data, initial.data)
    const replayUndo = await session.apiV('/changes/' + applied.value.changeId + '/undo', 'POST', { requestId: 'act-undo-0001' })
    assert.equal(replayUndo.value.replayed, true)
    const secondUndo = await session.apiV('/changes/' + applied.value.changeId + '/undo', 'POST', { requestId: 'act-undo-0002' })
    assert.equal(secondUndo.status, 409)
    assert.equal(secondUndo.value.code, 'already_undone')
    const history = (await session.apiV('/changes')).value.items
    assert.ok(history.some(item => item.kind === 'undo' && item.undoAvailable === false))
    assert.equal(history.some(item => item.undoAvailable), false)
    // 撤销后修订号递增、原提案仍是已应用终态，不能再次应用或重做。
    const afterUndoApply = await session.apiV('/proposals/' + proposal.id + '/apply', 'POST', { ...applyBody, requestId: 'act-apply-0003' })
    assert.equal(afterUndoApply.status, 409)
    assert.equal((await session.apiV('/proposals/' + proposal.id)).value.proposal.state, 'applied')
  } finally { await session.close() }
})

test('同时双击不同键只成功一次；新版本同名冲突不产生半条记录', async () => {
  const session = await launchAi()
  try {
    const provider = await session.createProvider({}, 'full')
    const thread = await session.createThread(provider, 'agent')
    session.fake.enqueue(proposeTool(), { text: '已生成。' })
    const first = await session.startRun(thread.id, session.runBody(provider, 'req-double-click-1'))
    await first.text
    const run = (await session.apiV('/runs/' + first.runId)).value.run
    const proposal = (await session.apiV('/proposals/' + run.proposalIds[0])).value.proposal
    const payload = (id, name) => ({ requestId: id, baseRevision: 1, digest: proposal.digest, mode: 'new', newVersionName: name, acknowledgedRisks: [] })
    const sameName = await session.apiV('/proposals/' + proposal.id + '/apply', 'POST', payload('act-name-conflict', 'V1'))
    assert.equal(sameName.status, 409)
    assert.equal(sameName.value.code, 'version_name_conflict')
    assert.equal((await session.apiV('/proposals/' + proposal.id)).value.proposal.state, 'pending')
    const versionsBefore = await (await fetch(session.base + '/api/projects/1/versions')).json()
    assert.equal(versionsBefore.length, 1)
    const [a, b] = await Promise.all([
      session.apiV('/proposals/' + proposal.id + '/apply', 'POST', payload('act-double-a', 'V2')),
      session.apiV('/proposals/' + proposal.id + '/apply', 'POST', payload('act-double-b', 'V3'))
    ])
    assert.deepEqual([a.status, b.status].sort(), [200, 409])
    const success = a.status === 200 ? a.value : b.value
    const versions = await (await fetch(session.base + '/api/projects/1/versions')).json()
    assert.equal(versions.length, 2)
    assert.equal(versions.find(version => version.name === success.targetVersionName).id, success.targetVersionId)
    assert.equal((await session.apiV('/proposals/' + proposal.id)).value.proposal.state, 'applied')
    const source = await (await fetch(session.base + '/api/projects/1/versions/1')).json()
    assert.equal(source.revision, 1)
    assert.equal(source.data.models.find(model => model.id === 'Intent').fields.some(field => field.name === 'priority'), false)
  } finally { await session.close() }
})

test('手工保存使待审草稿过期；风险确认缺失整批回滚；可恢复为新版本但不可覆盖手工修改', async () => {
  const session = await launchAi()
  try {
    const provider = await session.createProvider({}, 'full')
    const thread = await session.createThread(provider, 'agent')
    const removeDescription = [
      { type: 'remove_field', modelId: 'Intent', fieldName: 'description' }
    ]
    session.fake.enqueue(proposeTool('移除不再使用的描述字段', removeDescription), { text: '生成移除字段的待审草稿。' })
    const firstRun = await session.startRun(thread.id, session.runBody(provider, 'req-risk-first-1'))
    await firstRun.text
    const firstProposalId = (await session.apiV('/runs/' + firstRun.runId)).value.run.proposalIds[0]
    let firstProposal = (await session.apiV('/proposals/' + firstProposalId)).value.proposal
    assert.equal(firstProposal.state, 'pending')
    const risk = firstProposal.risks.find(item => item.code === 'remove_field')
    assert.ok(risk && risk.requiresAck && risk.id)

    const versionUrl = session.base + '/api/projects/1/versions/1'
    const original = await (await fetch(versionUrl)).json()
    original.data.positions = { ...(original.data.positions || {}), Intent: { x: 333, y: 444 } }
    const saved = await fetch(versionUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(original) })
    assert.equal(saved.status, 200)
    assert.equal((await saved.json()).revision, 2)
    firstProposal = (await session.apiV('/proposals/' + firstProposalId)).value.proposal
    assert.equal(firstProposal.state, 'stale')
    assert.equal(firstProposal.canApply, false)
    const staleResult = await session.apiV('/proposals/' + firstProposalId + '/apply', 'POST', {
      requestId: 'act-stale-0001', baseRevision: 1, digest: firstProposal.digest, mode: 'current', acknowledgedRisks: [risk.id]
    })
    assert.equal(staleResult.status, 409)
    assert.equal(staleResult.value.code, 'proposal_not_pending')
    assert.equal((await (await fetch(versionUrl)).json()).revision, 2)

    session.fake.enqueue(proposeTool('移除不再使用的描述字段', removeDescription), { text: '基于新修订再次生成草稿。' })
    const secondRun = await session.startRun(thread.id, session.runBody(provider, 'req-risk-second-2', { revision: 2 }))
    await secondRun.text
    const proposal = (await session.apiV('/proposals/' + (await session.apiV('/runs/' + secondRun.runId)).value.run.proposalIds[0])).value.proposal
    assert.equal(proposal.baseRevision, 2)
    assert.equal(proposal.state, 'pending')
    assert.equal(proposal.risks.some(item => item.code === 'remove_field'), true)
    const required = proposal.risks.filter(item => item.requiresAck).map(item => item.id)
    assert.ok(required.length > 0)
    const ackBase = { requestId: 'act-risk-missing', baseRevision: 2, digest: proposal.digest, mode: 'current' }
    const missing = await session.apiV('/proposals/' + proposal.id + '/apply', 'POST', { ...ackBase, acknowledgedRisks: [] })
    assert.equal(missing.status, 422)
    assert.equal(missing.value.code, 'risk_acknowledgement_required')
    assert.ok(missing.value.details?.requiredRisks || missing.value.details, '应返回缺少的风险确认集合')
    assert.equal((await (await fetch(versionUrl)).json()).revision, 2)
    assert.equal((await session.apiV('/proposals/' + proposal.id)).value.proposal.state, 'pending')
    const wrong = await session.apiV('/proposals/' + proposal.id + '/apply', 'POST', { ...ackBase, requestId: 'act-risk-wrong', acknowledgedRisks: ['bogus'] })
    assert.equal(wrong.status, 422)
    assert.equal((await (await fetch(versionUrl)).json()).revision, 2)
    const applied = await session.apiV('/proposals/' + proposal.id + '/apply', 'POST', { ...ackBase, requestId: 'act-risk-ok', acknowledgedRisks: required })
    assert.equal(applied.status, 200)
    assert.equal(applied.value.revision, 3)
    const afterApply = await (await fetch(versionUrl)).json()
    assert.equal(afterApply.data.models.find(model => model.id === 'Intent').fields.some(field => field.name === 'description'), false)
    assert.equal(afterApply.data.models.find(model => model.id === 'Intent').fields.some(field => field.name === 'priority'), false)
    const changeId = applied.value.changeId

    afterApply.data.positions = { ...(afterApply.data.positions || {}), Intent: { x: 555, y: 666 } }
    const secondSave = await fetch(versionUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(afterApply) })
    assert.equal(secondSave.status, 200)
    assert.equal((await secondSave.json()).revision, 4)
    const conflict = await session.apiV('/changes/' + changeId + '/undo', 'POST', { requestId: 'act-undo-conflict-1' })
    assert.equal(conflict.status, 409)
    assert.equal(conflict.value.code, 'undo_conflict')
    assert.equal((await (await fetch(versionUrl)).json()).revision, 4)
    const history = (await session.apiV('/changes')).value.items
    assert.equal(history.find(item => item.id === changeId).canRestoreCopy, true)
    assert.equal(history.find(item => item.id === changeId).canUndoInPlace, false)
    const badName = await session.apiV('/changes/' + changeId + '/restore-copy', 'POST', { requestId: 'act-restore-bad', newVersionName: 'V1' })
    assert.equal(badName.status, 409)
    assert.equal(badName.value.code, 'version_name_conflict')
    assert.equal((await (await fetch(session.base + '/api/projects/1/versions')).json()).length, 1)
    const restore = await session.apiV('/changes/' + changeId + '/restore-copy', 'POST', { requestId: 'act-restore-ok', newVersionName: '恢复修改前' })
    assert.equal(restore.status, 200)
    assert.equal(restore.value.mode, 'restore-copy')
    assert.equal(restore.value.revision, 1)
    assert.equal(restore.value.restoredFromChangeId, changeId)
    const versions = await (await fetch(session.base + '/api/projects/1/versions')).json()
    assert.equal(versions.length, 2)
    const restoredVersion = await (await fetch(versionUrl.replace(/\/1$/, '/' + restore.value.targetVersionId))).json()
    assert.equal(restoredVersion.name, '恢复修改前')
    assert.equal(restoredVersion.revision, 1)
    assert.equal(restoredVersion.data.models.find(model => model.id === 'Intent').fields.some(field => field.name === 'description'), true)
    assert.equal(restoredVersion.data.models.find(model => model.id === 'Intent').fields.some(field => field.name === 'priority'), false)
    assert.equal(restoredVersion.data.positions.Intent.x, 333)
    const currentAfterRestore = await (await fetch(versionUrl)).json()
    assert.equal(currentAfterRestore.revision, 4)
    assert.equal(currentAfterRestore.data.models.find(model => model.id === 'Intent').fields.some(field => field.name === 'description'), false)
    const replay = await session.apiV('/changes/' + changeId + '/restore-copy', 'POST', { requestId: 'act-restore-ok', newVersionName: '恢复修改前' })
    assert.equal(replay.value.replayed, true)
    assert.equal(replay.value.targetVersionId, restore.value.targetVersionId)
  } finally { await session.close() }
})

test('无多步工具时优先结构化单次提案；不支持结构化时严格 JSON；非法输出只纠正一次', async () => {
  const structuredSession = await launchAi({ fake: { noTools: true } })
  try {
    const provider = await structuredSession.createProvider({}, 'full')
    const thread = await structuredSession.createThread(provider, 'agent')
    structuredSession.fake.enqueue({ text: JSON.stringify({ summary: '结构化生成优先字段和索引', operations: sampleOperations }) })
    const result = await structuredSession.startRun(thread.id, structuredSession.runBody(provider, 'req-structured-01'))
    assert.equal(result.status, 200)
    assert.match(result.contentType, /text\/event-stream/)
    assert.equal(events(result.text).some(event => event.type === 'text-delta'), true)
    const run = (await structuredSession.apiV('/runs/' + result.runId)).value.run
    assert.equal(run.status, 'completed')
    assert.equal(run.proposalIds.length, 1)
    const manifest = (await structuredSession.apiV('/threads/' + thread.id + '/messages')).value.runs.find(item => item.id === result.runId)?.contextManifest
    // manifest 在 messages/runs 的序列化中可能隐藏，不影响下面核对公开的草稿结果。
    const proposal = (await structuredSession.apiV('/proposals/' + run.proposalIds[0])).value.proposal
    assert.equal(proposal.state, 'pending')
    assert.equal(proposal.summary, '结构化生成优先字段和索引')
    const last = structuredSession.fake.state.requests.at(-1)
    assert.equal(last.body.messages.some(message => message.role === 'system' && message.content.includes('单次结构化提案输出')), true)
    assert.notEqual(last.body.stream, true)
    assert.equal(last.body.response_format?.type, 'json_schema')
    assert.equal((await structuredSession.apiV('/runs/' + result.runId)).value.run.status, 'completed')
  } finally { await structuredSession.close() }

  const plainSession = await launchAi()
  try {
    const provider = await plainSession.createProvider({}, 'quick')
    const thread = await plainSession.createThread(provider, 'agent')
    plainSession.fake.enqueue({ text: JSON.stringify({ summary: '纯 JSON 单次提案', operations: sampleOperations }) })
    const result = await plainSession.startRun(thread.id, plainSession.runBody(provider, 'req-plain-json-1'))
    assert.equal(result.status, 200)
    const run = (await plainSession.apiV('/runs/' + result.runId)).value.run
    assert.equal(run.status, 'completed')
    assert.equal(run.proposalIds.length, 1)
    assert.equal((await plainSession.apiV('/proposals/' + run.proposalIds[0])).value.proposal.summary, '纯 JSON 单次提案')
    const correctionProvider = await plainSession.createProvider({ name: '纠正测试' }, 'quick')
    const correctionThread = await plainSession.createThread(correctionProvider, 'agent')
    plainSession.fake.enqueue({ text: '{"summary":"第一次不合法","operations":[{"type":"invented"}]}' }, { text: JSON.stringify({ summary: '纠正后通过', operations: sampleOperations }) })
    const corrected = await plainSession.startRun(correctionThread.id, plainSession.runBody(correctionProvider, 'req-plain-correct-1'))
    assert.equal(corrected.status, 200)
    const correctedRun = (await plainSession.apiV('/runs/' + corrected.runId)).value.run
    assert.equal(correctedRun.status, 'completed')
    assert.equal(correctedRun.proposalIds.length, 1)
    assert.equal((await plainSession.apiV('/proposals/' + correctedRun.proposalIds[0])).value.proposal.summary, '纠正后通过')
    const rejectedThread = await plainSession.createThread(correctionProvider, 'agent')
    plainSession.fake.enqueue({ text: '先解释而不是 JSON。' }, { text: '```json\n{"summary":"不允许代码块","operations":[]}\n```' })
    const rejected = await plainSession.startRun(rejectedThread.id, plainSession.runBody(correctionProvider, 'req-plain-reject-1'))
    assert.equal(rejected.status, 200)
    assert.equal(events(rejected.text).some(event => event.type === 'text-delta' && event.delta.includes('草稿未通过校验')), true)
    const rejectedRun = (await plainSession.apiV('/runs/' + rejected.runId)).value.run
    assert.equal(rejectedRun.status, 'completed')
    assert.equal(rejectedRun.errorCode, 'proposal_rejected')
    assert.equal(rejectedRun.errorMessage, null)
    assert.deepEqual(rejectedRun.proposalIds, [])
    const rejectedMessages = (await plainSession.apiV('/threads/' + rejectedThread.id + '/messages')).value.items
    assert.equal(rejectedMessages.at(-1).parts.some(part => part.type === 'text' && part.text.includes('未创建任何草稿')), true)
    assert.equal((await (await fetch(plainSession.base + '/api/projects/1/versions/1')).json()).revision, 1)
  } finally { await plainSession.close() }
})

test('基于待审草稿继续修订：拼接操作链、重算相对原版本差异、旧提案 superseded 不可应用', async () => {
  const session = await launchAi()
  try {
    const provider = await session.createProvider({}, 'full')
    const thread = await session.createThread(provider, 'agent')
    session.fake.enqueue(proposeTool('第一版：新增 priority 与索引', sampleOperations), { text: '第一版草稿已生成。' })
    const firstRun = await session.startRun(thread.id, session.runBody(provider, 'req-parent-rev-01', { text: '增加 priority 与索引' }))
    await firstRun.text
    const first = (await session.apiV('/proposals/' + (await session.apiV('/runs/' + firstRun.runId)).value.run.proposalIds[0])).value.proposal
    assert.equal(first.state, 'pending')
    session.fake.enqueue(
      { toolCalls: [{ name: 'propose_changes', arguments: { summary: '第二版：将联合索引改成 priority 在前', operations: [
        { type: 'remove_index', modelId: 'Intent', columns: ['state', 'priority'] },
        { type: 'add_index', modelId: 'Intent', columns: ['priority', 'state'] }
      ] } }] },
      { text: '已基于第一版生成替代草稿，旧的待审方案失效。' }
    )
    const secondRun = await session.startRun(thread.id, session.runBody(provider, 'req-parent-rev-02', {
      text: '请把索引改为 priority 在前', parentProposalId: first.id
    }))
    await secondRun.text
    const secondRunRow = (await session.apiV('/runs/' + secondRun.runId)).value.run
    assert.equal(secondRunRow.status, 'completed')
    assert.equal(secondRunRow.proposalIds.length, 1)
    const second = (await session.apiV('/proposals/' + secondRunRow.proposalIds[0])).value.proposal
    assert.notEqual(second.id, first.id)
    const old = (await session.apiV('/proposals/' + first.id)).value.proposal
    assert.equal(old.state, 'superseded')
    assert.equal(old.canApply, false)
    assert.equal(second.state, 'pending')
    assert.equal(second.baseRevision, 1)
    const indexChanges = second.diff.changes.filter(change => change.category === 'index')
    assert.equal(indexChanges.length, 1)
    assert.equal(indexChanges[0].kind, 'add')
    assert.deepEqual(indexChanges[0].columns, ['priority', 'state'])
    assert.equal(second.diff.changes.some(change => change.kind === 'remove' && change.category === 'index'), false)
    const intent = second.preview.candidate.data.models.find(model => model.id === 'Intent')
    assert.deepEqual(intent.keys.indexes, [['priority', 'state']])
    assert.equal(intent.fields.some(field => field.name === 'priority'), true)
    assert.equal(second.risks.some(risk => risk.code === 'remove_index'), false)
    const oldApply = await session.apiV('/proposals/' + first.id + '/apply', 'POST', { requestId: 'act-old-superseded', baseRevision: 1, digest: old.digest, mode: 'current', acknowledgedRisks: [] })
    assert.equal(oldApply.status, 409)
    assert.equal(oldApply.value.code, 'proposal_not_pending')
    // 只能修订当前最新的待审草稿，旧草稿不再是可修订父级。
    const staleParentRun = await session.startRun(thread.id, session.runBody(provider, 'req-parent-rev-03', { text: '再从旧草稿改一次', parentProposalId: first.id }))
    assert.equal(staleParentRun.status, 409)
    assert.equal(JSON.parse(staleParentRun.text).code, 'parent_not_pending')
    const apply = await session.apiV('/proposals/' + second.id + '/apply', 'POST', { requestId: 'act-parent-rev-apply', baseRevision: 1, digest: second.digest, mode: 'current', acknowledgedRisks: [] })
    assert.equal(apply.status, 200)
    const version = await (await fetch(session.base + '/api/projects/1/versions/1')).json()
    assert.deepEqual(version.data.models.find(model => model.id === 'Intent').keys.indexes, [['priority', 'state']])
    assert.equal((await session.apiV('/proposals/' + second.id)).value.proposal.state, 'applied')
  } finally { await session.close() }
})

test('Plan 与 Ask 只读：仅读取工具可用，不暴露写工具，不产生草稿或版本写入', async () => {
  const session = await launchAi()
  try {
    const provider = await session.createProvider({}, 'full')
    for (const mode of ['plan', 'ask']) {
      const thread = await session.createThread(provider, mode)
      session.fake.enqueue({ text: mode === 'plan' ? '建模计划：先确认领域，再核对关系。' : 'Intent 是业务意图模型。' })
      const result = await session.startRun(thread.id, session.runBody(provider, 'req-readonly-' + mode + '-1', { mode, text: mode === 'plan' ? '请给出建模计划，不要修改模型。' : '解释 Intent。' }))
      assert.equal(result.status, 200)
      const run = (await session.apiV('/runs/' + result.runId)).value.run
      assert.equal(run.status, 'completed')
      assert.deepEqual(run.proposalIds, [])
      const last = session.fake.state.requests.at(-1)
      assert.ok(Array.isArray(last.body.tools) && last.body.tools.length > 0)
      assert.equal(last.body.tools.some(entry => entry.function?.name === 'propose_changes'), false)
      const text = events(result.text).filter(event => event.type === 'text-delta').map(event => event.delta).join('')
      assert.ok(text.length > 0)
    }
    assert.deepEqual((await session.apiV('/changes')).value.items, [])
    assert.equal((await (await fetch(session.base + '/api/projects/1/versions/1')).json()).revision, 1)
  } finally { await session.close() }
})

test('编辑或重新生成走服务端分支复制：只复制分叉点之前的可见文本，不重放工具或提案', async () => {
  const session = await launchAi()
  try {
    const provider = await session.createProvider({}, 'full')
    const original = await session.createThread(provider, 'agent')
    session.fake.enqueue(
      { toolCalls: [{ name: 'get_model', arguments: { modelId: 'Intent' } }] },
      { text: '第一轮回答，保留了工具摘要。' }
    )
    const first = await session.startRun(original.id, session.runBody(provider, 'req-branch-original-1', { text: '第一轮问题' }))
    await first.text
    const originalMessages = (await session.apiV('/threads/' + original.id + '/messages')).value.items
    assert.equal(originalMessages.length, 2)
    assert.equal(originalMessages[1].parts.some(part => part.type === 'tool'), true)
    const originalAfterRun = (await session.apiV('/threads/' + original.id)).value.thread
    const branch = await session.apiV('/threads', 'POST', { mode: 'agent', providerId: provider.id, model: 'fake-model', parentMessageId: originalMessages[1].id })
    assert.equal(branch.status, 201)
    assert.equal(branch.value.thread.parentThreadId, original.id)
    assert.equal(branch.value.thread.title, originalAfterRun.title + ' · 分支')
    const copied = (await session.apiV('/threads/' + branch.value.thread.id + '/messages')).value.items
    assert.equal(copied.length, 1)
    assert.equal(copied[0].role, 'user')
    assert.equal(copied[0].parts.some(part => part.type === 'text' && part.text.includes('第一轮问题')), true)
    assert.equal(copied[0].parts.some(part => part.type === 'tool' || part.type === 'proposal'), false)
    assert.equal(copied[0].runId, null)
    // 在第一轮用户消息处分叉时不复制该消息本身，后续发送不会出现两条重复的用户提示。
    const editBranch = await session.apiV('/threads', 'POST', { mode: 'ask', providerId: provider.id, model: 'fake-model', parentMessageId: originalMessages[0].id })
    assert.equal(editBranch.status, 201)
    assert.deepEqual((await session.apiV('/threads/' + editBranch.value.thread.id + '/messages')).value.items, [])
    // 原历史未改变；分支可继续对话且不会重放原工具调用。
    assert.equal((await session.apiV('/threads/' + original.id + '/messages')).value.items.length, 2)
    session.fake.enqueue({ text: '分支的新回答。' })
    const beforeRequest = session.fake.state.requests.length
    const branchRun = await session.startRun(branch.value.thread.id, session.runBody(provider, 'req-branch-new-0002', { mode: 'ask', text: '继续解释 Intent', attachments: [] }))
    await branchRun.text
    assert.equal((await session.apiV('/runs/' + branchRun.runId)).value.run.status, 'completed')
    const lastBody = session.fake.state.requests.at(-1).body
    assert.equal(lastBody.messages.some(message => message.role === 'tool'), false)
    assert.equal(session.fake.state.requests.length, beforeRequest + 1)
    const afterMessages = (await session.apiV('/threads/' + branch.value.thread.id + '/messages')).value.items
    assert.equal(afterMessages.length, 3)
    assert.equal(afterMessages[0].id, copied[0].id)
    // 重命名、删除只影响当前分支；删除后不能读取，原会话仍在。
    const renamed = await session.apiV('/threads/' + branch.value.thread.id, 'PATCH', { title: '重命名后的分支' })
    assert.equal(renamed.value.thread.title, '重命名后的分支')
    const removed = await session.apiV('/threads/' + branch.value.thread.id, 'DELETE')
    assert.equal(removed.status, 200)
    assert.equal((await session.apiV('/threads/' + branch.value.thread.id)).status, 404)
    assert.equal((await session.apiV('/threads/' + original.id)).status, 200)
  } finally { await session.close() }
})
