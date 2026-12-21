// 服务配置、凭据引用、受控出口与 OpenAI 兼容协议适配。
// 这里只保存非敏感元数据；临时密钥只存在本进程的 Map 中。
import { createHash } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns'
import { BlockList, isIP } from 'node:net'
import { Agent, fetch as undiciFetch } from 'undici'
import { z } from 'zod'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { generateText, streamText, Output, stepCountIs } from 'ai'
import { AiError } from './errors.mjs'
import { newId, utc, json } from './db.mjs'

const ENV_REF = /^MODELSTUDIO_AI_[A-Z0-9_]+$/
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/
const RESERVED_HEADERS = new Set(['host', 'authorization', 'cookie', 'connection', 'content-length', 'transfer-encoding', 'proxy-authorization', 'upgrade', 'expect', 'te', 'trailer', 'keep-alive'])
const SENSITIVE_HEADER = /authorization|cookie|token|key|secret|password|signature|credential/i
const DEFAULT_OPTIONS = { contextBudget: 32000, stream: true, timeoutMs: 60000, maxSteps: 8, headers: [], allowInsecure: false }
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key)
const sha256 = text => createHash('sha256').update(text).digest('hex')

const metadataBlocked = new BlockList()
for (const [network, prefix] of [['169.254.0.0', 16], ['fe80::', 10]]) metadataBlocked.addSubnet(network, prefix, network.includes(':') ? 'ipv6' : 'ipv4')
metadataBlocked.addAddress('100.100.100.200', 'ipv4')
metadataBlocked.addAddress('fd00:ec2::254', 'ipv6')
const privateNets = new BlockList()
for (const [network, prefix] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8], ['100.64.0.0', 10], ['0.0.0.0', 8], ['169.254.0.0', 16]]) privateNets.addSubnet(network, prefix, 'ipv4')
for (const [network, prefix] of [['::1', 128], ['::', 128], ['fc00::', 7], ['fe80::', 10]]) privateNets.addSubnet(network, prefix, 'ipv6')
const metadataHosts = /^(metadata|instance-data|instance_metadata)(\.|$)|(^|\.)metadata\.google\.internal$|(^|\.)metadata\.azure\.com$/i

function checkAddress(address) {
  const family = isIP(address)
  if (!family) throw new AiError(400, 'invalid_address', '模型服务地址无法解析为网络地址。')
  const type = family === 6 ? 'ipv6' : 'ipv4'
  // IPv4-mapped IPv6 地址也经过同样的元数据与内网判定。
  let mapped = null
  if (family === 6 && /^::ffff:/i.test(address)) {
    const tail = address.slice(-4).split('.').map(Number)
    if (tail.length === 4 && tail.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
      mapped = tail.join('.')
    } else {
      const hex = address.toLowerCase().slice(-9).match(/^[0-9a-f]{4}:[0-9a-f]{4}$/)
      if (hex) {
        const hi = parseInt(hex[0].slice(0, 4), 16), lo = parseInt(hex[0].slice(5), 16)
        mapped = [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.')
      }
    }
    if (mapped) return checkAddress(mapped)
  }
  if (metadataBlocked.check(address, type)) return { blocked: true, private: true }
  return { blocked: false, private: privateNets.check(address, type) }
}

function validateHostname(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '')
  if (metadataHosts.test(host)) throw new AiError(400, 'metadata_target', '禁止把模型服务指向云元数据或实例元数据地址。')
  return host
}

