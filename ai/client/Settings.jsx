import React, { useEffect, useMemo, useRef, useState } from 'react'
import { apiA, apiV, errorText } from './api.js'
import { Icon, Markdown, Loading, Empty, safeHost, formatBytes, formatTime } from './ui.jsx'

const DEFAULT_PROVIDER = {
  name: '', baseUrl: '', authMode: 'none', secretRef: '', apiKey: '', defaultModel: '', isDefault: false,
  options: { contextBudget: 32000, stream: true, timeoutMs: 60000, maxSteps: 8, allowInsecure: false, headers: [] }
}
const CHECK_LABEL = { basic: '基本对话', stream: '增量流式', tool: '单次工具调用', toolResult: '工具结果回传后的下一步', structured: '结构化输出' }
const CHECK_STATUS = { pass: '通过', unsupported: '不支持', failed: '暂时失败' }

function ProviderForm({ provider, onSaved, onDeleted, notify }) {
  const isNew = !provider?.id
  const [form, setForm] = useState(() => provider ? {
    name: provider.name, baseUrl: provider.baseUrl, authMode: provider.authMode, secretRef: provider.secretRef || '', apiKey: '', defaultModel: provider.defaultModel || '', isDefault: !!provider.isDefault,
    options: { ...DEFAULT_PROVIDER.options, ...provider.options, headers: [] }, headersText: JSON.stringify(provider.options?.headers || [], null, 2),
    temperature: provider.options?.temperature ?? '', maxOutputTokens: provider.options?.maxOutputTokens ?? ''
  } : { ...DEFAULT_PROVIDER, options: { ...DEFAULT_PROVIDER.options }, headersText: '[\n]\n', temperature: '', maxOutputTokens: '' })
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [messageKind, setMessageKind] = useState('')
  const [models, setModels] = useState([]), [testResult, setTestResult] = useState(null), [testing, setTesting] = useState(''), [dirty, setDirty] = useState(false)
  const isHttp = /^http:\/\//i.test(form.baseUrl.trim())
  const set = (key, value) => { setDirty(true); setForm(previous => ({ ...previous, [key]: value })) }
  const setAuthMode = nextMode => {
    setDirty(true)
    setForm(previous => ({ ...previous, authMode: nextMode, apiKey: nextMode === 'ephemeral' ? previous.apiKey : '', secretRef: nextMode === 'env' ? previous.secretRef : '' }))
  }
  const setOption = (key, value) => { setDirty(true); setForm(previous => ({ ...previous, options: { ...previous.options, [key]: value } })) }
  useEffect(() => {
    setModels([]); setTestResult(null); setDirty(false)
    if (provider?.id) {
      let cancelled = false
      apiA('/providers/' + encodeURIComponent(provider.id) + '/capabilities?model=' + encodeURIComponent(provider.defaultModel || '')).then(value => { if (!cancelled && value.capabilities) setTestResult(value.capabilities) }).catch(() => {})
      return () => { cancelled = true }
    }
  }, [provider?.id, provider?.defaultModel])
  async function save() {
    setBusy(true); setMessage(''); setMessageKind('')
    try {
      if (isHttp && form.authMode !== 'none' && !form.options.allowInsecure) throw new Error('请确认允许通过 HTTP 发送凭据，或将地址改为 HTTPS。')
      let headers
      try { headers = JSON.parse(form.headersText || '[]') } catch { throw new Error('额外请求头必须是有效 JSON 数组，例如 [{"name":"X-Tenant","value":"demo"}]。') }
      if (!Array.isArray(headers)) throw new Error('额外请求头必须是 JSON 数组。')
      const options = {
        contextBudget: Number(form.options.contextBudget), stream: !!form.options.stream, timeoutMs: Number(form.options.timeoutMs), maxSteps: Number(form.options.maxSteps),
        allowInsecure: isHttp && (form.authMode === 'none' || !!form.options.allowInsecure), headers
      }
      if (form.temperature !== '' && form.temperature !== null) options.temperature = Number(form.temperature)
      if (form.maxOutputTokens !== '' && form.maxOutputTokens !== null) options.maxOutputTokens = Number(form.maxOutputTokens)
      const body = { name: form.name, baseUrl: form.baseUrl, authMode: form.authMode, secretRef: form.authMode === 'env' ? form.secretRef : null, defaultModel: form.defaultModel, isDefault: !!form.isDefault, options }
      if (form.authMode === 'ephemeral' && form.apiKey) body.apiKey = form.apiKey
      if (isNew && form.authMode === 'ephemeral' && !form.apiKey) throw new Error('临时内存鉴权需要输入 API Key。')
      const value = isNew ? await apiA('/providers', { method: 'POST', body }) : await apiA('/providers/' + provider.id, { method: 'PATCH', body })
      setForm(previous => ({ ...previous, apiKey: '' }))
      setDirty(false)
      setMessage('服务已保存。'); setMessageKind('ok')
      notify(value.provider, true)
    } catch (error) { setMessage(errorText(error)); setMessageKind('error') }
    finally { setBusy(false) }
  }
  async function deleteProvider() {
    if (!provider?.id) return
    if (!window.confirm('删除模型服务「' + provider.name + '」？引用它的历史会话会保留服务名称快照，但下一轮必须重新选择服务。')) return
    setBusy(true); setMessage('')
    try { const result = await apiA('/providers/' + encodeURIComponent(provider.id), { method: 'DELETE' }); onDeleted(provider.id, result); notify('已删除', true) }
    catch (error) { setMessage(errorText(error)); setMessageKind('error') }
    finally { setBusy(false) }
  }
  async function loadModels() {
    if (!provider?.id) { setMessage('请先保存服务，再获取模型列表。'); setMessageKind('info'); return }
    if (dirty) { setMessage('表单有未保存更改，请先点击“保存服务”再获取模型列表。'); setMessageKind('info'); return }
    setBusy(true); setMessage('')
    try { const value = await apiA('/providers/' + encodeURIComponent(provider.id) + '/models', { method: 'POST', body: {} }); setModels(value.models || []); setMessage('获取到 ' + (value.models?.length || 0) + ' 个模型。'); setMessageKind('ok') }
    catch (error) { setModels([]); setMessage('获取模型列表失败：' + errorText(error) + ' 仍可手动填写模型 ID。'); setMessageKind('error') }
    finally { setBusy(false) }
  }
  async function test(mode) {
    if (!provider?.id) { setMessage('请先保存服务，再测试连接。'); setMessageKind('info'); return }
    if (dirty) { setMessage('表单有未保存更改，请先点击“保存服务”再测试连接。'); setMessageKind('info'); return }
    if (!form.defaultModel.trim()) { setMessage('请先填写默认模型 ID。'); setMessageKind('error'); return }
    if (mode === 'full' && !window.confirm('完整检测会额外发送流式、工具调用、工具回传和结构化输出等合成请求，可能产生模型调用费用。继续？')) return
    setTesting(mode); setMessage('')
    try {
      const value = await apiA('/providers/' + encodeURIComponent(provider.id) + '/test', { method: 'POST', body: { model: form.defaultModel, mode } })
      setTestResult(value)
      const connected = value.checks?.basic?.status === 'pass'
      setMessage(connected ? (mode === 'full' ? '完整检测已完成。' : '连接成功。') : (value.checks?.basic?.message || '连接失败。'))
      setMessageKind(connected ? 'ok' : 'error')
    } catch (error) { setMessage(errorText(error)); setMessageKind('error') }
    finally { setTesting('') }
  }
  const checks = testResult?.checks || {}
  return <div className="settingsForm">
    <label>服务名称<input value={form.name} maxLength={60} onChange={event => set('name', event.target.value)} placeholder="例如 公司建模网关" /></label>
    <label>服务地址<input value={form.baseUrl} onChange={event => set('baseUrl', event.target.value)} placeholder="http://127.0.0.1:11434/v1" autoCapitalize="off" spellCheck="false" /><small>填写 OpenAI 兼容 Base URL。本机和内网可用 HTTP。</small></label>
    <div className="formRow2">
      <label>鉴权方式<select value={form.authMode} onChange={event => setAuthMode(event.target.value)}><option value="none">无鉴权</option><option value="env">环境变量</option><option value="ephemeral">API Key</option></select></label>
      <label>默认模型 ID<input value={form.defaultModel} list="ai-provider-models" onChange={event => set('defaultModel', event.target.value)} placeholder="model-id" /></label>
      <datalist id="ai-provider-models">{models.map(model => <option key={model.id} value={model.id} />)}</datalist>
    </div>
    {form.authMode === 'env' ? <label>环境变量名<input value={form.secretRef} onChange={event => set('secretRef', event.target.value.toUpperCase())} placeholder="MODELSTUDIO_AI_COMPANY_KEY" autoCapitalize="characters" spellCheck="false" /></label> : null}
    {form.authMode === 'ephemeral' ? <label>临时 API Key<input type="password" autoComplete="new-password" value={form.apiKey} onChange={event => set('apiKey', event.target.value)} placeholder={!isNew && provider.secretConfigured ? '留空保持不变' : '请输入 API Key'} /><small>仅在本次服务进程中有效。</small></label> : null}
    {isHttp && form.authMode !== 'none' ? <label className="checkLabel"><input type="checkbox" checked={!!form.options.allowInsecure} onChange={event => setOption('allowInsecure', event.target.checked)} />允许通过 HTTP 发送凭据</label> : null}
    <details className="advancedBox"><summary>高级设置</summary>
      <div className="formRow2">
        <label>温度（可选）<input type="number" min="0" max="2" step="0.1" value={form.temperature} onChange={event => set('temperature', event.target.value)} placeholder="未配置不发送" /></label>
        <label>最大输出（可选）<input type="number" min="1" max="131072" step="1" value={form.maxOutputTokens} onChange={event => set('maxOutputTokens', event.target.value)} placeholder="未配置不发送" /></label>
        <label>上下文预算（估算 tokens）<input type="number" min="1024" max="2000000" value={form.options.contextBudget} onChange={event => setOption('contextBudget', event.target.value)} /></label>
        <label>单步超时（毫秒）<input type="number" min="1000" max="600000" value={form.options.timeoutMs} onChange={event => setOption('timeoutMs', event.target.value)} /></label>
        <label>最大步数<input type="number" min="1" max="32" value={form.options.maxSteps} onChange={event => setOption('maxSteps', event.target.value)} /></label>
        <label className="checkLabel"><input type="checkbox" checked={!!form.options.stream} onChange={event => setOption('stream', event.target.checked)} />允许流式输出</label>
      </div>
      <label>额外请求头（JSON）<textarea className="codeInput" rows={3} value={form.headersText} onChange={event => set('headersText', event.target.value)} spellCheck="false" placeholder='[{"name":"X-Tenant","value":"demo"}]' /><small>敏感请求头使用凭据引用，例如 {'{"name":"X-API-Key","secretRef":"MODELSTUDIO_AI_GATEWAY_KEY"}'}；也可写 "@service" 复用服务凭据。</small></label>
      <label className="checkLabel"><input type="checkbox" checked={!!form.isDefault} onChange={event => set('isDefault', event.target.checked)} />设为默认服务</label>
      {!isNew ? <div className="formActions">
        <button type="button" className="secondaryBtn" disabled={busy || !!testing} onClick={() => test('full')}>{testing === 'full' ? '检测中…' : '检测模型能力'}</button>
        <button type="button" className="ghostBtn dangerText push" disabled={busy || !!testing} onClick={deleteProvider}>删除服务</button>
      </div> : null}
    </details>
    <div className="formActions">
      <button type="button" className="primaryBtn" disabled={busy} onClick={save}>{busy ? '保存中…' : '保存服务'}</button>
      {!isNew ? <>
        <button type="button" className="secondaryBtn" disabled={busy || !!testing} onClick={loadModels}>获取模型</button>
        <button type="button" className="secondaryBtn" disabled={busy || !!testing} onClick={() => test('quick')}>{testing === 'quick' ? '测试中…' : '测试连接'}</button>
      </> : null}
    </div>
    {message ? <div className={'formMessage ' + messageKind} role="status">{message}</div> : null}
    {testResult ? <details className="capabilityBox">
      <summary className="capabilityHead">检测详情 <small>{testResult.model} · {formatTime(testResult.testedAt)}</small></summary>
      {Object.entries(CHECK_LABEL).map(([key, label]) => {
        const check = checks[key]
        return <div className="capabilityRow" key={key}><span>{label}</span><span className={'capStatus ' + (check?.status || 'untested')}>{check ? CHECK_STATUS[check.status] || check.status : '未测'}</span><small>{check?.message || (check?.latencyMs !== undefined ? check.latencyMs + ' ms' : '')}</small></div>
      })}
    </details> : null}
  </div>
}

