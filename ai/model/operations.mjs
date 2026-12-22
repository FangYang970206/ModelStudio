// AI 只提交业务操作。本模块不访问数据库、网络或文件，预览、工具试算与
// 事务提交都调用同一个 buildProposal，避免“展示的内容”和“保存的内容”漂移。
import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  validatePackage, projectTables, tableSnapshot, preserveRelationTypes, createSQL, packageFormat,
  primitives, marks, eligible, indexError, validKeyName, sqlName, hub, relations
} from '../../model.mjs'

export const RULE_VERSION = 'ai-model-ops/1'
export const MAX_OPERATIONS = 200
const MAX_FIELDS = 512
const MAX_INDEXES = 64
const MAX_INDEX_COLUMNS = 32
const MULTIPLICITY = ['', '1', '0..1', '0..*', '1..*']
const KIND_NAMES = ['组合', '依赖', '泛化']

export class OperationError extends Error {
  constructor(reason, { opIndex = null, path = '', code = 'invalid_operation', details = null } = {}) {
    super(reason)
    this.name = 'OperationError'
    this.code = code
    this.opIndex = opIndex
    this.path = path
    this.retryable = false
    this.details = details
  }
}

const text = (max = 256) => z.string().min(1).max(max)
const fieldName = text(80)
const nullable = schema => schema.nullable()
const FieldInput = z.object({
  name: fieldName,
  type: text(128),
  many: z.boolean(),
  mark: z.number().int().min(0).max(marks.length - 1).optional(),
  length: z.number().int().min(1).max(10485760).optional(),
  required: z.boolean().optional()
}).strict()
const FieldChanges = z.object({
  name: fieldName.optional(),
  type: text(128).optional(),
  many: z.boolean().optional(),
  mark: nullable(z.number().int().min(0).max(marks.length - 1)).optional(),
  length: nullable(z.number().int().min(1).max(10485760)).optional(),
  required: nullable(z.boolean()).optional()
}).strict()
const indexColumns = z.array(text(80)).min(1).max(MAX_INDEX_COLUMNS)
const indexList = z.array(indexColumns).max(MAX_INDEXES)
const target = z.object({ modelId: fieldName.optional(), target: z.literal('relation').optional() }).strict()
const operationSchemas = [
  ['create_domain', z.object({ type: z.literal('create_domain'), name: text(64) }).strict()],
  ['rename_domain', z.object({ type: z.literal('rename_domain'), name: text(64), newName: text(64) }).strict()],
  ['create_model', z.object({
    type: z.literal('create_model'), id: text(80).regex(/^\w+$/), name: text(80),
    domainName: text(64), abs: z.boolean(), fields: z.array(FieldInput).max(MAX_FIELDS)
  }).strict()],
  ['update_model', z.object({
    type: z.literal('update_model'), modelId: fieldName,
    changes: z.object({ name: text(80).optional(), domainName: text(64).optional(), abs: z.boolean().optional() }).strict()
  }).strict()],
  ['remove_model', z.object({ type: z.literal('remove_model'), modelId: fieldName, cascade: z.boolean().optional() }).strict()],
  ['add_field', z.object({ type: z.literal('add_field'), modelId: fieldName, field: FieldInput }).strict()],
  ['update_field', z.object({ type: z.literal('update_field'), modelId: fieldName, fieldName, changes: FieldChanges }).strict()],
  ['remove_field', z.object({ type: z.literal('remove_field'), modelId: fieldName, fieldName }).strict()],
  ['reorder_fields', z.object({ type: z.literal('reorder_fields'), modelId: fieldName, names: z.array(fieldName).max(MAX_FIELDS) }).strict()],
  ['add_relation', z.object({
    type: z.literal('add_relation'), from: fieldName, to: fieldName, kind: z.number().int().min(0).max(2),
    mult: z.enum(MULTIPLICITY).optional(), note: z.string().max(1000).optional()
  }).strict()],
  ['remove_relation', z.object({
    type: z.literal('remove_relation'), from: fieldName, to: fieldName, kind: z.number().int().min(0).max(2)
  }).strict()],
  ['update_relation', z.object({
    type: z.literal('update_relation'), from: fieldName, to: fieldName, kind: z.number().int().min(0).max(2),
    changes: z.object({ mult: z.enum(MULTIPLICITY).optional(), note: z.string().max(1000).optional() }).strict()
  }).strict()],
  ['set_primary_key', z.object({
    type: z.literal('set_primary_key'), modelId: fieldName, pk: z.string().max(80), name: text(63)
  }).strict()],
  ['add_index', target.extend({ type: z.literal('add_index'), columns: indexColumns }).strict()],
  ['remove_index', target.extend({ type: z.literal('remove_index'), columns: indexColumns }).strict()],
  ['set_indexes', target.extend({ type: z.literal('set_indexes'), indexes: indexList }).strict()]
]
const operationsSchema = z.discriminatedUnion('type', operationSchemas.map(([, schema]) => schema))
export const ProposalEnvelopeSchema = z.object({
  summary: z.string().min(1).max(1000),
  operations: z.array(operationsSchema).min(1).max(MAX_OPERATIONS)
}).strict()
export const AssistantEnvelopeSchema = z.object({
  summary: z.string().min(1).max(12000),
  // 草稿统一走 buildProposal，以便返回具体的操作位置和业务校验错误。
  operations: z.array(z.unknown()).max(MAX_OPERATIONS),
  parentProposalId: z.string().max(100).regex(/^prop_[a-f0-9]+$/).nullable()
}).strict()

/**
 * 返回给模型的 JSON Schema 只描述业务操作。工具入参在运行时再经过同一份
 * Zod 严格校验；不会接受候选版本、数据库快照或路径。
 */
export function operationsJsonSchema() {
  return z.toJSONSchema(operationsSchema, { io: 'input', unrepresentable: 'any' })
}

export function parseOperations(operations) {
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > MAX_OPERATIONS) {
    throw new OperationError('每份提案必须包含 1–200 个操作。', { code: 'invalid_operation_count' })
  }
  const parsed = []
  for (let i = 0; i < operations.length; i++) {
    const result = operationsSchema.safeParse(operations[i])
    if (!result.success) {
      const issue = result.error.issues[0]
      throw new OperationError('第 ' + (i + 1) + ' 个操作无效：' + issue.message, {
        opIndex: i, path: issue.path.join('.'), code: 'invalid_operation'
      })
    }
    parsed.push(result.data)
  }
  return parsed
}

export function parseOperation(operation) {
  return parseOperations([operation])[0]
}

