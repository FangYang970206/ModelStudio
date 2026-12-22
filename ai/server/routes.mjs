// 本机 AI HTTP 路由：设置、技能、会话与事务操作。
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import Busboy from 'busboy'
import { createAiDb, migrateAi } from './db.mjs'
import { AiError, errorBody } from './errors.mjs'
import { createProviderService, MAX_CONTEXT_BUDGET } from './providers.mjs'
import { createSkillService, SKILL_LIMITS } from './skills.mjs'
import { createEngine } from './engine.mjs'

const JSON_LIMIT = 2 * 1024 * 1024
// 包含最大上下文估算的每 token 3 字节、JSON 转义开销和请求元数据。
const RUN_JSON_LIMIT = JSON_LIMIT + MAX_CONTEXT_BUDGET * 3 * 6
const MIB = 1024 * 1024

async function readJsonBody(req, limit = JSON_LIMIT) {
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
  if (type !== 'application/json') throw new AiError(415, 'unsupported_media_type', '请提交 application/json 请求。')
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) {
      req.resume()
      throw new AiError(413, 'payload_too_large', '请求体超过大小限制。')
    }
    chunks.push(chunk)
  }
  if (!size) return {}
  let value
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new AiError(400, 'invalid_json', 'JSON 格式无效。') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AiError(400, 'invalid_json', '请求体必须是 JSON 对象。')
  return value
}

function readMultipart(req) {
  const type = String(req.headers['content-type'] || '')
  if (!/^multipart\/form-data/i.test(type)) throw new AiError(415, 'unsupported_media_type', '上传预检需要 multipart/form-data。')
  return new Promise((resolve, reject) => {
    let settled = false, total = 0, fields = {}, files = [], limitExceeded = false, busboy
    const fail = error => {
      if (settled) return
      settled = true
      try { req.unpipe(busboy); busboy?.destroy() } catch {}
      reject(error instanceof AiError ? error : new AiError(400, 'invalid_multipart', '上传表单无法解析。'))
    }
    try { busboy = Busboy({ headers: req.headers, limits: { fileSize: SKILL_LIMITS.uploadBytes, files: SKILL_LIMITS.files, fields: 8, fieldSize: 64 * 1024 } }) }
    catch { fail(new AiError(400, 'invalid_multipart', '上传表单的 multipart 头无效。')); return }
    busboy.on('field', (name, value, info) => { if (info.valueTruncated) limitExceeded = true; if (name === 'payload') fields[name] = value })
    busboy.on('file', (name, stream, info) => {
      const chunks = []
      stream.on('limit', () => { limitExceeded = true })
      stream.on('data', chunk => { total += chunk.length; if (total > SKILL_LIMITS.uploadBytes) limitExceeded = true; chunks.push(chunk) })
      stream.on('error', () => { limitExceeded = true })
      stream.on('end', () => { files.push({ field: name, filename: String(info.filename || ''), data: Buffer.concat(chunks) }) })
    })
    busboy.on('filesLimit', () => { limitExceeded = true })
    busboy.on('fieldsLimit', () => { limitExceeded = true })
    busboy.on('error', () => fail(new AiError(400, 'invalid_multipart', '上传表单无法解析。')))
    busboy.on('close', () => {
      if (settled) return
      settled = true
      if (limitExceeded || total > SKILL_LIMITS.uploadBytes) return reject(new AiError(413, 'upload_too_large', '单次上传或解包后的内容超过大小/文件数限制。'))
      try {
        const payload = JSON.parse(fields.payload || '{}')
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('payload')
        resolve({ payload, files })
      } catch { reject(new AiError(400, 'invalid_multipart', '上传预检缺少有效的 payload 字段。')) }
    })
    req.pipe(busboy)
    req.once('aborted', () => fail(new AiError(400, 'upload_aborted', '上传已中断。')))
  })
}

function sendJson(res, status, value) {
  if (res.headersSent) { try { res.end() } catch {}; return }
  const text = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(text)
}