export function ProvidersPanel({ notify }) {
  const [providers, setProviders] = useState([]), [selectedId, setSelectedId] = useState(null), [loading, setLoading] = useState(true), [error, setError] = useState('')
  async function refresh(preferred) {
    try {
      const value = await apiA('/providers'); setProviders(value.providers || [])
      if (preferred) setSelectedId(preferred)
      else if (selectedId !== '__new__' && !value.providers.some(item => item.id === selectedId)) setSelectedId((value.providers.find(item => item.isDefault) || value.providers[0])?.id || '__new__')
      setError('')
    } catch (failure) { setError(errorText(failure)) } finally { setLoading(false) }
  }
  useEffect(() => { refresh() }, [])
  const selected = selectedId === '__new__' ? null : providers.find(item => item.id === selectedId) || null
  const newProvider = selectedId === '__new__' ? { ...DEFAULT_PROVIDER, options: { ...DEFAULT_PROVIDER.options } } : null
  return <div className="settingsPane">
    <div className="providerChips" role="tablist" aria-label="已配置模型服务">
      {providers.map(item => <button type="button" key={item.id} role="tab" aria-selected={selectedId === item.id} className={'providerChip ' + (selectedId === item.id ? 'active' : '')} onClick={() => setSelectedId(item.id)}><span>{item.name}</span><small>{safeHost(item.baseUrl)}{item.isDefault ? ' · 默认' : ''}</small>{!item.secretConfigured ? <i className="needCred">需补凭据</i> : null}</button>)}
      <button type="button" role="tab" aria-selected={selectedId === '__new__'} className={'providerChip addChip ' + (selectedId === '__new__' ? 'active' : '')} onClick={() => setSelectedId('__new__')}><Icon name="plus" size={15} />新增服务</button>
    </div>
    {loading ? <Loading /> : error ? <div className="notice error">{error}</div> : null}
    {!loading ? <ProviderForm key={selected?.id || ((selectedId === '__new__' && providers.length === 0) ? 'new-initial' : 'new-' + providers.length)} provider={selected || (newProvider ? { ...newProvider } : null)} notify={(value, changed) => {
      if (typeof value === 'string') { if (changed) refresh() }
      else { if (value?.id) setSelectedId(value.id); if (changed) refresh(value?.id) }
      notify?.(value, changed)
    }} onDeleted={deletedId => {
      const remaining = providers.filter(item => item.id !== deletedId)
      const nextId = remaining[0]?.id || '__new__'
      setProviders(remaining)
      setSelectedId(nextId)
      refresh(nextId)
    }} /> : null}
    <div className="scopeNote"><Icon name="shield" size={15} /><span>密钥只由服务进程解析。传输密钥时请使用 HTTPS；内网或本机 HTTP 必须在上方明确允许明文传输。更换主机或凭据后，能力检测缓存自动失效。</span></div>
  </div>
}

