import { randomBytes } from 'node:crypto'
import { AiError } from './errors.mjs'

export const AI_SCHEMA_VERSION = '001_ai_foundation'
export const utc = (millis = Date.now()) => new Date(millis).toISOString()
export const newId = prefix => prefix + '_' + randomBytes(12).toString('hex')
export const json = (value, fallback = null) => {
  if (value === null || value === undefined) return fallback
  try { return JSON.parse(value) } catch { return fallback }
}
export const canonical = value => JSON.stringify(value, (_, item) => {
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
  }
  return item
})

const schema = `
CREATE TABLE IF NOT EXISTS ai_migrations(
  id TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS versions_project_id_id ON versions(project_id,id);
CREATE TABLE IF NOT EXISTS ai_providers(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  base_url TEXT NOT NULL,
  auth_mode TEXT NOT NULL CHECK(auth_mode IN ('none','env','ephemeral')),
  secret_ref TEXT,
  options_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(options_json)),
  default_model TEXT,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ai_providers_one_default ON ai_providers(is_default) WHERE is_default=1;
CREATE TABLE IF NOT EXISTS ai_capabilities(
  provider_id TEXT NOT NULL REFERENCES ai_providers(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  config_fingerprint TEXT NOT NULL,
  checks_json TEXT NOT NULL CHECK(json_valid(checks_json)),
  tested_at TEXT NOT NULL,
  PRIMARY KEY(provider_id,model,config_fingerprint)
);
CREATE TABLE IF NOT EXISTS ai_threads(
  id TEXT PRIMARY KEY,
  project_id INTEGER NOT NULL,
  version_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('ask','plan','agent')),
  provider_id TEXT REFERENCES ai_providers(id) ON DELETE SET NULL,
  provider_name TEXT NOT NULL DEFAULT '',
  model TEXT,
  parent_thread_id TEXT REFERENCES ai_threads(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(project_id,version_id) REFERENCES versions(project_id,id)
);
CREATE INDEX IF NOT EXISTS ai_threads_project_version ON ai_threads(project_id,version_id,updated_at DESC);
CREATE TABLE IF NOT EXISTS ai_runs(
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES ai_threads(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL UNIQUE,
  base_revision INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('ask','plan','agent')),
  model_snapshot TEXT NOT NULL CHECK(json_valid(model_snapshot)),
  context_manifest TEXT NOT NULL CHECK(json_valid(context_manifest)),
  status TEXT NOT NULL CHECK(status IN ('queued','running','completed','cancelled','failed','interrupted')),
  error_code TEXT,
  error_message TEXT,
  user_message_id TEXT,
  assistant_message_id TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ai_runs_one_active ON ai_runs(thread_id) WHERE status IN ('queued','running');
CREATE INDEX IF NOT EXISTS ai_runs_thread ON ai_runs(thread_id,started_at);
CREATE TABLE IF NOT EXISTS ai_messages(
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES ai_threads(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES ai_runs(id) ON DELETE SET NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('user','assistant')),
  parts_json TEXT NOT NULL CHECK(json_valid(parts_json)),
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(thread_id,seq)
);
CREATE INDEX IF NOT EXISTS ai_messages_run ON ai_messages(run_id);
CREATE TABLE IF NOT EXISTS ai_skills(
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK(scope IN ('global','project','thread','builtin')),
  owner_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  current_revision INTEGER NOT NULL,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ai_skills_active_name ON ai_skills(scope,owner_id,name) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS ai_skill_revisions(
  skill_id TEXT NOT NULL REFERENCES ai_skills(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  description TEXT NOT NULL,
  digest TEXT NOT NULL,
  manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json)),
  relative_dir TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(skill_id,revision)
);
CREATE TABLE IF NOT EXISTS ai_skill_bindings(
  scope TEXT NOT NULL CHECK(scope IN ('global','project','thread','builtin')),
  owner_id TEXT NOT NULL DEFAULT '',
  skill_id TEXT NOT NULL REFERENCES ai_skills(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL CHECK(trigger IN ('always','manual','auto','disabled')),
  pinned_revision INTEGER,
  updated_at TEXT NOT NULL,
  UNIQUE(scope,owner_id,skill_id)
);
CREATE TABLE IF NOT EXISTS ai_proposals(
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES ai_proposals(id) ON DELETE SET NULL,
  base_revision INTEGER NOT NULL,
  operations_json TEXT NOT NULL CHECK(json_valid(operations_json)),
  diff_json TEXT NOT NULL CHECK(json_valid(diff_json)),
  digest TEXT NOT NULL,
  risk_json TEXT NOT NULL CHECK(json_valid(risk_json)),
  state TEXT NOT NULL CHECK(state IN ('pending','applied','discarded','superseded','stale','expired')),
  summary TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_proposals_run ON ai_proposals(run_id);
CREATE TABLE IF NOT EXISTS ai_changes(
  id TEXT PRIMARY KEY,
  project_id INTEGER NOT NULL,
  source_version_id INTEGER NOT NULL,
  target_version_id INTEGER NOT NULL,
  proposal_id TEXT UNIQUE,
  mode TEXT NOT NULL CHECK(mode IN ('current','new','restore')),
  kind TEXT NOT NULL DEFAULT 'apply' CHECK(kind IN ('apply','undo','restore')),
  before_revision INTEGER NOT NULL,
  after_revision INTEGER NOT NULL,
  before_content TEXT NOT NULL CHECK(json_valid(before_content)),
  undo_status TEXT NOT NULL DEFAULT 'available' CHECK(undo_status IN ('available','undone','expired','unavailable')),
  expires_at TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_changes_versions ON ai_changes(project_id,source_version_id,created_at DESC);
CREATE INDEX IF NOT EXISTS ai_changes_target ON ai_changes(project_id,target_version_id,created_at DESC);
CREATE TABLE IF NOT EXISTS ai_actions(
  request_id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  result_json TEXT NOT NULL CHECK(json_valid(result_json)),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_skill_imports(
  token TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  owner_id TEXT NOT NULL DEFAULT '',
  staging_dir TEXT NOT NULL,
  manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json)),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
`