async function resolveAndCheck(hostname, protocol, allowInsecure) {
  const host = validateHostname(hostname)
  if (isIP(host)) {
    const fact = checkAddress(host)
    if (fact.blocked) throw new AiError(400, 'metadata_target', '禁止把模型服务指向云元数据或链路本地地址。')
    if (protocol === 'http:' && (!allowInsecure || !fact.private)) {
      throw new AiError(400, 'insecure_http', '明文 HTTP 仅允许已明确授权的内网或本机地址；公网地址请使用 HTTPS。')
    }
    return { host, addresses: [{ address: host, family: isIP(host) }] }
  }
  let records
  try { records = await new Promise((resolve, reject) => dnsLookup(host, { all: true, verbatim: true }, (error, list) => error ? reject(error) : resolve(list))) }
  catch { throw new AiError(502, 'network_error', '无法解析模型服务地址，请检查 Base URL 或本机网络。', { retryable: true }) }
  if (!records?.length) throw new AiError(502, 'network_error', '模型服务地址没有可用的网络记录。', { retryable: true })
  let anyPrivate = false
  for (const record of records) {
    const fact = checkAddress(record.address)
    if (fact.blocked) throw new AiError(400, 'metadata_target', '模型服务地址解析到了被禁止的元数据或链路本地地址。')
    anyPrivate ||= fact.private
  }
  if (protocol === 'http:' && (!allowInsecure || !anyPrivate)) {
    throw new AiError(400, 'insecure_http', '明文 HTTP 仅允许已明确授权的内网或本机地址；公网地址请使用 HTTPS。')
  }
  return { host, addresses: records }
}

export function normalizeBaseUrl(raw, allowInsecure = false) {
  if (typeof raw !== 'string' || !raw.trim()) throw new AiError(400, 'invalid_base_url', '请输入模型服务的 Base URL。')
  let url
  try { url = new URL(raw.trim()) } catch { throw new AiError(400, 'invalid_base_url', 'Base URL 不是有效的 HTTP(S) 地址。') }
  if (!['http:', 'https:'].includes(url.protocol)) throw new AiError(400, 'invalid_base_url', 'Base URL 仅支持 HTTP 或 HTTPS。')
  if (url.username || url.password) throw new AiError(400, 'invalid_base_url', 'Base URL 不能包含用户名或密码，请使用独立的凭据设置。')
  if (url.hash) throw new AiError(400, 'invalid_base_url', 'Base URL 不能包含片段（#）。')
  if (url.search) throw new AiError(400, 'invalid_base_url', 'Base URL 不能包含查询参数。')
  const path = url.pathname.replace(/\/+$/, '')
  if (/\/(chat\/completions|completions|responses|models)$/i.test(path)) {
    throw new AiError(400, 'base_url_endpoint', '请填写 Base URL，不要粘贴完整的 /chat/completions 或 /models 端点；本服务会按协议拼接路径。')
  }
  const host = validateHostname(url.hostname)
  if (isIP(host) && checkAddress(host).blocked) throw new AiError(400, 'metadata_target', '禁止把模型服务指向云元数据或链路本地地址。')
  url.pathname = path || '/'
  return (url.origin + (url.pathname === '/' ? '' : url.pathname)).replace(/\/+$/, '')
}

function normalizeHeaders(headers, authMode) {
  const list = headers ?? []
  if (!Array.isArray(list) || list.length > 20) throw new AiError(400, 'invalid_headers', '自定义请求头格式无效，最多 20 项。')
  const seen = new Set()
  return list.map((header, i) => {
    if (!header || typeof header !== 'object') throw new AiError(400, 'invalid_headers', '第 ' + (i + 1) + ' 个自定义请求头格式无效。')
    const name = String(header.name ?? '').trim()
    if (!HEADER_NAME.test(name)) throw new AiError(400, 'invalid_headers', '自定义请求头名称无效：' + (name || '未填写') + '。')
    const lower = name.toLowerCase()
    if (RESERVED_HEADERS.has(lower)) throw new AiError(400, 'invalid_headers', '自定义请求头不能覆盖 ' + name + '。')
    if (seen.has(lower)) throw new AiError(400, 'invalid_headers', '自定义请求头重复：' + name + '。')
    seen.add(lower)
    const value = header.value
    const secretRef = header.secretRef
    const sensitive = SENSITIVE_HEADER.test(name)
    if (value !== undefined && value !== null && value !== '') {
      if (typeof value !== 'string' || value.length > 4096 || /[\r\n\0]/.test(value)) throw new AiError(400, 'invalid_headers', '自定义请求头的值无效。')
      if (sensitive) throw new AiError(400, 'sensitive_header', '敏感请求头 ' + name + ' 必须使用凭据引用，不能保存明文。')
      return { name, value }
    }
    if (secretRef !== undefined && secretRef !== null && secretRef !== '') {
      if (secretRef === '@service') {
        if (authMode === 'none') throw new AiError(400, 'invalid_headers', name + ' 引用 @service 时，服务必须配置鉴权凭据。')
        return { name, secretRef: '@service' }
      }
      if (typeof secretRef !== 'string' || !ENV_REF.test(secretRef)) throw new AiError(400, 'invalid_secret_ref', '凭据引用必须以 MODELSTUDIO_AI_ 开头，只包含大写字母、数字和下划线。')
      return { name, secretRef }
    }
    throw new AiError(400, 'invalid_headers', '自定义请求头 ' + name + ' 缺少值或凭据引用。')
  })
}

