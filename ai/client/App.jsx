import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AssistantRuntimeProvider, useExternalStoreRuntime, ThreadPrimitive, ComposerPrimitive, useAui, useAuiState
} from '@assistant-ui/react'
import { apiA, apiV, streamRun, displayPartsFromUIMessage, errorText, ApiError } from './api.js'
import {
  Icon, Markdown, CopyButton, Loading, Empty, STATUS_LABEL, TOOL_LABEL, safeHost, formatTime, formatBytes
} from './ui.jsx'
import { ProvidersPanel, SkillsPanel } from './Settings.jsx'
import { ProposalCard, PreviewOverlay } from './proposals.jsx'

const EMPTY_SNAP = { projectId: 0, versionId: 0, revision: 1, selectedModelId: null, tab: 3, dirty: false, generation: 0, versionName: 'V1', versionNames: [], modelCatalog: [], domains: [], editEpoch: 0 }
const getBridge = () => window.ModelStudioBridge
const rid = prefix => prefix + '-' + (crypto.randomUUID?.() || (Date.now().toString(36) + Math.random().toString(36).slice(2)))
const messagesText = parts => (parts || []).filter(part => part.type === 'text').map(part => part.text || '').join('')
const TRIGGER_LABEL = { always: '始终', auto: '自动', manual: '手动', disabled: '禁用' }

function escapeRe(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }
function mentionedModels(text, catalog) {
  const found = new Set()
  for (const model of catalog || []) {
    if (!model?.name) continue
    if (/^[\x00-\x7f]+$/.test(model.name)) {
      const re = new RegExp('(?:^|\\s)@' + escapeRe(model.name) + '(?=$|[\\s，。,.!?：:；;、）)])')
      if (re.test(text)) found.add(model.id)
    } else if (text.includes('@' + model.name)) found.add(model.id)
    if (text.includes('@' + model.id)) found.add(model.id)
  }
  return [...found]
}
function threadLastUserText(tid, snapshot) {
  return apiV(snapshot, '/threads/' + encodeURIComponent(tid) + '/messages?limit=200').then(value => {
    const items = value.items || []
    for (let i = items.length - 1; i >= 0; i--) if (items[i].role === 'user') return messagesText(items[i].parts) || '继续上一轮请求'
    return ''
  })
}

function applyMention(text, model, start, caret) {
  return text.slice(0, start) + '@' + model.name + ' ' + text.slice(caret)
}

function latestPending(proposals, tid, revision) {
  return Object.values(proposals).filter(proposal => proposal.threadId === tid && proposal.state === 'pending' &&
    proposal.baseRevision === revision && Date.parse(proposal.expiresAt) > Date.now())
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] || null
}

function narrowsHistory(runs, tid, payload) {
  const scopes = Object.values(runs).filter(run => run.threadId === tid).map(run => run.historyScope).filter(Boolean)
  return scopes.some(previous => previous.providerId !== payload.providerId ||
    (payload.scope === 'selected' && (previous.scope === 'version' || previous.modelIds.some(id => !payload.modelIds.includes(id)))))
}

function MessageView({ raw, snapshot, run, proposals, running, onEdit, onRegenerate, onLocate, onPreview, onApply, onDiscard, onApplyBusy, suggestedVersionName, onContinueProposal, onConvertPlan }) {
  const [editing, setEditing] = useState(false), [draft, setDraft] = useState('')
  if (!raw) return null
  const isUser = raw.role === 'user'
  const text = messagesText(raw.parts)
  const streaming = raw.status === 'streaming'
  const failed = ['failed', 'interrupted', 'cancelled'].includes(raw.status)
  const attached = (raw.parts || []).filter(part => part.type === 'attachment')
  const refs = (raw.parts || []).find(part => part.type === 'references')?.references || []
  const startEdit = () => { setDraft(text); setEditing(true) }
  return <article className={'msg msg-' + raw.role + (failed ? ' msg-failed' : '')} data-message-id={raw.id}>
    <div className="msgMeta"><span className="msgAvatar" aria-hidden="true">{isUser ? '你' : <Icon name="spark" size={15} />}</span><span>{isUser ? '你' : 'ModelStudio 助手'}</span>{run ? <small className={'runState run-' + run.status}>{run.status === 'completed' ? '已完成' : run.status === 'running' ? '运行中' : run.status === 'cancelled' ? '已停止' : run.status === 'failed' ? '失败' : run.status === 'interrupted' ? '已中断' : run.status}</small> : null}<time>{formatTime(raw.createdAt)}</time></div>
    <div className="msgBody">
      {editing ? <div className="editMessage"><textarea value={draft} onChange={event => setDraft(event.target.value)} rows={Math.min(10, Math.max(3, draft.split('\n').length + 1))} aria-label="编辑后另存分支发送" autoFocus /><div className="editActions"><button type="button" className="primaryBtn" disabled={!draft.trim() || running} onClick={() => { setEditing(false); onEdit(raw, draft.trim()) }}>另存分支并发送</button><button type="button" className="ghostBtn" onClick={() => setEditing(false)}>取消</button><small>将创建分支会话，只复制分叉点前的可见文本；原历史完整保留。</small></div></div> : <>
        {(raw.parts || []).map((part, index) => {
          if (part.type === 'text') return part.text ? <Markdown key={index} text={part.text} /> : null
          if (part.type === 'attachment') return <details className="attachmentView" key={index}><summary><Icon name="file" size={14} /><span className="clip">{part.name}</span><small>{formatBytes(part.size)} · 已随消息发送</small></summary><pre>{part.text}</pre></details>
          if (part.type === 'references') return part.references?.length ? <div className="referenceRow" key={index}>{!isUser ? <small>模型引用</small> : <small>上下文</small>}{part.references.map(ref => {
            const exists = snapshot.modelCatalog.some(model => model.id === ref.id)
            return isUser ? <span className="refChip" key={ref.id}>@{ref.name}</span> : <button type="button" key={ref.id} className="refChip locateChip" disabled={!exists} title={exists ? '在模型画布定位 ' + ref.name : '该模型已从当前版本删除，无法定位'} onClick={() => onLocate(ref.id)}><Icon name="spark" size={12} />{ref.name}<small>{exists ? '定位' : '已删除'}</small></button>
          })}</div> : null
          if (part.type === 'tool') return <details className={'toolRecord tool-' + part.status} key={index}><summary><span className="toolState" aria-hidden="true">{part.status === 'done' ? '✓' : part.status === 'error' ? '!' : part.status === 'running' ? <span className="spinner tiny" /> : '…'}</span><b>{TOOL_LABEL[part.toolName] || part.toolName}</b><code>{part.toolName}</code><span className="clip toolSummary">{part.summary || (part.status === 'running' ? '正在执行…' : '')}</span>{part.durationMs != null ? <small>{(part.durationMs / 1000).toFixed(2)}s</small> : null}<Icon name="chevron" size={14} /></summary><div className="toolDetail"><span>状态：{part.status === 'done' ? '工具已返回（不等于已应用）' : part.status === 'error' ? '工具返回错误' : part.status === 'running' ? '执行中' : '未完成'}</span>{part.errorCode ? <span>错误码：{part.errorCode}</span> : null}<span>{part.summary}</span><small>只保存安全摘要和耗时；不保存模型内部推理、原始上游报文或完整系统提示。</small></div></details>
          if (part.type === 'error') return <div className="msgError" key={index} role="alert"><Icon name="alert" size={16} /><div><strong>{part.code === 'cancelled' ? '本轮已停止' : part.code === 'interrupted' ? '本轮已中断' : '本轮未完成'}</strong><p>{part.message}</p>{part.retryable ? <small>没有产生可应用的草稿。可重新生成；不会自动重发已显示的部分输出。</small> : null}</div></div>
          return null
        })}
        {isUser && attached.length ? <div className="attachmentCount"><Icon name="file" size={13} />{attached.length} 个文本附件</div> : null}
        {streaming ? <div className="streamingLine" role="status"><span className="typingDots"><i /><i /><i /></span>{(raw.parts || []).some(part => part.type === 'text') ? '正在继续生成…' : '正在思考并执行只读工具…'}</div> : null}
      </>}
      {!streaming && !isUser && run?.status === 'completed' && run.errorCode === 'proposal_rejected' ? <div className="notice warn"><Icon name="alert" size={14} />模型输出未通过严格校验；服务端没有创建可应用草稿，版本未改变。</div> : null}
      {!isUser && proposals?.length ? <div className="proposalStack">{proposals.map(proposal => <ProposalCard key={proposal.id} proposal={proposal} snapshot={snapshot} busy={running || onApplyBusy === proposal.id} suggestedVersionName={suggestedVersionName} onPreview={onPreview} onApply={onApply} onDiscard={onDiscard} onContinue={onContinueProposal} />)}</div> : null}
      {!editing && !streaming ? <div className="msgActions">
        <CopyButton text={text} />
        {!isUser && !running && run?.mode === 'plan' && run.status === 'completed' && text.trim() ? <button type="button" className="secondaryBtn tiny" onClick={() => onConvertPlan(text)}>转为 Agent</button> : null}
        {isUser && !running ? <button type="button" className="ghostBtn tiny" onClick={startEdit}><Icon name="edit" size={14} />编辑重发</button> : null}
        {!isUser && !running ? <button type="button" className="ghostBtn tiny" onClick={() => onRegenerate(raw)}><Icon name="refresh" size={14} />重新生成</button> : null}
      </div> : null}
    </div>
  </article>
}

