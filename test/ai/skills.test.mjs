import test from 'node:test'
import assert from 'node:assert/strict'
import { zipSync, strToU8, unzipSync, strFromU8 } from 'fflate'
import { launchAi } from './helpers.mjs'

const encoder = new TextEncoder()
function skill(name, description, body = '先读取 references/naming.md。') {
  return '---\nname: ' + name + '\ndescription: ' + description + '\n---\n\n' + body + '\n'
}
function sampleZip() {
  return zipSync({
    'demo-skill/SKILL.md': strToU8(skill('demo-skill', '演示公司规范技能。').replace('name: demo-skill', 'name: demo-skill\ncompatibility: 需要宿主工具')),
    'demo-skill/references/naming.md': strToU8('# 命名\n使用 camelCase。'),
    'demo-skill/scripts/check.py': strToU8('print(1)'),
    'second-skill/SKILL.md': strToU8(skill('second-skill', '第二个自动技能。', '第二个技能正文。'))
  })
}
async function uploadZip(session, buffer, payload) {
  const form = new FormData()
  form.append('payload', JSON.stringify(payload))
  form.append('file', new Blob([buffer], { type: 'application/zip' }), 'skills.zip')
  return session.apiA('/skills/imports', 'POST', form)
}
const V = '/api/projects/1/versions/1/ai'