export function normalizeOptions(input = {}, previous = {}, authMode = 'none') {
  const merged = { ...DEFAULT_OPTIONS, ...previous, ...input }
  const options = { ...DEFAULT_OPTIONS }
  if (merged.temperature !== undefined && merged.temperature !== null) {
    if (typeof merged.temperature !== 'number' || !Number.isFinite(merged.temperature) || merged.temperature < 0 || merged.temperature > 2) throw new AiError(400, 'invalid_options', '温度必须在 0 到 2 之间。')
    options.temperature = merged.temperature
  }
  if (merged.maxOutputTokens !== undefined && merged.maxOutputTokens !== null) {
    if (!Number.isInteger(merged.maxOutputTokens) || merged.maxOutputTokens < 1 || merged.maxOutputTokens > 131072) throw new AiError(400, 'invalid_options', '最大输出必须在 1 到 131072 之间。')
    options.maxOutputTokens = merged.maxOutputTokens
  }
  if (!Number.isInteger(merged.contextBudget) || merged.contextBudget < 1024 || merged.contextBudget > 2000000) throw new AiError(400, 'invalid_options', '上下文预算必须在 1024 到 2000000 之间。')
  options.contextBudget = merged.contextBudget
  if (!Number.isInteger(merged.timeoutMs) || merged.timeoutMs < 1000 || merged.timeoutMs > 600000) throw new AiError(400, 'invalid_options', '超时必须在 1000 到 600000 毫秒之间。')
  options.timeoutMs = merged.timeoutMs
  if (!Number.isInteger(merged.maxSteps) || merged.maxSteps < 1 || merged.maxSteps > 32) throw new AiError(400, 'invalid_options', '最大步数必须在 1 到 32 之间。')
  options.maxSteps = merged.maxSteps
  options.stream = merged.stream === true
  options.allowInsecure = merged.allowInsecure === true
  options.headers = normalizeHeaders(merged.headers, authMode)
  return options
}

function validateModelId(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 200 || /[\r\n\0]/.test(value)) throw new AiError(400, 'invalid_model', '模型 ID 不能为空，长度不超过 200，且不能包含换行或 NUL。')
  return value.trim()
}

