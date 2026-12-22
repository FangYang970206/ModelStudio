import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parse, tableSnapshot, projectTables } from '../../model.mjs'
import { buildProposal, OperationError } from '../../ai/model/operations.mjs'

const seed = parse(readFileSync(new URL('../../model.plantuml', import.meta.url), 'utf8'))
const base = { name: 'V1', ...seed }
const minimal = () => ({
  name: 'V1', domains: ['Base'],
  data: {
    models: [
      { id: 'A', name: 'A', domain: 0, abs: false, fields: [{ name: 'id', type: 'string', many: false }, { name: 'code', type: 'string', many: false }], keys: { pk: 'id', name: 'id', indexes: [['code', 'id']] } },
      { id: 'B', name: 'B', domain: 0, abs: false, fields: [{ name: 'title', type: 'string', many: false }] }
    ],
    edges: [{ from: 'A', to: 'B', kind: 0, mult: '1', note: 'own' }],
    positions: { A: { x: 1, y: 2 }, B: { x: 3, y: 4 } }, logicalPositions: { A: { x: 5, y: 6 } },
    tablePositions: { A: { x: 7, y: 8 }, '@relation': { x: 9, y: 10 } }
  }
})
const ops = [{
  type: 'add_field', modelId: 'Intent', field: { name: 'priority', type: 'int', many: false }
}, { type: 'add_index', modelId: 'Intent', columns: ['state', 'priority'] }]
const failure = (fn, code, opIndex) => assert.throws(fn, error => {
  assert.ok(error instanceof OperationError)
  if (code) assert.equal(error.code, code)
  if (opIndex !== undefined) assert.equal(error.opIndex, opIndex)
  return true
})

test('样例提案只新增 priority 与有序联合索引，源版本与坐标不变', () => {
  const before = structuredClone(base)
  const result = buildProposal(base, ops)
  assert.deepEqual(base, before)
  const intent = result.candidate.data.models.find(model => model.id === 'Intent')
  assert.equal(intent.fields.find(field => field.name === 'priority').type, 'int')
  assert.deepEqual(intent.keys, { pk: '', name: 'id', indexes: [['state', 'priority']] })
  assert.deepEqual(result.diff.summary, { add: 2, remove: 0, change: 1 })
  assert.ok(result.diff.changes.some(change => change.category === 'index' && change.title.includes('[state, priority]')))
  assert.ok(result.diff.tables.sql.after.includes('CREATE INDEX') && result.diff.tables.sql.after.includes('"priority"'))
  assert.deepEqual(result.risks, [])
  assert.equal(result.digest.length, 64)
  assert.equal(buildProposal(base, ops).digest, result.digest)
  assert.deepEqual(result.candidate.data.positions, before.data.positions)
  assert.deepEqual(result.candidate.data.tablePositions, before.data.tablePositions)
})

test('增加或删除同目标字段引用时保留既有映射 type', () => {
  const input = minimal()
  input.data.models[0].fields.push({ name: 'mainProduct', type: '@B', many: false })
  const [original] = tableSnapshot(input.data).mappings
  const add = buildProposal(input, [
    { type: 'add_field', modelId: 'A', field: { name: 'giftProduct', type: '@B', many: false } }
  ])
  assert.deepEqual(add.candidate.database.mappings, [original,
    { from: 'A', to: 'B', field: 'giftProduct', type: 'a_gift_product' }
  ])
  assert.deepEqual(add.risks, [])
  const remove = buildProposal(add.candidate, [
    { type: 'remove_field', modelId: 'A', fieldName: 'mainProduct' }
  ])
  assert.deepEqual(remove.candidate.database.mappings, [add.candidate.database.mappings[1]])
  assert.ok(remove.risks.some(risk => risk.code === 'relation_type_removed'))
})