const canonical = value => JSON.stringify(value, (_, item) => {
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
  }
  return item
})
const clone = value => structuredClone(value)
const sha256 = value => createHash('sha256').update(typeof value === 'string' ? value : canonical(value)).digest('hex')
const failOp = (index, message, path = '', code = 'invalid_operation') => {
  throw new OperationError(message, { opIndex: index, path, code })
}
const displayName = value => JSON.stringify(value)
const same = (a, b) => canonical(a) === canonical(b)
const names = '领域、模型、字段、关系、主键、索引中的名称或配置无效'

function validDomainName(name, index) {
  if (typeof name !== 'string' || !name || name.trim() !== name || name.length > 64) {
    failOp(index, '领域名称必须为 1–64 个字符，且首尾不能有空白。', 'name')
  }
}
function findModel(data, id, index, label = '模型') {
  const model = data.models.find(item => item.id === id)
  if (!model) failOp(index, label + '「' + id + '」不存在。', 'modelId', 'not_found')
  return model
}
function resolveTarget(op, index) {
  const hasModel = typeof op.modelId === 'string'
  const hasRelation = op.target === 'relation'
  if (hasModel === hasRelation) {
    failOp(index, 'modelId 与 target:"relation" 必须且只能填写一个。', 'target')
  }
  return hasRelation ? { relation: true } : { relation: false, modelId: op.modelId }
}
function keyColumns(data, op, index) {
  const where = resolveTarget(op, index)
  if (where.relation) return { where, columns: ['type', 'source_id', 'target_id', ''], key: data.relationKeys }
  const model = findModel(data, where.modelId, index)
  const columns = model.fields.filter(field => !field.type.startsWith('@')).map(field => field.name)
  columns.push('')
  return { where, model, columns, key: model.keys }
}
function ensureKeys(data, where) {
  if (where.relation) {
    if (!data.relationKeys) data.relationKeys = { pk: '', name: 'id', indexes: [] }
    return data.relationKeys
  }
  const model = data.models.find(item => item.id === where.modelId)
  if (!model.keys) model.keys = { pk: '', name: 'id', indexes: [] }
  return model.keys
}
function checkIndexShape(columns, index, path = 'columns') {
  if (!columns.length || new Set(columns).size !== columns.length) {
    failOp(index, '索引列不能为空或重复。', path)
  }
}
function checkIndexes(keys, relation, index) {
  const error = indexError(keys.indexes, keys.pk, relation)
  if (error) failOp(index, error, 'indexes', 'invalid_index')
}
function checkFieldType(value, data, index, path, { allowDeclared } = {}) {
  if (primitives.includes(value)) return
  if (value.startsWith('@')) {
    const id = value.slice(1)
    if ((allowDeclared ? allowDeclared.has(id) : data.models.some(model => model.id === id))) return
    failOp(index, '字段引用的模型「' + id + '」不存在。', path)
  }
  failOp(index, '字段类型「' + value + '」不是支持的基础类型或有效引用。', path)
}
function checkOptionalField(field, data, index, path, allowDeclared) {
  checkFieldType(field.type, data, index, path + '.type', { allowDeclared })
  if (field.name.length > 80) failOp(index, '字段名过长。', path + '.name')
  if (!field.type.startsWith('@') && field.type.length > 128) failOp(index, '字段类型过长。', path + '.type')
}
function primaryError(model, keys) {
  if (!keys) return ''
  if (keys.pk !== '') {
    const field = model.fields.find(item => item.name === keys.pk)
    return field && eligible(field) ? '' : '主键字段无效；请先显式更换主键，或解除字段的集合/引用设置。'
  }
  if (!validKeyName(keys.name)) return '独立主键列名无效，最长 63 字节。'
  const physical = model.fields.filter(field => !field.type.startsWith('@')).map(field => sqlName(field.name))
  if (physical.includes(keys.name)) return '独立主键列名与现有物理列冲突，请先显式设置主键列名。'
  return ''
}
function indexColumnsError(model, keys) {
  if (!keys) return ''
  const usable = new Set(model.fields.filter(field => !field.type.startsWith('@')).map(field => field.name))
  if (keys.pk === '') usable.add('')
  for (const columns of keys.indexes) {
    if (!columns.every(column => usable.has(column))) {
      return '索引引用了不存在、已移除或不可建索引的字段；请先显式调整索引。'
    }
  }
  return indexError(keys.indexes, keys.pk, false) || ''
}
function renameInKeys(keys, oldName, newName) {
  if (!keys) return
  if (keys.pk === oldName) keys.pk = newName
  keys.indexes = keys.indexes.map(columns => columns.map(column => column === oldName ? newName : column))
}

function checkOperationScope(data, op, index, { allowsModel, allowedDomains }) {
  const blocked = path => failOp(index, '操作涉及本轮授权范围外的对象，请扩大范围后重新生成。', path, 'operation_out_of_scope')
  const checkModel = (id, path) => { if (id && !allowsModel(id)) blocked(path) }
  const checkReference = (type, path) => {
    if (type?.startsWith('@')) checkModel(type.slice(1), path)
  }
  checkModel(op.modelId, 'modelId')
  checkModel(op.from, 'from')
  checkModel(op.to, 'to')
  if (op.target === 'relation') blocked('target')
  if (op.type === 'rename_domain') {
    const at = data.domains.indexOf(op.name)
    if (!allowedDomains.has(op.name) || data.models.some(model => model.domain === at && !allowsModel(model.id))) blocked('name')
  }
  if (op.type === 'create_model') {
    for (const [i, field] of op.fields.entries()) checkReference(field.type, 'fields.' + i + '.type')
  }
  if (op.type === 'add_field') checkReference(op.field.type, 'field.type')
  if (op.type === 'update_field' || op.type === 'remove_field') {
    const field = data.models.find(model => model.id === op.modelId)?.fields.find(field => field.name === op.fieldName)
    checkReference(field?.type, 'fieldName')
    checkReference(op.changes?.type, 'changes.type')
  }
  if (op.type === 'remove_model') {
    const model = data.models.find(model => model.id === op.modelId)
    for (const field of model?.fields || []) checkReference(field.type, 'modelId')
    if (data.models.some(other => !allowsModel(other.id) && other.fields.some(field => field.type === '@' + op.modelId))) blocked('modelId')
    for (const edge of data.edges) {
      if (edge.from === op.modelId) checkModel(edge.to, 'modelId')
      if (edge.to === op.modelId) checkModel(edge.from, 'modelId')
    }
  }
}