test('在线新建、导入预检与默认安装、只读内置、文件编辑修订、复制导出和删除', async () => {
  const session = await launchAi()
  try {
    const created = await session.apiA('/skills', 'POST', { scope: 'project', ownerId: '1', name: 'company-modeling', description: '检查公司字段命名规范', body: '先读取 references/naming.md，再检查模型。', trigger: 'always' })
    assert.equal(created.status, 201)
    assert.equal(created.value.skill.revision, 1)
    assert.equal(created.value.skill.readonly, false)
    let effective = await session.apiA('/skills', 'GET', undefined, { root: V })
    assert.equal(effective.value.skills.find(item => item.name === 'company-modeling').trigger, 'always')
    assert.equal(effective.value.skills.some(item => item.builtin), true)

    const preview = await uploadZip(session, sampleZip(), { scope: 'global', ownerId: '', kind: 'zip' })
    assert.equal(preview.status, 200)
    assert.equal(preview.value.items.length, 2)
    const demoPreview = preview.value.items.find(item => item.name === 'demo-skill')
    assert.equal(demoPreview.errors.length, 0)
    assert.equal(demoPreview.files.length, 3)
    assert.ok(demoPreview.warnings.some(text => text.includes('脚本')))
    assert.ok(demoPreview.warnings.some(text => text.includes('兼容')))
    assert.ok(demoPreview.warnings.some(text => text.includes('references/naming.md')) === false)
    // 无同名冲突且未指定 decisions 时，默认 auto 也必须安装而不是跳过。
    const confirmed = await session.apiA('/skills/imports/' + preview.value.token + '/confirm', 'POST', { scope: 'global', ownerId: '', trigger: 'manual' })
    assert.equal(confirmed.status, 200)
    assert.equal(confirmed.value.installed.length, 2)
    assert.equal(confirmed.value.skipped.length, 0)
    const again = await session.apiA('/skills/imports/' + preview.value.token + '/confirm', 'POST', { scope: 'global', ownerId: '', trigger: 'manual' })
    assert.ok(again.status >= 400)
    effective = await session.apiA('/skills', 'GET', undefined, { root: V })
    const demo = effective.value.skills.find(item => item.name === 'demo-skill')
    assert.equal(demo.revision, 1)
    assert.equal(demo.trigger, 'manual')
    const detail = await session.apiA('/skills/' + demo.id)
    assert.deepEqual(detail.value.skill.files.map(item => item.path).sort(), ['SKILL.md', 'references/naming.md', 'scripts/check.py'])
    assert.equal(detail.value.skill.markdown.includes('先读取 references/naming.md'), true)
    const readFile = await session.apiA('/skills/' + demo.id + '/file?path=references/naming.md')
    assert.equal(readFile.value.file.content.includes('camelCase'), true)
    const missingFile = await session.apiA('/skills/' + demo.id + '/file?path=../secret.txt')
    assert.equal(missingFile.status, 400)

    const md = skill('demo-skill', '演示公司规范技能。', '先阅读 references/naming.md 与 scripts/check.py。').replace('name: demo-skill', 'name: demo-skill\ncompatibility: 需要宿主工具')
    const patched = await session.apiA('/skills/' + demo.id, 'PATCH', { path: 'SKILL.md', content: md })
    assert.equal(patched.status, 200)
    assert.equal(patched.value.skill.revision, 2)
    assert.notEqual(patched.value.skill.digest, demo.digest)
    const script = await session.apiA('/skills/' + demo.id + '/file?path=scripts/check.py')
    assert.equal(script.value.file.content, 'print(1)')
    const binaryPath = await session.apiA('/skills/' + demo.id + '/file?path=references/naming.md')
    assert.ok(binaryPath.status === 200)
    const badPath = await session.apiA('/skills/' + demo.id + '/file?path=' + encodeURIComponent('C:\\Windows\\win.ini'))
    assert.equal(badPath.status, 400)

    const exported = await session.apiA('/skills/' + demo.id + '/export', 'GET', undefined, { rawResponse: true })
    assert.equal(exported.status, 200)
    assert.match(exported.headers.get('content-type'), /application\/zip/)
    const archive = unzipSync(new Uint8Array(await exported.arrayBuffer()))
    assert.ok(Object.keys(archive).some(name => name.endsWith('SKILL.md')))
    assert.equal(strFromU8(archive[Object.keys(archive).find(name => name.endsWith('SKILL.md'))]).includes('先阅读'), true)
    const roundtrip = await uploadZip(session, zipSync(archive), { scope: 'global', ownerId: '', kind: 'zip' })
    assert.equal(roundtrip.status, 200)
    assert.equal(roundtrip.value.items.some(item => item.errors.length), false)

    const copy = await session.apiA('/skills/' + demo.id + '/copy', 'POST', { scope: 'project', ownerId: '1', name: 'my-modeling', trigger: 'auto' })
    assert.equal(copy.status, 201)
    assert.equal(copy.value.skill.name, 'my-modeling')
    assert.equal(copy.value.skill.scope, 'project')
    assert.notEqual(copy.value.skill.id, demo.id)
    effective = await session.apiA('/skills', 'GET', undefined, { root: V })
    assert.equal(effective.value.skills.find(item => item.id === copy.value.skill.id && item.scope === 'project')?.trigger, 'auto')

    const builtins = await session.apiA('/skills', 'GET', undefined, { root: V })
    const builtin = builtins.value.skills.find(item => item.scope === 'builtin' && item.name === 'modelstudio-modeling')
    assert.equal(builtin.builtin, true)
    const patchBuiltin = await session.apiA('/skills/' + builtin.id, 'PATCH', { path: 'SKILL.md', content: md })
    assert.equal(patchBuiltin.status, 403)
    const deleteBuiltin = await session.apiA('/skills/' + builtin.id, 'DELETE')
    assert.equal(deleteBuiltin.status, 403)

    const removed = await session.apiA('/skills/' + demo.id, 'DELETE')
    assert.equal(removed.status, 200)
    assert.equal(removed.value.ok, true)
    effective = await session.apiA('/skills', 'GET', undefined, { root: V })
    assert.equal(effective.value.skills.some(item => item.id === demo.id), false)
  } finally { await session.close() }
})