const TRIGGER_LABEL = { always: '始终启用', auto: '自动匹配', manual: '手动 /', disabled: '已禁用' }
const SCOPE_LABEL = { builtin: '内置', global: '全局', project: '项目', thread: '本会话' }

function ImportPreview({ preview, onCancel, onConfirmed, notify }) {
  const [include, setInclude] = useState(() => new Set(preview.items.filter(item => item.errors.length === 0).map(item => item.key)))
  const [decisions, setDecisions] = useState(() => Object.fromEntries(preview.items.map(item => [item.key, item.errors.length ? 'skip' : item.conflict ? 'auto' : 'install'])))
  const [trigger, setTrigger] = useState('manual'), [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [result, setResult] = useState(null)
  const toggle = key => setInclude(previous => { const next = new Set(previous); if (next.has(key)) next.delete(key); else next.add(key); return next })
  async function confirm() {
    setBusy(true); setMessage('')
    try {
      const keys = [...include].filter(key => preview.items.find(item => item.key === key)?.errors.length === 0)
      if (!keys.length) throw new Error('请至少选择一个有效技能。')
      const chosen = Object.fromEntries(keys.map(key => [key, decisions[key] || 'install']))
      const value = await apiA('/skills/imports/' + preview.token + '/confirm', { method: 'POST', body: { scope: preview.scope, ownerId: preview.ownerId, include: keys, decisions: chosen, trigger } })
      setResult(value); notify('imported', value)
    } catch (error) { setMessage(errorText(error)) } finally { setBusy(false) }
  }
  if (result) return <div className="importPreview"><div className="importHead"><strong>导入结果</strong><span className="scopeBadge">已完成</span></div><div className="notice ok">已安装 {result.installed.length} 个技能，跳过 {result.skipped.length} 个。确认集合在同一事务中提交；旧修订与历史运行摘要仍保留。</div>{result.installed.map(item => <div className="importRow" key={item.skillId + item.revision}><b>{item.name}</b><small>修订 {item.revision} · {SCOPE_LABEL[item.scope]} · {TRIGGER_LABEL[item.trigger || 'manual']}</small></div>)}{result.skipped.map(item => <div className="importRow skipped" key={item.key}><b>{item.name}</b><small>跳过：{item.reason}</small></div>)}<button type="button" className="primaryBtn" onClick={onCancel}>关闭</button></div>
  return <div className="importPreview">
    <div className="importHead"><div><strong>导入预检</strong><small>范围：{SCOPE_LABEL[preview.scope] || preview.scope} · {preview.totals.files} 个文件 · {formatBytes(preview.totals.bytes)}</small></div><span className="scopeBadge">{preview.totals.valid}/{preview.totals.skills} 有效</span></div>
    <label>安装后的触发方式<select value={trigger} onChange={event => setTrigger(event.target.value)}><option value="manual">手动 / 选择时启用</option><option value="auto">自动匹配（由模型按需加载）</option><option value="always">始终启用</option></select></label>
    <div className="importItems">
      {preview.items.map(item => <div className={'importItem ' + (item.errors.length ? 'invalid' : '')} key={item.key}>
        <label className="importInclude"><input type="checkbox" disabled={!!item.errors.length} checked={include.has(item.key)} onChange={() => toggle(item.key)} /><div><strong>{item.name}</strong><small>{item.description || '缺少有效描述'}</small><span className="digestLine">sha256 {item.digest.slice(0, 16)}…{item.root ? ' · 根目录 ' + item.root : ' · 单文件'}</span></div></label>
        {item.errors.map((error, index) => <div className="previewError" role="alert" key={'e' + index}><Icon name="alert" size={14} />{error}</div>)}
        {item.warnings.map((warning, index) => <div className="previewWarning" key={'w' + index}>{warning}</div>)}
        {item.references?.some(ref => !ref.present) ? <div className="previewWarning">缺失引用：{item.references.filter(ref => !ref.present).map(ref => ref.path).join('、')}</div> : null}
        {!item.errors.length && item.conflict ? <div className="conflictRow"><span>{item.conflict.type === 'exists' ? '同范围已有相同摘要' : '同范围同名但内容不同'}</span><select aria-label={'冲突处理 ' + item.name} value={decisions[item.key]} onChange={event => setDecisions(previous => ({ ...previous, [item.key]: event.target.value }))}><option value="auto">默认跳过</option><option value="revision">安装为新修订</option><option value="copy">另存副本（自动改名）</option><option value="skip">跳过</option></select></div> : null}
        {!item.errors.length && !item.conflict ? <div className="conflictRow"><span>新技能</span><select aria-label={'安装方式 ' + item.name} value={decisions[item.key]} onChange={event => setDecisions(previous => ({ ...previous, [item.key]: event.target.value }))}><option value="install">安装</option><option value="copy">另存副本</option><option value="skip">跳过</option></select></div> : null}
        <details className="importFiles"><summary>{item.files.length} 个文件 · 将读取的内容预览</summary><div className="fileSnippets">{item.files.map(file => <div key={file.path}><code>{file.path}</code><small>{formatBytes(file.size)} · {file.sha256.slice(0, 10)}…</small></div>)}</div>{item.body ? <pre className="skillPreviewText">{item.body.slice(0, 1400)}{item.body.length > 1400 ? '\n… 已截断预览；完整内容按清单读取。' : ''}</pre> : null}</details>
      </div>)}
    </div>
    <div className="notice info"><Icon name="shield" size={14} />脚本只作为惰性文件保存、不会执行；不导入依赖、不访问远程链接。压缩包已拒绝路径越界、重名、符号链接、加密和疑似压缩炸弹。</div>
    {message ? <div className="formMessage error" role="alert">{message}</div> : null}
    <div className="formActions"><button type="button" className="primaryBtn" disabled={busy} onClick={confirm}>{busy ? '正在安装…' : '确认安装所选技能'}</button><button type="button" className="ghostBtn" disabled={busy} onClick={onCancel}>取消</button></div>
  </div>
}

export function SkillsPanel({ snapshot, activeThreadId, notify }) {
  const [all, setAll] = useState([]), [effective, setEffective] = useState({ skills: [], disabled: [] }), [selectedId, setSelectedId] = useState(null)
  const [detail, setDetail] = useState(null), [filePath, setFilePath] = useState('SKILL.md'), [fileContent, setFileContent] = useState(''), [fileLoading, setFileLoading] = useState(false)
  const [editing, setEditing] = useState(false), [saving, setSaving] = useState(false), [message, setMessage] = useState(''), [messageKind, setMessageKind] = useState('')
  const [importPreview, setImportPreview] = useState(null), [importScope, setImportScope] = useState('global'), [importBusy, setImportBusy] = useState(false)
  const [showCreate, setShowCreate] = useState(false), [createForm, setCreateForm] = useState({ name: '', description: '', body: '', scope: 'project', trigger: 'manual' })
  const [newPath, setNewPath] = useState(''), [showNewPath, setShowNewPath] = useState(false), [copyScope, setCopyScope] = useState('global')
  const [bindingScope, setBindingScope] = useState(activeThreadId ? 'thread' : 'project')
  const zipRef = useRef(null), folderRef = useRef(null)
  const ownerFor = scope => scope === 'global' ? '' : scope === 'project' ? String(snapshot.projectId) : (activeThreadId || '')
  function refresh(silent = false) {
    Promise.all([apiA('/skills'), apiV(snapshot, '/skills' + (activeThreadId ? '?threadId=' + encodeURIComponent(activeThreadId) : ''))]).then(([installed, resolved]) => {
      setAll(installed.skills || []); setEffective(resolved || { skills: [], disabled: [] })
      if (selectedId && !(installed.skills || []).some(item => item.id === selectedId)) { setSelectedId(null); setDetail(null) }
    }).catch(error => { if (!silent) { setMessage(errorText(error)); setMessageKind('error') } })
  }
  useEffect(() => { setSelectedId(null); setDetail(null); refresh() }, [snapshot.projectId, snapshot.versionId, activeThreadId])
  useEffect(() => {
    setBindingScope(activeThreadId ? 'thread' : 'project')
    if (!activeThreadId) {
      setImportScope(prev => prev === 'thread' ? 'project' : prev)
      setCopyScope(prev => prev === 'thread' ? 'project' : prev)
      setCreateForm(prev => prev.scope === 'thread' ? { ...prev, scope: 'project' } : prev)
    }
  }, [activeThreadId])
  useEffect(() => {
    if (folderRef.current) { folderRef.current.setAttribute('webkitdirectory', ''); folderRef.current.setAttribute('directory', '') }
  }, [showCreate, importPreview])
  function fail(error) { setMessage(errorText(error)); setMessageKind('error') }
  async function selectSkill(id) {
    setSelectedId(id); setEditing(false); setMessage(''); setDetail(null); setFilePath('SKILL.md'); setFileLoading(true)
    try { const value = await apiA('/skills/' + encodeURIComponent(id)); setDetail(value.skill); setFileContent(value.skill.markdown || ''); setCopyScope(value.skill.scope === 'builtin' || value.skill.scope === 'global' ? 'project' : 'global') }
    catch (error) { fail(error) } finally { setFileLoading(false) }
  }
  async function openFile(path) {
    if (!detail || path === filePath) return
    if (editing && !window.confirm('当前文件有未保存的编辑，切换将丢弃更改。继续？')) return
    setEditing(false); setFilePath(path); setMessage(''); setFileLoading(true)
    try {
      if (path === 'SKILL.md') setFileContent(detail.markdown || '')
      else { const value = await apiA('/skills/' + encodeURIComponent(detail.id) + '/file?path=' + encodeURIComponent(path)); setFileContent(value.file.content) }
    } catch (error) { setFileContent(''); fail(error) } finally { setFileLoading(false) }
  }
  async function exportSkillZip() {
    if (!detail) return
    try {
      const response = await apiA('/skills/' + encodeURIComponent(detail.id) + '/export', { raw: true })
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url; a.download = detail.name + '.zip'
      document.body.appendChild(a); a.click(); a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 10000)
    } catch (error) { fail(error) }
  }
  async function saveFile() {
    if (!detail) return
    if (!editing) { setEditing(true); return }
    setSaving(true); setMessage('')
    try {
      const value = await apiA('/skills/' + encodeURIComponent(detail.id), { method: 'PATCH', body: { path: filePath, content: fileContent } })
      setDetail(value.skill); setEditing(false); setFileContent(filePath === 'SKILL.md' ? value.skill.markdown || '' : fileContent); setMessage('已保存为修订 ' + value.skill.revision + '；旧修订与历史摘要保留。'); setMessageKind('ok')
      refresh(true); notify({ type: 'skillChanged', id: detail.id })
    } catch (error) { fail(error) } finally { setSaving(false) }
  }
  async function createSkill() {
    setSaving(true); setMessage('')
    try {
      const body = { ...createForm, scope: createForm.scope, ownerId: ownerFor(createForm.scope) }
      if (!body.ownerId && createForm.scope !== 'global') throw new Error('当前没有可用的项目或会话所有者。')
      const value = await apiA('/skills', { method: 'POST', body })
      setShowCreate(false); setCreateForm({ name: '', description: '', body: '', scope: 'project', trigger: 'manual' }); refresh(true); notify({ type: 'skillChanged' }); selectSkill(value.skill.id)
    } catch (error) { fail(error) } finally { setSaving(false) }
  }
  async function copySkill() {
    if (!detail) return
    const scope = copyScope; const ownerId = ownerFor(scope)
    if (scope === 'thread' && !ownerId) { fail(new Error('当前没有活动会话，不能复制到本会话。')); return }
    try { const value = await apiA('/skills/' + encodeURIComponent(detail.id) + '/copy', { method: 'POST', body: { scope, ownerId } }); refresh(true); notify({ type: 'skillChanged' }); selectSkill(value.skill.id); setMessage('已复制到' + SCOPE_LABEL[scope] + '，可以独立编辑。'); setMessageKind('ok') }
    catch (error) { fail(error) }
  }
  async function deleteSkill() {
    if (!detail) return
    const related = effective.skills.filter(item => item.id === detail.id).length
    if (!window.confirm('删除技能「' + detail.name + '」？删除后立即禁用并阻断后续资源读取；历史运行中保留名称和摘要。' + (related ? '它会从当前生效列表移除，' : '') + '未应用草稿可能需要重新生成。')) return
    try { await apiA('/skills/' + encodeURIComponent(detail.id), { method: 'DELETE' }); setSelectedId(null); setDetail(null); refresh(true); notify({ type: 'skillChanged' }); setMessage('技能已删除并立即禁用。'); setMessageKind('ok') }
    catch (error) { fail(error) }
  }
  async function changeBinding(skillId, trigger, scopeOverride) {
    const scope = scopeOverride || bindingScope
    const ownerId = scope === 'thread' ? activeThreadId : scope === 'project' ? snapshot.projectId : ''
    if (scope === 'thread' && !activeThreadId) { fail(new Error('当前没有活动会话，不能设置会话级触发。')); return }
    try {
      if (trigger === 'inherit') await apiV(snapshot, '/skills/' + encodeURIComponent(skillId) + '/binding?scope=' + scope + '&ownerId=' + encodeURIComponent(String(ownerId || '')) + '&threadId=' + encodeURIComponent(activeThreadId || ''), { method: 'DELETE' })
      else await apiV(snapshot, '/skills/' + encodeURIComponent(skillId) + '/binding', { method: 'PUT', body: { scope, ownerId: scope === 'thread' ? activeThreadId : scope === 'project' ? String(snapshot.projectId) : '', trigger, threadId: activeThreadId } })
      refresh(true); notify({ type: 'skillBinding', skillId })
    } catch (error) { fail(error) }
  }
  async function uploadFiles(fileList, single = false) {
    const files = [...fileList]; if (!files.length) return
    const scope = importScope, ownerId = ownerFor(scope)
    if (scope === 'thread' && !activeThreadId) { fail(new Error('当前没有活动会话，不能仅在本会话导入。')); return }
    setImportBusy(true); setMessage('')
    try {
      const isZip = files.length === 1 && /\.zip$/i.test(files[0].name)
      const form = new FormData()
      if (isZip) { form.append('payload', JSON.stringify({ scope, ownerId, kind: 'zip' })); form.append('file', files[0], files[0].name) }
      else {
        const paths = files.map(file => single ? file.name : (file.webkitRelativePath || file.name))
        form.append('payload', JSON.stringify({ scope, ownerId, kind: 'files', paths }))
        for (const file of files) form.append('file', file, file.name)
      }
      const value = await apiA('/skills/imports', { method: 'POST', form })
      setImportPreview({ ...value, projectId: snapshot.projectId, versionId: snapshot.versionId })
    } catch (error) { fail(error) } finally { setImportBusy(false); for (const input of [zipRef.current, folderRef.current]) if (input) input.value = '' }
  }
  const installedNames = useMemo(() => new Set(all.map(item => item.id)), [all])
  const selectedEffective = detail ? effective.skills.find(item => item.id === detail.id) : null
  return <div className="skillsPane">
    <div className="settingsIntro"><strong>Skills 管理</strong><small>标准 SKILL.md、文件夹或 ZIP。指令与文本资源渐进加载；脚本只保存不执行；版本不可变，编辑产生新修订。</small></div>
    {message ? <div className={'formMessage ' + messageKind} role={messageKind === 'error' ? 'alert' : 'status'}><span>{message}</span><button className="ghostBtn tiny" onClick={() => setMessage('')} aria-label="关闭提示">✕</button></div> : null}
    <div className="skillsToolbar">
      <label>导入范围<select value={importScope} onChange={event => setImportScope(event.target.value)}><option value="global">全局 · 所有项目</option><option value="project">本项目 · 所有版本</option>{activeThreadId ? <option value="thread">本会话 · 临时</option> : null}</select></label>
      <button type="button" className="secondaryBtn" disabled={importBusy} onClick={() => zipRef.current?.click()}><Icon name="upload" size={15} />{importBusy ? '预检中…' : '导入 ZIP / SKILL.md'}</button>
      <button type="button" className="secondaryBtn" disabled={importBusy} onClick={() => folderRef.current?.click()}><Icon name="folder" size={15} />导入文件夹</button>
      <button type="button" className="secondaryBtn" onClick={() => { setShowCreate(value => !value); setMessage('') }}><Icon name="plus" size={15} />在线新建</button>
      <input ref={zipRef} type="file" hidden accept=".zip,.md" onChange={event => uploadFiles(event.target.files, true)} />
      <input ref={folderRef} type="file" hidden multiple onChange={event => uploadFiles(event.target.files)} />
    </div>
    {importPreview ? <ImportPreview key={importPreview.token} preview={importPreview} notify={(kind, value) => { refresh(true); notify({ type: 'skillChanged' }); if (value?.installed?.[0]) selectSkill(value.installed[0].skillId) }} onCancel={() => { setImportPreview(null); refresh(true) }} /> : null}
    {showCreate ? <div className="createSkillBox">
      <div className="formHeading"><strong>在线新建技能</strong><button type="button" className="ghostBtn tiny" onClick={() => setShowCreate(false)}>收起</button></div>
      <div className="formRow2"><label>name<input value={createForm.name} onChange={event => setCreateForm({ ...createForm, name: event.target.value.toLowerCase() })} placeholder="company-modeling" spellCheck="false" /></label><label>范围<select value={createForm.scope} onChange={event => setCreateForm({ ...createForm, scope: event.target.value })}><option value="global">全局</option><option value="project">当前项目</option>{activeThreadId ? <option value="thread">本会话</option> : null}</select></label></div>
      <label>description（最多 1024 字符）<textarea rows={2} maxLength={1024} value={createForm.description} onChange={event => setCreateForm({ ...createForm, description: event.target.value })} placeholder="说明何时使用该技能，以及它会检查什么规范。" /></label>
      <label>指令正文（Markdown）<textarea className="codeInput" rows={5} value={createForm.body} onChange={event => setCreateForm({ ...createForm, body: event.target.value })} placeholder="先读取 references/…，再…" /></label>
      <label>触发方式<select value={createForm.trigger} onChange={event => setCreateForm({ ...createForm, trigger: event.target.value })}><option value="manual">手动 /</option><option value="auto">自动匹配</option><option value="always">始终启用</option></select></label>
      <button type="button" className="primaryBtn" disabled={saving} onClick={createSkill}>创建技能</button>
    </div> : null}
    <div className="effectiveBox">
      <div className="sectionHead"><h4>当前生效</h4><small>{effective.skills.length} 个技能 · {activeThreadId ? '会话' : '项目'}视图</small><select aria-label="绑定作用范围" value={bindingScope} onChange={event => setBindingScope(event.target.value)}><option value="project">项目绑定</option>{activeThreadId ? <option value="thread">仅本会话</option> : null}</select></div>
      {!effective.skills.length ? <small>当前没有生效技能。导入或在线新建后，可在这里设置触发方式。</small> : effective.skills.map(item => <div className={'effectiveRow trigger-' + item.trigger} key={item.id}>
        <button type="button" className="effectiveName" onClick={() => selectSkill(item.id)}><b>{item.name}</b><small>{item.sourceLabel} · 修订 {item.revision} · {item.description.slice(0, 56)}{item.description.length > 56 ? '…' : ''}</small></button>
        <select aria-label={item.name + ' 触发方式'} value={item.trigger} onChange={event => changeBinding(item.id, event.target.value)}><option value="always">始终启用</option><option value="auto">自动匹配</option><option value="manual">手动 /</option><option value="disabled">禁用</option>{item.binding ? <option value="inherit">恢复继承</option> : null}</select>
        {item.projectLocked && bindingScope === 'thread' ? <small className="lockHint">项目强制启用，会话不能覆盖</small> : null}
      </div>)}
      {effective.disabled?.length ? <details className="disabledList"><summary>{effective.disabled.length} 个被禁用条目（不参与候选，也不回退同名低优先级项）</summary>{effective.disabled.map(item => <div key={item.id}><b>{item.name}</b> <small>{item.id}</small><button type="button" className="ghostBtn tiny" onClick={() => changeBinding(item.id, 'manual')}>在{bindingScope === 'project' ? '项目' : '本会话'}恢复</button></div>)}</details> : null}
    </div>
    <div className="sectionHead"><h4>已安装技能</h4><small>{all.length} 个 · 内置只读</small></div>
    <div className="skillList">{all.map(item => <button type="button" key={item.id} className={'skillRow ' + (selectedId === item.id ? 'active' : '')} onClick={() => selectSkill(item.id)}><span className="skillGlyph"><Icon name={item.readonly ? 'shield' : 'file'} size={17} /></span><span className="skillRowText"><b>{item.name}</b><small>{SCOPE_LABEL[item.scope] || item.scope}{(item.scope === 'project') ? ' #' + item.ownerId : ''} · 修订 {item.revision} · {item.source}{item.readonly ? ' · 只读' : ''}</small><small className="clip">{item.description}</small></span>{item.warnings?.length ? <span className="warnDot" title="有兼容性警告"><Icon name="alert" size={14} /></span> : null}</button>)}</div>
    {selectedId && (!detail ? <Loading text="正在读取技能…" /> : <div className="skillDetail">
      <div className="detailHead"><div><strong>{detail.name}</strong><small>修订 {detail.revision} · {SCOPE_LABEL[detail.scope]} · {detail.readonly ? '只读内置' : detail.source} · 哈希 {detail.digest.slice(0, 12)}…</small></div><button type="button" className="ghostBtn tiny" aria-label="关闭技能详情" onClick={() => { setSelectedId(null); setDetail(null) }}><Icon name="close" size={14} /></button></div>
      <p className="skillDescription">{detail.description}</p>
      {detail.warnings?.length ? <div className="warningList">{detail.warnings.map((warning, index) => <div key={index}><Icon name="alert" size={14} />{warning}</div>)}</div> : null}
      <div className="skillDetailActions">
        <button type="button" className="secondaryBtn" onClick={() => { setShowNewPath(value => !value); setEditing(false) }}><Icon name="plus" size={14} />新建/编辑文件</button>
        {!detail.readonly ? <button type="button" className="secondaryBtn" onClick={saveFile} disabled={saving}>{saving ? '保存中…' : editing ? '保存为新修订' : '编辑文件'}</button> : <span className="readonlyHint"><Icon name="shield" size={14} />内置只读，先复制</span>}
        <button type="button" className="ghostBtn" onClick={exportSkillZip}><Icon name="download" size={14} />导出 ZIP</button>
        {!detail.readonly ? <button type="button" className="ghostBtn dangerText" onClick={deleteSkill}><Icon name="trash" size={14} />删除</button> : null}
      </div>
      {showNewPath ? <div className="newPathRow"><input value={newPath} onChange={event => setNewPath(event.target.value)} placeholder="references/new.md 或 assets/example.json" aria-label="新文件相对路径" /><button type="button" className="secondaryBtn" onClick={() => { if (!newPath.trim()) return; setFilePath(newPath.trim()); setFileContent(''); setEditing(true); setShowNewPath(false); setNewPath('') }}>创建空白文本</button></div> : null}
      <div className="copyRow"><label>复制到<select value={copyScope} onChange={event => setCopyScope(event.target.value)}><option value="global">全局</option><option value="project">当前项目</option>{activeThreadId ? <option value="thread">本会话</option> : null}</select></label><button type="button" className="secondaryBtn" onClick={copySkill}><Icon name="copy" size={14} />另存副本</button><small>复制后自动改名为可用名称，可独立修改触发方式。</small></div>
      {selectedEffective ? <div className="bindingInline"><small>当前生效触发：{TRIGGER_LABEL[selectedEffective.trigger]}</small><div>{['always', 'auto', 'manual', 'disabled'].map(trigger => <button type="button" key={trigger} className={'tinySeg ' + (selectedEffective.trigger === trigger ? 'active' : '')} onClick={() => changeBinding(detail.id, trigger)}>{TRIGGER_LABEL[trigger]}</button>)}</div></div> : null}
      <div className="skillEditor">
        <div className="fileTree" role="tree" aria-label="技能文件树">{detail.files.map(file => <button type="button" role="treeitem" aria-selected={filePath === file.path} key={file.path} className={(filePath === file.path ? 'active ' : '') + (/^scripts\//.test(file.path) ? 'script' : '')} onClick={() => openFile(file.path)}><Icon name="file" size={13} /><span className="clip">{file.path}</span><small>{formatBytes(file.size)}</small></button>)}</div>
        <div className="fileToolbar"><code>{filePath}</code><span>{editing ? '编辑中 · 保存生成新修订' : detail.readonly ? '只读预览' : '安全 Markdown 预览与文本编辑'}</span></div>
        {fileLoading ? <Loading /> : editing && !detail.readonly ? <textarea className="skillEditorArea codeInput" spellCheck="false" value={fileContent} onChange={event => setFileContent(event.target.value)} aria-label={'编辑 ' + filePath} /> : <div className="skillMarkdown"><Markdown text={fileContent} /></div>}
        {fileContent && /^scripts\//.test(filePath) ? <div className="notice warn"><Icon name="alert" size={14} />这是脚本的只读/惰性文本，本程序不会执行、导入或安装依赖。</div> : null}
      </div>
    </div>)}
    <div className="scopeNote"><Icon name="shield" size={15} /><span>技能是用户资料，不会获得系统权限。路径、大小写、压缩比、符号链接、YAML 标签与范围均在服务端强制校验；同名条目按会话、项目、全局、内置依次解析。</span></div>
  </div>
}