test('修订相对原版本重算完整差异，已消失的中间索引不要求风险确认', () => {
  const first = buildProposal(base, ops)
  const combined = [
    ...ops,
    { type: 'remove_index', modelId: 'Intent', columns: ['state', 'priority'] },
    { type: 'add_index', modelId: 'Intent', columns: ['priority', 'state'] }
  ]
  const revised = buildProposal(base, combined)
  const intent = revised.candidate.data.models.find(model => model.id === 'Intent')
  assert.deepEqual(intent.keys.indexes, [['priority', 'state']])
  assert.equal(revised.diff.changes.filter(change => change.category === 'index').length, 1)
  assert.equal(revised.diff.changes.find(change => change.category === 'index').columns[0], 'priority')
  assert.equal(revised.risks.some(risk => risk.code === 'remove_index'), false)
  assert.notEqual(revised.digest, first.digest)
  assert.deepEqual(base, { name: 'V1', ...seed })
})

test('拒绝未知键、无效果、重复索引、非法引用和超出数量的操作', () => {
  failure(() => buildProposal(base, []), 'invalid_operation_count')
  failure(() => buildProposal(base, [{ ...ops[0], extra: true }]), 'invalid_operation', 0)
  failure(() => buildProposal(base, [{ type: 'update_model', modelId: 'Intent', changes: { abs: false } }]), 'no_effect', 0)
  failure(() => buildProposal(base, [{ type: 'add_index', modelId: 'Intent', columns: ['state', 'state'] }]), 'invalid_operation')
  failure(() => buildProposal(base, [{ type: 'add_field', modelId: 'Intent', field: { name: 'missing', type: '@NoSuch', many: false } }]), 'invalid_operation', 0)
  failure(() => buildProposal(base, [{ type: 'add_relation', from: 'Intent', to: 'Policy', kind: 3 }]), 'invalid_operation', 0)
  failure(() => buildProposal(base, [{ type: 'add_field', modelId: 'NoSuch', field: { name: 'x', type: 'int', many: false } }]), 'not_found', 0)
  failure(() => buildProposal(base, Array.from({ length: 201 }, () => ({ type: 'create_domain', name: 'X' }))), 'invalid_operation_count')
  failure(() => buildProposal(base, [
    { type: 'add_index', modelId: 'Intent', columns: ['state'] },
    { type: 'add_index', modelId: 'Intent', columns: ['state'] }
  ]), 'invalid_index', 1)
})

test('新增模型可互相引用；字段引用不写入 edges，显式边独立保留', () => {
  const operations = [
    { type: 'create_model', id: 'Order', name: 'Order', domainName: 'Base', abs: false, fields: [{ name: 'items', type: '@Item', many: true }] },
    { type: 'create_model', id: 'Item', name: 'Item', domainName: 'Base', abs: false, fields: [{ name: 'order', type: '@Order', many: false }, { name: 'title', type: 'string', many: false }] },
    { type: 'add_relation', from: 'Order', to: 'Item', kind: 0, mult: '1..*', note: '包含' },
    { type: 'add_index', target: 'relation', columns: ['type', 'target_id'] }
  ]
  const result = buildProposal(minimal(), operations)
  const { data } = result.candidate
  assert.equal(data.edges.filter(edge => edge.from === 'Order' && edge.to === 'Item' && edge.kind === 0).length, 1)
  assert.equal(data.edges.some(edge => edge.kind === 3 && (edge.from === 'Order' || edge.from === 'Item')), false)
  assert.equal(data.edges.filter(edge => edge.from === 'Order' && edge.to === 'Item').length, 1)
  assert.ok(data.relationKeys.indexes.some(index => JSON.stringify(index) === JSON.stringify(['type', 'target_id'])))
  assert.deepEqual(Object.keys(tableSnapshot(data)), ['tables', 'mappings'])
  const mapping = tableSnapshot(data).mappings.find(item => item.from === 'Order' && item.to === 'Item')
  assert.ok(mapping)
  assert.ok(mapping.type.includes('order_item'))
  assert.ok(projectTables(data).tables.get('@relation').indexes.some(index => index.columns.join(',') === 'target_id,type,source_id'))

  const removedEdge = buildProposal(result.candidate, [{ type: 'remove_relation', from: 'Order', to: 'Item', kind: 0 }])
  const after = removedEdge.candidate.data
  assert.equal(after.edges.some(edge => edge.from === 'Order' && edge.to === 'Item' && edge.kind === 0), false)
  assert.equal(after.models.find(model => model.id === 'Order').fields[0].type, '@Item')
  assert.equal(after.models.find(model => model.id === 'Item').fields[0].type, '@Order')
  assert.ok(tableSnapshot(after).mappings.some(item => item.from === 'Order' && item.to === 'Item' && item.field === 'items'))
})