test('重复导入可跳过、更新修订或复制改名；未选择不安装；同名被禁用技能不回退到内置', async () => {
  const session = await launchAi()
  try {
    const firstPreview = await uploadZip(session, sampleZip(), { scope: 'global', ownerId: '', kind: 'zip' })
    const firstConfirm = await session.apiA('/skills/imports/' + firstPreview.value.token + '/confirm', 'POST', { scope: 'global', ownerId: '', trigger: 'manual' })
    assert.equal(firstConfirm.value.installed.length, 2)
    let effective = await session.apiA('/skills', 'GET', undefined, { root: V })
    const demoSaved = effective.value.skills.find(item => item.name === 'demo-skill')
    assert.equal(demoSaved.revision, 1)
    const secondPreview = await uploadZip(session, sampleZip(), { scope: 'global', ownerId: '', kind: 'zip' })
    const demoPreview = secondPreview.value.items.find(item => item.name === 'demo-skill')
    const secondPreviewItem = secondPreview.value.items.find(item => item.name === 'second-skill')
    assert.ok(demoPreview.conflict)
    // patch exported sampling returns conflict; 精确接口形状只要求冲突存在。
    const include = secondPreview.value.items.map(item => item.key)
    const decisions = { [demoPreview.key]: 'revision', [secondPreviewItem.key]: 'skip' }
    const secondConfirm = await session.apiA('/skills/imports/' + secondPreview.value.token + '/confirm', 'POST', { scope: 'global', ownerId: '', trigger: 'manual', include, decisions })
    assert.equal(secondConfirm.status, 200)
    assert.equal(secondConfirm.value.installed.some(item => item.name === 'demo-skill' && item.revision === 2 && item.action === 'revision'), true)
    assert.equal(secondConfirm.value.installed.some(item => item.name === 'second-skill'), false)
    assert.equal(secondConfirm.value.skipped.some(item => item.name === 'second-skill'), true)
    effective = await session.apiA('/skills', 'GET', undefined, { root: V })
    assert.equal(effective.value.skills.find(item => item.name === 'demo-skill').revision, 2)
    assert.equal(effective.value.skills.find(item => item.name === 'second-skill').revision, 1)

    const thirdPreview = await uploadZip(session, sampleZip(), { scope: 'global', ownerId: '', kind: 'zip' })
    const thirdDemo = thirdPreview.value.items.find(item => item.name === 'demo-skill')
    const thirdSecond = thirdPreview.value.items.find(item => item.name === 'second-skill')
    const copied = await session.apiA('/skills/imports/' + thirdPreview.value.token + '/confirm', 'POST', {
      scope: 'global', ownerId: '', trigger: 'manual', decisions: { [thirdDemo.key]: 'copy', [thirdSecond.key]: 'revision' }
    })
    assert.equal(copied.status, 200)
    assert.equal(copied.value.installed.some(item => item.action === 'copy' && item.name !== 'demo-skill'), true)
    assert.equal(copied.value.installed.some(item => item.name === 'second-skill' && item.action === 'revision'), true)

    const defaultSkipPreview = await uploadZip(session, sampleZip(), { scope: 'global', ownerId: '', kind: 'zip' })
    const defaultSkip = await session.apiA('/skills/imports/' + defaultSkipPreview.value.token + '/confirm', 'POST', { scope: 'global', ownerId: '', trigger: 'manual' })
    assert.equal(defaultSkip.status, 200)
    assert.equal(defaultSkip.value.installed.length, 0)
    assert.equal(defaultSkip.value.skipped.length, 2)

    // 会话绑定覆盖全局技能；禁用覆盖后不错误回退到同名较低优先级。
    const thread = await session.createThread(await session.createProvider({}, 'quick'), 'ask')
    effective = await session.apiA('/skills?threadId=' + thread.id, 'GET', undefined, { root: V })
    const saved = effective.value.skills.find(item => item.name === 'demo-skill' && item.scope === 'global')
    const putAuto = await session.apiA('/skills/' + saved.id + '/binding', 'PUT', { scope: 'thread', ownerId: thread.id, threadId: thread.id, trigger: 'auto', pinnedRevision: 1 }, { root: V })
    assert.equal(putAuto.status, 200)
    effective = await session.apiA('/skills?threadId=' + thread.id, 'GET', undefined, { root: V })
    const sessionSkill = effective.value.skills.find(item => item.name === 'demo-skill')
    assert.equal(sessionSkill.trigger, 'auto')
    assert.equal(sessionSkill.revision, 1)
    const disable = await session.apiA('/skills/' + saved.id + '/binding', 'PUT', { scope: 'thread', ownerId: thread.id, threadId: thread.id, trigger: 'disabled' }, { root: V })
    assert.equal(disable.status, 200)
    effective = await session.apiA('/skills?threadId=' + thread.id, 'GET', undefined, { root: V })
    assert.equal(effective.value.skills.some(item => item.name === 'demo-skill'), false)
    assert.ok(effective.value.disabled.some(item => item.name === 'demo-skill'))
    const removeBinding = await session.apiA('/skills/' + saved.id + '/binding?scope=thread&ownerId=' + encodeURIComponent(thread.id) + '&threadId=' + encodeURIComponent(thread.id), 'DELETE', undefined, { root: V })
    assert.equal(removeBinding.status, 200)
    effective = await session.apiA('/skills?threadId=' + thread.id, 'GET', undefined, { root: V })
    assert.equal(effective.value.skills.find(item => item.name === 'demo-skill').scope, 'global')
  } finally { await session.close() }
})