export function migrateAi(sql, now = Date.now()) {
  const exists = sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_migrations'").get()
  const applied = exists && sql.prepare('SELECT 1 FROM ai_migrations WHERE id=?').get(AI_SCHEMA_VERSION)
  if (applied) return false
  sql.exec('BEGIN IMMEDIATE')
  try {
    // 所有 DDL 可重复执行；迁移标记与表在同一事务中落地。
    for (const statement of schema.split(';')) {
      const text = statement.trim()
      if (text) sql.exec(text)
    }
    sql.prepare('INSERT OR IGNORE INTO ai_migrations(id,applied_at) VALUES(?,?)').run(AI_SCHEMA_VERSION, utc(now))
    sql.exec('COMMIT')
    return true
  } catch (error) {
    try { sql.exec('ROLLBACK') } catch {}
    throw error
  }
}

export function createAiDb(sql, { now = () => Date.now() } = {}) {
  const get = (query, ...args) => sql.prepare(query).get(...args)
  const all = (query, ...args) => sql.prepare(query).all(...args)
  const run = (query, ...args) => sql.prepare(query).run(...args)
  const transaction = fn => {
    sql.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      sql.exec('COMMIT')
      return result
    } catch (error) {
      try { sql.exec('ROLLBACK') } catch {}
      throw error
    }
  }
  return { sql, get, all, run, transaction, now }
}

export function assertProjectVersion(db, pid, vid) {
  const project = db.get('SELECT id,name FROM projects WHERE id=?', pid)
  if (!project) throw new AiError(404, 'not_found', '项目不存在。')
  const version = db.get('SELECT id,project_id,name,revision,content FROM versions WHERE project_id=? AND id=?', pid, vid)
  if (!version) throw new AiError(404, 'not_found', '版本不存在或不属于该项目。')
  const content = json(version.content)
  return { project, version: { id: version.id, projectId: version.project_id, name: version.name, revision: version.revision, domains: content.domains, data: content.data } }
}

export function aiCleanup(db, nowMs = db.now()) {
  const now = utc(nowMs)
  let expiredProposals = 0, expiredUndo = 0, oldUndo = 0
  db.transaction(() => {
    expiredProposals = db.run("UPDATE ai_proposals SET state='expired' WHERE state='pending' AND expires_at<=?", now).changes
    // 为可撤销点补记剩余窗口（每版本最多 20 条、30 天），整个记录和提示共用该到期时间。
    expiredUndo = db.run("UPDATE ai_changes SET undo_status='expired' WHERE undo_status='available' AND expires_at<=?", now).changes
    const rows = db.all("SELECT id,project_id,source_version_id FROM ai_changes WHERE undo_status='available' AND kind='apply' ORDER BY created_at DESC, rowid DESC")
    const seen = new Map()
    for (const row of rows) {
      const key = row.project_id + ':' + row.source_version_id
      const limit = seen.get(key) || 0
      seen.set(key, limit + 1)
      if (limit >= 20) {
        db.run("UPDATE ai_changes SET undo_status='expired' WHERE id=?", row.id)
        oldUndo++
      }
    }
  })
  return { expiredProposals, expiredUndo, oldUndo }
}