function ComposerBox({ snapshot, providers, activeProviderId, activeModel, mode, setMode, scope, setScope, selectedModelIds, setSelectedModelIds, selectedSkillIds, setSelectedSkillIds, catalog, effective, attachments, setAttachments, addAttachmentFiles, running, stopping, onStop, bridge, composerApiRef, errorTextValue, setErrorTextValue, parentProposal, onRemoveContextModel }) {
  const aui = useAui()
  const composerText = useAuiState(state => state.composer?.text ?? '')
  const textareaRef = useRef(null), composingRef = useRef(false)
  const [caret, setCaret] = useState(0), [suggestionIndex, setSuggestionIndex] = useState(0), [suppressedFor, setSuppressedFor] = useState('')
  const [attachOpen, setAttachOpen] = useState(false)
  const fileRef = useRef(null)
  const selectedProvider = providers.find(item => item.id === activeProviderId) || null
  useEffect(() => {
    if (!composerApiRef) return
    composerApiRef.current = {
      setText: text => { try { aui.composer().setText(text) } catch {} },
      getText: () => composerText,
      focus: () => textareaRef.current?.focus()
    }
  }, [aui, composerApiRef, composerText])
  useEffect(() => {
    const focus = () => { requestAnimationFrame(() => textareaRef.current?.focus()) }
    const open = () => { setSuppressedFor(''); focus() }
    const prefill = event => { setSuppressedFor(''); focus(); if (event.detail?.text) requestAnimationFrame(() => { try { aui.composer().setText(event.detail.text) } catch {}; textareaRef.current?.focus() }) }
    window.addEventListener('modelstudio-ai-open', open); window.addEventListener('modelstudio-ai-focus-composer', focus); window.addEventListener('modelstudio-ai-prefill', prefill)
    return () => { window.removeEventListener('modelstudio-ai-open', open); window.removeEventListener('modelstudio-ai-focus-composer', focus); window.removeEventListener('modelstudio-ai-prefill', prefill) }
  }, [aui])
  const updateCaret = () => setCaret(textareaRef.current?.selectionStart ?? 0)
  const restoreCaret = (expectedText, nextCaret) => requestAnimationFrame(() => {
    const element = textareaRef.current
    if (!element || element.value !== expectedText) return
    element.focus()
    element.setSelectionRange(nextCaret, nextCaret)
    setCaret(nextCaret)
  })
  const before = composerText.slice(0, caret)
  const slashMatch = /(?:^|\s)\/([a-z0-9-]*)$/.exec(before), atMatch = /(?:^|\s)@([\w\u4e00-\u9fa5-]*)$/.exec(before)
  const popup = composerText === suppressedFor ? null : (slashMatch ? { type: 'skill', query: slashMatch[1], start: caret - slashMatch[1].length - 1 } : atMatch ? { type: 'model', query: atMatch[1], start: caret - atMatch[1].length - 1 } : null)
  const skillItems = popup?.type === 'skill' ? (effective.skills || []).filter(item => item.name.includes(popup.query.toLowerCase()) || item.description.toLowerCase().includes(popup.query.toLowerCase())).slice(0, 12) : []
  const modelItems = popup?.type === 'model' ? (catalog || []).filter(item => item.name.toLowerCase().includes(popup.query.toLowerCase()) || item.id.toLowerCase().includes(popup.query.toLowerCase())).slice(0, 12) : []
  const items = popup?.type === 'skill' ? skillItems : modelItems
  useEffect(() => { setSuggestionIndex(0) }, [popup?.type, popup?.query])
  const choose = item => {
    if (!popup) return
    if (popup.type === 'skill') {
      const next = composerText.slice(0, popup.start) + composerText.slice(caret)
      aui.composer().setText(next)
      if (!selectedSkillIds.includes(item.skillId)) setSelectedSkillIds([...selectedSkillIds, item.skillId])
      restoreCaret(next, popup.start)
    } else {
      const next = applyMention(composerText, item, popup.start, caret)
      aui.composer().setText(next)
      if (!selectedModelIds.includes(item.id)) setSelectedModelIds([...selectedModelIds, item.id])
      restoreCaret(next, popup.start + item.name.length + 2)
    }
    setSuppressedFor('')
  }
  const insertAtCaret = token => {
    const element = textareaRef.current; if (!element) return
    const start = element.selectionStart ?? composerText.length, end = element.selectionEnd ?? start
    const next = composerText.slice(0, start) + token + composerText.slice(end)
    aui.composer().setText(next)
    restoreCaret(next, start + token.length)
  }
  const onKeyDown = event => {
    const native = event.nativeEvent || event
    if ((composingRef.current || native.isComposing || event.keyCode === 229) && event.key === 'Enter') { event.stopPropagation(); return }
    if (popup) {
      if (event.key === 'ArrowDown' && items.length) { event.preventDefault(); event.stopPropagation(); setSuggestionIndex(index => (index + 1) % items.length); return }
      if (event.key === 'ArrowUp' && items.length) { event.preventDefault(); event.stopPropagation(); setSuggestionIndex(index => (index - 1 + items.length) % items.length); return }
      if ((event.key === 'Enter' || event.key === 'Tab') && items.length) { event.preventDefault(); event.stopPropagation(); choose(items[suggestionIndex % items.length]); return }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setSuppressedFor(composerText); return }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault(); event.stopPropagation(); textareaRef.current?.closest('form')?.requestSubmit(); return
    }
  }
  const onKeyDownCapture = event => {
    if (event.key === 'Enter' && (composingRef.current || event.nativeEvent?.isComposing || event.keyCode === 229)) { event.stopPropagation(); return }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') event.stopPropagation()
    if (['/', '@', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey) event.stopPropagation()
  }
  const addFiles = files => {
    const error = addAttachmentFiles(files)
    if (error) setErrorTextValue(error)
  }
  return <div className="composerArea">
    <div className="contextStrip">
      <span className="contextVersion" title="发送时锁定项目版本与修订号"><Icon name="cube" size={13} />{snapshot.versionName || '当前版本'} · 修订 {snapshot.revision}</span>
      <button type="button" className={'scopeToggle ' + (scope === 'version' ? 'wide' : '')} onClick={() => !running && setScope(scope === 'selected' ? 'version' : 'selected')} disabled={running} title="切换本轮上下文范围"><Icon name={scope === 'version' ? 'database' : 'spark'} size={13} />{scope === 'selected' ? '仅指定对象' : '当前版本按需读取'}<Icon name="chevron" size={12} /></button>
      {snapshot.dirty ? <span className="unsavedTag">有未保存编辑，发送前会等待保存</span> : null}
    </div>
    {parentProposal ? <div className="proposalBinding" title={parentProposal.summary}><Icon name="edit" size={13} /><span className="clip">继续修改待审草稿：{parentProposal.summary}</span></div> : null}
    {selectedModelIds.length || selectedSkillIds.length ? <div className="contextChips">
      {selectedModelIds.map(id => { const model = catalog.find(item => item.id === id); return model ? <span className="ctxChip modelChip" key={id}><Icon name="cube" size={12} />@{model.name}{!running ? <button type="button" aria-label={'移除上下文模型 ' + model.name} onClick={() => onRemoveContextModel(model)}>×</button> : null}</span> : null })}
      {selectedSkillIds.map(id => { const item = effective.skills?.find(skill => skill.id === id); return item ? <span className="ctxChip skillChip" key={id}><Icon name="file" size={12} />/{item.name}{!running ? <button type="button" aria-label={'移除本轮技能 ' + item.name} onClick={() => setSelectedSkillIds(selectedSkillIds.filter(value => value !== id))}>×</button> : null}</span> : null })}
      {scope === 'selected' && !selectedModelIds.length ? <small>未指定模型：可讨论或创建，模型不会暗中读取整个项目。</small> : null}
    </div> : null}
    {attachments.length ? <div className="attachmentTray">{attachments.map(item => <details key={item.id} className="attachmentChip"><summary><Icon name="file" size={13} /><span className="clip">{item.name}</span><small>{formatBytes(item.size)}</small><button type="button" aria-label={'移除附件 ' + item.name} onClick={event => { event.preventDefault(); setAttachments(attachments.filter(entry => entry.id !== item.id)) }}>×</button></summary><pre>{item.content}</pre></details>)}</div> : null}
    <ComposerPrimitive.Root className="composer">
      <div className="composerTop">
        <label className="miniSelect" title="对话模式"><span className="srOnly">模式</span><select value={mode} disabled={running} onChange={event => setMode(event.target.value)} aria-label="对话模式"><option value="ask">Ask · 问答</option><option value="plan">Plan · 方案</option><option value="agent">Agent · 草稿</option></select></label>
        <label className="miniModel" title="本轮选择的模型服务与模型"><span className="srOnly">模型服务</span><select value={activeProviderId} disabled={running} onChange={event => {
          const provider = providers.find(item => item.id === event.target.value); window.__setAiProviderForComposer?.(provider?.id || '', provider?.defaultModel || '')
        }} aria-label="模型服务">{providers.length ? providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>) : <option value="">未配置服务</option>}</select></label>
        <input className="miniModelInput" value={activeModel} disabled={running} onChange={event => window.__setAiModelForComposer?.(event.target.value)} placeholder="模型 ID" aria-label="模型 ID" list="ai-composer-models" spellCheck="false" />
        <datalist id="ai-composer-models">{(window.__MODELSTUDIO_AI_MODEL_OPTIONS__?.[activeProviderId] || []).map(id => <option key={id} value={id} />)}</datalist>
        <button type="button" className="iconBtn" title="模型服务设置" aria-label="打开模型服务设置" onClick={() => window.dispatchEvent(new CustomEvent('modelstudio-ai-open-settings', { detail: { tab: 'providers' } }))}><Icon name="gear" size={15} /></button>
      </div>
      {popup ? <div className="suggestions" role="listbox" aria-label={popup.type === 'skill' ? '选择技能' : '选择引用模型'}>
        <div className="suggestionsHead">{popup.type === 'skill' ? '技能 · /' : '引用当前版本模型 · @'}<span>{items.length ? '↑↓ 选择 · Enter 确认 · Esc 关闭' : '没有匹配'}</span></div>
        {items.map((item, index) => <button type="button" role="option" aria-selected={index === suggestionIndex} key={item.skillId || item.id} className={'suggestionItem ' + (index === suggestionIndex ? 'active' : '')} onMouseEnter={() => setSuggestionIndex(index)} onMouseDown={event => { event.preventDefault(); choose(item) }}>
          <span className="suggestionGlyph"><Icon name={popup.type === 'skill' ? 'file' : 'cube'} size={15} /></span>
          <span className="clip"><b>{popup.type === 'skill' ? '/' + item.name : '@' + item.name}</b><small>{popup.type === 'skill' ? (item.sourceLabel + ' · ' + TRIGGER_LABEL[item.trigger] + ' · ' + item.description) : (item.id + ' · ' + item.domain)}</small></span>
          {popup.type === 'skill' ? <span className={'triggerBadge trigger-' + item.trigger}>{TRIGGER_LABEL[item.trigger]}</span> : null}
        </button>)}
      </div> : null}
      <ComposerPrimitive.Input ref={textareaRef} className="composerInput" placeholder={mode === 'agent' ? '描述要修改的模型，或输入 / 选择技能、@ 引用模型…' : '向当前模型提问，使用 @ 引用模型、/ 选择技能…'} rows={2} maxRows={8} autoFocus={false} submitMode="enter" addAttachmentOnPaste={false}
        onKeyDown={onKeyDown} onKeyDownCapture={onKeyDownCapture} onCompositionStart={() => { composingRef.current = true }} onCompositionEnd={() => { composingRef.current = false; updateCaret() }} onSelect={updateCaret} onKeyUp={updateCaret} onClick={updateCaret} onInput={updateCaret} />
      <div className="composerBottom">
        <button type="button" className="iconBtn" title="添加文本附件（最多 3 个，每个 256 KiB）" aria-label="添加附件" onClick={() => fileRef.current?.click()}><Icon name="plus" size={16} /></button>
        <input ref={fileRef} hidden type="file" multiple accept=".md,.markdown,.txt,.json,.puml,.plantuml" onChange={event => { addFiles(event.target.files); event.target.value = '' }} />
        <button type="button" className="iconBtn textIcon" title="引用模型 @" aria-label="引用模型" onClick={() => insertAtCaret('@')}>@</button>
        <button type="button" className="iconBtn textIcon" title="选择技能 /" aria-label="选择技能" onClick={() => insertAtCaret('/')}>/</button>
        <span className="sendRange"><Icon name="shield" size={12} />{scope === 'selected' ? '仅发送所选对象' : '按需读取当前版本'} · {selectedProvider ? safeHost(selectedProvider.baseUrl) : '未选服务'}</span>
        {running ? <button type="button" className="stopBtn" onClick={onStop} disabled={stopping}><Icon name="stop" size={14} />{stopping ? '停止中…' : '停止'}</button> : <ComposerPrimitive.Send className="primaryBtn sendBtn" aria-label="发送消息"><Icon name="send" size={15} />发送</ComposerPrimitive.Send>}
      </div>
    </ComposerPrimitive.Root>
    {errorTextValue ? <div className="composerError" role="alert"><Icon name="alert" size={14} />{errorTextValue}<button type="button" className="ghostBtn tiny" onClick={() => setErrorTextValue('')} aria-label="关闭提示">✕</button></div> : null}
    <div className="composerFoot"><span>Enter 发送 · Shift+Enter 换行</span><span>输入法组合中不会发送 · 工具与历史不会自动应用修改</span></div>
  </div>
}