function applyOne(data, op, index, state) {
  switch (op.type) {
    case 'create_domain': {
      validDomainName(op.name, index)
      if (data.domains.includes(op.name)) failOp(index, '领域「' + op.name + '」已存在。', 'name')
      if (data.domains.length >= 256) failOp(index, '当前版本最多可包含 256 个领域。', 'name')
      data.domains.push(op.name)
      return
    }
    case 'rename_domain': {
      validDomainName(op.name, index)
      validDomainName(op.newName, index)
      if (op.name === op.newName) failOp(index, '新领域名与旧名称相同，操作没有效果。', 'newName', 'no_effect')
      const at = data.domains.indexOf(op.name)
      if (at < 0) failOp(index, '领域「' + op.name + '」不存在。', 'name', 'not_found')
      if (data.domains.includes(op.newName)) failOp(index, '领域「' + op.newName + '」已存在。', 'newName')
      data.domains[at] = op.newName
      return
    }
    case 'create_model': {
      if (!/^\w+$/.test(op.id) || op.id in Object.prototype) failOp(index, '模型标识只能包含字母、数字和下划线，且不能使用保留名称。', 'id')
      if (data.models.some(model => model.id === op.id) || state.removedModels.has(op.id)) {
        failOp(index, '模型标识「' + op.id + '」已存在，或在本批次中被删除后复用。', 'id')
      }
      if (op.name !== op.name.trim() || primitives.includes(op.name) || data.models.some(model => model.name === op.name || model.id === op.name) || state.declaredNames.has(op.name)) {
        failOp(index, '模型显示名必须唯一，且不能与基础类型或已有模型标识相同。', 'name')
      }
      const domain = data.domains.indexOf(op.domainName)
      if (domain < 0) failOp(index, '领域「' + op.domainName + '」不存在。', 'domainName', 'not_found')
      if (!Array.isArray(op.fields) || op.fields.length > MAX_FIELDS) failOp(index, '模型字段数量超出限制。', 'fields')
      const fields = []
      const fieldNames = new Set()
      for (let j = 0; j < op.fields.length; j++) {
        const raw = op.fields[j]
        if (fieldNames.has(raw.name)) failOp(index, '字段名「' + raw.name + '」重复。', 'fields.' + j + '.name')
        fieldNames.add(raw.name)
        checkOptionalField(raw, data, index, 'fields.' + j, state.declaredIds)
        fields.push(clone(raw))
      }
      data.models.push({ id: op.id, name: op.name, domain, abs: op.abs, fields })
      state.declaredNames.add(op.name)
      return
    }
    case 'update_model': {
      const model = findModel(data, op.modelId, index)
      const changes = op.changes
      if (!Object.keys(changes).length) failOp(index, 'update_model 至少需要修改一个属性。', 'changes')
      let changed = false
      if (changes.name !== undefined) {
        if (changes.name !== changes.name.trim() || primitives.includes(changes.name) ||
          data.models.some(other => other.id !== model.id && (other.id === changes.name || other.name === changes.name))) {
          failOp(index, '模型显示名无效、重复或与基础类型冲突。', 'changes.name')
        }
        if (changes.name !== model.name) { model.name = changes.name; changed = true }
      }
      if (changes.domainName !== undefined) {
        const domain = data.domains.indexOf(changes.domainName)
        if (domain < 0) failOp(index, '领域「' + changes.domainName + '」不存在。', 'changes.domainName', 'not_found')
        if (model.domain !== domain) { model.domain = domain; changed = true }
      }
      if (changes.abs !== undefined && model.abs !== changes.abs) { model.abs = changes.abs; changed = true }
      if (!changed) failOp(index, 'update_model 的修改与原值相同，操作没有效果。', 'changes', 'no_effect')
      return
    }
    case 'remove_model': {
      const model = findModel(data, op.modelId, index)
      const blockers = []
      for (const other of data.models) {
        if (other.id === model.id) continue
        for (const field of other.fields) if (field.type === '@' + model.id) blockers.push('字段引用 ' + other.id + '.' + field.name)
      }
      for (const edge of data.edges) {
        if (edge.from === model.id || edge.to === model.id) {
          if (edge.from !== model.id || edge.to !== model.id) blockers.push('显式关系 ' + edge.from + ' → ' + edge.to)
        }
      }
      if (blockers.length && !op.cascade) {
        throw new OperationError('模型「' + model.name + '」存在依赖，需先解除或显式使用 cascade。', {
          opIndex: index, path: 'modelId', code: 'dependency', details: { blockers }
        })
      }
      const removeFields = data.models.filter(other => other.id !== model.id).flatMap(other =>
        other.fields.filter(field => field.type === '@' + model.id).map(field => ({ modelId: other.id, fieldName: field.name })))
      const removeEdges = data.edges.filter(edge => edge.from === model.id || edge.to === model.id)
      data.models = data.models.filter(other => other.id !== model.id)
      data.edges = data.edges.filter(edge => edge.from !== model.id && edge.to !== model.id)
      for (const other of data.models) other.fields = other.fields.filter(field => field.type !== '@' + model.id)
      for (const key of ['positions', 'logicalPositions', 'tablePositions']) {
        if (data[key] && Object.hasOwn(data[key], model.id)) {
          data[key] = { ...data[key] }
          delete data[key][model.id]
        }
      }
      state.removedModels.add(model.id)
      state.details.removedModels.push({
        modelId: model.id, name: model.name,
        fields: model.fields.map(field => field.name), removedReferences: removeFields,
        removedEdges: removeEdges
      })
      return
    }
    case 'add_field': {
      const model = findModel(data, op.modelId, index)
      if (model.fields.length >= MAX_FIELDS) failOp(index, '单个模型最多支持 ' + MAX_FIELDS + ' 个字段。', 'field')
      if (model.fields.some(field => field.name === op.field.name)) failOp(index, '字段名「' + op.field.name + '」已存在。', 'field.name')
      checkOptionalField(op.field, data, index, 'field')
      model.fields.push(clone(op.field))
      return
    }
    case 'update_field': {
      const model = findModel(data, op.modelId, index)
      const field = model.fields.find(item => item.name === op.fieldName)
      if (!field) failOp(index, '字段「' + op.fieldName + '」不存在。', 'fieldName', 'not_found')
      const before = clone(field)
      const changes = op.changes
      const keys = Object.keys(changes).filter(key => changes[key] !== undefined)
      if (!keys.length) failOp(index, 'update_field 至少需要修改一个属性。', 'changes')
      let changed = false
      const next = { ...field }
      for (const key of keys) {
        const value = changes[key]
        if (value === null) {
          if (['name', 'type', 'many'].includes(key)) failOp(index, key + ' 不能清除为 null。', 'changes.' + key)
          if (Object.hasOwn(next, key)) { delete next[key]; changed = true }
          continue
        }
        if (!same(next[key], value)) {
          if (['name', 'type', 'many'].includes(key) && next[key] === undefined) changed = true
          else if (!same(next[key], value)) changed = true
          next[key] = value
        }
      }
      if (!changed) failOp(index, '字段修改与原值相同，操作没有效果。', 'changes', 'no_effect')
      if (next.name !== field.name) {
        if (model.fields.some(other => other !== field && other.name === next.name)) failOp(index, '新字段名「' + next.name + '」已存在。', 'changes.name')
        if (next.name.length > 80 || !next.name.trim() || next.name !== next.name.trim()) failOp(index, '字段名不能为空或包含首尾空白。', 'changes.name')
      }
      checkFieldType(next.type, data, index, 'changes.type')
      if (next.type !== field.type && next.type.startsWith('@')) {
        // 引用字段不占用物理列；只有旧字段被索引或设为主键时才必须显式先处理。
      }
      const candidateModel = {
        ...model,
        fields: model.fields.map(item => item === field ? next : item)
      }
      if (model.keys) {
        const candidateKeys = clone(model.keys)
        if (next.name !== field.name) renameInKeys(candidateKeys, field.name, next.name)
        const primary = primaryError(candidateModel, candidateKeys)
        if (primary) failOp(index, primary, 'changes', 'invalid_key')
        const indexed = indexColumnsError(candidateModel, candidateKeys)
        if (indexed) failOp(index, indexed, 'changes', 'invalid_index')
        // 同时在值变化时验证修改后的 idx 顺序与重复。
        const err = indexError(candidateKeys.indexes, candidateKeys.pk, false)
        if (err) failOp(index, err, 'changes', 'invalid_index')
        renameInKeys(model.keys, field.name, next.name)
        model.keys = candidateKeys
      }
      if (next.name !== field.name) {
        if (!state.renames.has(model.id)) state.renames.set(model.id, new Map())
        const map = state.renames.get(model.id)
        const original = [...map].find(([, value]) => value === field.name)?.[0] ?? field.name
        map.set(original, next.name)
      }
      Object.keys(next).forEach(key => { if (next[key] === undefined) delete next[key] })
      Object.keys(field).forEach(key => { if (!Object.hasOwn(next, key)) delete field[key] })
      Object.assign(field, next)
      state.details.changedFields.push({ modelId: model.id, before, after: clone(next), index })
      return
    }
    case 'remove_field': {
      const model = findModel(data, op.modelId, index)
      const field = model.fields.find(item => item.name === op.fieldName)
      if (!field) failOp(index, '字段「' + op.fieldName + '」不存在。', 'fieldName', 'not_found')
      if (model.keys?.pk === field.name) {
        failOp(index, '字段「' + field.name + '」是当前主键，请先显式更换主键。', 'fieldName', 'dependency')
      }
      if (model.keys?.indexes.some(columns => columns.includes(field.name))) {
        failOp(index, '字段「' + field.name + '」仍被联合索引使用，请先显式调整索引。', 'fieldName', 'dependency')
      }
      model.fields = model.fields.filter(item => item !== field)
      return
    }
    case 'reorder_fields': {
      const model = findModel(data, op.modelId, index)
      const before = model.fields.map(field => field.name)
      if (op.names.length !== before.length || new Set(op.names).size !== op.names.length ||
        op.names.some(name => !before.includes(name))) {
        failOp(index, '字段重排必须是原字段集合的完整排列，不能重名或遗漏。', 'names')
      }
      if (same(before, op.names)) failOp(index, '字段顺序没有变化，操作没有效果。', 'names', 'no_effect')
      const byName = new Map(model.fields.map(field => [field.name, field]))
      model.fields = op.names.map(name => byName.get(name))
      return
    }
    case 'add_relation': {
      findModel(data, op.from, index, '源模型')
      findModel(data, op.to, index, '目标模型')
      const mult = op.mult ?? ''
      const note = op.note ?? ''
      if (op.kind === 2 && mult !== '') failOp(index, '泛化关系不应填写多重性。', 'mult')
      if (data.edges.some(edge => edge.from === op.from && edge.to === op.to && edge.kind === op.kind)) {
        failOp(index, '相同的显式关系已存在。', 'kind', 'duplicate')
      }
      data.edges.push({ from: op.from, to: op.to, kind: op.kind, mult, note })
      return
    }
    case 'remove_relation': {
      const at = data.edges.findIndex(edge => edge.from === op.from && edge.to === op.to && edge.kind === op.kind)
      if (at < 0) failOp(index, '要删除的显式关系不存在。', 'kind', 'not_found')
      data.edges.splice(at, 1)
      return
    }
    case 'update_relation': {
      const edge = data.edges.find(item => item.from === op.from && item.to === op.to && item.kind === op.kind)
      if (!edge) failOp(index, '要更新的显式关系不存在。', 'kind', 'not_found')
      let changed = false
      if (op.changes.mult !== undefined) {
        if (op.kind === 2 && op.changes.mult !== '') failOp(index, '泛化关系不应填写多重性。', 'changes.mult')
        if (edge.mult !== op.changes.mult) { edge.mult = op.changes.mult; changed = true }
      }
      if (op.changes.note !== undefined && edge.note !== op.changes.note) { edge.note = op.changes.note; changed = true }
      if (!changed) failOp(index, '关系修改与原值相同，操作没有效果。', 'changes', 'no_effect')
      return
    }
    case 'set_primary_key': {
      const model = findModel(data, op.modelId, index)
      if (!validKeyName(op.name)) failOp(index, '主键列名无效，最长 63 字节。', 'name')
      const old = model.keys
      const oldPk = old?.pk ?? ''
      const oldName = old?.pk === '' || old === undefined ? (old?.name ?? 'id') : ''
      if (op.pk !== '') {
        const field = model.fields.find(item => item.name === op.pk)
        if (!field || !eligible(field)) {
          failOp(index, '主键必须引用当前模型中未设为集合的字符串或条件表达式字段。', 'pk', 'invalid_key')
        }
      }
      const keys = ensureKeys(data, { relation: false, modelId: model.id })
      const before = { ...old }
      keys.pk = op.pk
      keys.name = op.pk === '' ? op.name : (old?.name || 'id')
      if (op.pk === '') {
        const error = primaryError(model, keys)
        if (error) failOp(index, error, 'name', 'invalid_key')
      }
      const error = indexColumnsError(model, keys)
      if (error) failOp(index, error, 'pk', 'invalid_index')
      if (same({ pk: oldPk, name: oldName }, { pk: op.pk, name: op.pk === '' ? op.name : '' })) {
        failOp(index, '主键配置没有变化，操作没有效果。', 'pk', 'no_effect')
      }
      state.details.primaryChanges.push({ modelId: model.id, before, after: clone(keys) })
      return
    }
    case 'add_index': {
      const { where, columns, key } = keyColumns(data, op, index)
      checkIndexShape(op.columns, index)
      if (op.columns.some(column => !columns.includes(column))) {
        failOp(index, '索引列不可用；模型引用字段、已移除主键或未知列不能建立普通索引。', 'columns', 'invalid_index')
      }
      const keys = ensureKeys(data, where)
      const error = indexError([...keys.indexes, op.columns], keys.pk, where.relation)
      if (error) failOp(index, error, 'columns', 'invalid_index')
      keys.indexes.push([...op.columns])
      return
    }
    case 'remove_index': {
      const { where, key } = keyColumns(data, op, index)
      if (!key) failOp(index, '该模型没有可移除的索引配置。', 'columns', 'not_found')
      const at = key.indexes.findIndex(columns => same(columns, op.columns))
      if (at < 0) failOp(index, '要移除的索引不存在。', 'columns', 'not_found')
      key.indexes.splice(at, 1)
      return
    }
    case 'set_indexes': {
      const { where, columns, key } = keyColumns(data, op, index)
      if (key && same(key.indexes, op.indexes)) failOp(index, '索引集合没有变化，操作没有效果。', 'indexes', 'no_effect')
      for (let j = 0; j < op.indexes.length; j++) {
        checkIndexShape(op.indexes[j], index, 'indexes.' + j)
        if (op.indexes[j].some(column => !columns.includes(column))) {
          failOp(index, '索引列不可用；模型引用字段、已移除主键或未知列不能建立普通索引。', 'indexes.' + j, 'invalid_index')
        }
      }
      const keys = ensureKeys(data, where)
      keys.indexes = op.indexes.map(columns => [...columns])
      checkIndexes(keys, where.relation, index)
      return
    }
    default:
      failOp(index, '不支持的模型操作。', 'type')
  }
}