test('字段改名同步主键和有序索引；删改受约束字段要求先显式处理', () => {
  const sample = minimal()
  const rename = buildProposal(sample, [{ type: 'update_field', modelId: 'A', fieldName: 'code', changes: { name: 'label' } }])
  const a = rename.candidate.data.models.find(model => model.id === 'A')
  assert.deepEqual(a.keys, { pk: 'id', name: 'id', indexes: [['label', 'id']] })
  assert.ok(rename.risks.some(risk => risk.code === 'physical_column_rename'))
  assert.equal(rename.risks.some(risk => risk.code === 'remove_index'), false)
  assert.equal(rename.diff.changes.filter(change => change.category === 'field' && change.kind === 'change').length, 1)
  failure(() => buildProposal(sample, [{ type: 'remove_field', modelId: 'A', fieldName: 'code' }]), 'dependency', 0)
  failure(() => buildProposal(sample, [{ type: 'remove_field', modelId: 'A', fieldName: 'id' }]), 'dependency', 0)
  failure(() => buildProposal(sample, [{ type: 'update_field', modelId: 'A', fieldName: 'id', changes: { type: 'int' } }]), 'invalid_key', 0)
  failure(() => buildProposal(sample, [{ type: 'update_field', modelId: 'A', fieldName: 'code', changes: { name: 'label' } }, { type: 'remove_field', modelId: 'A', fieldName: 'label' }]), 'dependency', 1)
  const renamedPk = buildProposal(sample, [{ type: 'update_field', modelId: 'A', fieldName: 'id', changes: { name: 'key' } }])
  assert.equal(renamedPk.candidate.data.models[0].keys.pk, 'key')
  assert.deepEqual(renamedPk.candidate.data.models[0].keys.indexes, [['code', 'key']])
})

test('主键、索引的显式变更与可选属性清除规则', () => {
  const cleared = buildProposal(minimal(), [
    { type: 'add_field', modelId: 'B', field: { name: 'x', type: 'string', many: false, length: 20, required: true, mark: 2 } },
    { type: 'update_field', modelId: 'B', fieldName: 'x', changes: { length: null, required: null, mark: null } }
  ])
  const field = cleared.candidate.data.models.find(model => model.id === 'B').fields.find(item => item.name === 'x')
  assert.deepEqual(field, { name: 'x', type: 'string', many: false })
  failure(() => buildProposal(minimal(), [{ type: 'update_field', modelId: 'B', fieldName: 'title', changes: { length: null } }]), 'no_effect', 0)
  failure(() => buildProposal(minimal(), [{ type: 'set_primary_key', modelId: 'A', pk: '', name: 'id' }]), 'invalid_key', 0)
  const independent = buildProposal(minimal(), [{ type: 'set_primary_key', modelId: 'A', pk: '', name: 'record_id' }])
  assert.deepEqual(independent.candidate.data.models[0].keys, { pk: '', name: 'record_id', indexes: [['code', 'id']] })
  assert.ok(independent.risks.some(risk => risk.id === 'primary_key:A'))
  const removed = buildProposal(minimal(), [{ type: 'set_indexes', modelId: 'A', indexes: [] }])
  assert.deepEqual(removed.candidate.data.models[0].keys.indexes, [])
  assert.deepEqual(removed.risks.filter(risk => risk.code === 'remove_index').length, 1)
  const relation = buildProposal(minimal(), [{ type: 'set_indexes', target: 'relation', indexes: [['type', 'source_id']] }])
  assert.deepEqual(relation.candidate.data.relationKeys.indexes, [['type', 'source_id']])
  failure(() => buildProposal(minimal(), [{ type: 'set_indexes', target: 'relation', indexes: [['source_id', 'type', 'target_id']] }]), 'invalid_index', 0)
})