test('ZIP 路径穿越、绝对路径、缺失引用和过期预检得到安全明确的拒绝', async () => {
  let now = Date.now()
  const session = await launchAi({ now: () => now })
  try {
    for (const entry of [{ '../escape.md': strToU8('SENSITIVE-CONTENT') }, { '/etc/passwd': strToU8('SENSITIVE-CONTENT') }, { 'a/../../b.txt': strToU8('SENSITIVE-CONTENT') }]) {
      const response = await uploadZip(session, zipSync(entry), { scope: 'global', ownerId: '', kind: 'zip' })
      assert.equal(response.status, 422)
      assert.equal(response.value.code, 'invalid_archive')
      assert.equal(response.value.message.includes('SENSITIVE-CONTENT'), false)
    }
    const weird = new Uint8Array([80, 75, 3, 4, 1, 2, 3, 4])
    const corrupt = await uploadZip(session, weird, { scope: 'global', ownerId: '', kind: 'zip' })
    assert.equal(corrupt.status, 422)
    assert.equal(corrupt.value.code, 'invalid_archive')
    const wrongScope = await uploadZip(session, sampleZip(), { scope: 'project', ownerId: '', kind: 'zip' })
    assert.ok([400, 404].includes(wrongScope.status))
    const missingRef = zipSync({ 'hint-skill/SKILL.md': strToU8(skill('hint-skill', '含缺失引用的技能。', '请读取 references/missing.md 了解细节。')) })
    const hintPreview = await uploadZip(session, missingRef, { scope: 'global', ownerId: '', kind: 'zip' })
    assert.equal(hintPreview.status, 200)
    assert.equal(hintPreview.value.items[0].errors.length, 0)
    assert.ok(hintPreview.value.items[0].warnings.some(text => text.includes('references/missing.md')))
    const preview = await uploadZip(session, sampleZip(), { scope: 'global', ownerId: '', kind: 'zip' })
    assert.equal(preview.status, 200)
    const changedScope = await session.apiA('/skills/imports/' + preview.value.token + '/confirm', 'POST', { scope: 'project', ownerId: '1', trigger: 'manual' })
    assert.ok([400, 403, 409, 410, 422].includes(changedScope.status))
    now += 16 * 60 * 1000
    const expired = await session.apiA('/skills/imports/' + preview.value.token + '/confirm', 'POST', { scope: 'global', ownerId: '', trigger: 'manual' })
    assert.equal(expired.status, 410)
    assert.ok(expired.value.code.includes('expired') || expired.value.message.includes('过期'))
    const effective = await session.apiA('/skills', 'GET', undefined, { root: V })
    assert.equal(effective.value.skills.some(item => item.scope === 'global'), false)
  } finally { await session.close() }
})

test('文件夹上传使用相对路径清单，可预检并确认单个 SKILL.md 技能', async () => {
  const session = await launchAi()
  try {
    const form = new FormData()
    form.append('payload', JSON.stringify({ scope: 'global', ownerId: '', kind: 'files', paths: ['folder-skill/SKILL.md', 'folder-skill/references/guide.md'] }))
    form.append('file', new Blob([encoder.encode(skill('folder-skill', '文件夹上传技能。', '阅读 references/guide.md。'))]), 'SKILL.md')
    form.append('file', new Blob([encoder.encode('# 指南\n按步骤操作。')]), 'guide.md')
    const preview = await session.apiA('/skills/imports', 'POST', form)
    assert.equal(preview.status, 200)
    assert.equal(preview.value.items.length, 1)
    assert.equal(preview.value.items[0].errors.length, 0)
    assert.equal(preview.value.items[0].files.length, 2)
    const confirm = await session.apiA('/skills/imports/' + preview.value.token + '/confirm', 'POST', { scope: 'global', ownerId: '', include: [preview.value.items[0].key], decisions: { [preview.value.items[0].key]: 'install' }, trigger: 'always' })
    assert.equal(confirm.status, 200)
    const installed = confirm.value.installed[0]
    assert.equal(installed.name, 'folder-skill')
    assert.equal(installed.trigger, 'always')
    const read = await session.apiA('/skills/' + installed.skillId + '/file?path=references/guide.md')
    assert.equal(read.value.file.content.includes('按步骤操作'), true)
  } finally { await session.close() }
})