function tableDetail(before, after) {
  const detail = {}
  if (before.name !== after.name) detail.name = { before: before.name, after: after.name }
  if (before.pk !== after.pk) detail.pk = { before: before.pk, after: after.pk }
  const bcols = new Map(before.columns.map(column => [column.name, column]))
  const acols = new Map(after.columns.map(column => [column.name, column]))
  detail.columns = {
    added: after.columns.filter(column => !bcols.has(column.name)),
    removed: before.columns.filter(column => !acols.has(column.name)),
    changed: after.columns.filter(column => bcols.has(column.name) && !same(bcols.get(column.name), column))
      .map(column => ({ before: bcols.get(column.name), after: column }))
  }
  const bi = new Map(before.indexes.map(index => [JSON.stringify(index), index]))
  const ai = new Map(after.indexes.map(index => [JSON.stringify(index), index]))
  detail.indexes = {
    added: after.indexes.filter(index => !bi.has(JSON.stringify(index))),
    removed: before.indexes.filter(index => !ai.has(JSON.stringify(index)))
  }
  return detail
}
const tableLabel = table => table.id === hub ? 't_relation' : (table.name + '（' + table.id + '）')
const indexText = columns => '[' + columns.map(column => column === '' ? '独立主键' : column).join(', ') + ']'