function HistoryView({ threads, activeThreadId, onSwitch, onNew, onChanges, onRename, onDelete }) {
  return <div className="historyView">
    <div className="subHeader"><div><strong>历史会话</strong><small>按当前项目和版本过滤 · {threads.length} 个会话</small></div><button type="button" className="ghostBtn" onClick={onChanges}>变更记录</button><button type="button" className="primaryBtn" onClick={onNew}><Icon name="plus" size={15} />新对话</button></div>
    {!threads.length ? <Empty icon="history" title="还没有历史会话">发送第一条消息后，会话会自动保存在本机 SQLite。切换版本后只显示属于当前版本的会话。</Empty> : <div className="threadList">{threads.map(item => <div className={'threadItem ' + (item.id === activeThreadId ? 'active' : '')} key={item.id}>
      <button type="button" className="threadOpen" onClick={() => onSwitch(item.id)}><span className="threadGlyph"><Icon name="history" size={16} /></span><span className="threadText"><b className="clip">{item.title}</b><small>{item.mode === 'ask' ? 'Ask' : item.mode === 'plan' ? 'Plan' : 'Agent'} · {item.model || '未选模型'} · {item.providerName || '服务'}{item.providerMissing ? '（原服务已删除）' : ''}</small><small>{formatTime(item.updatedAt)} · {item.messageCount} 条消息{item.parentThreadId ? ' · 分支会话' : ''}</small></span></button>
      <button type="button" className="iconBtn" title="重命名会话" aria-label={'重命名 ' + item.title} onClick={() => onRename(item)}><Icon name="edit" size={14} /></button>
      <button type="button" className="iconBtn dangerText" title="删除会话" aria-label={'删除 ' + item.title} onClick={() => onDelete(item)}><Icon name="trash" size={14} /></button>
    </div>)}</div>}
    <div className="historyFoot"><Icon name="shield" size={14} /><span>历史读取只显示安全文本、引用、附件和工具摘要，不重放工具或提案权限。编辑重发与重新生成会创建分支会话。</span></div>
  </div>
}

function ChangesView({ changes, snapshot, busy, onUndo, onRestore, onReturn, onOpen }) {
  return <div className="historyView">
    <div className="subHeader"><div><strong>AI 变更记录</strong><small>{snapshot.versionName} · 修订 {changes.currentRevision}</small></div></div>
    {!changes.items.length ? <Empty icon="history" title="还没有变更记录">应用草稿后可在此查看撤销点。</Empty> : <div className="changeHistory">{changes.items.map(item => {
      const isSnapshot = item.kind === 'apply' && item.mode === 'current'
      const expired = isSnapshot && (item.expired ?? (item.undoStatus === 'expired' || Date.parse(item.expiresAt) <= Date.now()))
      const state = expired ? '已到期' : item.undoStatus === 'undone' ? '已撤销' : item.canUndoInPlace ? '可撤销'
        : item.canRestoreCopy ? '可恢复副本' : '快照不可恢复'
      const title = item.kind === 'undo' ? '撤销修改' : item.kind === 'restore' ? '恢复副本'
        : item.mode === 'new' ? '应用到新版本' : '应用到当前版本'
      return <article className="changeHistoryItem" key={item.id}>
        <strong>{item.note || title}</strong>
        <small>{title} · {item.targetVersionName || snapshot.versionName} · 修订 {item.beforeRevision} → {item.afterRevision}</small>
        <small>{formatTime(item.createdAt)}{isSnapshot ? ' · ' + state + (item.expiresAt ? ' · 到期 ' + formatTime(item.expiresAt) : '') : ''}</small>
        <div className="changeHistoryActions">
          {item.canUndoInPlace && !expired ? <button type="button" className="secondaryBtn" disabled={busy} onClick={() => onUndo({ ...item, changeId: item.id, proposalSummary: item.note })}>撤销本次修改</button> : null}
          {item.canRestoreCopy && !expired ? <button type="button" className="secondaryBtn" disabled={busy} onClick={() => onRestore(item.id)}>恢复为新版本</button> : null}
          {item.canReturnToSource ? <button type="button" className="ghostBtn" disabled={busy} onClick={() => onReturn(item.sourceVersionId === snapshot.versionId ? item.targetVersionId : item.sourceVersionId)}>{item.sourceVersionId === snapshot.versionId ? '前往 ' + item.targetVersionName : '返回 ' + item.sourceVersionName}</button> : null}
          {item.proposalId && item.sourceVersionId === snapshot.versionId ? <button type="button" className="ghostBtn" onClick={() => onOpen({ id: item.proposalId })}>查看草稿</button> : null}
        </div>
      </article>
    })}</div>}
  </div>
}

function ApplyBanner({ result, snapshot, onUndo, onReturn, onContinue, onRestore, busy, restoreOffer }) {
  if (!result) return null
  const currentTarget = snapshot.versionId === result.targetVersionId
  const isNew = result.mode === 'new'
  const undone = !!result.undone
  return <div className={'applyBanner ' + (undone ? 'undone' : '')} role="status">
    <div className="applyBannerIcon"><Icon name={undone ? 'undo' : 'check'} size={17} /></div>
    <div className="applyBannerText">
      <strong>{undone ? '本次修改已撤销' : result.restoreMode ? '已从修改前快照创建新版本' : isNew ? '已应用到新版本 ' + result.targetVersionName : '已应用到 ' + (result.targetVersionName || snapshot.versionName)}</strong>
      <small>{undone ? '版本修订已前进到 ' + result.revision + '，不会倒退；原提案不能再次应用。' : isNew ? '生成修订 1 · 原版本与原会话保留 · ' + (result.proposalSummary || '') : '生成修订 ' + result.revision + (result.proposalSummary ? ' · ' + result.proposalSummary : '')}</small>
    </div>
    <div className="applyBannerActions">
      {!isNew && !undone && result.mode === 'current' ? <button type="button" className="secondaryBtn" disabled={busy} onClick={onUndo}><Icon name="undo" size={14} />{busy ? '处理中…' : '撤销本次修改'}</button> : null}
      {!isNew && !undone && result.mode === 'current' && restoreOffer ? <button type="button" className="secondaryBtn" disabled={busy} onClick={onRestore}>恢复为新版本</button> : null}
      {isNew ? (currentTarget ? <button type="button" className="secondaryBtn" onClick={() => onReturn(result.sourceVersionId)}>返回 {result.sourceVersionName || '原版本'}</button> : <button type="button" className="secondaryBtn" onClick={() => onReturn(result.targetVersionId)}>前往 {result.targetVersionName}</button>) : null}
      {isNew ? <button type="button" className="ghostBtn" onClick={onContinue}>继续编辑</button> : <button type="button" className="ghostBtn" onClick={onContinue}>关闭</button>}
    </div>
  </div>
}

function ConfirmSendModal({ pending, snapshot, providers, onCancel, onConfirm }) {
  if (!pending) return null
  const { payload } = pending
  const provider = providers.find(item => item.id === payload.providerId)
  const selected = payload.modelIds.map(id => snapshot.modelCatalog.find(model => model.id === id)?.name || id)
  return <div className="ms-modalBackdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onCancel() }}>
    <div className="ms-modal sendConfirm" role="dialog" aria-modal="true" aria-labelledby="sendConfirmTitle">
      <div className="modalHead"><div className="modalIcon"><Icon name="shield" size={19} /></div><div><h3 id="sendConfirmTitle">确认首次向外部服务发送</h3><small>{snapshot.versionName} · 修订 {snapshot.revision}</small></div></div>
      <div className="sendConfirmBody">
        {payload.parentProposalId ? <div className="notice">本轮将继续修改当前待审草稿。</div> : null}
        <dl><div><dt>服务地址</dt><dd>{provider?.name || '模型服务'}<small>{provider ? safeHost(provider.baseUrl) : ''}</small></dd></div><div><dt>模型</dt><dd>{payload.model}</dd></div><div><dt>模式</dt><dd>{payload.mode === 'ask' ? 'Ask · 只读问答' : payload.mode === 'plan' ? 'Plan · 只读方案' : 'Agent · 生成待审草稿'}</dd></div><div><dt>数据范围</dt><dd>{payload.scope === 'version' ? '当前版本按需读取' : selected.length ? '仅指定对象：' + selected.map(name => '@' + name).join('、') : '仅当前文本，不附加模型数据'}</dd></div><div><dt>技能与附件</dt><dd>{payload.skillIds.length ? payload.skillIds.map(id => '/' + (pending.skillNames?.[id] || id)).join('、') : '无手动技能'}{payload.attachments.length ? ' · 附件：' + payload.attachments.map(item => item.name).join('、') : ''}</dd></div><div><dt>随行历史</dt><dd>{pending.newContext ? '新对话，无随行历史' : '当前会话中已完成的可见对话'}</dd></div></dl>
        <div className="notice warn"><Icon name="alert" size={14} /><span>以上内容和所选范围将发送到第三方模型服务，可能产生调用费用。请勿发送不允许外传的业务资料。服务端不会发送布局坐标、其他版本、服务配置、数据库文件或未选附件。</span></div>
        <p className="confirmText">本轮草稿不会自动应用；任何版本写入都需要你之后单独确认。{provider?.baseUrl?.startsWith('http://') ? ' 该地址使用明文 HTTP，仅应在你明确授权的本机或内网环境使用。' : ''}</p>
      </div>
      <div className="modalActions"><button type="button" className="ghostBtn" onClick={onCancel}>取消</button><button type="button" className="primaryBtn" onClick={onConfirm}><Icon name="send" size={15} />确认并发送</button></div>
    </div>
  </div>
}