test('只有泛化环非法；普通双向引用允许并区分 kind 0 与 kind 3', () => {
  const bidirectional = buildProposal(minimal(), [
    { type: 'add_field', modelId: 'B', field: { name: 'a', type: '@A', many: false } },
    { type: 'add_relation', from: 'B', to: 'A', kind: 1, mult: '0..1' }
  ])
  assert.equal(bidirectional.candidate.data.edges.some(edge => edge.kind === 3), false)
  assert.equal(bidirectional.candidate.data.models.find(model => model.id === 'B').fields.find(field => field.name === 'a').type, '@A')
  failure(() => buildProposal(minimal(), [
    { type: 'add_relation', from: 'A', to: 'B', kind: 2 },
    { type: 'add_relation', from: 'B', to: 'A', kind: 2 }
  ]), 'validation_failed', 1)
  failure(() => buildProposal(minimal(), [{ type: 'add_relation', from: 'A', to: 'A', kind: 2 }]), 'validation_failed', 0)
})

test('删除依赖模型需显式 cascade，清理字段/边/三图坐标但不清关系表节点', () => {
  const sample = minimal()
  sample.data.models[0].fields.push({ name: 'ref', type: '@B', many: true })
  sample.data.positions.B = { x: 30, y: 40 }
  const blocked = failure(() => buildProposal(sample, [{ type: 'remove_model', modelId: 'B' }]), 'dependency', 0)
  assert.throws(() => buildProposal(sample, [{ type: 'remove_model', modelId: 'B' }]), error => error.details.blockers.length >= 2)
  const result = buildProposal(sample, [{ type: 'remove_model', modelId: 'B', cascade: true }])
  const after = result.candidate.data
  assert.deepEqual(after.models.map(model => model.id), ['A'])
  assert.equal(after.models[0].fields.some(field => field.name === 'ref'), false)
  assert.equal(after.edges.length, 0)
  assert.equal(Object.hasOwn(after.positions, 'B'), false)
  assert.equal(Object.hasOwn(after.logicalPositions, 'B'), false)
  assert.equal(Object.hasOwn(after.tablePositions, 'B'), false)
  assert.deepEqual(after.tablePositions['@relation'], { x: 9, y: 10 })
  assert.ok(result.risks.some(risk => risk.code === 'remove_model' && risk.requiresAck))
})

test('同批删除模型后不复用 ID；字段重排必须是完整排列', () => {
  failure(() => buildProposal(minimal(), [
    { type: 'remove_model', modelId: 'B', cascade: true },
    { type: 'create_model', id: 'B', name: 'B', domainName: 'Base', abs: false, fields: [] }
  ]), 'invalid_operation', 1)
  const reordered = buildProposal(minimal(), [{ type: 'reorder_fields', modelId: 'A', names: ['code', 'id'] }])
  assert.deepEqual(reordered.candidate.data.models[0].fields.map(field => field.name), ['code', 'id'])
  failure(() => buildProposal(minimal(), [{ type: 'reorder_fields', modelId: 'A', names: ['code'] }]), 'invalid_operation', 0)
  failure(() => buildProposal(minimal(), [{ type: 'reorder_fields', modelId: 'A', names: ['id', 'code'] }]), 'no_effect', 0)
})