function computeDiff(base, after, state) {
  const changes = []
  const beforeData = base.data, afterData = after.data
  const beforeModels = new Map(beforeData.models.map(model => [model.id, model]))
  const afterModels = new Map(afterData.models.map(model => [model.id, model]))
  const domainAt = (domains, index) => domains[index] ?? ''

  for (let i = 0; i < base.domains.length; i++) {
    if (after.domains[i] !== base.domains[i]) {
      changes.push({ category: 'domain', kind: 'change', title: '领域 ' + base.domains[i] + ' → ' + after.domains[i], before: base.domains[i], after: after.domains[i], index: i })
    }
  }
  for (let i = base.domains.length; i < after.domains.length; i++) {
    changes.push({ category: 'domain', kind: 'add', title: '领域 ' + after.domains[i], before: null, after: after.domains[i], index: i })
  }

  for (const oldModel of beforeData.models) {
    const next = afterModels.get(oldModel.id)
    if (!next) {
      changes.push({ category: 'model', kind: 'remove', modelId: oldModel.id, title: '模型 ' + oldModel.name, before: oldModel.name, after: null })
      for (const field of oldModel.fields) {
        const reference = field.type.startsWith('@')
        changes.push({
          category: reference ? 'reference' : 'field', kind: 'remove', modelId: oldModel.id,
          fieldName: field.name, title: (reference ? '字段引用 ' : '字段 ') + oldModel.name + '.' + field.name,
          before: clone(field), after: null
        })
      }
      continue
    }
    const modelChanges = {}
    if (oldModel.name !== next.name) modelChanges.name = { before: oldModel.name, after: next.name }
    const oldDomain = domainAt(base.domains, oldModel.domain)
    const newDomain = domainAt(after.domains, next.domain)
    if (oldDomain !== newDomain) modelChanges.domainName = { before: oldDomain, after: newDomain }
    if (oldModel.abs !== next.abs) modelChanges.abs = { before: oldModel.abs, after: next.abs }
    if (Object.keys(modelChanges).length) {
      changes.push({
        category: 'model', kind: 'change', modelId: oldModel.id, title: '模型 ' + oldModel.name +
          (next.name !== oldModel.name ? ' → ' + next.name : ''), changes: modelChanges, before: oldModel.name, after: next.name
      })
    }
    const renames = state.renames.get(oldModel.id) || new Map()
    const matchedOld = new Set()
    const newByName = new Map(next.fields.map(field => [field.name, field]))
    const oldOrder = []
    for (const oldField of oldModel.fields) {
      const finalName = renames.get(oldField.name) ?? oldField.name
      const newField = newByName.get(finalName)
      if (!newField) {
        const reference = oldField.type.startsWith('@')
        changes.push({
          category: reference ? 'reference' : 'field', kind: 'remove', modelId: oldModel.id,
          fieldName: oldField.name, title: (reference ? '字段引用 ' : '字段 ') + oldModel.name + '.' + oldField.name,
          before: clone(oldField), after: null
        })
        continue
      }
      matchedOld.add(newField.name)
      oldOrder.push(newField.name)
      const fieldChanges = {}
      for (const key of ['name', 'type', 'many', 'mark', 'length', 'required']) {
        const a = oldField[key], b = newField[key]
        if (!same(a, b)) {
          if (key === 'mark' && a === undefined && b === 0) continue
          fieldChanges[key] = { before: a ?? null, after: b ?? null }
        }
      }
      if (Object.keys(fieldChanges).length) {
        const renamed = oldField.name !== newField.name
        const oldRef = oldField.type.startsWith('@'), newRef = newField.type.startsWith('@')
        const category = oldRef && newRef ? 'reference' : (oldRef || newRef ? (oldRef ? 'reference' : 'field') : 'field')
        changes.push({
          category, kind: 'change', modelId: oldModel.id, fieldName: newField.name,
          title: (oldRef && newRef ? '字段引用 ' : '字段 ') + oldModel.name + '.' + oldField.name +
            (renamed ? ' → ' + newField.name : ''), before: clone(oldField), after: clone(newField), changes: fieldChanges
        })
      }
    }
    for (const newField of next.fields) {
      if (!matchedOld.has(newField.name)) {
        const reference = newField.type.startsWith('@')
        changes.push({
          category: reference ? 'reference' : 'field', kind: 'add', modelId: oldModel.id,
          fieldName: newField.name, title: (reference ? '字段引用 ' : '字段 ') + oldModel.name + '.' + newField.name,
          before: null, after: clone(newField)
        })
      }
    }
    const newRestricted = next.fields.map(field => field.name).filter(name => oldOrder.includes(name))
    if (oldOrder.length > 1 && newRestricted.length === oldOrder.length && !same(oldOrder, newRestricted)) {
      changes.push({
        category: 'field', kind: 'reorder', modelId: oldModel.id, title: '字段顺序 ' + oldModel.name,
        before: oldOrder, after: newRestricted
      })
    }
    // 主键、索引。字段改名映射后列引用没有语义变化，不单独刷屏。
    const oldKeys = oldModel.keys
    const newKeys = next.keys
    const oldPk = oldKeys ? renames.get(oldKeys.pk) ?? oldKeys.pk : ''
    const oldPkLabel = oldPk === '' ? (oldKeys?.name ?? 'id') : oldPk
    const newPkLabel = !newKeys ? 'id' : newKeys.pk === '' ? newKeys.name : newKeys.pk
    const oldPkReal = oldKeys && (oldKeys.pk !== '' || oldKeys.name !== 'id')
    const newPkReal = newKeys && (newKeys.pk !== '' || newKeys.name !== 'id')
    if ((oldPkReal || newPkReal) && (oldPk !== (newKeys?.pk ?? '') || (oldPk === '' && oldPkLabel !== newPkLabel))) {
      const before = oldKeys ? { pk: oldPk, name: oldPkLabel } : null
      const afterPk = newKeys ? { pk: newKeys.pk, name: newPkLabel } : null
      changes.push({
        category: 'primaryKey', kind: before && afterPk ? 'change' : before ? 'remove' : 'add',
        modelId: oldModel.id, title: '主键 ' + oldModel.name + '：' + oldPkLabel + ' → ' + newPkLabel,
        before, after: afterPk
      })
    }
    const oldIndexes = oldKeys ? oldKeys.indexes.map(columns => columns.map(column => renames.get(column) ?? column)) : []
    const newIndexes = newKeys?.indexes ?? []
    for (const columns of oldIndexes) {
      if (!newIndexes.some(other => same(other, columns))) {
        changes.push({
          category: 'index', kind: 'remove', modelId: oldModel.id, columns, title: '移除索引 ' + oldModel.name + ' ' + indexText(columns),
          before: columns, after: null
        })
      }
    }
    for (const columns of newIndexes) {
      if (!oldIndexes.some(other => same(other, columns))) {
        changes.push({
          category: 'index', kind: 'add', modelId: oldModel.id, columns, title: '新增索引 ' + oldModel.name + ' ' + indexText(columns),
          before: null, after: columns
        })
      }
    }
  }
  for (const newModel of afterData.models) {
    if (beforeModels.has(newModel.id)) continue
    changes.push({
      category: 'model', kind: 'add', modelId: newModel.id, title: '模型 ' + newModel.name,
      before: null, after: { id: newModel.id, name: newModel.name, domainName: domainAt(after.domains, newModel.domain), abs: newModel.abs, fields: newModel.fields.length }
    })
    for (const field of newModel.fields) {
      const reference = field.type.startsWith('@')
      changes.push({
        category: reference ? 'reference' : 'field', kind: 'add', modelId: newModel.id, fieldName: field.name,
        title: (reference ? '字段引用 ' : '字段 ') + newModel.name + '.' + field.name, before: null, after: clone(field)
      })
    }
    if (newModel.keys && (newModel.keys.pk !== '' || newModel.keys.name !== 'id')) {
      changes.push({
        category: 'primaryKey', kind: 'add', modelId: newModel.id, title: '主键 ' + newModel.name + ' ' + (newModel.keys.pk || newModel.keys.name),
        before: null, after: { pk: newModel.keys.pk, name: newModel.keys.pk || newModel.keys.name }
      })
    }
    for (const columns of newModel.keys?.indexes ?? []) {
      changes.push({ category: 'index', kind: 'add', modelId: newModel.id, columns, title: '新增索引 ' + newModel.name + ' ' + indexText(columns), before: null, after: columns })
    }
  }

  const beforeEdges = new Map(beforeData.edges.map(edge => [edge.from + '>' + edge.to + '>' + edge.kind, edge]))
  const afterEdges = new Map(afterData.edges.map(edge => [edge.from + '>' + edge.to + '>' + edge.kind, edge]))
  const edgeTitle = edge => '显式关系 ' + KIND_NAMES[edge.kind] + ' ' + edge.from + ' → ' + edge.to
  for (const [key, edge] of beforeEdges) {
    const next = afterEdges.get(key)
    if (!next) changes.push({ category: 'edge', kind: 'remove', edge: { from: edge.from, to: edge.to, kind: edge.kind }, title: edgeTitle(edge), before: clone(edge), after: null })
    else if (!same(edge, next)) changes.push({ category: 'edge', kind: 'change', edge: { from: edge.from, to: edge.to, kind: edge.kind }, title: edgeTitle(next), before: clone(edge), after: clone(next) })
  }
  for (const [key, edge] of afterEdges) {
    if (!beforeEdges.has(key)) changes.push({ category: 'edge', kind: 'add', edge: { from: edge.from, to: edge.to, kind: edge.kind }, title: edgeTitle(edge), before: null, after: clone(edge) })
  }
  // 字段引用是字段类型 @目标ID 的派生语义；它已经体现在 category:"reference" 的字段
  // 新增、修改、删除记录中。不为同一变化重复生成第二条派生引用记录，也不把引用写成显式边。

  const beforeTables = tableSnapshot(beforeData)
  const afterTables = tableSnapshot(afterData)
  const bt = new Map(beforeTables.tables.map(table => [table.id, table]))
  const at = new Map(afterTables.tables.map(table => [table.id, table]))
  for (const [id, table] of bt) {
    const next = at.get(id)
    if (!next) changes.push({ category: 'table', kind: 'remove', tableId: id, title: '物理表 ' + tableLabel(table), before: clone(table), after: null })
    else if (!same(table, next)) {
      changes.push({ category: 'table', kind: 'change', tableId: id, title: '物理表 ' + tableLabel(next) + (table.name !== next.name ? '：' + table.name + ' → ' + next.name : ''), before: clone(table), after: clone(next), changes: tableDetail(table, next) })
    }
  }
  for (const [id, table] of at) {
    if (!bt.has(id)) changes.push({ category: 'table', kind: 'add', tableId: id, title: '物理表 ' + tableLabel(table), before: null, after: clone(table) })
  }
  const mappingKey = mapping => mapping.from + '>' + mapping.to + '>' + (mapping.field ?? '')
  const bm = new Map(beforeTables.mappings.map(mapping => [mappingKey(mapping), mapping]))
  const am = new Map(afterTables.mappings.map(mapping => [mappingKey(mapping), mapping]))
  const mappingTitle = mapping => '表映射 ' + mapping.from + ' → ' + mapping.to + ' · ' + mapping.type
  for (const [key, mapping] of bm) {
    const next = am.get(key)
    if (!next) changes.push({ category: 'mapping', kind: 'remove', mapping: clone(mapping), title: mappingTitle(mapping), before: clone(mapping), after: null })
    else if (!same(mapping, next)) changes.push({ category: 'mapping', kind: 'change', mapping: clone(next), title: mappingTitle(next), before: clone(mapping), after: clone(next) })
  }
  for (const [key, mapping] of am) {
    if (!bm.has(key)) changes.push({ category: 'mapping', kind: 'add', mapping: clone(mapping), title: mappingTitle(mapping), before: null, after: clone(mapping) })
  }

  return {
    changes,
    summary: {
      add: changes.filter(change => change.kind === 'add').length,
      remove: changes.filter(change => change.kind === 'remove').length,
      change: changes.filter(change => change.kind === 'change' || change.kind === 'reorder').length
    },
    models: {
      added: afterData.models.filter(model => !beforeModels.has(model.id)).map(model => model.id),
      removed: beforeData.models.filter(model => !afterModels.has(model.id)).map(model => model.id),
      changed: afterData.models.filter(model => beforeModels.has(model.id) && changes.some(change => ['model', 'field', 'reference', 'primaryKey', 'index'].includes(change.category) && change.modelId === model.id)).map(model => model.id)
    },
    tables: {
      before: beforeTables, after: afterTables,
      sql: { before: createSQL(projectTables(beforeData)), after: createSQL(projectTables(afterData)) }
    }
  }
}

