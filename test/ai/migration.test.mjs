import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { studio } from '../../server.mjs'
import { launchAi } from './helpers.mjs'

const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

test('首次启用 AI 前备份旧库、迁移幂等且保留已有项目与设置；后续启动不重复备份', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'modelstudio-ai-migrate-'))
  const file = join(folder, 'studio.sqlite')
  let session
  try {
    const legacy = studio(file).listen(0, '127.0.0.1')
    await once(legacy, 'listening')
    const base = 'http://127.0.0.1:' + legacy.address().port
    const created = await (await fetch(base + '/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '旧数据保留项目' }) })).json()
    assert.ok(created.id)
    const v = await (await fetch(base + '/api/projects/1/versions/1')).json()
    v.data.positions = { ...(v.data.positions || {}), Intent: { x: 12, y: 34 } }
    const saved = await fetch(base + '/api/projects/1/versions/1', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(v) })
    assert.equal(saved.status, 200)
    legacy.closeAllConnections?.()
    await new Promise(resolve => legacy.close(resolve))

    session = await launchAi({ folder, backup: true })
    let current = await (await fetch(session.base + '/api/projects/1/versions/1')).json()
    assert.equal(current.revision, 2)
    assert.deepEqual(current.data.positions.Intent, { x: 12, y: 34 })
    assert.equal(current.data.models.length, 22)
    assert.ok((await (await fetch(session.base + '/api/projects')).json()).some(project => project.name === '旧数据保留项目'))
    const backups = readdirSync(join(folder, 'backups')).filter(name => /^studio-pre-ai-.*\.sqlite$/.test(name))
    assert.equal(backups.length, 1)
    const backup = new DatabaseSync(join(folder, 'backups', backups[0]), { readOnly: true })
    assert.equal(backup.prepare("SELECT 1 FROM sqlite_master WHERE name='ai_providers'").get(), undefined)
    assert.equal(backup.prepare('SELECT count(*) AS count FROM projects').get().count, 2)
    // 备份包含迁移前同一份数据与修订。
    const backupVersion = backup.prepare('SELECT content,revision FROM versions WHERE project_id=1 AND id=1').get()
    assert.equal(backupVersion.revision, 2)
    assert.equal(JSON.parse(backupVersion.content).data.positions.Intent.x, 12)
    backup.close()
    const migrated = new DatabaseSync(file, { readOnly: true })
    const tables = migrated.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'ai_%'").all().map(row => row.name)
    assert.ok(tables.includes('ai_providers') && tables.includes('ai_skills') && tables.includes('ai_actions'))
    assert.equal(migrated.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type='table' AND name LIKE 'ai_%'").get().count, tables.length)
    assert.equal(migrated.prepare("SELECT count(*) AS count FROM ai_skills WHERE scope='builtin'").get().count, 8)
    assert.equal(migrated.prepare('SELECT count(*) AS count FROM ai_migrations').get().count, 1)
    migrated.close()

    const provider = await session.createProvider({ name: '迁移后服务', authMode: 'ephemeral', apiKey: 'migration-secret' }, 'full')
    const thread = await session.createThread(provider, 'ask')
    session.fake.enqueue({ text: '迁移后的第一轮。' })
    const run = await session.startRun(thread.id, session.runBody(provider, 'req-migrated-0001', { revision: 2, mode: 'ask', text: '你好', attachments: [] }))
    await run.text
    assert.equal((await session.apiV('/runs/' + run.runId)).value.run.status, 'completed')
    await session.close({ keepFake: true })
    await pause(5)
    session = await launchAi({ folder, fakeServer: session.fake, backup: true })
    current = await (await fetch(session.base + '/api/projects/1/versions/1')).json()
    assert.equal(current.revision, 2)
    assert.equal(readdirSync(join(folder, 'backups')).filter(name => /^studio-pre-ai-.*\.sqlite$/.test(name)).length, 1)
    assert.ok((await session.apiV('/threads/' + thread.id)).value.thread)
    assert.ok((await session.apiV('/threads/' + thread.id + '/messages')).value.items.some(item => item.parts.some(part => part.text?.includes('迁移后的第一轮'))))
    assert.equal((await session.apiA('/providers')).value.providers.length, 1)
  } finally {
    if (session) await session.close().catch(() => {})
    try { rmSync(folder, { recursive: true, force: true }) } catch {}
  }
})

test('AI 环境开关关闭或初始化失败时旧编辑器仍可打开，AI 路由返回可读的禁用说明', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'modelstudio-ai-disabled-'))
  const file = join(folder, 'studio.sqlite')
  let server
  const previous = process.env.MODELSTUDIO_AI_ENABLED
  try {
    process.env.MODELSTUDIO_AI_ENABLED = '0'
    server = studio(file, { aiDir: folder, backup: false }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    let base = 'http://127.0.0.1:' + server.address().port
    let html = await (await fetch(base + '/')).text()
    assert.equal(html.includes('"enabled":true'), false)
    assert.match(html, /name="modelstudio-ai-csrf" content="[a-f0-9]{48}"/)
    assert.equal((await fetch(base + '/api/projects/1/versions/1')).status, 200)
    let ai = await fetch(base + '/api/ai/health')
    assert.equal(ai.status, 503)
    assert.equal((await ai.json()).code, 'ai_unavailable')
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    server = null
    delete process.env.MODELSTUDIO_AI_ENABLED

    // 把 aiDir 指向普通文件，初始化必然失败；旧编辑器不应受影响。
    const blocked = join(folder, 'not-a-directory')
    writeFileSync(blocked, 'occupied')
    server = studio(file, { aiDir: blocked, backup: false }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    base = 'http://127.0.0.1:' + server.address().port
    html = await (await fetch(base + '/')).text()
    assert.equal(html.includes('"initFailed":true'), true)
    assert.equal(html.includes('"buildAvailable":false'), true)
    assert.ok(html.includes('AI 初始化失败'))
    assert.equal((await fetch(base + '/api/projects/1/versions/1')).status, 200)
    ai = await fetch(base + '/api/ai/health')
    assert.equal(ai.status, 503)
    const failure = await ai.json()
    assert.equal(failure.code, 'ai_unavailable')
    assert.equal(typeof failure.message, 'string')
    assert.equal(failure.message.length > 0, true)
    assert.equal((await fetch(base + '/api/projects/1/versions/1')).status, 200)
  } finally {
    if (previous === undefined) delete process.env.MODELSTUDIO_AI_ENABLED
    else process.env.MODELSTUDIO_AI_ENABLED = previous
    if (server) { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)) }
    try { rmSync(folder, { recursive: true, force: true }) } catch {}
  }
})
