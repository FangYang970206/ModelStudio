// Agent Skills 的受控子集：只读解析元数据，支持 UTF-8 文本资源与惰性脚本。
// 脚本只是文件，本模块从不导入、执行或访问技能中的远程链接。
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { TextDecoder } from 'node:util'
import yauzl from 'yauzl'
import { zipSync } from 'fflate'
import { parseDocument, visit } from 'yaml'
import { z } from 'zod'
import { AiError } from './errors.mjs'
import { newId, utc, json } from './db.mjs'

const MIB = 1024 * 1024
export const SKILL_LIMITS = { uploadBytes: 10 * MIB, totalBytes: 32 * MIB, files: 512, skills: 32, depth: 12, fileBytes: 1 * MIB, references: 8, alias: 20 }
const utf8 = new TextDecoder('utf-8', { fatal: true })
const ARCHIVE_EXT = /\.(zip|tar|gz|tgz|bz2|xz|7z|rar|jar|war|zst|apk|iso)$/i
const TEXT_REF_EXT = /\.(md|markdown|txt|json|ya?ml|csv|tsv|xml|puml|plantuml|mmd|sql|ini|toml|html?|css|js|mjs|cjs|ts|tsx|jsx|py|sh|ps1)$/i
const BUILTIN_TRIGGERS = { 'modelstudio-modeling': 'always', 'model-documentation': 'manual' }
const toHash = buffer => createHash('sha256').update(buffer).digest('hex')
const canonical = value => JSON.stringify(value, (_, item) => {
  if (item && typeof item === 'object' && !Array.isArray(item)) return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
  return item
})

const FrontmatterSchema = z.object({
  name: z.string(), description: z.string(), license: z.string().max(512).optional(),
  compatibility: z.string().max(500).optional(),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  'allowed-tools': z.union([z.string().max(2048), z.array(z.string().max(256)).max(100)]).optional()
}).strict()
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function validateRelativePath(raw, { directory = false } = {}) {
  if (typeof raw !== 'string' || !raw || raw.length > 1024 || raw.includes('\0')) throw new Error('文件路径为空、过长或包含 NUL。')
  let value = raw.replaceAll('\\', '/')
  if (value.endsWith('/')) value = value.slice(0, -1)
  if (!value || value.startsWith('/') || value.startsWith('//') || /^[A-Za-z]:/.test(value)) throw new Error('文件路径不能是绝对路径、盘符路径或 UNC 路径。')
  const parts = value.split('/')
  if (parts.length > SKILL_LIMITS.depth) throw new Error('目录深度超过 ' + SKILL_LIMITS.depth + ' 层。')
  for (const part of parts) {
    if (!part || part === '.' || part === '..') throw new Error('文件路径不能包含空段、. 或 ..。')
    if (part.includes(':')) throw new Error('文件路径不能包含冒号；已拒绝 Windows 数据流。')
    if (/[ .]$/.test(part)) throw new Error('文件或目录名不能以点或空格结尾。')
    if (/[<>"|?*\x00-\x1f]/.test(part)) throw new Error('文件路径包含 Windows 非法字符。')
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(part)) throw new Error('文件路径使用了 Windows 保留设备名。')
  }
  if (directory && raw.endsWith('/')) return parts.join('/') + '/'
  return parts.join('/')
}

function isJunk(pathname) {
  const parts = pathname.split('/')
  return parts.some(part => part === '__MACOSX') || ['.DS_Store', 'Thumbs.db', 'desktop.ini'].includes(parts.at(-1))
}

function cloneFrontmatterValue(value) {
  if (Array.isArray(value)) return value.map(item => String(item))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, String(item)]))
  return value
}

export function parseSkillMarkdown(markdown) {
  if (typeof markdown !== 'string' || Buffer.byteLength(markdown) > SKILL_LIMITS.fileBytes) throw new Error('SKILL.md 超过 1 MiB 或不是有效文本。')
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown)
  if (!match) throw new Error('SKILL.md 缺少顶部 YAML frontmatter。')
  const document = parseDocument(match[1], { schema: 'core', uniqueKeys: true, strict: true, maxAliasCount: SKILL_LIMITS.alias, prettyErrors: false })
  if (document.errors.length) throw new Error('SKILL.md 的 frontmatter 不是有效、无重复键的 YAML：' + document.errors[0].message.split('\n')[0])
  try {
    visit(document, {
      Alias() { throw new Error('frontmatter 不允许别名引用。') },
      Node(_key, node) {
        if (node?.anchor) throw new Error('frontmatter 不允许锚点或别名。')
        if (typeof node?.tag === 'string' && node.tag && !node.tag.startsWith('tag:yaml.org,2002:')) throw new Error('frontmatter 不允许自定义 YAML 标签。')
      }
    })
  } catch (error) { throw new Error(String(error.message || error)) }
  let raw
  try { raw = document.toJS() } catch { throw new Error('frontmatter 无法解析。') }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('frontmatter 顶层必须是 YAML 映射。')
  if (Object.keys(raw).some(key => key === '__proto__' || key === 'constructor' || key === 'prototype')) throw new Error('frontmatter 包含不安全的键。')
  const result = FrontmatterSchema.safeParse(Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, cloneFrontmatterValue(value)])))
  if (!result.success) throw new Error('frontmatter 字段无效：' + result.error.issues[0].message)
  const value = result.data
  if (!NAME_RE.test(value.name) || value.name.length < 1 || value.name.length > 64) throw new Error('技能 name 必须为 1–64 位小写字母、数字或单连字符，不能有首尾或连续连字符。')
  if (!value.description.trim() || value.description.trim().length > 1024) throw new Error('技能 description 不能为空，且不能超过 1024 个字符。')
  const rest = markdown.slice(match[0].length).replace(/^\r?\n/, '')
  return {
    name: value.name, description: value.description.trim(),
    license: value.license, compatibility: value.compatibility, metadata: value.metadata,
    allowedTools: value['allowed-tools'], body: rest
  }
}

function buildMarkdown({ name, description, body = '', extra = {} }) {
  const front = { name, description, ...extra }
  return ['---', ...Object.entries(front).flatMap(([key, value]) => {
    if (value === undefined) return []
    if (value && typeof value === 'object') return [key + ':', ...Object.entries(value).map(([child, item]) => '  ' + child + ': ' + JSON.stringify(String(item)))]
    return [key + ': ' + JSON.stringify(value)]
  }), '---', '', String(body || '').replace(/\r\n/g, '\n')].join('\n')
}

function renameFrontmatter(markdown, oldName, newName) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---([ \t]*(?:\r?\n|$))/.exec(markdown)
  if (!match) return markdown
  const updated = match[1].split(/\r?\n/).map(line => /^name[ \t]*:/.test(line) ? 'name: ' + newName : line).join('\n')
  return '---\n' + updated + '\n---' + match[2] + markdown.slice(match[0].length)
}