function computeRisks(base, after, ops, state, diff) {
  const risks = []
  const add = (id, code, title, detail) => {
    if (!risks.some(risk => risk.id === id)) risks.push({ id, code, title, detail, requiresAck: true })
  }
  for (const removed of state.details.removedModels) {
    add('remove_model:' + removed.modelId, 'remove_model', '删除模型「' + removed.name + '」',
      '将删除模型的 ' + removed.fields.length + ' 个字段' +
      (removed.removedEdges.length ? '、' + removed.removedEdges.length + ' 条显式关系' : '') +
      (removed.removedReferences.length ? '，并移除 ' + removed.removedReferences.length + ' 个跨模型字段引用' : '') + '。')
  }
  // 风险只依据相对原版本的最终状态；修订草稿里曾经出现又撤销的中间索引、
  // 字段不算作删除已有对象，避免要求用户确认从未存在过的数据影响。
  const beforeModels = new Map(base.data.models.map(model => [model.id, model]))
  const afterModels = new Map(after.data.models.map(model => [model.id, model]))
  const mappedPk = (keys, renames) => {
    if (!keys) return { pk: '', name: 'id' }
    if (keys.pk === '') return { pk: '', name: keys.name }
    return { pk: renames.get(keys.pk) ?? keys.pk, name: '' }
  }
  const riskIndexes = (label, oldKeys, newKeys) => {
    const oldIndexes = oldKeys?.indexes ?? [], newIndexes = newKeys?.indexes ?? []
    for (const columns of oldIndexes) {
      if (!newIndexes.some(next => same(next, columns))) {
        add('remove_index:' + JSON.stringify([label, columns]), 'remove_index', '删除索引 ' + label + ' ' + indexText(columns), '依赖该索引的查询可能变慢，唯一约束删除后还可能引入重复数据。')
      }
    }
  }
  for (const oldModel of base.data.models) {
    const next = afterModels.get(oldModel.id)
    if (!next) continue
    const renames = state.renames.get(oldModel.id) || new Map()
    const oldFields = new Map(oldModel.fields.map(field => [renames.get(field.name) ?? field.name, field]))
    const newFields = new Map(next.fields.map(field => [field.name, field]))
    for (const [identity, oldField] of oldFields) {
      const newField = newFields.get(identity)
      if (!newField) {
        add('remove_field:' + oldModel.id + ':' + oldField.name, 'remove_field', '删除字段「' + oldModel.id + '.' + oldField.name + '」', '已有数据中的该列和取值可能丢失，依赖它的查询需要同步调整。')
        continue
      }
      const narrowedLength = Number.isInteger(newField.length) && oldField.type === 'string' && (!Number.isInteger(oldField.length) || newField.length < oldField.length)
      const collectionNarrowed = oldField.many === true && newField.many === false
      const requiredAdded = !oldField.required && !!newField.required
      if (oldField.type !== newField.type || narrowedLength || collectionNarrowed || requiredAdded) {
        add('field_narrowing:' + oldModel.id + ':' + newField.name, 'field_narrowing', '字段「' + oldModel.id + '.' + newField.name + '」类型或约束收紧', '字段类型、长度、集合或非空约束发生变化，已有数据可能需要先清洗、截断或回填。')
      }
    }
    for (const field of next.fields) {
      if (!oldFields.has(field.name) && field.required) {
        add('add_required_field:' + oldModel.id + ':' + field.name, 'required_field_added', '新增非空字段「' + oldModel.id + '.' + field.name + '」', '已有记录无法提供该值，写入前需要准备默认值或回填方案。')
      }
    }
    const oldPk = mappedPk(oldModel.keys, renames), newPk = mappedPk(next.keys, new Map())
    if (oldPk.pk !== newPk.pk || oldPk.name !== newPk.name) {
      add('primary_key:' + oldModel.id, 'primary_key_change', '更改模型「' + oldModel.id + '」的主键', '主键取值、关联关系和已有数据完整性可能需要迁移与回填。')
    }
    riskIndexes(oldModel.id, { indexes: (oldModel.keys?.indexes ?? []).map(columns => columns.map(column => renames.get(column) ?? column)) }, next.keys)
  }
  riskIndexes('@relation', base.data.relationKeys, after.data.relationKeys)
  const mappingIdentity = ({ from, to, type }) => JSON.stringify([from, to, type])
  const remainingTypes = new Set(diff.tables.after.mappings.map(mappingIdentity))
  for (const mapping of diff.tables.before.mappings) {
    const identity = mappingIdentity(mapping)
    if (!remainingTypes.has(identity)) {
      add('relation_type:' + identity, 'relation_type_removed', '移除关联类型「' + mapping.type + '」',
        '已有 t_relation 记录可能无法被新版本的查询匹配。应用前请确认关系数据的迁移方式。')
    }
  }
  // 物理名称变化由投影快照发现：包括显示名驱动的后缀冲突。
  const beforeTables = diff.tables.before.tables, afterTables = diff.tables.after.tables
  const bt = new Map(beforeTables.map(table => [table.id, table])), at = new Map(afterTables.map(table => [table.id, table]))
  for (const [id, oldTable] of bt) {
    const next = at.get(id)
    if (!next) continue
    if (oldTable.name !== next.name) {
      add('table_name:' + id, 'physical_table_rename', '物理表改名「' + oldTable.name + '」 → 「' + next.name + '」', '已有表、视图、权限授权或外部查询引用的物理表名可能失效。')
    }
    for (const oldColumn of oldTable.columns) {
      if (!oldColumn.field) continue
      const renames = state.renames.get(id) || new Map()
      const newFieldName = renames.get(oldColumn.field) ?? oldColumn.field
      const newColumn = next.columns.find(column => column.field === newFieldName)
      if (newColumn && newColumn.name !== oldColumn.name) {
        add('column_name:' + id + ':' + oldColumn.field, 'physical_column_rename', '物理列改名「' + oldTable.name + '.' + oldColumn.name + '」 → 「' + newColumn.name + '」', '已有数据、查询与外部导入任务依赖的列名将改变。')
      }
    }
    if (oldTable.pk !== next.pk) {
      add('table_primary_key:' + id, 'primary_key_change', '物理主键改变「' + oldTable.name + '」', '主键列名或来源变化，需要检查已有主键约束和数据完整性。')
    }
  }
  return risks
}