async function pipeWebResponse(res, response) {
  if (!response.body) { res.statusCode = response.status; res.end(); return }
  res.statusCode = response.status
  for (const [name, value] of response.headers) {
    if (name.toLowerCase() === 'set-cookie') continue
    res.setHeader(name, value)
  }
  const node = Readable.fromWeb(response.body)
  await new Promise(resolve => {
    let settled = false
    const done = () => { if (settled) return; settled = true; resolve() }
    node.on('error', error => {
      if (process.env.MODELSTUDIO_AI_DEBUG === '1') console.error('AI pipe node error', error?.name, error?.code, error?.message)
      try { res.destroy() } catch {}; done()
    })
    if (process.env.MODELSTUDIO_AI_DEBUG === '1') {
      node.on('end', () => console.error('AI pipe node end'))
      node.on('close', () => console.error('AI pipe node close', { resWritableEnded: res.writableEnded, resDestroyed: res.destroyed }))
      res.on('error', error => console.error('AI pipe res error', error?.name, error?.message))
      res.on('finish', () => console.error('AI pipe res finish'))
      res.on('close', () => console.error('AI pipe res close', { writableEnded: res.writableEnded, destroyed: res.destroyed }))
    }
    res.on('close', done)
    res.on('finish', done)
    node.pipe(res)
  })
}