function readZipEntries(buffer) {
  return new Promise((resolve, reject) => {
    let settled = false, timer
    const fail = error => {
      if (settled) return
      settled = true; clearTimeout(timer)
      try { zip?.close() } catch {}
      reject(error instanceof AiError ? error : new AiError(422, 'invalid_archive', 'ZIP 包不安全或无法读取：' + (error?.message || '格式无效')))
    }
    let zip
    timer = setTimeout(() => fail(new Error('解压超时，已停止处理。')), 8000)
    const raw = buffer
    if (!Buffer.isBuffer(raw) || raw.length > SKILL_LIMITS.uploadBytes) return fail(new Error('压缩包超过 10 MiB 单次上传限制。'))
    yauzl.fromBuffer(raw, { lazyEntries: true, decodeStrings: true, validateEntrySizes: true, strictFileNames: false }, (error, opened) => {
      if (error) return fail(error)
      zip = opened
      const entries = []
      let fileCount = 0, totalUncompressed = 0, totalCompressed = 0
      const paths = new Map()
      zip.on('entry', entry => {
        ;(async () => {
          try {
            if (entry.isEncrypted() || (entry.generalPurposeBitFlag & 0x1)) throw new Error('不支持加密 ZIP。')
            const rawName = entry.fileName
            const directory = rawName.endsWith('/') || rawName.endsWith('\\')
            const normalized = validateRelativePath(rawName, { directory })
            const clean = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized
            const host = (entry.versionMadeBy >> 8) & 0xff
            const mode = (entry.externalFileAttributes >>> 16) & 0xffff
            const type = mode & 0o170000
            if ((host === 3 || host === 19) && type) {
              if (type === 0o120000) throw new Error('ZIP 包含符号链接。')
              if (type !== 0o100000 && type !== 0o040000) throw new Error('ZIP 包含硬链接、设备或其他特殊文件。')
              if ((type === 0o040000) !== directory) throw new Error('ZIP 条目的文件类型与名称不符。')
            }
            if ((host === 0 || host === 10) && (entry.externalFileAttributes & 0x400)) throw new Error('ZIP 包含重解析点。')
            if (directory) { zip.readEntry(); return }
            if (ARCHIVE_EXT.test(clean)) throw new Error('ZIP 不允许包含嵌套压缩包。')
            const folded = clean.toLowerCase()
            if (paths.has(folded)) throw new Error('ZIP 包含规范化后重名的路径：' + clean)
            for (const existing of paths.keys()) {
              if (existing.startsWith(folded + '/') || folded.startsWith(existing + '/')) throw new Error('ZIP 同时把同一路径用作文件和目录。')
            }
            paths.set(folded, clean)
            fileCount++; totalUncompressed += entry.uncompressedSize; totalCompressed += entry.compressedSize
            if (fileCount > SKILL_LIMITS.files) throw new Error('ZIP 超过 ' + SKILL_LIMITS.files + ' 个文件限制。')
            if (totalUncompressed > SKILL_LIMITS.totalBytes) throw new Error('ZIP 解包总量超过 32 MiB。')
            if (entry.uncompressedSize > SKILL_LIMITS.fileBytes) throw new Error('单个技能文件超过 1 MiB：' + clean)
            if (entry.uncompressedSize > 0 && entry.compressedSize === 0) throw new Error('ZIP 条目的压缩大小异常。')
            if (entry.uncompressedSize > 64 * 1024 && entry.uncompressedSize / Math.max(1, entry.compressedSize) > 100) throw new Error('ZIP 压缩比异常，已拒绝疑似压缩炸弹。')
            if (isJunk(clean)) { zip.readEntry(); return }
            const stream = await new Promise((resolve, reject) => zip.openReadStream(entry, (err, opened) => err ? reject(err) : resolve(opened)))
            const chunks = [], actual = { size: 0 }
            await new Promise((resolve, reject) => {
              stream.on('data', chunk => {
                actual.size += chunk.length
                if (actual.size > SKILL_LIMITS.fileBytes) return reject(new Error('解压后的单个文件超过 1 MiB。'))
                if (actual.size + totalUncompressed - entry.uncompressedSize > SKILL_LIMITS.totalBytes) return reject(new Error('实际解压总量超过 32 MiB。'))
                chunks.push(chunk)
              })
              stream.on('error', reject)
              stream.on('end', () => {
                if (actual.size !== entry.uncompressedSize) return reject(new Error('ZIP 解压字节数与目录声明不一致。'))
                resolve()
              })
            })
            if (actual.size > 0 && raw.length / Math.max(1, actual.size) < 0.005) throw new Error('ZIP 压缩比异常，已拒绝疑似压缩炸弹。')
            entries.push({ path: clean, data: Buffer.concat(chunks) })
            zip.readEntry()
          } catch (failure) { fail(failure) }
        })()
      })
      zip.on('end', () => {
        if (settled) return
        if (totalUncompressed > 64 * 1024 && totalUncompressed / Math.max(1, totalCompressed) > 100) return fail(new Error('ZIP 压缩比异常。'))
        if (fileCount === 0) return fail(new Error('ZIP 中没有文件。'))
        settled = true; clearTimeout(timer); resolve(entries)
      })
      zip.on('error', fail)
      zip.readEntry()
    })
  })
}

function validateEntries(entries) {
  if (!Array.isArray(entries)) throw new Error('没有可读取的文件。')
  if (entries.length > SKILL_LIMITS.files) throw new Error('单次上传超过 ' + SKILL_LIMITS.files + ' 个文件。')
  const seen = new Map(), clean = []
  let bytes = 0
  for (const entry of entries) {
    const normalized = validateRelativePath(entry.path)
    if (ARCHIVE_EXT.test(normalized)) throw new Error('不允许上传嵌套压缩包。')
    const buffer = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data)
    if (buffer.length > SKILL_LIMITS.fileBytes) throw new Error('单个技能文件超过 1 MiB：' + normalized)
    bytes += buffer.length
    if (bytes > SKILL_LIMITS.totalBytes) throw new Error('上传解包总量超过 32 MiB。')
    const folded = normalized.toLowerCase()
    if (seen.has(folded)) throw new Error('上传包含规范化后重名的路径：' + normalized)
    for (const existing of seen.keys()) if (existing.startsWith(folded + '/') || folded.startsWith(existing + '/')) throw new Error('同一路径不能同时是文件和目录。')
    seen.set(folded, normalized)
    if (!isJunk(normalized)) clean.push({ path: normalized, data: buffer })
  }
  return clean
}