export default function AIApp() {
  const bridge = getBridge()
  const initial = useMemo(() => bridge?.readSelection?.() || EMPTY_SNAP, [bridge])
  const [snap, setSnap] = useState(initial)
  const [view, setView] = useState('chat'), [settingsTab, setSettingsTab] = useState('providers')
  const [providers, setProviders] = useState([]), [activeProviderId, setActiveProviderId] = useState(''), [activeModel, setActiveModel] = useState('')
  const [mode, setMode] = useState('ask'), [scope, setScope] = useState('selected')
  const [selectedModelIds, setSelectedModelIds] = useState(() => initial.selectedModelId ? [initial.selectedModelId] : [])
  const [selectedSkillIds, setSelectedSkillIds] = useState([]), [attachments, setAttachments] = useState([])
  const [threads, setThreads] = useState([]), [threadsLoading, setThreadsLoading] = useState(false)
  const [activeThreadId, setActiveThreadId] = useState(null), [thread, setThread] = useState(null), [loadingThread, setLoadingThread] = useState(false)
  const [messages, setMessages] = useState([]), [runsById, setRunsById] = useState({}), [proposals, setProposals] = useState({})
  const [effective, setEffective] = useState({ skills: [], disabled: [] }), [changes, setChanges] = useState({ items: [], currentRevision: 0 })
  const [running, setRunning] = useState(false), [stopping, setStopping] = useState(false), [resumedRunId, setResumedRunId] = useState(null)
  const [errorTextValue, setErrorTextValue] = useState(''), [uiError, setUiError] = useState(null), [notice, setNotice] = useState('')
  const [previewProposal, setPreviewProposal] = useState(null), [confirmSend, setConfirmSend] = useState(null)
  const [applyResult, setApplyResult] = useState(null), [busyProposal, setBusyProposal] = useState(null), [applyBusy, setApplyBusy] = useState(false), [restoreOffer, setRestoreOffer] = useState(null)
  const [showNewIndicator, setShowNewIndicator] = useState(false), [newMessageCount, setNewMessageCount] = useState(0)
  const [renameTarget, setRenameTarget] = useState(null), [renameValue, setRenameValue] = useState(''), [deleteTarget, setDeleteTarget] = useState(null)
  const [restoreDialog, setRestoreDialog] = useState(null), [restoreName, setRestoreName] = useState('')
  const [skillsRefreshKey, setSkillsRefreshKey] = useState(0)

  const snapRef = useRef(snap); snapRef.current = snap
  const prevSnapRef = useRef(snap)
  const epochRef = useRef(0)
  const messagesRef = useRef(messages); messagesRef.current = messages
  const activeThreadIdRef = useRef(activeThreadId); activeThreadIdRef.current = activeThreadId
  const activeThreadRef = useRef(thread); activeThreadRef.current = thread
  const runsByIdRef = useRef(runsById); runsByIdRef.current = runsById
  const proposalsRef = useRef(proposals); proposalsRef.current = proposals
  const activeRef = useRef(null), runningRef = useRef(running); runningRef.current = running
  const providersRef = useRef(providers); providersRef.current = providers
  const activeProviderIdRef = useRef(activeProviderId); activeProviderIdRef.current = activeProviderId
  const activeModelRef = useRef(activeModel); activeModelRef.current = activeModel
  const modeRef = useRef(mode); modeRef.current = mode
  const scopeRef = useRef(scope); scopeRef.current = scope
  const selectedModelIdsRef = useRef(selectedModelIds); selectedModelIdsRef.current = selectedModelIds
  const selectedSkillIdsRef = useRef(selectedSkillIds); selectedSkillIdsRef.current = selectedSkillIds
  const attachmentsRef = useRef(attachments); attachmentsRef.current = attachments
  const effectiveRef = useRef(effective); effectiveRef.current = effective
  const viewportRef = useRef(null), atBottomRef = useRef(true), forceScrollRef = useRef(true)
  const composerApiRef = useRef(null), sendHandlerRef = useRef(null), stopRef = useRef(null)
  const loadingRef = useRef(false)

  const flash = useCallback(text => { setNotice(text); setTimeout(() => setNotice(current => current === text ? '' : current), 4200) }, [])
  const resetThreadState = useCallback(() => { setActiveThreadId(null); activeThreadIdRef.current = null; setThread(null); activeThreadRef.current = null; setMessages([]); messagesRef.current = []; setRunsById({}); runsByIdRef.current = {}; setProposals({}); proposalsRef.current = {}; setResumedRunId(null); setPreviewProposal(null); setConfirmSend(null); setShowNewIndicator(false); setNewMessageCount(0) }, [])

  const startEmptyContext = useCallback((message, modelIds = []) => {
    resetThreadState()
    setScope('selected'); scopeRef.current = 'selected'
    setSelectedModelIds(modelIds); selectedModelIdsRef.current = modelIds
    setSelectedSkillIds([]); selectedSkillIdsRef.current = []
    setAttachments([]); attachmentsRef.current = []
    setEffective({ skills: [], disabled: [] })
    setErrorTextValue(''); setUiError(null)
    flash(message)
  }, [resetThreadState, flash])

  const applyMessagesPayload = useCallback(async (tid, value, snapshotForCalls = snapRef.current) => {
    if (activeThreadIdRef.current && activeThreadIdRef.current !== tid) return
    setMessages(value.items || []); messagesRef.current = value.items || []
    setRunsById(Object.fromEntries((value.runs || []).map(run => [run.id, run])))
    const ids = [...new Set((value.runs || []).flatMap(run => run.proposalIds || []))]
    if (ids.length) {
      const loaded = await Promise.all(ids.map(id => apiV(snapshotForCalls, '/proposals/' + encodeURIComponent(id)).then(response => response.proposal).catch(() => null)))
      if (activeThreadIdRef.current === tid && snapshotForCalls.versionId === snapRef.current.versionId && snapshotForCalls.projectId === snapRef.current.projectId) setProposals(previous => { const next = { ...previous }; for (const proposal of loaded) if (proposal) next[proposal.id] = proposal; return next })
    }
  }, [])

  const loadProposalsForRuns = useCallback(async (runList, snapshotForCalls = snapRef.current) => {
    const tid = activeThreadIdRef.current, epoch = epochRef.current
    const ids = [...new Set((runList || []).flatMap(run => run.proposalIds || []))]
    if (!ids.length) return
    const loaded = await Promise.all(ids.map(id => apiV(snapshotForCalls, '/proposals/' + encodeURIComponent(id)).then(response => response.proposal).catch(() => null)))
    if (epoch !== epochRef.current || tid !== activeThreadIdRef.current) return
    setProposals(previous => { const next = { ...previous }; for (const proposal of loaded) if (proposal) next[proposal.id] = proposal; return next })
  }, [])

  const refreshThreadsFor = useCallback(async (s = snapRef.current, epoch = epochRef.current) => {
    try { const value = await apiV(s, '/threads'); if (epoch !== epochRef.current) return; setThreads(value.threads || []) } catch {}
  }, [])
  const refreshEffectiveFor = useCallback(async (s = snapRef.current, tid = activeThreadIdRef.current, epoch = epochRef.current) => {
    try { const value = await apiV(s, '/skills' + (tid ? '?threadId=' + encodeURIComponent(tid) : '')); if (epoch !== epochRef.current || tid !== activeThreadIdRef.current) return; setEffective(value || { skills: [], disabled: [] }); setSelectedSkillIds(ids => ids.filter(id => (value.skills || []).some(item => item.id === id))) } catch {}
  }, [])
  const refreshChangesFor = useCallback(async (s = snapRef.current) => {
    try { const value = await apiV(s, '/changes'); if (s.projectId === snapRef.current.projectId && s.versionId === snapRef.current.versionId) setChanges(value) } catch {}
  }, [])
  useEffect(() => {
    if (!activeThreadId) refreshEffectiveFor(snapRef.current, null)
  }, [activeThreadId, refreshEffectiveFor])

  const loadProviders = useCallback(async () => {
    try { const value = await apiA('/providers'); setProviders(value.providers || []); return value.providers || [] } catch (error) { setUiError({ message: errorText(error) }); return [] }
  }, [])

  const reloadProposalsInState = useCallback(async () => {
    const runList = Object.values(runsByIdRef.current || {})
    const ids = [...new Set(runList.flatMap(run => run.proposalIds || []))]
    if (!ids.length) return
    const s = snapRef.current
    const tid = activeThreadIdRef.current, epoch = epochRef.current
    const loaded = await Promise.all(ids.map(id => apiV(s, '/proposals/' + id).then(response => response.proposal).catch(() => null)))
    if (epoch !== epochRef.current || tid !== activeThreadIdRef.current) return
    setProposals(previous => { const next = { ...previous }; for (const proposal of loaded) if (proposal) next[proposal.id] = proposal; return next })
  }, [])

  const refreshThreadAuthoritative = useCallback(async (tid = activeThreadIdRef.current, extraRunId = null, snapshotForCalls = snapRef.current) => {
    if (!tid) return null
    try {
      const [threadValue, messagesValue] = await Promise.all([apiV(snapshotForCalls, '/threads/' + encodeURIComponent(tid)), apiV(snapshotForCalls, '/threads/' + encodeURIComponent(tid) + '/messages?limit=100')])
      if (activeThreadIdRef.current !== tid) return null
      setThread(threadValue.thread); activeThreadRef.current = threadValue.thread
      await applyMessagesPayload(tid, messagesValue, snapshotForCalls)
      if (extraRunId) {
        try { const runValue = await apiV(snapshotForCalls, '/runs/' + encodeURIComponent(extraRunId)); if (activeThreadIdRef.current === tid) { setRunsById(previous => ({ ...previous, [runValue.run.id]: runValue.run })); await loadProposalsForRuns([runValue.run], snapshotForCalls) } } catch {}
      }
      return messagesValue
    } catch { return null }
  }, [applyMessagesPayload, loadProposalsForRuns])

  const loadThread = useCallback(async tid => {
    const s = snapRef.current, epoch = epochRef.current
    setLoadingThread(true); loadingRef.current = true; setErrorTextValue(''); setUiError(null)
    try {
      const [threadValue, messagesValue] = await Promise.all([apiV(s, '/threads/' + encodeURIComponent(tid)), apiV(s, '/threads/' + encodeURIComponent(tid) + '/messages?limit=100')])
      if (epoch !== epochRef.current) return
      setActiveThreadId(tid); activeThreadIdRef.current = tid
      setThread(threadValue.thread); activeThreadRef.current = threadValue.thread
      setMessages(messagesValue.items || []); messagesRef.current = messagesValue.items || []
      setRunsById(Object.fromEntries((messagesValue.runs || []).map(run => [run.id, run])))
      setProposals({})
      await loadProposalsForRuns(messagesValue.runs || [], s)
      if (epoch !== epochRef.current || activeThreadIdRef.current !== tid) return
      setMode(threadValue.thread.mode); modeRef.current = threadValue.thread.mode
      const wantedProvider = providersRef.current.find(item => item.id === threadValue.thread.providerId)
      const historyScope = (messagesValue.runs || []).findLast(run => run.historyScope)?.historyScope
      const nextScope = historyScope?.scope === 'version' ? 'version' : 'selected'
      const historyIds = (historyScope?.scope === 'selected' ? historyScope.modelIds : [])
        .filter(id => s.modelCatalog.some(model => model.id === id))
      setScope(nextScope); scopeRef.current = nextScope
      setSelectedModelIds(historyIds); selectedModelIdsRef.current = historyIds
      setSelectedSkillIds([]); selectedSkillIdsRef.current = []
      setAttachments([]); attachmentsRef.current = []
      if (wantedProvider) { setActiveProviderId(wantedProvider.id); activeProviderIdRef.current = wantedProvider.id }
      if (threadValue.thread.model) { setActiveModel(threadValue.thread.model); activeModelRef.current = threadValue.thread.model }
      else if (wantedProvider?.defaultModel) { setActiveModel(wantedProvider.defaultModel); activeModelRef.current = wantedProvider.defaultModel }
      const active = threadValue.thread.activeRun || (messagesValue.runs || []).find(run => ['queued', 'running'].includes(run.status))
      if (active) {
        activeRef.current = { runId: active.id, external: true, controller: null, threadId: tid, snapshot: s }
        setResumedRunId(active.id); setRunning(true); runningRef.current = true
      } else { activeRef.current = null; setResumedRunId(null); setRunning(false); runningRef.current = false }
      forceScrollRef.current = true
      refreshEffectiveFor(s, tid, epoch)
      setView('chat')
    } catch (error) { if (epoch === epochRef.current) setUiError({ message: errorText(error) }) }
    finally { if (epoch === epochRef.current) { setLoadingThread(false); loadingRef.current = false } }
  }, [loadProposalsForRuns, refreshEffectiveFor])

  // 首次挂载：订阅编辑器只读快照、加载服务与会话。
  useEffect(() => {
    const unsubscribe = bridge.subscribe(setSnap)
    loadProviders()
    return unsubscribe
  }, [bridge, loadProviders])

  useEffect(() => {
    const s = snapRef.current, previous = prevSnapRef.current
    if (previous && previous.versionId === s.versionId && previous.projectId === s.projectId && previous.selectedModelId !== s.selectedModelId && scopeRef.current === 'selected' && !runningRef.current && !activeThreadIdRef.current) {
      setSelectedModelIds(ids => {
        if (!s.selectedModelId) return ids
        if (ids.length === 0 || (ids.length === 1 && ids[0] === previous.selectedModelId)) return [s.selectedModelId]
        return ids
      })
    }
    prevSnapRef.current = s
  }, [snap])
  useEffect(() => {
    if (!providers.length) return
    if (!activeProviderId || !providers.some(item => item.id === activeProviderId)) {
      const fallback = providers.find(item => item.isDefault) || providers[0]
      setActiveProviderId(fallback.id); activeProviderIdRef.current = fallback.id
      setActiveModel(fallback.defaultModel || ''); activeModelRef.current = fallback.defaultModel || ''
    }
  }, [providers, activeProviderId])
  useEffect(() => {
    if (!activeProviderId) return
    let cancelled = false
    apiA('/providers/' + encodeURIComponent(activeProviderId) + '/models', { method: 'POST', body: {} }).then(value => {
      if (cancelled) return
      const ids = (value.models || []).map(item => item.id)
      window.__MODELSTUDIO_AI_MODEL_OPTIONS__ = { ...(window.__MODELSTUDIO_AI_MODEL_OPTIONS__ || {}), [activeProviderId]: ids }
      if (!activeModelRef.current && ids[0]) { setActiveModel(ids[0]); activeModelRef.current = ids[0] }
    }).catch(() => {})
    return () => { cancelled = true }
  }, [activeProviderId])
  useEffect(() => {
    if (!activeThreadRef.current || runningRef.current) return
    if (thread?.id && providers.some(item => item.id === thread.providerId) && activeProviderId !== thread.providerId) {
      setActiveProviderId(thread.providerId); activeProviderIdRef.current = thread.providerId
      setActiveModel(thread.model || providers.find(item => item.id === thread.providerId)?.defaultModel || '')
    }
  }, [thread?.id])
  useEffect(() => {
    window.__setAiProviderForComposer = (id, defaultModel) => {
      if (id === activeProviderIdRef.current || runningRef.current) return
      startEmptyContext('已切换模型服务。发送时将创建新对话。')
      refreshEffectiveFor(snapRef.current, null)
      setActiveProviderId(id); activeProviderIdRef.current = id
      setActiveModel(defaultModel || ''); activeModelRef.current = defaultModel || ''
    }
    window.__setAiModelForComposer = value => { setActiveModel(value); activeModelRef.current = value }
    return () => { delete window.__setAiProviderForComposer; delete window.__setAiModelForComposer }
  }, [startEmptyContext, refreshEffectiveFor])
  useEffect(() => {
    const onSettings = event => { setSettingsTab(event.detail?.tab || 'providers'); setView('settings') }
    const onPreview = async event => { try { const value = await apiV(snapRef.current, '/proposals/' + event.detail.proposalId); setPreviewProposal(value.proposal) } catch {} }
    const onClear = () => setPreviewProposal(null)
    window.addEventListener('modelstudio-ai-open-settings', onSettings); window.addEventListener('modelstudio-ai-show-preview', onPreview); window.addEventListener('modelstudio-ai-clear-preview', onClear)
    return () => { window.removeEventListener('modelstudio-ai-open-settings', onSettings); window.removeEventListener('modelstudio-ai-show-preview', onPreview); window.removeEventListener('modelstudio-ai-clear-preview', onClear) }
  }, [])

  // 项目/版本切换：递增代次，忽略旧响应，取消迟到运行并清空跨范围上下文。
  useEffect(() => {
    const epoch = ++epochRef.current
    epochRef.current = epoch
    const obsolete = activeRef.current
    obsolete?.controller?.abort()
    if (obsolete?.runId && obsolete.snapshot) apiV(obsolete.snapshot, '/runs/' + encodeURIComponent(obsolete.runId) + '/cancel', { method: 'POST', body: {} }).catch(() => {})
    activeRef.current = null
    setRunning(false); runningRef.current = false; setStopping(false)
    resetThreadState()
    const s = snapRef.current
    setSelectedModelIds(s.selectedModelId ? [s.selectedModelId] : [])
    setSelectedSkillIds([]); setAttachments([]); setErrorTextValue(''); setUiError(null); setNotice(''); setView('chat'); setApplyBusy(false); setBusyProposal(null); setRestoreOffer(null); setRestoreDialog(null)
    setChanges({ items: [], currentRevision: s.revision })
    setApplyResult(previous => previous && previous.projectId === s.projectId && (previous.sourceVersionId === s.versionId || previous.targetVersionId === s.versionId) ? previous : null)
    setMode('ask'); setScope('selected')
    refreshThreadsFor(s, epoch); refreshEffectiveFor(s, null, epoch); refreshChangesFor(s)
  }, [snap.projectId, snap.versionId])

  useEffect(() => {
    const s = snapRef.current
    refreshChangesFor(s)
    if (activeThreadIdRef.current && !runningRef.current) reloadProposalsInState()
  }, [snap.revision])

  // 页内刷新或断线恢复：不重放工具，只轮询服务端终态后刷新权威历史。
  useEffect(() => {
    if (!resumedRunId || !running) return
    let stopped = false, timer
    const poll = async () => {
      try {
        const s = snapRef.current
        const value = await apiV(s, '/runs/' + encodeURIComponent(resumedRunId))
        if (stopped) return
        if (!['queued', 'running'].includes(value.run.status)) {
          setRunning(false); runningRef.current = false; activeRef.current = null; setResumedRunId(null)
          await refreshThreadAuthoritative(activeThreadIdRef.current, resumedRunId, s)
          refreshThreadsFor(s, epochRef.current); refreshChangesFor(s)
          return
        }
        timer = setTimeout(poll, 1200)
      } catch { timer = setTimeout(poll, 2500) }
    }
    timer = setTimeout(poll, 500)
    return () => { stopped = true; clearTimeout(timer) }
  }, [resumedRunId, running, refreshThreadAuthoritative, refreshThreadsFor, refreshChangesFor])

  const scrollBottom = useCallback(behavior => { const element = viewportRef.current; if (!element) return; element.scrollTo({ top: element.scrollHeight, behavior: behavior || 'auto' }) }, [])
  useEffect(() => {
    if (forceScrollRef.current) { forceScrollRef.current = false; atBottomRef.current = true; setShowNewIndicator(false); setNewMessageCount(0); requestAnimationFrame(() => scrollBottom()) }
    else if (atBottomRef.current) scrollBottom()
    else if (messages.length) { setShowNewIndicator(true); setNewMessageCount(count => count + 1) }
  }, [messages, scrollBottom])
  useEffect(() => { if (forceScrollRef.current) { forceScrollRef.current = false; atBottomRef.current = true; requestAnimationFrame(() => scrollBottom()) } }, [activeThreadId, scrollBottom])
  const onViewportScroll = () => {
    const element = viewportRef.current; if (!element) return
    const bottom = element.scrollHeight - element.scrollTop - element.clientHeight < 48
    atBottomRef.current = bottom
    if (bottom) { setShowNewIndicator(false); setNewMessageCount(0) }
  }

  const addContextModel = useCallback(id => {
    const s = snapRef.current
    if (!s.modelCatalog?.some(model => model.id === id)) return
    setView('chat')
    setSelectedModelIds(ids => ids.includes(id) ? ids : [...ids, id])
    window.dispatchEvent(new CustomEvent('modelstudio-ai-focus-composer'))
  }, [])
  useEffect(() => {
    const listener = event => {
      const detail = event.detail || {}
      if (detail.kind === 'add') { addContextModel(detail.modelId); return }
      if (detail.kind === 'prefill') {
        setView('chat'); setMode(detail.mode || 'ask'); modeRef.current = detail.mode || 'ask'
        changeScope('selected')
        if (detail.modelId) addContextModel(detail.modelId)
        requestAnimationFrame(() => window.dispatchEvent(new CustomEvent('modelstudio-ai-prefill', { detail: { text: detail.text || '' } })))
      }
    }
    window.addEventListener('modelstudio-ai-context', listener)
    return () => window.removeEventListener('modelstudio-ai-context', listener)
  }, [addContextModel, changeScope])
  useEffect(() => { window.dispatchEvent(new CustomEvent('modelstudio-ai-open')) }, [])

  function addAttachmentFiles(files) {
    const incoming = [...files]; if (!incoming.length) return ''
    if (attachmentsRef.current.length + incoming.length > 3) return '每轮最多附加 3 个文本附件。'
    for (const file of incoming) {
      if (!/\.(md|markdown|txt|json|puml|plantuml)$/i.test(file.name)) return '仅支持 UTF-8 文本、Markdown、JSON 或 PlantUML 附件：' + file.name
      if (file.size > 256 * 1024) return '附件「' + file.name + '」超过 256 KiB。'
    }
    Promise.all(incoming.map(async file => ({ id: rid('att'), name: file.name, size: file.size, mime: file.type || 'text/plain', content: await file.text() }))).then(items => {
      setAttachments(previous => [...previous, ...items].slice(0, 3)); setErrorTextValue('')
    }).catch(() => setErrorTextValue('无法读取所选附件，请确认它是 UTF-8 文本。'))
    return ''
  }

  async function refreshAllAfterProviderChange() {
    const list = await loadProviders()
    if (activeProviderIdRef.current && !list.some(item => item.id === activeProviderIdRef.current)) { setActiveProviderId(''); setActiveModel('') }
  }
  function openSettings(tab = 'providers') { setSettingsTab(tab); setView('settings'); refreshEffectiveFor(snapRef.current, activeThreadIdRef.current); refreshChangesFor(snapRef.current); setSkillsRefreshKey(key => key + 1) }
  function handleSettingsNotify(kind, value) {
    if (typeof kind === 'object' && kind && (kind.provider || kind.id)) refreshAllAfterProviderChange()
    else if (typeof kind === 'string') refreshAllAfterProviderChange()
    if (kind?.type === 'skillChanged' || kind?.type === 'skillBinding' || kind === 'imported') {
      refreshEffectiveFor(snapRef.current, activeThreadIdRef.current); reloadProposalsInState(); refreshChangesFor(snapRef.current); refreshThreadsFor(snapRef.current, epochRef.current)
    }
  }

  async function stopRun() {
    const active = activeRef.current
    if (!active) return
    setStopping(true)
    try {
      if (active.runId) { try { await apiV(active.snapshot || snapRef.current, '/runs/' + encodeURIComponent(active.runId) + '/cancel', { method: 'POST', body: {} }) } catch {} }
      if (active.controller) active.controller.abort()
      if (active.external && activeRef.current === active) {
        setRunning(false); runningRef.current = false; setResumedRunId(null); activeRef.current = null; setStopping(false)
        await refreshThreadAuthoritative(active.threadId || activeThreadIdRef.current, active.runId)
      }
    } catch { setStopping(false) }
  }
  // 使适配器与最新渲染的处理器保持一致；处理器始终从 ref 读取要锁定的上下文。
  stopRef.current = stopRun

  async function newChat() {
    if (runningRef.current) await stopRun()
    resetThreadState(); setView('chat'); setMode('ask'); modeRef.current = 'ask'; setScope('selected'); scopeRef.current = 'selected'
    setSelectedModelIds(snapRef.current.selectedModelId ? [snapRef.current.selectedModelId] : []); setSelectedSkillIds([]); setAttachments([]); setErrorTextValue(''); setUiError(null); setApplyResult(null); setRestoreOffer(null)
    try { composerApiRef.current?.setText('') } catch {}
    window.dispatchEvent(new CustomEvent('modelstudio-ai-focus-composer'))
  }
  async function switchThread(tid) {
    if (tid === activeThreadIdRef.current && view === 'chat') { setView('chat'); return }
    if (runningRef.current) await stopRun()
    await loadThread(tid)
  }
  async function performRename() {
    if (!renameTarget || !renameValue.trim()) return
    try { await apiV(snapRef.current, '/threads/' + encodeURIComponent(renameTarget.id), { method: 'PATCH', body: { title: renameValue.trim() } }); setThreads(previous => previous.map(item => item.id === renameTarget.id ? { ...item, title: renameValue.trim() } : item)); if (activeThreadRef.current?.id === renameTarget.id) setThread(previous => ({ ...previous, title: renameValue.trim() })); setRenameTarget(null) }
    catch (error) { setUiError({ message: errorText(error) }); setRenameTarget(null) }
  }
  async function performDelete() {
    if (!deleteTarget) return
    if (runningRef.current && activeThreadIdRef.current === deleteTarget.id) await stopRun()
    try {
      await apiV(snapRef.current, '/threads/' + encodeURIComponent(deleteTarget.id), { method: 'DELETE' })
      setThreads(previous => previous.filter(item => item.id !== deleteTarget.id))
      if (activeThreadIdRef.current === deleteTarget.id) { resetThreadState(); setView('chat'); await refreshEffectiveFor(snapRef.current, null, epochRef.current) }
      setDeleteTarget(null)
    } catch (error) { setDeleteTarget(null); setUiError({ message: errorText(error) }) }
  }

  async function branchSend(sourceMessageId, text) {
    if (runningRef.current) return
    let captured
    try { captured = await bridge.flushAndCapture() } catch (error) { setUiError({ message: '发送前需要先完成保存：' + errorText(error) }); return }
    const payload = buildPayload(text, captured.revision, { branchFromMessageId: sourceMessageId })
    await executeSend(payload)
  }
  function buildPayload(text, revision, extra = {}) {
    const s = snapRef.current, catalog = s.modelCatalog || []
    const selected = new Set(selectedModelIdsRef.current.filter(id => catalog.some(model => model.id === id)))
    for (const id of mentionedModels(text, catalog)) selected.add(id)
    return {
      text, revision, mode: modeRef.current, providerId: activeProviderIdRef.current, model: activeModelRef.current.trim(),
      scope: scopeRef.current, modelIds: [...selected], domainNames: [], skillIds: selectedSkillIdsRef.current.slice(),
      attachments: attachmentsRef.current.map(item => ({ name: item.name, content: item.content, mime: item.mime })), ...extra
    }
  }

  function changeScope(value) {
    if (scopeRef.current === 'version' && value === 'selected') {
      startEmptyContext('已缩小上下文范围。发送时将创建新对话。')
      refreshEffectiveFor(snapRef.current, null)
    } else {
      setScope(value); scopeRef.current = value
    }
  }

  function removeContextModel(model) {
    const ids = selectedModelIdsRef.current.filter(id => id !== model.id)
    const current = composerApiRef.current?.getText() || ''
    // A visible @ mention grants scope too, so remove it along with the chip.
    const token = new RegExp('(?:^|(?<=\\s))@(?:' + [model.name, model.id].map(escapeRe).join('|') + ')(?=$|[\\s，。,.!?：:；;、）)])', 'gu')
    composerApiRef.current?.setText(current.replace(token, ''))
    if (scopeRef.current === 'selected' && activeThreadIdRef.current) {
      startEmptyContext('已缩小上下文范围。发送时将创建新对话。', ids)
    } else {
      setSelectedModelIds(ids); selectedModelIdsRef.current = ids
    }
  }

  async function requestSend(text) {
    if (runningRef.current) return
    if (!text || !text.trim()) return
    const provider = providersRef.current.find(item => item.id === activeProviderIdRef.current)
    if (!provider) { setErrorTextValue('请先到“设置 → 模型服务”添加并选择模型服务。'); return }
    if (!provider.secretConfigured) { setErrorTextValue('所选服务的凭据尚未配置（临时 Key 重启后会清空，或环境变量未设置）。请先在设置中补齐凭据。'); return }
    if (!activeModelRef.current.trim()) { setErrorTextValue('请先选择或填写模型 ID。'); return }
    if (scopeRef.current === 'selected' && selectedModelIdsRef.current.some(id => !snapRef.current.modelCatalog.some(model => model.id === id))) { setErrorTextValue('选中的模型在当前版本已不存在，请移除后重试。'); return }
    setErrorTextValue(''); setUiError(null)
    let captured
    try { captured = await bridge.flushAndCapture() } catch (error) { setErrorTextValue('无法发送，因为保存尚未完成：' + errorText(error) + ' 请先保存或取消未保存的编辑。'); try { composerApiRef.current?.setText(text) } catch {}; return }
    if (captured.projectId !== snapRef.current.projectId || captured.versionId !== snapRef.current.versionId || captured.generation !== snapRef.current.generation) { setErrorTextValue('项目或版本已切换，请重新输入。'); return }
    if (captured.dirty) { setErrorTextValue('页面仍有未保存修改，请先保存后再发送。'); try { composerApiRef.current?.setText(text) } catch {}; return }
    let payload = buildPayload(text, captured.revision)
    const active = activeThreadRef.current
    if (active && (active.providerId !== payload.providerId || narrowsHistory(runsByIdRef.current, active.id, payload))) {
      startEmptyContext('已更改服务或缩小范围。发送时将创建新对话。', payload.modelIds)
      payload = buildPayload(text, captured.revision)
    }
    if (payload.mode === 'agent' && activeThreadIdRef.current) {
      payload.parentProposalId = latestPending(proposalsRef.current, activeThreadIdRef.current, captured.revision)?.id ?? null
    }
    const needsConfirm = !activeThreadIdRef.current || !active || active.providerId !== payload.providerId || active.model !== payload.model
    if (needsConfirm) {
      setConfirmSend({ payload, newContext: !activeThreadIdRef.current, skillNames: Object.fromEntries((effectiveRef.current.skills || []).map(skill => [skill.id, skill.name])) })
      return
    }
    await executeSend(payload)
  }
  sendHandlerRef.current = requestSend

  async function executeSend(payload) {
    if (runningRef.current) return
    const s = snapRef.current
    if (payload.scope === 'selected') {
      setSelectedModelIds(payload.modelIds); selectedModelIdsRef.current = payload.modelIds
    }
    setRunning(true); runningRef.current = true; setStopping(false); setUiError(null); setErrorTextValue(''); setApplyResult(previous => previous && previous.mode === 'current' ? previous : null)
    const requestId = rid('req')
    const localUserId = 'local-user-' + requestId, localAssistantId = 'local-assistant-' + requestId
    let tid = activeThreadIdRef.current
    const submitted = { runId: null, controller: new AbortController(), threadId: tid, snapshot: s }
    activeRef.current = submitted
    const isCurrent = () => activeRef.current === submitted && s.generation === snapRef.current.generation
    try {
      if (payload.branchFromMessageId || !tid) {
        const body = { mode: payload.mode, providerId: payload.providerId, model: payload.model, ...(payload.branchFromMessageId ? { parentMessageId: payload.branchFromMessageId } : {}) }
        const created = await apiV(s, '/threads', { method: 'POST', body })
        if (!isCurrent() || submitted.controller.signal.aborted) return
        tid = created.thread.id
        setActiveThreadId(tid); activeThreadIdRef.current = tid; setThread(created.thread); activeThreadRef.current = created.thread
        setProposals({}); setRunsById({})
        const history = await apiV(s, '/threads/' + encodeURIComponent(tid) + '/messages?limit=100')
        if (!isCurrent() || submitted.controller.signal.aborted) return
        setMessages(history.items || []); messagesRef.current = history.items || []
        setRunsById(Object.fromEntries((history.runs || []).map(run => [run.id, run]))); await loadProposalsForRuns(history.runs || [], s)
        submitted.threadId = tid
        refreshEffectiveFor(s, tid, epochRef.current)
      }
      const userParts = [{ type: 'text', text: payload.text }]
      const selectedRefs = payload.modelIds.map(id => ({ id, name: s.modelCatalog.find(model => model.id === id)?.name || id }))
      if (selectedRefs.length) userParts.push({ type: 'references', references: selectedRefs })
      for (const item of payload.attachments) userParts.push({ type: 'attachment', name: item.name, mime: item.mime || 'text/plain', size: BufferByteLength(item.content), text: item.content })
      const nowIso = new Date().toISOString()
      const optimisticUser = { id: localUserId, threadId: tid, runId: null, seq: -2, role: 'user', parts: userParts, status: 'completed', createdAt: nowIso }
      const optimisticAssistant = { id: localAssistantId, threadId: tid, runId: null, seq: -1, role: 'assistant', parts: [], status: 'streaming', createdAt: nowIso }
      const base = messagesRef.current || []
      setMessages([...base, optimisticUser, optimisticAssistant]); messagesRef.current = [...base, optimisticUser, optimisticAssistant]
      forceScrollRef.current = true
      const body = { requestId, revision: payload.revision, mode: payload.mode, providerId: payload.providerId, model: payload.model, text: payload.text, scope: payload.scope, modelIds: payload.modelIds, domainNames: payload.domainNames || [], skillIds: payload.skillIds, attachments: payload.attachments, parentProposalId: payload.parentProposalId ?? null }
      const result = await streamRun({
        pid: s.projectId, vid: s.versionId, tid, body, signal: submitted.controller.signal,
        onRunId: runId => { submitted.runId = runId },
        onUpdate: message => {
          if (!isCurrent()) return
          const liveParts = displayPartsFromUIMessage(message)
          setMessages(previous => previous.map(item => item.id === localAssistantId ? { ...item, parts: liveParts } : item))
        }
      })
      if (!isCurrent()) return
      const runId = result.runId || submitted.runId
      if (runId) submitted.runId = runId
      if (result.duplicate) { flash('同一 requestId 已被受理，正在恢复该运行的状态。'); if (result.run && ['queued', 'running'].includes(result.run.status)) { submitted.runId = result.run.id; submitted.external = true; setResumedRunId(result.run.id); return } }
      if (result.streamError) { /* 上游错误由 run 终态和安全错误片段提供；仍刷新权威历史。 */ }
      if (s.projectId === snapRef.current.projectId && s.versionId === snapRef.current.versionId && activeThreadIdRef.current === tid) {
        await refreshThreadAuthoritative(tid, runId, s)
        refreshThreadsFor(s, epochRef.current); refreshChangesFor(s); refreshEffectiveFor(s, tid, epochRef.current)
      }
      if (isCurrent()) setSelectedSkillIds(ids => ids.filter(id => (effectiveRef.current.skills || []).some(item => item.id === id)))
    } catch (error) {
      if (!isCurrent()) return
      const aborted = error?.name === 'AbortError'
      if (!aborted) setUiError({ message: errorText(error), code: error?.code, details: error?.details })
      if (tid && s.projectId === snapRef.current.projectId && s.versionId === snapRef.current.versionId) {
        try { await refreshThreadAuthoritative(tid, activeRef.current?.runId, s) } catch {}
      }
      if (!aborted && error?.status && error.status >= 400 && error.status < 500) { try { composerApiRef.current?.setText(payload.text) } catch {} }
    } finally {
      if (isCurrent() && !submitted.external) {
        setRunning(false); runningRef.current = false; setStopping(false); setResumedRunId(null); activeRef.current = null
        if (tid) { refreshThreadsFor(s, epochRef.current); refreshEffectiveFor(s, tid, epochRef.current) }
      }
    }
  }
  function BufferByteLength(text) { return new TextEncoder().encode(text).length }

  async function confirmAndSend() {
    const pending = confirmSend; if (!pending) return
    setConfirmSend(null)
    await executeSend(pending.payload)
  }
  function cancelConfirmedSend() {
    const pending = confirmSend; setConfirmSend(null)
    try { composerApiRef.current?.setText(pending?.payload?.text || '') } catch {}
  }

  function updateProposalState(id, value) { setProposals(previous => ({ ...previous, [id]: value })) }
  async function openProposalPreview(proposal) {
    setUiError(null)
    try { const value = await apiV(snapRef.current, '/proposals/' + encodeURIComponent(proposal.id)); setPreviewProposal(value.proposal) }
    catch (error) { setUiError({ message: errorText(error) }) }
  }
  async function discardProposal(proposal) {
    setBusyProposal(proposal.id); setUiError(null)
    try { const value = await apiV(snapRef.current, '/proposals/' + encodeURIComponent(proposal.id) + '/discard', { method: 'POST', body: {} }); updateProposalState(proposal.id, value.proposal); setPreviewProposal(previous => previous?.id === proposal.id ? null : previous); flash('草稿已放弃，原提案不能再次应用。'); refreshEffectiveFor(snapRef.current, activeThreadIdRef.current) }
    catch (error) { setUiError({ message: errorText(error) }) } finally { setBusyProposal(null) }
  }
  function ackListFor(proposal, acked) { return (proposal.risks || []).filter(risk => risk.requiresAck).map(risk => risk.id).filter(id => acked?.includes(id)) }

  async function applyProposal(proposal, applyMode, newName, acked) {
    if (runningRef.current) return
    setApplyBusy(true); setBusyProposal(proposal.id); setUiError(null)
    const s = snapRef.current
    try {
      try { await bridge.flushAndCapture() } catch (error) { throw new Error('应用前保存未完成：' + errorText(error) + ' 请先保存或取消未保存的编辑。') }
      const acknowledgements = ackListFor(proposal, acked)
      bridge.lockEditing?.()
      let result
      try {
        result = await apiV(s, '/proposals/' + encodeURIComponent(proposal.id) + '/apply', { method: 'POST', body: { requestId: rid('act'), baseRevision: proposal.baseRevision, digest: proposal.digest, mode: applyMode, ...(applyMode === 'new' ? { newVersionName: newName } : {}), acknowledgedRisks: acknowledgements } })
        setApplyResult({ ...result, sourceVersionName: s.versionName, proposalSummary: proposal.summary, projectId: s.projectId })
        try { await bridge.syncCommittedVersion(result) } catch (error) { setUiError({ message: '服务器已经提交，但当前页面刷新权威版本失败：' + errorText(error) + '。页面已冻结写入，请重新加载 ModelStudio，不要继续用旧页面保存。' }); return }
      } finally { bridge.unlockEditing?.() }
      if (applyMode === 'current') {
        await refreshThreadAuthoritative(activeThreadIdRef.current, null, snapRef.current)
        await refreshChangesFor(snapRef.current)
        await reloadProposalsInState()
      } else {
        setRestoreOffer(null)
      }
      [[proposal.id, 'applied']].forEach(() => { updateProposalState(proposal.id, { ...proposal, state: 'applied', canApply: false, applied: true }) })
      flash(applyMode === 'new' ? '已应用到新版本 ' + newName + '，原版本保持独立。' : '已应用到当前版本，可在结果提示中撤销本次修改。')
    } catch (error) {
      setUiError({ message: errorText(error), code: error?.code, details: error?.details, applyProposalId: proposal.id })
    } finally { bridge.unlockEditing?.(); setApplyBusy(false); setBusyProposal(null) }
  }

  async function undoApplied(result) {
    if (applyBusy) return
    setApplyBusy(true); setUiError(null)
    const s = snapRef.current
    try {
      try { await bridge.flushAndCapture() } catch (error) { throw new Error('撤销前保存未完成：' + errorText(error)) }
      bridge.lockEditing?.()
      let value
      try { value = await apiV(s, '/changes/' + encodeURIComponent(result.changeId) + '/undo', { method: 'POST', body: { requestId: rid('act') } }) }
      finally { bridge.unlockEditing?.() }
      setApplyResult({ ...result, undone: true, revision: value.revision, undoRecordId: value.changeRecordId, proposalSummary: result.proposalSummary })
      setRestoreOffer(null); setView('chat')
      try { await bridge.syncCommittedVersion({ targetVersionId: value.targetVersionId, projectId: s.projectId, revision: value.revision }) } catch (error) { setUiError({ message: '服务器已撤销并前进修订号，但页面刷新失败：' + errorText(error) + '。页面已冻结写入，请重新加载。' }); return }
      await refreshThreadAuthoritative(activeThreadIdRef.current, null, snapRef.current); await refreshChangesFor(snapRef.current); await reloadProposalsInState()
      flash('已撤销本次修改，修订号前进到 ' + value.revision + '；原提案不可再次应用。')
    } catch (error) {
      const canRestore = ['undo_conflict', 'undo_not_latest'].includes(error?.code)
      if (canRestore) setRestoreOffer({ changeId: result.changeId })
      setUiError({ message: errorText(error) + (canRestore ? ' 可将修改前快照恢复为新版本，不会覆盖当前版本。' : ''), code: error?.code, details: error?.details })
      await refreshChangesFor(s)
    } finally { bridge.unlockEditing?.(); setApplyBusy(false) }
  }
  function openRestore(changeId) { setRestoreOffer(null); setRestoreDialog({ changeId }); setRestoreName(snapRef.current.versionName + '-恢复') }
  async function doRestoreCopy() {
    const dialog = restoreDialog; if (!dialog || applyBusy || runningRef.current) return
    const name = restoreName.trim(); if (!name) { setErrorTextValue('请输入新版本名称。'); return }
    setRestoreDialog(null); setApplyBusy(true); setUiError(null)
    const s = snapRef.current
    try {
      await bridge.flushAndCapture()
      bridge.lockEditing?.()
      let value
      try { value = await apiV(s, '/changes/' + encodeURIComponent(dialog.changeId) + '/restore-copy', { method: 'POST', body: { requestId: rid('act'), newVersionName: name } }) }
      finally { bridge.unlockEditing?.() }
      const nextState = { ...value, mode: 'new', restoreMode: true, sourceVersionName: s.versionName, projectId: s.projectId, proposalSummary: '由修改前快照恢复的独立副本' }
      setApplyResult(nextState); setRestoreOffer(null)
      try { await bridge.syncCommittedVersion(value) } catch (error) { setUiError({ message: '服务器已创建恢复版本，但页面刷新失败：' + errorText(error) + '。页面已冻结写入，请重新加载。' }); return }
      flash('已将修改前快照恢复为新版本 ' + name + '，不会覆盖当前版本。')
    } catch (error) { setUiError({ message: errorText(error), code: error?.code, details: error?.details }) } finally { bridge.unlockEditing?.(); setApplyBusy(false) }
  }
  async function returnToVersion(vid) {
    if (runningRef.current) await stopRun()
    if (vid === snapRef.current.versionId) return
    try { await bridge.syncCommittedVersion({ targetVersionId: vid, projectId: snapRef.current.projectId }) }
    catch (error) { setUiError({ message: '切换版本失败：' + errorText(error) }) }
  }
  async function regenerateAfterApplyConflict() {
    const proposalId = uiError?.applyProposalId
    const proposal = proposalId ? proposalsRef.current[proposalId] : null
    setUiError(null)
    try {
      const s = snapRef.current
      bridge.lockEditing?.()
      try { await bridge.syncCommittedVersion({ targetVersionId: s.versionId, projectId: s.projectId, revision: uiError?.details?.latestRevision }) }
      finally { bridge.unlockEditing?.() }
      const newSnap = snapRef.current
      const runId = proposal?.runId
      let text = ''
      if (runId) {
        const tidForLookup = activeThreadIdRef.current
        if (tidForLookup) text = await threadLastUserText(tidForLookup, newSnap)
      }
      if (!text) text = '请基于最新版本重新检查并生成刚才的变更方案。'
      if (activeThreadIdRef.current) {
        const payload = buildPayload(text, newSnap.revision)
        payload.parentProposalId = null
        await executeSend(payload)
      } else { composerApiRef.current?.setText(text); setMode('agent') }
    } catch (error) { setUiError({ message: '刷新版本后重新生成失败：' + errorText(error) }) }
  }

  function handleSettingsChange(kind, value) { handleSettingsNotify(kind, value) }

  // —— assistant-ui 外部历史运行时：消息仍由本机 SQLite 驱动，onNew 只负责桥接发送。
  const runtime = useExternalStoreRuntime({
    messages,
    isRunning: running,
    isSendDisabled: running,
    convertMessage: message => ({
      id: message.id, role: message.role, content: messagesText(message.parts),
      createdAt: message.createdAt ? new Date(message.createdAt) : undefined,
      ...(message.role === 'assistant' ? { status: message.status === 'streaming' ? 'running' : (['failed', 'cancelled', 'interrupted'].includes(message.status) ? 'incomplete' : 'complete') } : {})
    }),
    onNew: async message => {
      const text = (message.content || []).filter(part => part.type === 'text').map(part => part.text || '').join('')
      await sendHandlerRef.current?.(text)
    },
    onCancel: async () => { await stopRef.current?.() }
  })

  const provider = providers.find(item => item.id === activeProviderId) || null
  const currentModelMissing = thread?.providerMissing && provider && activeProviderId !== thread.providerId
  const pendingDraft = !snap.dirty ? latestPending(proposals, activeThreadId, snap.revision) : null
  const parentProposal = mode === 'agent' ? pendingDraft : null
  const suggestedVersionName = useMemo(() => { const names = new Set([...(snap.versionNames || []), ...(snap.versionName ? [snap.versionName] : [])]); let index = Math.max(2, names.size + 1); while (names.has('V' + index)) index++; return 'V' + index }, [snap.versionNames, snap.versionName, snap.versionId])
  const activeProposalsFor = runId => (runsById[runId]?.proposalIds || []).map(id => proposals[id]).filter(Boolean)
  const emptyChat = !messages.length && !loadingThread

  function prefillAgent(text) {
    setMode('agent'); modeRef.current = 'agent'
    const current = composerApiRef.current?.getText()?.trim()
    composerApiRef.current?.setText(current ? current + '\n\n' + text : text)
    composerApiRef.current?.focus()
  }

  function selectPrompt(kind) {
    const intent = snapRef.current.modelCatalog?.find(model => model.id === 'Intent') || snapRef.current.modelCatalog?.[0]
    if (kind === 'explain') { setMode('ask'); if (intent) addContextModel(intent.id); composerApiRef.current?.setText(intent ? '请解释 @' + intent.name + ' 的职责、关键字段和关系。' : '请介绍你能如何帮助我审查模型。'); }
    else if (kind === 'design') { setMode('agent'); if (intent) addContextModel(intent.id); composerApiRef.current?.setText(intent ? '请为 @' + intent.name + ' 增加 priority 字段，并按 state、priority 建立联合索引，先检查当前模型再给出待审草稿。' : '请根据当前授权范围，给出一个最小可行的模型变更草稿。'); }
    else { setMode('plan'); composerApiRef.current?.setText('请为我梳理这个版本的建模范围和后续审查步骤，只输出方案，不修改模型。'); }
    setView('chat'); requestAnimationFrame(() => window.dispatchEvent(new CustomEvent('modelstudio-ai-focus-composer')))
  }
  const errorAction = uiError?.applyProposalId ? <button type="button" className="secondaryBtn" onClick={regenerateAfterApplyConflict}>刷新并重新生成</button> : null

  return <AssistantRuntimeProvider runtime={runtime}>
    <div className="aiPanel" data-view={view}>
      <header className="aiHeader">
        <div className="aiBrand"><span className="aiBrandGlyph"><Icon name="spark" size={18} /></span><div><strong>AI 建模助手</strong><small>{view === 'chat' ? (snap.versionName || '当前版本') + ' · 修订 ' + snap.revision : view === 'history' ? '本机历史' : view === 'changes' ? '版本变更' : '设置与技能'}</small></div></div>
        {view === 'chat' ? <nav className="aiNav" aria-label="助手导航"><button type="button" onClick={newChat} title="新对话"><Icon name="plus" size={15} />新对话</button><button type="button" onClick={() => { setView('history'); refreshThreadsFor(snapRef.current, epochRef.current) }} title="历史会话"><Icon name="history" size={15} />历史</button><button type="button" onClick={() => openSettings('providers')} title="模型服务与 Skills 设置"><Icon name="gear" size={15} />设置</button><button type="button" onClick={() => bridge.collapse?.()} title="收起 AI 助手"><Icon name="chevronRight" size={15} />收起</button></nav> : <nav className="aiNav" aria-label="返回导航"><button type="button" onClick={() => setView('chat')}><Icon name="back" size={15} />返回对话</button>{view === 'settings' ? <button type="button" onClick={() => openSettings('providers')}>模型服务</button> : null}{view === 'settings' ? <button type="button" onClick={() => openSettings('skills')}>Skills</button> : null}<button type="button" onClick={() => bridge.collapse?.()}><Icon name="chevronRight" size={15} />收起</button></nav>}
      </header>
      {view === 'chat' ? <>
        <ApplyBanner result={applyResult} snapshot={snap} busy={applyBusy} restoreOffer={restoreOffer} onUndo={() => undoApplied(applyResult)} onContinue={() => { setApplyResult(null); setRestoreOffer(null) }} onReturn={returnToVersion} onRestore={() => openRestore(restoreOffer?.changeId || applyResult?.changeId)} />
        {notice ? <div className="flash ok" role="status"><Icon name="check" size={14} />{notice}</div> : null}
        {uiError ? <div className="errorBanner" role="alert"><Icon name="alert" size={16} /><div><strong>操作未完成</strong><p>{uiError.message}</p>{errorAction ? <div className="errorActions">{errorAction}</div> : null}</div><button type="button" className="iconBtn" onClick={() => setUiError(null)} aria-label="关闭错误提示"><Icon name="close" size={14} /></button></div> : null}
        {thread?.providerMissing && provider?.id !== thread.providerId ? <div className="notice warn inlineNotice"><Icon name="alert" size={14} />原模型服务已被删除，历史名称与模型快照仍保留；下一轮请在输入区重新选择服务再发送。</div> : null}
        <div className="threadShell">
          <ThreadPrimitive.Root className="threadRoot">
            <ThreadPrimitive.Viewport ref={viewportRef} className="threadViewport" autoScroll={false} turnAnchor="bottom" onScroll={onViewportScroll}>
              {loadingThread ? <div className="threadLoading"><Loading text="正在读取本机会话…" /></div> : null}
              {emptyChat ? <div className="welcome">
                <div className="welcomeOrb"><Icon name="spark" size={28} /></div>
                <h2>让模型理解你的模型</h2>
                <p>先选服务与模型。用 <kbd>@</kbd> 引用当前版本模型，用 <kbd>/</kbd> 选择技能；Agent 只生成本地校验过的待审草稿，应用永远由你确认。</p>
                <div className="quickPrompts"><button type="button" onClick={() => selectPrompt('explain')}><span><Icon name="search" size={15} /></span><div><b>解释 Intent</b><small>Ask · 只读理解字段与关系</small></div></button><button type="button" onClick={() => selectPrompt('design')}><span><Icon name="edit" size={15} /></span><div><b>给 Intent 加索引</b><small>Agent · 生成可审查的变更草稿</small></div></button><button type="button" onClick={() => selectPrompt('plan')}><span><Icon name="list" size={15} /></span><div><b>梳理建模计划</b><small>Plan · 步骤、风险与待确认项</small></div></button></div>
                {effective.skills?.some(skill => skill.name === 'database-design') ? <div className="welcomeHint"><Icon name="shield" size={13} />默认仅发送所选对象；切换“当前版本按需读取”才会开放整版查询。</div> : null}
              </div> : <ThreadPrimitive.Messages>{({ message }) => { const raw = messages.find(item => item.id === message.id); if (!raw) return null; const run = raw.runId ? runsById[raw.runId] : null; return <MessageView raw={raw} snapshot={snap} run={run} proposals={run ? activeProposalsFor(run.id) : []} running={running} onEdit={(item, text) => branchSend(item.id, text)} onRegenerate={rawMessage => { const index = messagesRef.current.findIndex(item => item.id === rawMessage.id); let text = '', parentUserId = rawMessage.id; for (let i = index - 1; i >= 0; i--) if (messagesRef.current[i].role === 'user') { text = messagesText(messagesRef.current[i].parts); parentUserId = messagesRef.current[i].id; break } if (text) branchSend(parentUserId, text) }} onLocate={id => { if (!bridge.locateModel?.(id)) setUiError({ message: '对象已从当前版本删除，无法定位。' }) }} onPreview={openProposalPreview} onApply={applyProposal} onDiscard={discardProposal} onContinueProposal={() => prefillAgent('请继续修改上方待审草稿。')} onConvertPlan={text => prefillAgent('请依据以下方案生成一份可审查的变更草稿。\n\n' + text)} onApplyBusy={busyProposal} suggestedVersionName={suggestedVersionName} /> }}</ThreadPrimitive.Messages>}
            </ThreadPrimitive.Viewport>
            {showNewIndicator && messages.length ? <button type="button" className="newBelow" onClick={() => { atBottomRef.current = true; setShowNewIndicator(false); setNewMessageCount(0); scrollBottom('smooth') }}><Icon name="chevron" size={14} />有新消息 · 回到底部</button> : null}
          </ThreadPrimitive.Root>
        </div>
        <div className="composerWrap"><ComposerBox snapshot={snap} providers={providers} activeProviderId={activeProviderId} activeModel={activeModel} mode={mode} setMode={value => { setMode(value); modeRef.current = value }} scope={scope} setScope={changeScope} parentProposal={parentProposal} onRemoveContextModel={removeContextModel} selectedModelIds={selectedModelIds} setSelectedModelIds={value => { setSelectedModelIds(value); selectedModelIdsRef.current = value }} selectedSkillIds={selectedSkillIds} setSelectedSkillIds={value => { setSelectedSkillIds(value); selectedSkillIdsRef.current = value }} catalog={snap.modelCatalog || []} effective={effective} attachments={attachments} setAttachments={setAttachments} addAttachmentFiles={addAttachmentFiles} running={running} stopping={stopping} onStop={stopRun} bridge={bridge} composerApiRef={composerApiRef} errorTextValue={errorTextValue} setErrorTextValue={setErrorTextValue} /><small className="composerServiceInfo">{provider ? '将发送到 ' + provider.name + ' · ' + safeHost(provider.baseUrl) + ' · ' + (activeModel || '未选模型') : '尚未配置模型服务，请前往设置配置。'}</small></div>
      </> : view === 'history' ? <HistoryView threads={threads} activeThreadId={activeThreadId} onSwitch={switchThread} onNew={newChat} onBack={() => setView('chat')} onRename={item => { setRenameTarget(item); setRenameValue(item.title) }} onDelete={item => setDeleteTarget(item)} onChanges={() => { refreshChangesFor(snapRef.current); setView('changes') }} /> : view === 'changes' ? <ChangesView changes={changes} snapshot={snap} busy={applyBusy || running} onUndo={undoApplied} onRestore={openRestore} onReturn={returnToVersion} onOpen={openProposalPreview} /> : <div className="settingsView">
        <div className="settingsTabs" role="tablist"><button type="button" role="tab" aria-selected={settingsTab === 'providers'} className={settingsTab === 'providers' ? 'active' : ''} onClick={() => setSettingsTab('providers')}><Icon name="database" size={15} />模型服务</button><button type="button" role="tab" aria-selected={settingsTab === 'skills'} className={settingsTab === 'skills' ? 'active' : ''} onClick={() => setSettingsTab('skills')}><Icon name="file" size={15} />Skills 管理</button></div>
        <div className="settingsScroll">{settingsTab === 'providers' ? <ProvidersPanel notify={handleSettingsChange} /> : <SkillsPanel key={skillsRefreshKey + ':' + snap.projectId + ':' + snap.versionId + ':' + (activeThreadId || '')} snapshot={snap} activeThreadId={activeThreadId} notify={handleSettingsChange} />}</div>
      </div>}
      {previewProposal ? <PreviewOverlay proposal={previewProposal} onClose={() => setPreviewProposal(null)} onLocateOriginal={(id, diagram) => { if (!bridge.locateModel?.(id, diagram)) { flash('当前版本中已没有此对象。'); return } setPreviewProposal(null) }} /> : null}
      {confirmSend ? <ConfirmSendModal pending={confirmSend} snapshot={snap} providers={providers} onCancel={cancelConfirmedSend} onConfirm={confirmAndSend} /> : null}
      {renameTarget ? <div className="ms-modalBackdrop"><div className="ms-modal smallModal" role="dialog" aria-modal="true" aria-label="重命名会话"><div className="modalHead"><div><h3>重命名会话</h3><small>仅修改标题，不改变历史内容</small></div></div><label>会话标题<input autoFocus maxLength={100} value={renameValue} onChange={event => setRenameValue(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') performRename(); if (event.key === 'Escape') setRenameTarget(null) }} /></label><div className="modalActions"><button type="button" className="ghostBtn" onClick={() => setRenameTarget(null)}>取消</button><button type="button" className="primaryBtn" disabled={!renameValue.trim()} onClick={performRename}>保存标题</button></div></div></div> : null}
      {deleteTarget ? <div className="ms-modalBackdrop"><div className="ms-modal smallModal" role="dialog" aria-modal="true" aria-label="确认删除会话"><div className="modalHead"><div className="modalIcon danger"><Icon name="trash" size={18} /></div><div><h3>删除会话「{deleteTarget.title}」？</h3><small>此操作不可撤销</small></div></div><p className="confirmText">会话消息、未应用的草稿与仅属于该会话的临时技能会一并删除。独立的修改前撤销点按保留策略继续存在；正式模型版本不受影响。</p><div className="modalActions"><button type="button" className="ghostBtn" onClick={() => setDeleteTarget(null)}>取消</button><button type="button" className="dangerBtn" onClick={performDelete}>确认删除</button></div></div></div> : null}
      {restoreDialog ? <div className="ms-modalBackdrop"><div className="ms-modal smallModal" role="dialog" aria-modal="true" aria-label="恢复为新版本"><div className="modalHead"><div className="modalIcon"><Icon name="undo" size={18} /></div><div><h3>将修改前快照恢复为新版本</h3><small>不会覆盖或改动当前版本</small></div></div><label>新版本名称<input autoFocus maxLength={40} value={restoreName} onChange={event => setRestoreName(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') doRestoreCopy(); if (event.key === 'Escape') setRestoreDialog(null) }} /><small>该项目已有同名版本时会拒绝，不会静默覆盖。恢复的副本与当前版本各自独立。</small></label><div className="modalActions"><button type="button" className="ghostBtn" onClick={() => setRestoreDialog(null)}>取消</button><button type="button" className="primaryBtn" disabled={!restoreName.trim() || applyBusy} onClick={doRestoreCopy}>恢复为新版本</button></div></div></div> : null}

    </div>
  </AssistantRuntimeProvider>
}