export function createAiService({ sql, root, dataDir, env = process.env, now = () => Date.now(), backup = true }) {
  if (!dataDir) throw new Error('AI service requires dataDir')
  const db = createAiDb(sql, { now })
  // 迁移前先保留一份一致的旧库副本；即使后续 DDL 失败也能恢复。副本只留在本机 data/。
  const migrated = sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_migrations'").get()
  const hasMigration = migrated && sql.prepare("SELECT 1 FROM ai_migrations WHERE id='001_ai_foundation'").get()
  if (!hasMigration && backup) {
    try {
      const directory = path.resolve(dataDir, 'backups')
      fs.mkdirSync(directory, { recursive: true })
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-')
      const file = path.join(directory, 'studio-pre-ai-' + stamp + '.sqlite')
      sql.exec("VACUUM INTO '" + file.replaceAll("'", "''") + "'")
    } catch (error) {
      // 备份失败时不执行迁移，保留旧编辑器可用。
      throw new Error('AI 迁移前备份失败，已取消初始化。')
    }
  }
  migrateAi(sql, now())
  const providers = createProviderService(db, { env, dataDir })
  const skills = createSkillService(db, { dataDir, root, now, env })
  const engine = createEngine({ db, providers, skills, root, now })
  const manifestFile = path.resolve(root, 'output', 'ai', 'manifest.json')
  let manifest = null
  try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) } catch {}
  const assetRoot = path.resolve(root, 'output', 'ai')
  const assetFiles = new Set(Array.isArray(manifest?.files) ? manifest.files.filter(name => typeof name === 'string' && /^[A-Za-z0-9_.-]+$/.test(name)) : [])
  const manifestFiles = new Set(['manifest.json', ...assetFiles])

  function invalidateSkill(skillId, scopeOverride, ownerOverride) {
    if (scopeOverride) { engine.invalidateSkill(skillId, scopeOverride, ownerOverride); return }
    const row = db.get('SELECT scope,owner_id FROM ai_skills WHERE id=?', skillId)
    if (row) engine.invalidateSkill(skillId, row.scope, row.owner_id)
  }

  async function handle(req, res, url) {
    const method = req.method || 'GET'
    const pathname = url.pathname
    const query = url.searchParams
    // V = /api/projects/:pid/versions/:vid/ai
    let vmatch = /^\/api\/projects\/(\d+)\/versions\/(\d+)\/ai(?:\/(.*))?$/.exec(pathname)
    if (vmatch) {
      const ctx = { pid: Number(vmatch[1]), vid: Number(vmatch[2]) }
      return handleV(req, res, method, ctx, (vmatch[3] || '').split('/').filter(Boolean), query)
    }
    if (!pathname.startsWith('/api/ai/')) return false
    const seg = pathname.slice('/api/ai/'.length).split('/').filter(Boolean).map(part => { try { return decodeURIComponent(part) } catch { throw new AiError(400, 'invalid_path', '路径编码无效。') } })
    try {
      if (seg[0] === 'health' && method === 'GET' && seg.length === 1) {
        sendJson(res, 200, { enabled: true, buildAvailable: !!manifest, entry: manifest?.entry || null, css: manifest?.css || null, version: manifest?.version || null })
        return true
      }
      if (seg[0] === 'providers') return await handleProviders(req, res, method, seg.slice(1), query)
      if (seg[0] === 'skills') return await handleSkillsTop(req, res, method, seg.slice(1), query)
      throw new AiError(404, 'not_found', '接口不存在。')
    } catch (error) {
      if (process.env.MODELSTUDIO_AI_DEBUG === '1') console.error('AI route error', error)
      const result = errorBody(error)
      if (res.headersSent) { try { res.end() } catch {}; return true }
      if (result.status >= 500) console.error('AI request failed', result.body.code)
      sendJson(res, result.status, result.body)
      return true
    }
  }

  async function handleProviders(req, res, method, seg, query) {
    if (!seg.length) {
      if (method === 'GET') return sendJson(res, 200, { providers: providers.list() }), true
      if (method === 'POST') return sendJson(res, 201, { provider: providers.create(await readJsonBody(req)) }), true
      throw new AiError(405, 'method_not_allowed', '不支持的请求方法。')
    }
    const id = seg[0]
    if (seg.length === 1) {
      if (method === 'GET') return sendJson(res, 200, { provider: providers.get(id) }), true
      if (method === 'PATCH') return sendJson(res, 200, { provider: providers.update(id, await readJsonBody(req)) }), true
      if (method === 'DELETE') return sendJson(res, 200, providers.remove(id)), true
      throw new AiError(405, 'method_not_allowed', '不支持的请求方法。')
    }
    if (seg[1] === 'models' && method === 'POST') {
      const body = await readJsonBody(req)
      if (Object.keys(body).length) throw new AiError(400, 'unknown_field', '获取模型列表不需要参数。')
      return sendJson(res, 200, await providers.fetchModels(id)), true
    }
    if (seg[1] === 'test' && method === 'POST') {
      const body = await readJsonBody(req)
      if (Object.keys(body).some(key => !['model', 'mode', 'force'].includes(key))) throw new AiError(400, 'unknown_field', '测试请求包含不允许的字段。')
      return sendJson(res, 200, await providers.test(id, body)), true
    }
    if (seg[1] === 'capabilities' && method === 'GET') {
      const model = query.get('model') || providers.requireRow(id).default_model || ''
      return sendJson(res, 200, { model, capabilities: model ? providers.cachedCapabilities(id, model) : null }), true
    }
    throw new AiError(404, 'not_found', '接口不存在。')
  }

  async function handleSkillsTop(req, res, method, seg, query) {
    if (!seg.length) {
      if (method === 'GET') {
        const skills = servicesList(query)
        return sendJson(res, 200, { skills }), true
      }
      if (method === 'POST') {
        const body = await readJsonBody(req)
        for (const key of Object.keys(body)) if (!['scope', 'ownerId', 'name', 'description', 'body', 'trigger', 'extra'].includes(key)) throw new AiError(400, 'unknown_field', '创建技能请求包含不允许的字段。')
        const skill = await skills.create(body)
        return sendJson(res, 201, { skill }), true
      }
      throw new AiError(405, 'method_not_allowed', '不支持的请求方法。')
    }
    if (seg[0] === 'imports') {
      if (seg.length === 1 && method === 'POST') {
        const { payload, files } = await readMultipart(req)
        const allowed = new Set(['scope', 'ownerId', 'kind', 'paths'])
        if (Object.keys(payload).some(key => !allowed.has(key))) throw new AiError(400, 'unknown_field', '导入预检包含不允许的字段。')
        if (!['zip', 'files'].includes(payload.kind)) throw new AiError(400, 'invalid_import_kind', '请选择 ZIP 或文件/文件夹上传。')
        if (payload.kind === 'zip') {
          if (files.length !== 1 || files[0].data.length > SKILL_LIMITS.uploadBytes) throw new AiError(400, 'invalid_archive', 'ZIP 预检需要且只能包含一个压缩包。')
          const preview = await skills.previewZip(files[0].data, { scope: payload.scope, ownerId: payload.ownerId })
          return sendJson(res, 200, preview), true
        }
        const paths = payload.paths
        if (!Array.isArray(paths) || paths.length !== files.length || paths.some(item => typeof item !== 'string')) throw new AiError(400, 'invalid_paths', '上传文件与相对路径清单不一致。')
        const entries = files.map((file, i) => ({ path: paths[i], data: file.data }))
        const preview = await skills.preview({ scope: payload.scope, ownerId: payload.ownerId, entries, source: 'files' })
        return sendJson(res, 200, preview), true
      }
      if (seg.length === 3 && seg[2] === 'confirm' && method === 'POST') {
        const body = await readJsonBody(req)
        for (const key of Object.keys(body)) if (!['scope', 'ownerId', 'decisions', 'include', 'trigger'].includes(key)) throw new AiError(400, 'unknown_field', '确认安装请求包含不允许的字段。')
        return sendJson(res, 200, await skills.confirm(seg[1], body)), true
      }
      throw new AiError(404, 'not_found', '接口不存在。')
    }
    const id = seg[0]
    if (seg.length === 1) {
      if (method === 'GET') return sendJson(res, 200, { skill: skills.get(id) }), true
      if (method === 'PATCH') {
        const body = await readJsonBody(req)
        for (const key of Object.keys(body)) if (!['path', 'content'].includes(key)) throw new AiError(400, 'unknown_field', '更新技能请求包含不允许的字段。')
        const skill = skills.updateFile(id, body)
        invalidateSkill(id)
        return sendJson(res, 200, { skill }), true
      }
      if (method === 'DELETE') {
        const result = skills.remove(id)
        invalidateSkill(id)
        return sendJson(res, 200, result), true
      }
      throw new AiError(405, 'method_not_allowed', '不支持的请求方法。')
    }
    if (seg[1] === 'export' && method === 'GET' && seg.length === 2) {
      const zip = skills.exportZip(id)
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/zip')
      res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(zip.name))
      res.setHeader('Content-Length', zip.buffer.length)
      res.end(zip.buffer)
      return true
    }
    if (seg[1] === 'file' && method === 'GET' && seg.length === 2) {
      const requestedPath = query.get('path')
      if (!requestedPath) throw new AiError(400, 'invalid_path', '缺少 path 查询参数。')
      return sendJson(res, 200, { file: skills.readTextFile(id, requestedPath) }), true
    }
    if (seg[1] === 'copy' && method === 'POST' && seg.length === 2) {
      const body = await readJsonBody(req)
      for (const key of Object.keys(body)) if (!['scope', 'ownerId', 'name', 'trigger'].includes(key)) throw new AiError(400, 'unknown_field', '复制技能请求包含不允许的字段。')
      const skill = await skills.copy(id, body)
      return sendJson(res, 201, { skill }), true
    }
    throw new AiError(404, 'not_found', '接口不存在。')
  }

  function servicesList(query) {
    const scope = query.get('scope') || undefined
    if (scope && !['global', 'project', 'thread', 'builtin'].includes(scope)) throw new AiError(400, 'invalid_scope', '技能范围无效。')
    return skills.listAll({ scope, ownerId: query.get('ownerId') ?? '' })
  }

  async function handleV(req, res, method, ctx, seg, query) {
    try {
      if (seg[0] === 'skills') {
        if (seg.length === 1 && method === 'GET') {
          const tid = query.get('threadId') || null
          return sendJson(res, 200, skills.listBindings({ pid: ctx.pid, vid: ctx.vid, tid })), true
        }
        if (seg.length === 3 && seg[2] === 'binding') {
          const id = seg[1]
          const body = method === 'DELETE' ? {} : await readJsonBody(req)
          const threadId = body.threadId ?? query.get('threadId') ?? null
          const scope = method === 'DELETE' ? (query.get('scope') || (threadId ? 'thread' : 'project')) : (body.scope || (threadId ? 'thread' : 'project'))
          const ownerId = scope === 'global' ? '' : scope === 'project' ? String(ctx.pid) : (body.ownerId ?? threadId)
          if (scope === 'thread' && !ownerId) throw new AiError(400, 'invalid_owner', '会话级绑定需要 threadId。')
          if (method === 'PUT') {
            const binding = skills.putBinding(id, { scope, ownerId, trigger: body.trigger, pinnedRevision: body.pinnedRevision ?? null })
            engine.invalidateSkill(id, scope, ownerId)
            return sendJson(res, 200, { binding, ...skills.listBindings({ pid: ctx.pid, vid: ctx.vid, tid: threadId }) }), true
          }
          if (method === 'DELETE') {
            const result = skills.deleteBinding(id, { scope, ownerId })
            engine.invalidateSkill(id, scope, ownerId)
            return sendJson(res, 200, { ...result, ...skills.listBindings({ pid: ctx.pid, vid: ctx.vid, tid: threadId }) }), true
          }
          throw new AiError(405, 'method_not_allowed', '不支持的请求方法。')
        }
        throw new AiError(404, 'not_found', '接口不存在。')
      }
      if (seg[0] === 'threads') {
        if (seg.length === 1) {
          if (method === 'GET') return sendJson(res, 200, { threads: engine.listThreads(ctx) }), true
          if (method === 'POST') return sendJson(res, 201, { thread: engine.createThread(ctx, await readJsonBody(req)) }), true
          throw new AiError(405, 'method_not_allowed', '不支持的请求方法。')
        }
        const tid = seg[1]
        if (seg.length === 2) {
          if (method === 'GET') return sendJson(res, 200, { thread: engine.getThread(ctx, tid) }), true
          if (method === 'PATCH') return sendJson(res, 200, { thread: engine.renameThread(ctx, tid, await readJsonBody(req)) }), true
          if (method === 'DELETE') return sendJson(res, 200, engine.deleteThread(ctx, tid)), true
          throw new AiError(405, 'method_not_allowed', '不支持的请求方法。')
        }
        if (seg[2] === 'messages' && seg.length === 3 && method === 'GET') {
          const before = query.get('before')
          const limit = query.get('limit')
          const result = engine.listMessages(ctx, tid, { ...(before !== null ? { before } : {}), ...(limit !== null ? { limit } : {}) })
          return sendJson(res, 200, result), true
        }
        if (seg[2] === 'runs' && seg.length === 3) {
          if (method === 'POST') {
            const body = await readJsonBody(req, RUN_JSON_LIMIT)
            const abort = new AbortController()
            const onClose = () => {
              if (process.env.MODELSTUDIO_AI_DEBUG === '1') console.error('AI http close', { writableEnded: res.writableEnded, destroyed: res.destroyed, finished: res.writableFinished })
              if (!res.writableEnded) abort.abort('client_disconnected')
            }
            res.once('close', onClose)
            try {
              const response = await engine.startRun(ctx, tid, body, { signal: abort.signal })
              await pipeWebResponse(res, response)
            } catch (error) {
              res.removeListener('close', onClose)
              throw error
            }
            res.removeListener('close', onClose)
            return true
          }
          if (method === 'GET' && query.get('requestId')) {
            const row = db.get('SELECT id FROM ai_runs WHERE thread_id=? AND request_id=?', tid, query.get('requestId'))
            if (!row) throw new AiError(404, 'not_found', '该会话中没有这个 requestId 对应的运行。')
            return sendJson(res, 200, { run: engine.getRun(ctx, row.id) }), true
          }
          throw new AiError(405, 'method_not_allowed', '不支持的请求方法。')
        }
        throw new AiError(404, 'not_found', '接口不存在。')
      }
      if (seg[0] === 'runs' && seg.length >= 2) {
        const rid = seg[1]
        if (seg.length === 2 && method === 'GET') return sendJson(res, 200, { run: engine.getRun(ctx, rid) }), true
        if (seg.length === 3 && seg[2] === 'cancel' && method === 'POST') {
          const body = await readJsonBody(req)
          if (Object.keys(body).length) throw new AiError(400, 'unknown_field', '取消请求不需要参数。')
          return sendJson(res, 200, { run: engine.cancelRun(ctx, rid) }), true
        }
        throw new AiError(404, 'not_found', '接口不存在。')
      }
      if (seg[0] === 'proposals' && seg.length >= 2) {
        const id = seg[1]
        if (seg.length === 2 && method === 'GET') return sendJson(res, 200, { proposal: engine.getProposal(ctx, id) }), true
        if (seg.length === 3 && seg[2] === 'discard' && method === 'POST') {
          const body = await readJsonBody(req)
          if (Object.keys(body).length) throw new AiError(400, 'unknown_field', '放弃请求不需要参数。')
          return sendJson(res, 200, { proposal: engine.discardProposal(ctx, id) }), true
        }
        if (seg.length === 3 && seg[2] === 'apply' && method === 'POST') {
          return sendJson(res, 200, engine.applyProposal(ctx, id, await readJsonBody(req))), true
        }
        throw new AiError(404, 'not_found', '接口不存在。')
      }
      if (seg[0] === 'changes') {
        if (seg.length === 1 && method === 'GET') return sendJson(res, 200, engine.listChanges(ctx)), true
        if (seg.length === 3 && seg[2] === 'undo' && method === 'POST') return sendJson(res, 200, engine.undoChange(ctx, seg[1], await readJsonBody(req))), true
        if (seg.length === 3 && seg[2] === 'restore-copy' && method === 'POST') return sendJson(res, 200, engine.restoreCopy(ctx, seg[1], await readJsonBody(req))), true
        throw new AiError(404, 'not_found', '接口不存在。')
      }
      if (seg[0] === 'actions' && seg.length === 2 && method === 'GET') {
        return sendJson(res, 200, { action: engine.getAction(ctx, seg[1]) }), true
      }
      throw new AiError(404, 'not_found', '接口不存在。')
    } catch (error) {
      if (process.env.MODELSTUDIO_AI_DEBUG === '1') console.error('AI V route error', error)
      const result = errorBody(error)
      if (res.headersSent) { try { res.destroy() } catch {}; return true }
      if (result.status >= 500) console.error('AI request failed', result.body.code)
      sendJson(res, result.status, result.body)
      return true
    }
  }

  function asset(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false
    const prefix = '/ai-assets/'
    if (!url.pathname.startsWith(prefix)) return false
    let name
    try { name = decodeURIComponent(url.pathname.slice(prefix.length)) } catch { return false }
    if (!manifestFiles.has(name) || !/^[A-Za-z0-9_.-]+$/.test(name)) return false
    const target = path.resolve(assetRoot, name)
    if (!target.startsWith(assetRoot + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) return false
    const ext = path.extname(name).toLowerCase()
    const types = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' }
    res.statusCode = 200
    res.setHeader('Content-Type', types[ext] || 'application/octet-stream')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (req.method === 'HEAD') { res.end(); return true }
    fs.createReadStream(target).pipe(res)
    return true
  }

  return {
    db, providers, skills, engine, handle, asset,
    boot: () => ({ enabled: true, buildAvailable: !!manifest, entryUrl: manifest ? '/ai-assets/' + manifest.entry : null, cssUrl: manifest?.css ? '/ai-assets/' + manifest.css : null, buildVersion: manifest?.version || null }),
    close() { engine.close() }
  }
}