function scanReferences(files, body) {
  const names = new Set(files.map(file => file.path))
  const found = new Set()
  const pattern = /(?:references|assets|scripts)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+/g
  for (const match of (body || '').matchAll(pattern)) found.add(match[0].replace(/[.,;:]+$/, ''))
  for (const match of (body || '').matchAll(/\]\(([^)#?]+)(?:[?#][^)]*)?\)/g)) {
    const target = match[1].trim()
    if (!/^[a-z]+:/i.test(target) && !target.startsWith('/') && !target.startsWith('@')) found.add(target.replace(/^\.\//, ''))
  }
  return [...found].sort().map(pathname => ({ path: pathname, present: names.has(pathname) }))
}

function candidateFromEntries(entries, root, key, source) {
  const prefix = root ? root + '/' : ''
  const own = entries.filter(entry => !root || entry.path.startsWith(prefix))
  if (root && own.length !== entries.length) throw new Error('技能根目录归属异常。')
  const files = own.map(entry => ({ path: root ? entry.path.slice(prefix.length) : entry.path, buffer: entry.data }))
  const errors = [], warnings = []
  let markdown = '', parsed = null, fileManifest = []
  const byPath = new Map(files.map(file => [file.path, file]))
  let unreadable = null
  try {
    for (const file of files) {
      try { utf8.decode(file.buffer) } catch { if (!unreadable) unreadable = file.path }
      fileManifest.push({ path: file.path, size: file.buffer.length, sha256: toHash(file.buffer), text: true })
    }
    fileManifest.sort((a, b) => a.path.localeCompare(b.path))
    if (unreadable) throw new Error('仅支持 UTF-8 文本资源，无法解码：' + unreadable)
    if (!byPath.has('SKILL.md')) throw new Error('技能根目录缺少 SKILL.md。')
    markdown = byPath.get('SKILL.md').buffer.toString('utf8')
    parsed = parseSkillMarkdown(markdown)
    if (root && root !== parsed.name) errors.push('目录名「' + root + '」与技能 name「' + parsed.name + '」不一致；请重命名目录或修正元数据后重新导入。')
  } catch (error) { errors.push(String(error.message || error)) }
  const name = parsed?.name || (root || 'invalid-skill')
  const references = scanReferences(fileManifest, parsed?.body || '')
  for (const reference of references) if (reference.present === false) warnings.push('缺失引用：' + reference.path)
  if (parsed?.compatibility) warnings.push('技能声明了额外的宿主兼容要求：' + parsed.compatibility + '；本版只提供指令和文本资源，部分宿主工具不可用。')
  if (fileManifest.some(file => file.path.startsWith('scripts/'))) warnings.push('包含脚本文件，本版仅作为惰性文件保存、导出，不会执行。')
  if (fileManifest.some(file => /\.(mjs|cjs|js|ts|py|sh|ps1|bat|cmd)$/i.test(file.path) && !file.path.startsWith('scripts/'))) warnings.push('包含可执行源码文件，本版不会运行任何技能脚本。')
  const digest = toHash(canonical({
    name, description: parsed?.description || '', metadata: parsed?.metadata || {}, license: parsed?.license || '', compatibility: parsed?.compatibility || '',
    files: fileManifest
  }))
  return {
    key, root, rootName: root, source,
    name, description: parsed?.description || '', digest,
    body: parsed?.body || '', markdown,
    metadata: parsed ? { license: parsed.license, compatibility: parsed.compatibility, custom: parsed.metadata || {}, allowedTools: parsed.allowedTools || null } : null,
    files: fileManifest, references, warnings, errors,
    size: fileManifest.reduce((sum, file) => sum + file.size, 0),
    _contents: new Map(files.map(file => [file.path, file.buffer]))
  }
}

function discoverCandidates(entries, source) {
  const groups = new Map()
  if (entries.some(entry => entry.path === 'SKILL.md')) groups.set('', entries)
  else {
    for (const entry of entries) {
      const root = entry.path.split('/')[0]
      if (!groups.has(root)) groups.set(root, [])
      groups.get(root).push(entry)
    }
  }
  const candidates = [], stray = []
  for (const [root, list] of groups) {
    const hasSkill = list.some(entry => entry.path === (root ? root + '/SKILL.md' : 'SKILL.md'))
    if (!hasSkill) { stray.push(...list.map(entry => entry.path)); continue }
    // 顶层以 SKILL.md 为主体时若还存在其他根文件，它们是这个单技能的参考资料。
    candidates.push([root, list])
  }
  if (stray.length) throw new AiError(422, 'orphan_files', '压缩包包含未归属于任何技能的文件，请让每个技能位于独立目录并包含 SKILL.md。', { details: { paths: stray.slice(0, 20) } })
  if (!candidates.length) throw new AiError(422, 'no_skill_found', '没有找到包含 SKILL.md 的技能目录。')
  if (candidates.length > SKILL_LIMITS.skills) throw new AiError(422, 'too_many_skills', '单次导入最多包含 ' + SKILL_LIMITS.skills + ' 个技能。')
  const built = candidates.map(([root, list], index) => candidateFromEntries(list, root, 'c' + index, source))
  const counts = new Map()
  for (const item of built) counts.set(item.name, (counts.get(item.name) || 0) + 1)
  for (const item of built) if (item.errors.length === 0 && counts.get(item.name) > 1) item.errors.push('同一批次包含多个名为「' + item.name + '」的技能。')
  return built
}

function safeStagingPath(stagingRoot, relative) {
  const root = path.resolve(stagingRoot)
  const target = path.resolve(root, ...relative.split('/'))
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error('暂存路径越界。')
  return target
}

function writeFilesRecursive(root, relativeDir, contents) {
  const base = path.resolve(root, relativeDir)
  const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root)
  const resolvedBase = path.resolve(base)
  if (resolvedBase !== realRoot && !resolvedBase.startsWith(realRoot + path.sep)) throw new Error('技能存储路径越界。')
  fs.mkdirSync(resolvedBase, { recursive: true })
  for (const [relative, buffer] of contents) {
    const target = path.resolve(resolvedBase, ...relative.split('/'))
    if (!target.startsWith(resolvedBase + path.sep)) throw new Error('技能文件路径越界。')
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, buffer, { flag: 'wx' })
  }
}

function readContentsFromDir(directory, files) {
  const realDir = fs.realpathSync(directory)
  const contents = new Map()
  for (const file of files) {
    if (!TEXT_REF_EXT.test(file.path) && file.path !== 'SKILL.md') { /* 仍校验扩展名白名单由调用者负责 */ }
    const target = path.resolve(realDir, ...file.path.split('/'))
    if (!target.startsWith(realDir + path.sep)) throw new Error('技能资源路径越界。')
    const stat = fs.lstatSync(target)
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('技能资源不是普通文件。')
    if (stat.size > SKILL_LIMITS.fileBytes) throw new Error('技能资源超过 1 MiB。')
    const buffer = fs.readFileSync(target)
    if (toHash(buffer) !== file.sha256) throw new Error('技能资源摘要不匹配，可能已被外部修改。')
    contents.set(file.path, buffer)
  }
  return contents
}

export function createSkillService(db, { dataDir, root, now = db.now, env = process.env, builtinDir = path.resolve(root, 'skills', 'builtin') }) {
  if (!dataDir) throw new Error('Skills 服务需要 dataDir')
  const skillsDir = path.resolve(dataDir, 'skills')
  const stagingRoot = path.join(skillsDir, '.staging')
  fs.mkdirSync(skillsDir, { recursive: true })
  fs.mkdirSync(stagingRoot, { recursive: true })
  const skillDir = row => {
    if (row.scope === 'builtin') {
      const dirname = row.relative_dir.startsWith('builtin:') ? row.relative_dir.slice('builtin:'.length) : ''
      if (!/^[a-z0-9-]+$/.test(dirname)) throw new Error('内置技能目录无效。')
      const base = fs.realpathSync(builtinDir)
      const target = path.resolve(base, dirname)
      if (!target.startsWith(base + path.sep)) throw new Error('内置技能目录越界。')
      return target
    }
    const base = fs.realpathSync(skillsDir)
    const target = path.resolve(base, row.relative_dir)
    if (!target.startsWith(base + path.sep)) throw new Error('技能目录越界。')
    return target
  }
  const rowRevision = (skillId, revision) => db.get('SELECT * FROM ai_skill_revisions WHERE skill_id=? AND revision=?', skillId, revision)
  const manifestOf = row => json(row?.manifest_json, { files: [], warnings: [], references: [] })

  function normalizeOwner(scope, ownerId) {
    if (scope === 'global') return ''
    if (scope === 'project') {
      const pid = Number(ownerId)
      if (!Number.isInteger(pid) || pid <= 0 || !db.get('SELECT 1 FROM projects WHERE id=?', pid)) throw new AiError(404, 'not_found', '项目不存在。')
      return String(pid)
    }
    if (scope === 'thread') {
      const tid = String(ownerId || '')
      if (!db.get('SELECT 1 FROM ai_threads WHERE id=?', tid)) throw new AiError(404, 'not_found', '会话不存在。')
      return tid
    }
    throw new AiError(400, 'invalid_scope', '技能范围只能是 global、project 或 thread。')
  }

  function registerBuiltins() {
    if (!fs.existsSync(builtinDir)) return
    const rows = db.all("SELECT id FROM ai_skills WHERE scope='builtin'")
    const known = new Set(rows.map(row => row.id))
    for (const dirname of fs.readdirSync(builtinDir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)) {
      if (!/^[a-z0-9-]+$/.test(dirname) || !fs.existsSync(path.join(builtinDir, dirname, 'SKILL.md'))) continue
      const id = 'skl_builtin_' + dirname.replaceAll('-', '_')
      known.delete(id)
      const entries = []
      const walk = (folder, prefix = '') => {
        for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
          if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) continue
          const rel = (prefix ? prefix + '/' : '') + entry.name
          if (entry.isDirectory()) walk(path.join(folder, entry.name), rel)
          else entries.push({ path: dirname + '/' + rel, data: fs.readFileSync(path.join(folder, entry.name)) })
        }
      }
      walk(path.join(builtinDir, dirname))
      const candidate = candidateFromEntries(entries, dirname, 'builtin', 'builtin')
      if (candidate.errors.length) { console.error('内置技能无效：' + dirname + '：' + candidate.errors[0]); continue }
      const existing = db.get('SELECT * FROM ai_skills WHERE id=?', id)
      const time = utc(now())
      if (existing) {
        const current = rowRevision(id, existing.current_revision)
        if (current?.digest === candidate.digest && !existing.deleted_at) continue
        const revision = existing.current_revision + 1
        db.transaction(() => {
          db.run('INSERT INTO ai_skill_revisions(skill_id,revision,description,digest,manifest_json,relative_dir,body,created_at) VALUES(?,?,?,?,?,?,?,?)',
            id, revision, candidate.description, candidate.digest, JSON.stringify(builtinManifest(candidate, dirname)), 'builtin:' + dirname, candidate.body, time)
          db.run('UPDATE ai_skills SET source=?,current_revision=?,deleted_at=NULL,updated_at=? WHERE id=?', 'builtin', revision, time, id)
        })
      } else {
        db.transaction(() => {
          db.run("INSERT INTO ai_skills(id,scope,owner_id,name,source,current_revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)", id, 'builtin', '', candidate.name, 'builtin', 1, time, time)
          db.run('INSERT INTO ai_skill_revisions(skill_id,revision,description,digest,manifest_json,relative_dir,body,created_at) VALUES(?,?,?,?,?,?,?,?)',
            id, 1, candidate.description, candidate.digest, JSON.stringify(builtinManifest(candidate, dirname)), 'builtin:' + dirname, candidate.body, time)
        })
      }
    }
    for (const id of known) db.run("UPDATE ai_skills SET deleted_at=COALESCE(deleted_at,?),updated_at=? WHERE id=?", utc(now()), utc(now()), id)
  }
  const builtinManifest = (candidate, dirname) => ({
    files: candidate.files, references: candidate.references, warnings: candidate.warnings, rootName: dirname,
    metadata: candidate.metadata
  })

  function cleanup() {
    const time = now()
    const rows = db.all('SELECT token,staging_dir,expires_at,used_at FROM ai_skill_imports')
    for (const row of rows) {
      const expired = row.used_at || Date.parse(row.expires_at) <= time
      if (!expired) continue
      const target = path.resolve(skillsDir, row.staging_dir || '.staging/' + row.token)
      if (target.startsWith(stagingRoot + path.sep)) { try { fs.rmSync(target, { recursive: true, force: true }) } catch {} }
      db.run('DELETE FROM ai_skill_imports WHERE token=?', row.token)
    }
    for (const name of fs.existsSync(stagingRoot) ? fs.readdirSync(stagingRoot) : []) {
      const dir = path.join(stagingRoot, name)
      try {
        const stat = fs.statSync(dir)
        if (time - stat.mtimeMs > 24 * 3600 * 1000) fs.rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  }

  function summaryConflict(candidate, scope, owner, excludeKey = '') {
    const existing = db.get('SELECT s.*,r.digest AS revision_digest,r.description AS revision_description FROM ai_skills s JOIN ai_skill_revisions r ON r.skill_id=s.id AND r.revision=s.current_revision WHERE s.scope=? AND s.owner_id=? AND s.name=? AND s.deleted_at IS NULL', scope, owner, candidate.name)
    if (!existing) return null
    if (existing.revision_digest === candidate.digest) return { type: 'exists', skillId: existing.id, name: existing.name, revision: existing.current_revision }
    return { type: 'name_conflict', skillId: existing.id, name: existing.name, revision: existing.current_revision, message: '同范围已存在同名但内容不同的技能' }
  }

  function publicCandidate(candidate, scope, owner) {
    return {
      key: candidate.key, root: candidate.root, name: candidate.name, description: candidate.description,
      digest: candidate.digest, source: candidate.source, body: candidate.body, size: candidate.size,
      files: candidate.files, references: candidate.references, warnings: candidate.warnings, errors: candidate.errors,
      metadata: candidate.metadata, status: candidate.errors.length ? 'invalid' : 'valid',
      conflict: candidate.errors.length ? null : summaryConflict(candidate, scope, owner)
    }
  }

  async function preview({ scope, ownerId, entries, source = 'upload' }) {
    const owner = normalizeOwner(scope, ownerId)
    let clean
    try { clean = validateEntries(entries) } catch (error) { throw new AiError(422, 'invalid_skill_files', String(error.message || error)) }
    const candidates = discoverCandidates(clean, source)
    const token = newId('imp'), created = now()
    const expiresAt = utc(created + 15 * 60 * 1000)
    const relativeStaging = '.staging/' + token
    const stagingDir = path.join(skillsDir, relativeStaging)
    let wrote = false
    try {
      fs.mkdirSync(stagingDir, { recursive: true })
      wrote = true
      for (const candidate of candidates) {
        if (candidate.errors.length) continue
        for (const [relativePath, buffer] of candidate._contents) {
          const target = safeStagingPath(stagingDir, candidate.key + '/' + relativePath)
          fs.mkdirSync(path.dirname(target), { recursive: true })
          fs.writeFileSync(target, buffer, { flag: 'wx' })
        }
      }
      const manifest = { source, candidates: candidates.map(({ _contents, ...candidate }) => candidate) }
      db.run('INSERT INTO ai_skill_imports(token,scope,owner_id,staging_dir,manifest_json,expires_at,created_at) VALUES(?,?,?,?,?,?,?)',
        token, scope, owner, relativeStaging, JSON.stringify(manifest), expiresAt, utc(created))
      return {
        token, expiresAt, scope, ownerId: owner, source,
        items: candidates.map(candidate => publicCandidate(candidate, scope, owner)),
        totals: { skills: candidates.length, valid: candidates.filter(item => !item.errors.length).length, files: candidates.reduce((sum, item) => sum + item.files.length, 0), bytes: candidates.reduce((sum, item) => sum + item.size, 0) }
      }
    } catch (error) {
      if (wrote) try { fs.rmSync(stagingDir, { recursive: true, force: true }) } catch {}
      if (error instanceof AiError) throw error
      throw new AiError(500, 'skill_staging_failed', '无法准备技能暂存区，请检查 data 目录权限后重试。')
    }
  }

  async function previewZip(buffer, { scope, ownerId }) {
    if (!Buffer.isBuffer(buffer) || buffer.length > SKILL_LIMITS.uploadBytes) throw new AiError(413, 'upload_too_large', '单次上传不能超过 10 MiB。')
    const entries = await readZipEntries(buffer)
    return preview({ scope, ownerId, entries, source: 'zip' })
  }

  function nextCopyName(base, scope, owner, reserved) {
    const rows = new Set(db.all('SELECT name FROM ai_skills WHERE scope=? AND owner_id=? AND deleted_at IS NULL', scope, owner).map(row => row.name))
    for (const name of reserved) rows.add(name)
    let index = 1
    while (true) {
      const suffix = index === 1 ? '-copy' : '-copy-' + index
      const candidate = base.slice(0, 64 - suffix.length).replace(/-+$/g, '') + suffix
      if (NAME_RE.test(candidate) && !rows.has(candidate)) return candidate
      index++
    }
  }

  function makeChildCandidate(candidate, newName) {
    const contents = new Map(candidate._contents)
    if (!contents.has('SKILL.md')) throw new Error('暂存的技能缺少 SKILL.md。')
    contents.set('SKILL.md', Buffer.from(renameFrontmatter(contents.get('SKILL.md').toString('utf8'), candidate.name, newName), 'utf8'))
    const entries = [...contents].map(([relative, buffer]) => ({ path: newName + '/' + relative, data: buffer }))
    const child = discoverCandidates(entries, candidate.source)[0]
    if (child.errors.length) throw new AiError(422, 'copy_invalid', '无法以新名称复制技能：' + child.errors[0])
    return child
  }

  function manifestFor(candidate) {
    return JSON.stringify({ files: candidate.files, references: candidate.references, warnings: candidate.warnings, rootName: candidate.name, metadata: candidate.metadata })
  }

  function writePrepared(action) {
    const { candidate, skill, revision } = action
    const relative = skill.id + '/' + revision
    const directory = path.join(skillsDir, relative)
    if (fs.existsSync(directory)) throw new AiError(409, 'revision_exists', '技能修订目录已存在，已拒绝覆盖不可变内容。')
    writeFilesRecursive(skillsDir, relative, candidate._contents)
    action.written = directory
    return directory
  }

  function persistPrepared(action, time) {
    const { candidate, skill, revision } = action
    const relative = skill.id + '/' + revision
    if (!skill.existing) {
      db.run("INSERT INTO ai_skills(id,scope,owner_id,name,source,current_revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
        skill.id, skill.scope, skill.owner, candidate.name, candidate.source || 'upload', revision, time, time)
    } else {
      const updated = db.run('UPDATE ai_skills SET current_revision=?,updated_at=? WHERE id=? AND current_revision=? AND deleted_at IS NULL', revision, time, skill.id, skill.existing.current_revision)
      if (!updated.changes) throw new AiError(409, 'conflict', '技能在此期间被更新，请刷新后重试。')
    }
    db.run('INSERT INTO ai_skill_revisions(skill_id,revision,description,digest,manifest_json,relative_dir,body,created_at) VALUES(?,?,?,?,?,?,?,?)',
      skill.id, revision, candidate.description, candidate.digest, manifestFor(candidate), relative, candidate.body, time)
    if (action.trigger) {
      db.run('INSERT INTO ai_skill_bindings(scope,owner_id,skill_id,trigger,pinned_revision,updated_at) VALUES(?,?,?,?,NULL,?) ON CONFLICT(scope,owner_id,skill_id) DO UPDATE SET trigger=excluded.trigger,updated_at=excluded.updated_at',
        skill.scope, skill.owner, skill.id, action.trigger, time)
    }
    return { skillId: skill.id, name: candidate.name, revision, digest: candidate.digest, action: action.kind, scope: skill.scope, ownerId: skill.owner, trigger: action.trigger || null }
  }

  async function confirm(token, input = {}) {
    const importRow = db.get('SELECT * FROM ai_skill_imports WHERE token=?', token)
    if (!importRow) throw new AiError(404, 'not_found', '导入令牌不存在或已清理。')
    if (importRow.used_at) throw new AiError(410, 'import_used', '导入令牌已使用；请重新上传预检。')
    if (Date.parse(importRow.expires_at) <= now()) throw new AiError(410, 'import_expired', '导入令牌已超过 15 分钟，请重新上传预检。')
    const scope = input.scope ?? importRow.scope
    const requestedOwner = input.ownerId === undefined ? importRow.owner_id : input.ownerId
    const owner = normalizeOwner(scope, requestedOwner)
    if (scope !== importRow.scope || owner !== importRow.owner_id) throw new AiError(403, 'scope_mismatch', '确认安装的范围或所有者与预检令牌不一致。')
    const manifest = json(importRow.manifest_json, { candidates: [] })
    const trigger = input.trigger
    if (trigger !== undefined && !['always', 'manual', 'auto'].includes(trigger)) throw new AiError(400, 'invalid_trigger', '触发方式只能是 always、manual 或 auto。')
    const valid = manifest.candidates.filter(candidate => !candidate.errors.length)
    const included = new Set(Array.isArray(input.include) ? input.include : valid.map(candidate => candidate.key))
    const stagingDir = path.resolve(skillsDir, importRow.staging_dir)
    if (!stagingDir.startsWith(stagingRoot + path.sep) || !fs.existsSync(stagingDir)) throw new AiError(410, 'staging_missing', '导入暂存区不存在，请重新上传预检。')
    const actions = [], skipped = [], reservedNames = new Set()
    for (const saved of manifest.candidates) {
      if (!included.has(saved.key) || saved.errors.length) continue
      const candidate = { ...saved, _contents: new Map() }
      for (const file of saved.files) {
        const source = safeStagingPath(stagingDir, saved.key + '/' + file.path)
        let buffer
        try {
          const stat = fs.lstatSync(source)
          if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('not a file')
          buffer = fs.readFileSync(source)
        } catch { throw new AiError(410, 'staging_missing', '导入暂存文件缺失，请重新上传预检。') }
        if (toHash(buffer) !== file.sha256) throw new AiError(410, 'staging_changed', '导入暂存内容摘要不匹配，请重新上传预检。')
        candidate._contents.set(file.path, buffer)
      }
      let decision = input.decisions?.[saved.key] ?? 'auto'
      if (!['auto', 'skip', 'install', 'revision', 'copy'].includes(decision)) throw new AiError(400, 'invalid_decision', '冲突处理方式无效。')
      const existing = db.get('SELECT * FROM ai_skills WHERE scope=? AND owner_id=? AND name=? AND deleted_at IS NULL', scope, owner, saved.name)
      const current = existing ? rowRevision(existing.id, existing.current_revision) : null
      if (!existing && decision === 'auto') decision = 'install'
      if (existing && current?.digest === saved.digest && decision !== 'revision' && decision !== 'copy') {
        skipped.push({ key: saved.key, name: saved.name, reason: '已存在相同摘要的技能', skillId: existing.id }); continue
      }
      if (decision === 'auto' || decision === 'skip') {
        skipped.push({ key: saved.key, name: saved.name, reason: existing ? '同范围同名技能已存在，默认跳过' : '用户选择跳过', skillId: existing?.id }); continue
      }
      if (existing && decision === 'install') throw new AiError(409, 'skill_name_conflict', '同范围已存在同名技能「' + saved.name + '」；请选择安装为新修订、另存副本或跳过。', { details: { key: saved.key, name: saved.name, existingRevision: existing.current_revision } })
      if (!existing && decision === 'revision') throw new AiError(409, 'skill_missing', '技能「' + saved.name + '」已不存在，无法安装为新修订。')
      if (decision === 'revision') {
        actions.push({ kind: 'revision', candidate, skill: { id: existing.id, existing, scope, owner }, revision: existing.current_revision + 1, trigger })
        continue
      }
      let finalCandidate = candidate, finalName = candidate.name, kind = 'install'
      if (decision === 'copy' || (existing && decision !== 'revision')) {
        // auto 已在上面跳过；copy 或同名冲突下显式要求另存副本。
        if (existing && decision !== 'copy' && decision !== 'revision') throw new AiError(409, 'skill_name_conflict', '同范围已存在同名技能「' + saved.name + '」。')
        if (existing || decision === 'copy') {
          finalName = nextCopyName(candidate.name, scope, owner, reservedNames)
          finalCandidate = makeChildCandidate(candidate, finalName)
          kind = 'copy'
        }
      }
      if (reservedNames.has(finalName) || db.get('SELECT 1 FROM ai_skills WHERE scope=? AND owner_id=? AND name=? AND deleted_at IS NULL', scope, owner, finalName)) {
        finalName = nextCopyName(finalName, scope, owner, reservedNames)
        finalCandidate = makeChildCandidate(candidate, finalName)
        kind = 'copy'
      }
      reservedNames.add(finalName)
      actions.push({ kind, candidate: finalCandidate, skill: { id: newId('skl'), existing: null, scope, owner }, revision: 1, trigger })
    }
    if (!actions.length) {
      // 仅跳过也应消费一次性令牌，防止同一预览被重复确认。
      db.transaction(() => {
        const changed = db.run('UPDATE ai_skill_imports SET used_at=? WHERE token=? AND used_at IS NULL', utc(now()), token)
        if (!changed.changes) throw new AiError(410, 'import_used', '导入令牌已使用；请重新上传预检。')
      })
      try { fs.rmSync(stagingDir, { recursive: true, force: true }) } catch {}
      return { installed: [], skipped }
    }
    const time = utc(now()), written = []
    try {
      for (const action of actions) written.push(writePrepared(action))
    } catch (error) {
      for (const dir of written) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} }
      for (const action of actions) if (action.written && !written.includes(action.written)) { try { fs.rmSync(action.written, { recursive: true, force: true }) } catch {} }
      throw error
    }
    let installed = []
    try {
      installed = db.transaction(() => {
        const changed = db.run('UPDATE ai_skill_imports SET used_at=? WHERE token=? AND used_at IS NULL AND expires_at>?', utc(now()), token, utc(now()))
        if (!changed.changes) throw new AiError(410, 'import_used', '导入令牌已使用或已过期；请重新预检。')
        return actions.map(action => persistPrepared(action, time))
      })
    } catch (error) {
      for (const dir of written) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} }
      throw error
    }
    try { fs.rmSync(stagingDir, { recursive: true, force: true }) } catch {}
    return { installed, skipped }
  }

  async function create({ scope, ownerId, name, description, body = '', trigger, extra }) {
    const owner = normalizeOwner(scope, ownerId)
    if (!name || !description) throw new AiError(400, 'invalid_skill', '创建技能需要 name 与 description。')
    const markdown = buildMarkdown({ name: String(name).trim(), description: String(description).trim(), body, extra })
    const entries = [{ path: String(name).trim() + '/SKILL.md', data: Buffer.from(markdown, 'utf8') }]
    const previewed = await preview({ scope, ownerId: owner, entries, source: 'created' })
    if (previewed.items[0]?.errors.length) throw new AiError(422, 'invalid_skill', previewed.items[0].errors.join(' '))
    if (trigger !== undefined && !['always', 'manual', 'auto'].includes(trigger)) throw new AiError(400, 'invalid_trigger', '触发方式无效。')
    const result = await confirm(previewed.token, { scope, ownerId: owner, include: [previewed.items[0].key], decisions: { [previewed.items[0].key]: 'install' }, trigger })
    return get(result.installed[0].skillId)
  }

  function requireSkill(id) {
    const row = db.get('SELECT * FROM ai_skills WHERE id=? AND deleted_at IS NULL', id)
    if (!row) throw new AiError(404, 'not_found', '技能不存在或已删除。')
    return row
  }

  function effectiveCandidate(row, revisionRow, trigger, reason, pinnedRevision = null) {
    return {
      id: row.id, skillId: row.id, name: row.name, description: revisionRow.description, digest: revisionRow.digest,
      scope: row.scope, ownerId: row.owner_id, source: row.source, revision: revisionRow.revision,
      trigger, availableTrigger: trigger, pinnedRevision: pinnedRevision ?? null,
      sourceLabel: row.scope === 'builtin' ? '内置' : row.scope === 'global' ? '全局' : row.scope === 'project' ? '项目' : '本会话',
      builtin: row.scope === 'builtin',
      metadata: manifestOf(revisionRow).metadata || null,
      warnings: manifestOf(revisionRow).warnings || []
    }
  }

  function bindingsFor(skillId, ctx) {
    return {
      thread: ctx.tid ? db.get("SELECT * FROM ai_skill_bindings WHERE scope='thread' AND owner_id=? AND skill_id=?", ctx.tid, skillId) : null,
      project: ctx.pid ? db.get("SELECT * FROM ai_skill_bindings WHERE scope='project' AND owner_id=? AND skill_id=?", String(ctx.pid), skillId) : null,
      global: db.get("SELECT * FROM ai_skill_bindings WHERE scope='global' AND owner_id='' AND skill_id=?", skillId),
      builtin: db.get("SELECT * FROM ai_skill_bindings WHERE scope='builtin' AND owner_id='' AND skill_id=?", skillId)
    }
  }
  function chooseBinding(bindings) {
    if (bindings.project?.trigger === 'always') return bindings.project
    return bindings.thread || bindings.project || bindings.global || bindings.builtin || null
  }

  function resolveEffective({ pid, vid, tid = null }) {
    if (tid) {
      const thread = db.get('SELECT id,project_id,version_id FROM ai_threads WHERE id=?', tid)
      if (!thread || thread.project_id !== pid || thread.version_id !== vid) throw new AiError(403, 'scope_mismatch', '会话不属于当前项目版本。')
    }
    const rows = db.all("SELECT * FROM ai_skills WHERE deleted_at IS NULL AND (scope='global' OR scope='builtin' OR (scope='project' AND owner_id=?) OR (scope='thread' AND owner_id=?))", String(pid), tid || '')
    const priority = { thread: 4, project: 3, global: 2, builtin: 1 }
    rows.sort((a, b) => (priority[b.scope] - priority[a.scope]) || b.updated_at.localeCompare(a.updated_at) || a.name.localeCompare(b.name))
    const chosen = new Map(), disabled = []
    for (const row of rows) {
      if (chosen.has(row.name)) continue // 同名高优先级条目已经决定，包括禁用的占位项
      const revisionRow = rowRevision(row.id, row.current_revision)
      if (!revisionRow) { chosen.set(row.name, null); continue }
      const bindings = bindingsFor(row.id, { pid, tid })
      const binding = chooseBinding(bindings)
      const defaultTrigger = row.scope === 'builtin' ? (BUILTIN_TRIGGERS[row.name] || 'auto') : 'manual'
      const trigger = binding?.trigger || defaultTrigger
      if (trigger === 'disabled') {
        chosen.set(row.name, null)
        disabled.push({ id: row.id, name: row.name, scope: row.scope, reason: binding ? 'disabled' : 'default' })
        continue
      }
      let revision = row.current_revision
      if (binding?.pinned_revision && rowRevision(row.id, binding.pinned_revision)) revision = binding.pinned_revision
      const pinnedRow = revision === row.current_revision ? revisionRow : rowRevision(row.id, revision)
      const candidate = effectiveCandidate(row, pinnedRow, trigger, binding ? 'binding' : 'default', binding?.pinned_revision && revision === binding.pinned_revision ? revision : null)
      chosen.set(row.name, candidate)
    }
    return { candidates: [...chosen.values()].filter(Boolean), disabled, bindingsFor, chooseBinding }
  }

  function requireCandidate(ctx, skillId) {
    const effective = resolveEffective(ctx)
    const found = effective.candidates.find(item => item.id === skillId)
    if (!found) {
      const exists = db.get('SELECT scope,owner_id FROM ai_skills WHERE id=? AND deleted_at IS NULL', skillId)
      if (exists) throw new AiError(403, 'skill_out_of_scope', '该技能不在当前项目、版本或会话的可用范围内。')
      throw new AiError(404, 'not_found', '技能不存在或已删除。')
    }
    return { found, effective }
  }

  function loadSkill(ctx, skillId, forcedRevision = null) {
    const { found, effective } = requireCandidate(ctx, skillId)
    const row = requireSkill(skillId)
    const revision = forcedRevision ?? found.revision
    const revisionRow = rowRevision(skillId, revision)
    if (!revisionRow) throw new AiError(404, 'not_found', '技能修订不存在。')
    const manifest = manifestOf(revisionRow)
    return {
      ...found, revision: revisionRow.revision, digest: revisionRow.digest,
      description: revisionRow.description, body: revisionRow.body,
      files: manifest.files || [], references: manifest.references || [], warnings: manifest.warnings || [],
      metadata: manifest.metadata || null, manifest, effective: effective.candidates
    }
  }

  function readReference(ctx, skillId, revision, relativePath, { offset = 0, limit = 6000 } = {}) {
    const row = requireSkill(skillId)
    const revisionRow = rowRevision(skillId, revision)
    if (!revisionRow) throw new AiError(404, 'not_found', '技能修订不存在。')
    let normalized
    try { normalized = validateRelativePath(relativePath) } catch { throw new AiError(400, 'invalid_path', '资源路径无效，只允许技能清单内的相对路径。') }
    if (!/^(references|assets)\//.test(normalized) || !TEXT_REF_EXT.test(normalized)) throw new AiError(403, 'resource_forbidden', '只能读取已加载技能的 references 或 assets 文本资源；scripts 和其他路径不可读取。')
    const manifest = manifestOf(revisionRow)
    const entry = (manifest.files || []).find(file => file.path === normalized)
    if (!entry) throw new AiError(404, 'not_found', '该资源不在技能清单中。')
    const blob = readContentsFromDir(skillDir({ ...row, relative_dir: revisionRow.relative_dir }), [entry]).get(normalized).toString('utf8')
    offset = Math.max(0, Number.isInteger(offset) ? offset : 0)
    limit = Math.max(1, Math.min(8000, Number.isInteger(limit) ? limit : 6000))
    const slice = blob.slice(offset, offset + limit)
    return { path: normalized, offset, limit, total: blob.length, nextOffset: offset + slice.length < blob.length ? offset + slice.length : null, text: slice, truncated: offset > 0 || offset + slice.length < blob.length }
  }

  function listResources(ctx, skillId, revision) {
    const { found } = requireCandidate(ctx, skillId)
    const row = requireSkill(skillId)
    const revisionRow = rowRevision(skillId, revision ?? found.revision)
    if (!revisionRow) throw new AiError(404, 'not_found', '技能修订不存在。')
    const allowed = /^(references|assets)\//
    return (manifestOf(revisionRow).files || []).filter(file => allowed.test(file.path) && TEXT_REF_EXT.test(file.path)).map(file => ({ path: file.path, size: file.size }))
  }

  function listBindings({ pid, vid, tid = null }) {
    const effective = resolveEffective({ pid, vid, tid })
    const all = effective.candidates.map(candidate => {
      const bindings = effective.bindingsFor(candidate.id, { pid, tid })
      const binding = effective.chooseBinding(bindings)
      return {
        ...candidate,
        binding: binding ? { scope: binding.scope, ownerId: binding.owner_id, trigger: binding.trigger, pinnedRevision: binding.pinned_revision ?? null } : null,
        projectLocked: bindings.project?.trigger === 'always',
        effectiveTrigger: candidate.trigger
      }
    })
    return { skills: all, disabled: effective.disabled }
  }

  function putBinding(skillId, { scope, ownerId, trigger, pinnedRevision = null }) {
    if (!['global', 'project', 'thread'].includes(scope)) throw new AiError(400, 'invalid_scope', '绑定范围只能是 global、project 或 thread。')
    if (!['always', 'manual', 'auto', 'disabled'].includes(trigger)) throw new AiError(400, 'invalid_trigger', '触发方式无效。')
    if (scope === 'global' && ownerId !== '' && ownerId !== null && ownerId !== undefined) throw new AiError(400, 'invalid_owner', '全局绑定的 ownerId 必须为空。')
    const owner = normalizeOwner(scope, ownerId)
    requireSkill(skillId)
    if (pinnedRevision !== null && pinnedRevision !== undefined) {
      if (!Number.isInteger(pinnedRevision) || !rowRevision(skillId, pinnedRevision)) throw new AiError(400, 'invalid_revision', '指定的技能修订不存在。')
    }
    if (scope === 'thread') {
      const thread = db.get('SELECT project_id,version_id FROM ai_threads WHERE id=?', owner)
      const skill = db.get('SELECT scope,owner_id FROM ai_skills WHERE id=?', skillId)
      if (skill.scope === 'project' && skill.owner_id !== String(thread.project_id)) throw new AiError(403, 'skill_out_of_scope', '不能把其他项目的技能绑定到本会话。')
      if (skill.scope === 'thread' && skill.owner_id !== owner) throw new AiError(403, 'skill_out_of_scope', '不能把其他会话的技能绑定到当前会话。')
    }
    const time = utc(now())
    db.run('INSERT INTO ai_skill_bindings(scope,owner_id,skill_id,trigger,pinned_revision,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(scope,owner_id,skill_id) DO UPDATE SET trigger=excluded.trigger,pinned_revision=excluded.pinned_revision,updated_at=excluded.updated_at',
      scope, owner, skillId, trigger, pinnedRevision ?? null, time)
    return { skillId, scope, ownerId: owner, trigger, pinnedRevision: pinnedRevision ?? null }
  }

  function deleteBinding(skillId, { scope, ownerId }) {
    if (!['global', 'project', 'thread'].includes(scope)) throw new AiError(400, 'invalid_scope', '绑定范围无效。')
    const owner = normalizeOwner(scope, ownerId)
    db.run('DELETE FROM ai_skill_bindings WHERE scope=? AND owner_id=? AND skill_id=?', scope, owner, skillId)
    return { ok: true }
  }

  function detail(id) {
    const row = requireSkill(id)
    const revisionRow = rowRevision(id, row.current_revision)
    const manifest = manifestOf(revisionRow)
    let markdown = ''
    try {
      const contents = readContentsFromDir(skillDir({ ...row, relative_dir: revisionRow.relative_dir }), manifest.files || [])
      markdown = contents.get('SKILL.md')?.toString('utf8') || ''
    } catch { markdown = '' }
    return {
      id: row.id, name: row.name, description: revisionRow.description, body: revisionRow.body,
      scope: row.scope, ownerId: row.owner_id, source: row.source, revision: row.current_revision,
      digest: revisionRow.digest, files: manifest.files || [], references: manifest.references || [],
      warnings: manifest.warnings || [], metadata: manifest.metadata || null, readonly: row.scope === 'builtin',
      createdAt: row.created_at, updatedAt: row.updated_at, markdown
    }
  }

  function listAll({ scope, ownerId, includeDeleted = false } = {}) {
    let rows = db.all('SELECT * FROM ai_skills' + (includeDeleted ? '' : ' WHERE deleted_at IS NULL') + ' ORDER BY scope,name,updated_at DESC')
    if (scope) rows = rows.filter(row => row.scope === scope && (scope === 'global' || scope === 'builtin' || row.owner_id === String(ownerId ?? '')))
    return rows.map(row => {
      const revisionRow = rowRevision(row.id, row.current_revision)
      const manifest = manifestOf(revisionRow)
      return {
        id: row.id, name: row.name, description: revisionRow?.description || '', scope: row.scope, ownerId: row.owner_id,
        source: row.source, revision: row.current_revision, digest: revisionRow?.digest || '', readonly: row.scope === 'builtin',
        deletedAt: row.deleted_at || null, files: manifest.files?.length || 0, warnings: manifest.warnings || [],
        updatedAt: row.updated_at, createdAt: row.created_at
      }
    })
  }

  function updateFile(id, { path: relativePath, content }) {
    const row = requireSkill(id)
    if (row.scope === 'builtin') throw new AiError(403, 'builtin_readonly', '内置技能只读；请先复制到全局、项目或会话范围再修改。')
    let normalized
    try { normalized = validateRelativePath(relativePath) } catch (error) { throw new AiError(400, 'invalid_path', String(error.message || error)) }
    if (typeof content !== 'string' || Buffer.byteLength(content) > SKILL_LIMITS.fileBytes) throw new AiError(413, 'file_too_large', '单个文本文件不能超过 1 MiB。')
    if (ARCHIVE_EXT.test(normalized)) throw new AiError(400, 'invalid_path', '不能把压缩包作为技能文本资源。')
    const revisionRow = rowRevision(id, row.current_revision)
    const manifest = manifestOf(revisionRow)
    const oldFiles = manifest.files || []
    const existing = oldFiles.find(file => file.path === normalized)
    if (!existing && oldFiles.length >= SKILL_LIMITS.files) throw new AiError(422, 'too_many_files', '单个技能最多保存 ' + SKILL_LIMITS.files + ' 个文件。')
    const safeRow = { ...row, relative_dir: revisionRow.relative_dir }
    const currentContents = readContentsFromDir(skillDir(safeRow), oldFiles)
    if (!existing && oldFiles.some(file => file.path.toLowerCase() === normalized.toLowerCase())) throw new AiError(409, 'path_case_conflict', '大小写不敏感的文件名已存在。')
    currentContents.set(normalized, Buffer.from(content, 'utf8'))
    const root = row.name
    const entries = [...currentContents].map(([file, buffer]) => ({ path: root + '/' + file, data: buffer }))
    const candidate = candidateFromEntries(entries, root, 'edit', row.source || 'edited')
    if (candidate.errors.length) throw new AiError(422, 'invalid_skill', candidate.errors.join(' '))
    if (candidate.name !== row.name) throw new AiError(422, 'name_mismatch', '编辑 SKILL.md 时不能修改 name；如需更名请使用“另存副本”。')
    const revision = row.current_revision + 1
    const action = { kind: 'revision', candidate, skill: { id, existing: row, scope: row.scope, owner: row.owner }, revision, trigger: undefined }
    const time = utc(now()), written = []
    let result
    try {
      written.push(writePrepared(action))
      result = db.transaction(() => persistPrepared(action, time))
    } catch (error) {
      for (const dir of written) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} }
      throw error
    }
    return get(id)
  }

  function get(id) {
    return detail(id)
  }

  function exportZip(id) {
    const row = requireSkill(id)
    const revisionRow = rowRevision(row.id, row.current_revision)
    const manifest = manifestOf(revisionRow)
    const dir = skillDir({ ...row, relative_dir: revisionRow.relative_dir })
    const contents = readContentsFromDir(dir, manifest.files || [])
    const zipped = zipSync(Object.fromEntries([...contents].map(([file, buffer]) => [row.name + '/' + file, buffer])), { level: 6 })
    return { name: row.name + '.zip', buffer: Buffer.from(zipped) }
  }

  function readTextFile(id, relativePath) {
    const row = requireSkill(id)
    const revisionRow = rowRevision(row.id, row.current_revision)
    const manifest = manifestOf(revisionRow)
    let normalized
    try { normalized = validateRelativePath(relativePath) } catch { throw new AiError(400, 'invalid_path', '技能文件路径无效。') }
    const entry = (manifest.files || []).find(file => file.path === normalized)
    if (!entry) throw new AiError(404, 'not_found', '文件不在当前技能修订清单中。')
    const buffer = readContentsFromDir(skillDir({ ...row, relative_dir: revisionRow.relative_dir }), [entry]).get(normalized)
    return { path: normalized, content: buffer.toString('utf8'), size: entry.size, sha256: entry.sha256 }
  }

  async function copy(id, { scope, ownerId, name, trigger } = {}) {
    const row = requireSkill(id)
    const targetScope = scope || (row.scope === 'builtin' ? 'global' : row.scope)
    const targetOwner = targetScope === 'global' && (ownerId === undefined || ownerId === null || ownerId === '') ? '' : normalizeOwner(targetScope, ownerId ?? row.owner_id)
    if (row.scope === targetScope && row.owner_id === targetOwner) throw new AiError(409, 'same_scope_copy', '复制目标不能与原技能范围相同；请选择新的范围或使用更名另存副本。')
    const source = detail(id)
    const revisionRow = rowRevision(id, row.current_revision)
    const manifest = manifestOf(revisionRow)
    const contents = readContentsFromDir(skillDir({ ...row, relative_dir: revisionRow.relative_dir }), manifest.files || [])
    let targetName = name && String(name).trim()
    if (targetName) {
      if (!NAME_RE.test(targetName) || targetName.length > 64) throw new AiError(400, 'invalid_name', '技能名称必须为 1–64 位小写字母、数字或单连字符。')
      if (db.get('SELECT 1 FROM ai_skills WHERE scope=? AND owner_id=? AND name=? AND deleted_at IS NULL', targetScope, targetOwner, targetName)) throw new AiError(409, 'skill_name_conflict', '目标范围已存在同名技能。')
    } else {
      targetName = source.name
      if (db.get('SELECT 1 FROM ai_skills WHERE scope=? AND owner_id=? AND name=? AND deleted_at IS NULL', targetScope, targetOwner, targetName)) targetName = nextCopyName(targetName, targetScope, targetOwner, new Set())
    }
    const childContents = new Map(contents)
    childContents.set('SKILL.md', Buffer.from(renameFrontmatter(contents.get('SKILL.md').toString('utf8'), row.name, targetName), 'utf8'))
    const entries = [...childContents].map(([file, buffer]) => ({ path: targetName + '/' + file, data: buffer }))
    const candidate = discoverCandidates(entries, row.source || 'copy')[0]
    if (candidate.errors.length) throw new AiError(422, 'invalid_skill', candidate.errors.join(' '))
    if (trigger !== undefined && !['always', 'manual', 'auto'].includes(trigger)) throw new AiError(400, 'invalid_trigger', '触发方式无效。')
    const action = { kind: 'copy', candidate, skill: { id: newId('skl'), existing: null, scope: targetScope, owner: targetOwner }, revision: 1, trigger }
    const time = utc(now())
    let result
    try { writePrepared(action); result = db.transaction(() => persistPrepared(action, time)) }
    catch (error) { if (action.written) try { fs.rmSync(action.written, { recursive: true, force: true }) } catch {}; throw error }
    return get(result.skillId)
  }

  function remove(id, { scope, ownerId, trigger } = {}) {
    const row = requireSkill(id)
    if (row.scope === 'builtin') throw new AiError(403, 'builtin_readonly', '内置技能只读，不能删除；可在项目或会话范围禁用，或复制后修改。')
    const time = utc(now())
    db.run('UPDATE ai_skills SET deleted_at=?,updated_at=? WHERE id=? AND deleted_at IS NULL', time, time, id)
    // 删除立即阻断解析；历史修订目录与绑定在清理任务中回收，未应用提案由引擎标记 stale。
    db.run('DELETE FROM ai_skill_bindings WHERE skill_id=? AND scope=? AND owner_id=?', id, row.scope, row.owner_id)
    return { ok: true, id, name: row.name, message: '技能已删除并立即禁用；历史运行中的名称、修订和摘要仍保留。' }
  }

  function removeThreadSkills(tid) {
    const rows = db.all("SELECT id FROM ai_skills WHERE scope='thread' AND owner_id=?", tid)
    for (const row of rows) {
      db.run('DELETE FROM ai_skills WHERE id=?', row.id)
      const target = path.resolve(skillsDir, row.id)
      if (target.startsWith(skillsDir + path.sep) && /^skl_[a-f0-9]+$/.test(row.id)) {
        try { fs.rmSync(target, { recursive: true, force: true }) } catch {}
      }
    }
    const imports = db.all("SELECT token,staging_dir FROM ai_skill_imports WHERE scope='thread' AND owner_id=?", tid)
    for (const item of imports) {
      const target = path.resolve(skillsDir, item.staging_dir || '.staging/' + item.token)
      if (target.startsWith(stagingRoot + path.sep)) { try { fs.rmSync(target, { recursive: true, force: true }) } catch {} }
      db.run('DELETE FROM ai_skill_imports WHERE token=?', item.token)
    }
  }

  cleanup()
  registerBuiltins()
  return {
    preview, previewZip, confirm, create, get, detail, listAll, updateFile, exportZip, copy, remove, readTextFile,
    resolveEffective, listBindings, putBinding, deleteBinding, loadSkill, readReference, listResources,
    cleanup, normalizeOwner, removeThreadSkills, skillsDir, builtinDir, LIMITS: SKILL_LIMITS
  }
}

export { validateRelativePath, buildMarkdown, renameFrontmatter }