export function buildProposal(base, input, authorization) {
  if (!base || typeof base !== 'object' || !Array.isArray(base.domains) || !base.data ||
    !Array.isArray(base.data.models) || !Array.isArray(base.data.edges)) {
    throw new OperationError('基础版本数据无效。', { code: 'invalid_base' })
  }
  const ops = parseOperations(input)
  const baseName = base.name || 'V1'
  const baseSnapshot = { domains: clone(base.domains), data: clone(base.data) }
  // 已存版本应当已经通过校验；这里不信任历史外的任何输入。
  try { validatePackage({ format: packageFormat, name: baseName, ...clone(baseSnapshot) }, false) }
  catch (error) { throw new OperationError('基础版本未通过校验：' + error.message, { code: 'invalid_base' }) }
  const state = {
    removedModels: new Set(), declaredIds: new Set(baseSnapshot.data.models.map(model => model.id)),
    declaredNames: new Set(baseSnapshot.data.models.map(model => model.name)), renames: new Map(),
    details: { removedModels: [], changedFields: [], primaryChanges: [] }
  }
  for (const op of ops) if (op.type === 'create_model') state.declaredIds.add(op.id)
  const existingIds = new Set(baseSnapshot.data.models.map(model => model.id))
  const scope = authorization && {
    allowsModel: id => !existingIds.has(id) || authorization.allowedModelIds.has(id),
    allowedDomains: new Set(authorization.domainNames)
  }
  const working = { domains: clone(baseSnapshot.domains), ...clone(baseSnapshot.data) }
  for (let i = 0; i < ops.length; i++) {
    try {
      const op = ops[i]
      if (scope) checkOperationScope(working, op, i, scope)
      applyOne(working, op, i, state)
      if (scope && op.type === 'create_domain') scope.allowedDomains.add(op.name)
      if (scope && op.type === 'rename_domain') scope.allowedDomains.add(op.newName)
    }
    catch (error) {
      if (error instanceof OperationError) throw error
      throw new OperationError(error.message || '操作执行失败。', { opIndex: i })
    }
  }
  const { domains, ...nextData } = working
  const data = preserveRelationTypes(baseSnapshot.data, nextData)
  const snapshot = { domains, data }
  for (const model of data.models) {
    if (primitives.includes(model.name) || data.models.some(other => other.id !== model.id && other.id === model.name)) {
      throw new OperationError('模型显示名「' + model.name + '」与基础类型或另一个模型标识冲突。', { opIndex: ops.length - 1, path: 'name', code: 'validation_failed' })
    }
  }
  try { validatePackage({ format: packageFormat, name: baseName, ...clone(snapshot) }, false) }
  catch (error) {
    // 跨新增模型的引用和泛化环等全局规则在整批结束时判定，指向最后一个相关操作。
    let opIndex = ops.length - 1
    for (let i = ops.length - 1; i >= 0; i--) {
      if (['add_relation', 'create_model', 'add_field', 'update_field', 'remove_model', 'add_index', 'set_indexes', 'set_primary_key'].includes(ops[i].type)) { opIndex = i; break }
    }
    throw new OperationError('操作后的模型未通过校验：' + error.message, { opIndex, path: '', code: 'validation_failed' })
  }
  const candidate = {
    format: packageFormat, name: baseName, domains: clone(domains), data: clone(data),
    database: tableSnapshot(data)
  }
  try { validatePackage(clone(candidate), true) }
  catch (error) { throw new OperationError('数据库表投影校验失败：' + error.message, { opIndex: ops.length - 1, code: 'validation_failed' }) }
  const diff = computeDiff(baseSnapshot, snapshot, state)
  if (scope && diff.changes.some(change =>
    (change.tableId && change.tableId !== hub && !scope.allowsModel(change.tableId)) ||
    (change.mapping && (!scope.allowsModel(change.mapping.from) || !scope.allowsModel(change.mapping.to)))
  )) {
    throw new OperationError('操作会改变本轮授权范围外的物理表或关系映射，请扩大范围后重新生成。', { code: 'operation_out_of_scope' })
  }
  const risks = computeRisks(baseSnapshot, snapshot, ops, state, diff)
  const digest = sha256({
    ruleVersion: RULE_VERSION, base: { name: baseName, ...baseSnapshot }, operations: ops,
    candidate: { name: candidate.name, domains: candidate.domains, data: candidate.data, database: candidate.database },
    diff, risks
  })
  return { candidate, diff, risks, digest }
}

export function replayProposal(base, operations) {
  return buildProposal(base, operations)
}

export function emptyChangeDiff() {
  return { changes: [], summary: { add: 0, remove: 0, change: 0 } }
}

export { canonical, sha256, same }