export function createProviderService(db, { env = process.env, dataDir = '' } = {}) {
  const memory = new Map()

  function serviceSecret(row) {
    if (row.auth_mode === 'env') return env[row.secret_ref] || null
    if (row.auth_mode === 'ephemeral') return memory.get(row.id) || null
    return null
  }
  function resolvedHeaders(row) {
    const options = json(row.options_json, {})
    const headers = {}
    for (const header of options.headers || []) {
      if (header.value !== undefined) { headers[header.name] = header.value; continue }
      const value = header.secretRef === '@service' ? serviceSecret(row) : env[header.secretRef] || null
      if (value) headers[header.name] = value
    }
    return headers
  }

  function fingerprint(row) {
    const secret = serviceSecret(row)
    const headers = resolvedHeaders(row)
    return sha256(JSON.stringify({
      baseUrl: row.base_url, authMode: row.auth_mode, secretRef: row.secret_ref || '',
      secret: secret ? sha256(secret) : '',
      headersDigest: Object.keys(headers).sort().map(name => [name, sha256(headers[name])]),
      options: { ...json(row.options_json, {}), headers: undefined },
      structuredProbe: 'json_schema'
    }))
  }

  function serialize(row) {
    const options = json(row.options_json, {})
    const auth = row.auth_mode
    const secretConfigured = auth === 'none' ? true : auth === 'env' ? !!(env[row.secret_ref] || '').length : memory.has(row.id)
    return {
      id: row.id, name: row.name, baseUrl: row.base_url, authMode: auth, secretRef: auth === 'env' ? row.secret_ref : null,
      secretConfigured, defaultModel: row.default_model || '', isDefault: !!row.is_default,
      options: {
        ...options,
        headers: (options.headers || []).map(header => header.value !== undefined ? { name: header.name, value: header.value } : { name: header.name, secretRef: header.secretRef })
      },
      createdAt: row.created_at, updatedAt: row.updated_at
    }
  }

  function row(id) {
    return db.get('SELECT * FROM ai_providers WHERE id=?', id)
  }
  function requireRow(id) {
    const found = row(id)
    if (!found) throw new AiError(404, 'not_found', '模型服务不存在。')
    return found
  }
  function list() {
    return db.all('SELECT * FROM ai_providers ORDER BY is_default DESC,name COLLATE NOCASE,id').map(serialize)
  }
  function get(id) { return serialize(requireRow(id)) }

  function validateInput(input, existing = null) {
    if (!input || typeof input !== 'object') throw new AiError(400, 'invalid_request', '请求体格式无效。')
    const unknown = Object.keys(input).filter(key => !['name', 'baseUrl', 'authMode', 'secretRef', 'apiKey', 'defaultModel', 'isDefault', 'options'].includes(key))
    if (unknown.length) throw new AiError(400, 'unknown_field', '服务配置包含不允许的字段。', { details: { fields: unknown.slice(0, 10) } })
    const name = input.name !== undefined ? input.name : existing?.name
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 60) throw new AiError(400, 'invalid_name', '服务显示名不能为空且不能超过 60 个字符。')
    const authMode = input.authMode ?? existing?.auth_mode ?? 'none'
    if (!['none', 'env', 'ephemeral'].includes(authMode)) throw new AiError(400, 'invalid_auth_mode', '鉴权方式无效。')
    let secretRef = input.secretRef !== undefined ? input.secretRef : existing?.secret_ref ?? null
    if (authMode === 'env') {
      if (typeof secretRef !== 'string' || !ENV_REF.test(secretRef)) throw new AiError(400, 'invalid_secret_ref', '环境变量凭据引用必须以 MODELSTUDIO_AI_ 开头，只包含大写字母、数字和下划线。')
    } else secretRef = null
    const rawOptions = input.options ?? {}
    if (typeof rawOptions !== 'object' || Array.isArray(rawOptions)) throw new AiError(400, 'invalid_options', '服务参数格式无效。')
    const unknownOptions = Object.keys(rawOptions).filter(key => !['temperature', 'maxOutputTokens', 'contextBudget', 'stream', 'timeoutMs', 'maxSteps', 'headers', 'allowInsecure'].includes(key))
    if (unknownOptions.length) throw new AiError(400, 'invalid_options', '服务参数包含未知配置项。', { details: { fields: unknownOptions.slice(0, 10) } })
    const allowInsecure = input.options?.allowInsecure ?? (existing ? json(existing.options_json, {}).allowInsecure ?? false : false)
    const baseUrl = normalizeBaseUrl(input.baseUrl !== undefined ? input.baseUrl : existing?.base_url, !!allowInsecure)
    const previousOptions = existing ? json(existing.options_json, {}) : {}
    const options = normalizeOptions({ ...previousOptions, ...rawOptions }, {}, authMode)
    const defaultModel = input.defaultModel !== undefined ? (input.defaultModel === '' || input.defaultModel === null ? '' : validateModelId(input.defaultModel)) : (existing?.default_model || '')
    return { name: name.trim(), authMode, secretRef, baseUrl, options, defaultModel }
  }

  async function assertReachableConfig(baseUrl, allowInsecure) {
    const url = new URL(baseUrl)
    await resolveAndCheck(url.hostname, url.protocol, allowInsecure)
  }

  function create(input) {
    const fields = validateInput(input)
    if (fields.authMode === 'ephemeral' && (typeof input.apiKey !== 'string' || !input.apiKey)) throw new AiError(400, 'credential_missing', '临时 API Key 不能为空。')
    if (input.apiKey !== undefined && fields.authMode !== 'ephemeral') throw new AiError(400, 'invalid_request', '只有“临时内存”鉴权方式可以随请求提交 API Key。')
    const time = utc(db.now()), id = newId('prv')
    const isDefault = input.isDefault === true
    db.transaction(() => {
      const count = db.get('SELECT COUNT(*) AS count FROM ai_providers').count
      if (isDefault || count === 0) db.run('UPDATE ai_providers SET is_default=0')
      db.run('INSERT INTO ai_providers(id,name,base_url,auth_mode,secret_ref,options_json,default_model,is_default,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        id, fields.name, fields.baseUrl, fields.authMode, fields.secretRef, JSON.stringify(fields.options), fields.defaultModel, isDefault || count === 0 ? 1 : 0, time, time)
    })
    if (fields.authMode === 'ephemeral') memory.set(id, input.apiKey)
    return serialize(requireRow(id))
  }

  function update(id, input) {
    const existing = requireRow(id)
    const fields = validateInput(input, existing)
    if (input.apiKey !== undefined) {
      if (fields.authMode !== 'ephemeral') throw new AiError(400, 'invalid_request', '只有“临时内存”鉴权方式可以提交 API Key。')
      if (typeof input.apiKey !== 'string' || !input.apiKey) throw new AiError(400, 'credential_missing', '临时 API Key 不能为空。')
    }
    if (fields.authMode === 'ephemeral' && !memory.has(id) && typeof input.apiKey !== 'string') throw new AiError(400, 'credential_missing', '切换为临时内存鉴权时需要输入 API Key。')
    const time = utc(db.now())
    db.transaction(() => {
      if (input.isDefault === true) db.run('UPDATE ai_providers SET is_default=0 WHERE id<>?', id)
      db.run('UPDATE ai_providers SET name=?,base_url=?,auth_mode=?,secret_ref=?,options_json=?,default_model=?,is_default=?,updated_at=? WHERE id=?',
        fields.name, fields.baseUrl, fields.authMode, fields.secretRef, JSON.stringify(fields.options), fields.defaultModel,
        input.isDefault === true ? 1 : input.isDefault === false ? 0 : existing.is_default, time, id)
    })
    if (fields.authMode === 'ephemeral' && typeof input.apiKey === 'string') memory.set(id, input.apiKey)
    if (fields.authMode !== 'ephemeral') memory.delete(id)
    return serialize(requireRow(id))
  }

  function remove(id) {
    requireRow(id)
    const threads = db.get('SELECT COUNT(*) AS count FROM ai_threads WHERE provider_id=?', id).count
    db.transaction(() => {
      // ON DELETE SET NULL 保留 provider_name 与模型快照；会话仍可阅读。
      db.run('DELETE FROM ai_providers WHERE id=?', id)
    })
    memory.delete(id)
    return { ok: true, affectedThreads: threads }
  }

  function credentialsForRow(target) {
    const secret = serviceSecret(target)
    if (target.auth_mode !== 'none' && !secret) throw new AiError(400, 'credential_missing', target.auth_mode === 'env' ? '服务引用的环境变量尚未配置，请设置 ' + target.secret_ref + ' 后重试。' : '临时 API Key 在重启后已清空，请重新输入。', { details: { authMode: target.auth_mode, secretRef: target.auth_mode === 'env' ? target.secret_ref : null } })
    const options = json(target.options_json, {})
    const headers = {}
    for (const header of options.headers || []) {
      if (header.value !== undefined) { headers[header.name] = header.value; continue }
      let value
      if (header.secretRef === '@service') value = secret
      else value = env[header.secretRef] || null
      if (!value) throw new AiError(400, 'secret_missing', '自定义请求头 ' + header.name + ' 引用的凭据尚未配置。')
      headers[header.name] = value
    }
    return { secret, headers, options }
  }

  async function guardedFetchFor(baseUrl, allowInsecure) {
    const url = new URL(baseUrl)
    const checked = await resolveAndCheck(url.hostname, url.protocol, allowInsecure)
    const host = checked.host
    const agent = new Agent({
      connect: {
        lookup(hostname, options, callback) {
          dnsLookup(hostname, { all: true, verbatim: true }, (error, records) => {
            if (error) return callback(error)
            try {
              const protocol = url.protocol
              for (const record of records) {
                const fact = checkAddress(record.address)
                if (fact.blocked) throw new AiError(400, 'metadata_target', '模型服务地址解析到了被禁止的地址。')
                if (protocol === 'http:' && (!allowInsecure || !fact.private)) throw new AiError(400, 'insecure_http', '明文 HTTP 仅允许明确授权的内网或本机地址。')
              }
              const wanted = options?.family === 4 || options?.family === 6 ? records.filter(record => record.family === options.family) : records
              const record = (wanted.length ? wanted : records)[0]
              if (options?.all) callback(null, records)
              else callback(null, record.address, record.family)
            } catch (failure) { callback(failure) }
          })
        }
      }
    })
    const expectedOrigin = url.origin
    const guarded = async (input, init = {}) => {
      const target = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url)
      if (target.origin !== expectedOrigin) throw new AiError(400, 'cross_origin', '模型服务请求不能离开已配置的源地址。')
      const response = await undiciFetch(input, { ...init, dispatcher: agent, redirect: 'manual' })
      if (response.status >= 300 && response.status < 400) {
        try { await response.body?.cancel() } catch {}
        throw new AiError(502, 'upstream_redirect', '模型服务返回了重定向；为避免凭据被转发，本服务不跟随重定向。', { retryable: false })
      }
      return response
    }
    return { fetch: guarded, close: async () => { try { await agent.close() } catch {} } }
  }

  async function clientFor(target, modelId, { structured = false } = {}) {
    const credentials = credentialsForRow(target)
    const guarded = await guardedFetchFor(target.base_url, !!credentials.options.allowInsecure)
    const provider = createOpenAICompatible({
      name: 'modelstudio', baseURL: target.base_url,
      ...(credentials.secret ? { apiKey: credentials.secret } : {}),
      headers: credentials.headers, fetch: guarded.fetch,
      supportsStructuredOutputs: structured
    })
    return { model: provider.chatModel(validateModelId(modelId)), guarded, options: credentials.options, config: target }
  }

  function upstreamError(error, fallback = '模型服务请求失败。') {
    if (error instanceof AiError) return error
    const status = Number(error?.statusCode || error?.status)
    const name = String(error?.name || '')
    if (name === 'AbortError' || name === 'TimeoutError' || /timeout/i.test(name)) return new AiError(504, 'timeout', '模型服务响应超时，请检查网络或调大超时设置。', { retryable: true })
    if (status === 401 || status === 403) return new AiError(502, 'auth_error', '模型服务鉴权失败，请检查 API Key、环境变量引用或鉴权方式。', { retryable: false })
    if (status === 429) return new AiError(429, 'rate_limited', '模型服务限流，请稍后重试。', { retryable: true })
    if (status === 404) return new AiError(502, 'upstream_not_found', '模型服务未找到对应端点或模型，请核对 Base URL 与模型 ID。', { retryable: false })
    if (status >= 500) return new AiError(502, 'upstream_unavailable', '模型服务暂时不可用，请稍后重试。', { retryable: true })
    if (status >= 400) return new AiError(502, 'protocol_error', '模型服务拒绝了请求，可能是协议、工具或参数不兼容。', { retryable: false })
    if (/fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|network/i.test(String(error?.message || error?.code || ''))) return new AiError(502, 'network_error', '无法连接模型服务，请检查 Base URL、网络和代理。', { retryable: true })
    return new AiError(502, 'protocol_error', fallback, { retryable: false })
  }

  async function fetchModels(id) {
    const target = requireRow(id)
    const credentials = credentialsForRow(target)
    const guarded = await guardedFetchFor(target.base_url, !!credentials.options.allowInsecure)
    try {
      const response = await guarded.fetch(target.base_url + '/models', {
        method: 'GET', headers: { Accept: 'application/json', ...(credentials.secret ? { Authorization: 'Bearer ' + credentials.secret } : {}), ...credentials.headers }
      })
      if (!response.ok) throw upstreamError({ status: response.status })
      let body
      try { body = await response.json() } catch { throw new AiError(502, 'protocol_error', '模型列表响应不是有效 JSON。') }
      if (!Array.isArray(body?.data)) throw new AiError(502, 'protocol_error', '模型列表响应缺少 data 数组。')
      return { models: body.data.filter(item => item && typeof item.id === 'string').map(item => ({ id: item.id })).slice(0, 1000) }
    } catch (error) { throw upstreamError(error) }
    finally { await guarded.close() }
  }

  const testSchema = z.object({ status: z.literal('ok'), count: z.number().int() }).strict()
  const tempSchema = z.object({ ping: z.string() }).strict()
  function testTool() {
    return {
      capability_echo: {
        description: '无副作用的连接测试工具；收到 token 后原样返回。',
        inputSchema: z.object({ token: z.string().min(1).max(32) }).strict(),
        execute: async input => ({ echoed: input.token })
      }
    }
  }
  async function runCheck(fn) {
    const started = Date.now()
    try {
      const detail = await fn()
      return { status: 'pass', latencyMs: Date.now() - started, detail: detail || null }
    } catch (error) {
      if (process.env.MODELSTUDIO_AI_DEBUG === '1') console.error('AI capability check debug', { name: error?.name, message: error?.message, statusCode: error?.statusCode, cause: error?.cause?.message, lastError: error?.lastError?.message, lastStatus: error?.lastError?.statusCode })
      const mapped = upstreamError(error)
      const status = Number(error?.statusCode || error?.status)
      const unsupported = /response_format|json_schema|structured|tool|function.?call|not supported|unsupported|不支持/i.test(String(error?.message || '')) && (status === 400 || status === 422 || status === 404 || status === 501)
      return {
        status: unsupported ? 'unsupported' : 'failed', latencyMs: Date.now() - started,
        code: mapped.code, message: mapped.message, retryable: mapped.retryable
      }
    }
  }
  async function callWithClient(target, modelId, fn, structured = false) {
    const client = await clientFor(target, modelId, { structured })
    try { return await fn(client) } finally { await client.guarded.close() }
  }
  function callSettings(client, extra = {}) {
    const options = client.options
    return {
      model: client.model, maxRetries: 0, timeout: options.timeoutMs,
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options.maxOutputTokens !== undefined ? { maxOutputTokens: options.maxOutputTokens } : {}),
      ...extra
    }
  }
  const probeOutputBudget = client => Math.min(client.options.maxOutputTokens ?? 1024, 1024)

  async function test(id, input = {}) {
    const target = requireRow(id)
    const modelId = validateModelId(input.model || target.default_model || '')
    const mode = input.mode === 'full' ? 'full' : 'quick'
    if (input.force !== true) {
      const cached = db.get('SELECT * FROM ai_capabilities WHERE provider_id=? AND model=? AND config_fingerprint=?', id, modelId, fingerprint(target))
      if (cached) {
        const stored = json(cached.checks_json, {})
        if (mode === 'quick' || stored.mode === 'full') return { ...stored, cached: true, testedAt: cached.tested_at }
      }
    }
    const checks = {}
    // 快速检测只验证基本对话，避免无提示地产生流式、工具和结构化调用的额外费用。
    checks.basic = await runCheck(async () => {
      const result = await callWithClient(target, modelId, client => generateText(callSettings(client, {
        prompt: '这是连接测试。只回答：连接正常', maxOutputTokens: probeOutputBudget(client)
      })))
      if (!String(result.text || '').trim()) {
        if (result.finishReason === 'length') throw new AiError(502, 'probe_output_limit', '连接检测耗尽了输出预算且没有返回正文，请提高最大输出后重试。')
        throw new AiError(502, 'probe_empty_response', '连接检测没有收到正文，请检查模型和服务设置。')
      }
      return { replyLength: result.text.length }
    })
    if (mode === 'full') {
      checks.stream = await runCheck(async () => {
        return callWithClient(target, modelId, async client => {
          let streamFailure = null
          const result = streamText(callSettings(client, {
            prompt: 'Reply with exactly this short text: 流式连接正常。',
            maxOutputTokens: probeOutputBudget(client), timeout: Math.min(client.options.timeoutMs, 60000),
            onError: ({ error }) => { streamFailure = error }
          }))
          let chunks = 0, text = ''
          for await (const delta of result.textStream) { if (delta) { chunks++; text += delta } }
          let finish = null
          try { finish = await result.finishReason } catch (failure) { streamFailure = streamFailure || failure }
          if (streamFailure) throw streamFailure
          if (finish === 'length' && !text.trim()) throw new AiError(502, 'probe_output_limit', '流式检测耗尽了输出预算且没有返回正文，请提高最大输出后重试。')
          if (!text.trim()) throw new AiError(502, 'probe_empty_stream', '流式检测没有收到正文，请检查模型和服务的流式设置。')
          return { chunks, finishReason: finish || null }
        })
      })
      checks.tool = await runCheck(async () => {
        return callWithClient(target, modelId, async client => {
          const result = await generateText(callSettings(client, {
            prompt: '请调用 capability_echo 工具，参数 token 为 ping。', tools: testTool(), stopWhen: stepCountIs(1)
          }))
          const calls = result.steps.flatMap(step => step.toolCalls || [])
          const call = calls.find(item => item.toolName === 'capability_echo')
          if (!call) throw Object.assign(new Error('model returned no tool call'), { statusCode: 422 })
          return { tool: call.toolName }
        })
      })
      checks.toolResult = await runCheck(async () => {
        return callWithClient(target, modelId, async client => {
          const result = await generateText(callSettings(client, {
            prompt: '先调用 capability_echo 工具，token 为 ping；收到工具结果后只回答 TOOL_OK。',
            tools: testTool(), stopWhen: stepCountIs(3)
          }))
          const results = result.steps.flatMap(step => step.toolResults || [])
          const finalText = result.steps.length >= 2 ? String(result.text || '') : ''
          if (!results.some(item => item.toolName === 'capability_echo') || !finalText.trim()) throw Object.assign(new Error('tool result was not followed by a next step'), { statusCode: 422 })
          return { steps: result.steps.length }
        })
      })
      checks.structured = await runCheck(async () => {
        return callWithClient(target, modelId, async client => {
          const result = await generateText(callSettings(client, {
            output: Output.object({ schema: testSchema }),
            prompt: 'Return the JSON object with status ok and count 1. Do not add any other text.',
            maxOutputTokens: probeOutputBudget(client)
          }))
          const output = result.output
          if (!output || output.status !== 'ok' || !Number.isInteger(output.count)) throw Object.assign(new Error('structured output mismatch'), { statusCode: 422 })
          return { keys: Object.keys(output).sort() }
        }, true)
      })
    }
    const testedAt = utc(db.now())
    const result = { model: modelId, mode, checks, testedAt, configFingerprint: fingerprint(target), cached: false }
    let stored = { ...result }
    let cachedRow = db.get('SELECT checks_json FROM ai_capabilities WHERE provider_id=? AND model=? AND config_fingerprint=?', id, modelId, result.configFingerprint)
    if (mode === 'quick' && cachedRow) {
      const old = json(cachedRow.checks_json, {})
      if (old.mode === 'full') {
        // 完整检测的缓存不会被一次快速检测降级；快速检测的单项结果仍返回给本次调用方。
        stored = old
      }
    }
    db.run('INSERT INTO ai_capabilities(provider_id,model,config_fingerprint,checks_json,tested_at) VALUES(?,?,?,?,?) ON CONFLICT(provider_id,model,config_fingerprint) DO UPDATE SET checks_json=excluded.checks_json,tested_at=excluded.tested_at',
      id, modelId, result.configFingerprint, JSON.stringify(stored), testedAt)
    return result
  }

  function capabilities(id, modelId) {
    const target = requireRow(id)
    return json(db.get('SELECT checks_json FROM ai_capabilities WHERE provider_id=? AND model=? AND config_fingerprint=?', id, modelId, fingerprint(target))?.checks_json, null)
  }
  function cachedCapabilities(id, modelId) {
    const target = row(id)
    if (!target) return null
    try { return capabilities(id, modelId) } catch { return null }
  }

  return {
    list, get, create, update, remove, test, fetchModels, capabilities, cachedCapabilities,
    resolveCredentials: credentialsForRow, clientFor, guardedFetchFor, upstreamError, callSettings,
    assertReachableConfig, validateModelId, serialize, fingerprint, requireRow,
    testHelpers: { checkAddress, resolveAndCheck, normalizeHeaders }
  }
}
