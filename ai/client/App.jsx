import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AssistantRuntimeProvider, useExternalStoreRuntime, ThreadPrimitive, ComposerPrimitive, useAui, useAuiState
} from '@assistant-ui/react'
import { apiA, apiV, streamRun, displayPartsFromUIMessage, errorText } from './api.js'
import {
  Icon, Markdown, CopyButton, Loading, Empty, TOOL_LABEL, formatTime, formatBytes
} from './ui.jsx'
import { ProvidersPanel, SkillsPanel } from './Settings.jsx'
import { ProposalCard, PreviewOverlay } from './proposals.jsx'
import { decodeAttachmentText } from '../model/attachment-text.mjs'

const EMPTY_SNAP = { projectId: 0, versionId: 0, revision: 1, selectedModelId: null, tab: 3, dirty: false, generation: 0, versionName: 'V1', versionNames: [], modelCatalog: [], domains: [], editEpoch: 0 }
const getBridge = () => window.ModelStudioBridge
const rid = prefix => prefix + '-' + (crypto.randomUUID?.() || (Date.now().toString(36) + Math.random().toString(36).slice(2)))
const messagesText = parts => (parts || []).filter(part => part.type === 'text').map(part => part.text || '').join('')
const TRIGGER_LABEL = { always: '始终', auto: '自动', manual: '手动', disabled: '禁用' }
const RUN_STATUS_LABEL = { running: '运行中', cancelled: '已停止', failed: '失败', interrupted: '已中断' }

function escapeRe(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }
function mentionedModels(text, catalog) {
  const aliases = new Map(catalog.map(model => [model.name, model.id]))
  for (const model of catalog) aliases.set(model.id, model.id)
  if (!aliases.size) return []
  const names = [...aliases.keys()].sort((a, b) => b.length - a.length).map(escapeRe).join('|')
  const mention = new RegExp('(?<![A-Za-z0-9_.+-])@(' + names + ')(?=$|[\\s，。,.!?：:；;、）)！？])', 'gu')
  return [...new Set(Array.from(text.matchAll(mention), match => aliases.get(match[1])))]
}
function modelMention(model, catalog) {
  return '@' + (catalog.some(item => item.id !== model.id && (item.name === model.name || item.id === model.name)) ? model.id : model.name)
}
const historicalAttachments = ({ parts }) => parts.filter(part => part.type === 'attachment')
  .map(part => ({ name: part.name, content: part.text, mime: part.mime }))
function latestPending(proposals, tid, revision) {
  return Object.values(proposals).filter(proposal => proposal.threadId === tid && proposal.state === 'pending' &&
    proposal.baseRevision === revision && Date.parse(proposal.expiresAt) > Date.now())
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] || null
}
function utf8Length(text) { return new TextEncoder().encode(text).length }

function Modal({ label, className = 'smallModal', onClose, children }) {
  const boxRef = useRef(null)
  useEffect(() => {
    const prev = document.activeElement
    const first = boxRef.current?.querySelector('input:not([disabled]),textarea:not([disabled]),button.primaryBtn:not([disabled]),button:not([disabled])')
    if (first && !boxRef.current?.contains(document.activeElement)) first.focus()
    const onKey = event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose?.() }
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      if (prev instanceof HTMLElement && prev.offsetParent !== null) prev.focus({ preventScroll: true })
    }
  }, [onClose])
  return <div className="ms-modalBackdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose?.() }}>
    <div ref={boxRef} className={'ms-modal ' + className} role="dialog" aria-modal="true" aria-label={label}>{children}</div>
  </div>
}

function MessageView({ raw, snapshot, run, proposals, running, onEdit, onRegenerate, onLocate, onPreview, onApply, onDiscard, onApplyBusy, suggestedVersionName, onContinueProposal, parentProposalId }) {
  const [editing, setEditing] = useState(false), [draft, setDraft] = useState('')
  if (!raw) return null
  const isUser = raw.role === 'user'
  const text = messagesText(raw.parts)
  const streaming = raw.status === 'streaming'
  const failed = ['failed', 'interrupted', 'cancelled'].includes(raw.status)
  const runStatusLabel = run ? RUN_STATUS_LABEL[run.status] : null
  const startEdit = () => { setDraft(text); setEditing(true) }
  return <article className={'msg msg-' + raw.role + (failed ? ' msg-failed' : '')} data-message-id={raw.id}>
    {!isUser && runStatusLabel && !streaming ? <div className="msgStatusRow"><span className={'runState run-' + run.status}>{runStatusLabel}</span></div> : null}
    <div className="msgBody">
      {editing ? <div className="editMessage">
        <textarea value={draft} onChange={event => setDraft(event.target.value)} onKeyDown={event => {
          if (event.key === 'Escape') { event.stopPropagation(); setEditing(false) }
        }} rows={Math.min(10, Math.max(3, draft.split('\n').length + 1))} aria-label="编辑后另存分支发送" autoFocus />
        <div className="editActions">
          <button type="button" className="ghostBtn tiny" onClick={() => setEditing(false)}>取消</button>
          <button type="button" className="primaryBtn tiny" disabled={!draft.trim() || running} onClick={() => { setEditing(false); onEdit(raw, draft.trim()) }}>发送分支</button>
        </div>
      </div> : <>
        {(raw.parts || []).map((part, index) => {
          if (part.type === 'text') return part.text ? <Markdown key={index} text={part.text} /> : null
          if (part.type === 'attachment') return <details className="attachmentView" key={index}><summary><Icon name="file" size={13} /><span className="clip">{part.name}</span><small>{formatBytes(part.size)}</small></summary><pre>{part.text}</pre></details>
          if (part.type === 'references') return !isUser && part.references?.length ? <div className="referenceRow" key={index}>{part.references.map(ref => {
            const exists = snapshot.modelCatalog.some(model => model.id === ref.id)
            return <button type="button" key={ref.id} className="refChip locateChip" disabled={!exists} title={exists ? '在画布定位 ' + ref.name : '该模型已删除'} onClick={() => onLocate(ref.id)}>@{ref.name}</button>
          })}</div> : null
          if (part.type === 'tool') return <details className={'toolRecord tool-' + part.status} key={index}>
            <summary>
              <span className="toolState" aria-hidden="true">{part.status === 'done' ? <Icon name="check" size={11} /> : part.status === 'error' ? '!' : part.status === 'running' ? <span className="spinner tiny" /> : '·'}</span>
              <b>{TOOL_LABEL[part.toolName] || part.toolName}</b>
              <span className="clip toolSummary">{part.summary || (part.status === 'running' ? '执行中…' : '')}</span>
              {part.durationMs != null ? <small>{(part.durationMs / 1000).toFixed(1)}s</small> : null}
              <Icon name="chevron" size={13} />
            </summary>
            <div className="toolDetail">
              <code>{part.toolName}</code>
              <span>{part.status === 'done' ? '已返回结果（未应用更改）' : part.status === 'error' ? '返回错误' : part.status === 'running' ? '执行中' : '未完成'}{part.errorCode ? ' · ' + part.errorCode : ''}</span>
              {part.summary ? <span>{part.summary}</span> : null}
            </div>
          </details>
          if (part.type === 'error') return <div className="msgError" key={index} role="alert"><Icon name="alert" size={15} /><div><strong>{part.code === 'cancelled' ? '已停止' : part.code === 'interrupted' ? '已中断' : '未完成'}</strong><p>{part.message}</p></div></div>
          return null
        })}
        {streaming ? <div className="streamingLine" role="status"><span className="typingDots"><i /><i /><i /></span>{(raw.parts || []).some(part => part.type === 'text') ? '生成中…' : '思考中…'}</div> : null}
      </>}
      {!isUser && proposals?.length ? <div className="proposalStack">{proposals.map(proposal => <ProposalCard key={proposal.id} proposal={proposal} snapshot={snapshot} busy={running || onApplyBusy === proposal.id} suggestedVersionName={suggestedVersionName} onPreview={onPreview} onApply={onApply} onDiscard={onDiscard} onContinue={parentProposalId === proposal.id ? onContinueProposal : undefined} />)}</div> : null}
    </div>
    {!editing && !streaming ? <div className="msgActions">
      {text ? <CopyButton text={text} ariaLabel="复制" /> : null}
      {isUser && !running ? <button type="button" className="ghostBtn tiny" onClick={startEdit} title="编辑重发" aria-label="编辑重发"><Icon name="edit" size={13} /></button> : null}
      {!isUser && !running ? <button type="button" className="ghostBtn tiny" onClick={() => onRegenerate(raw)} title="重新生成" aria-label="重新生成"><Icon name="refresh" size={13} /></button> : null}

    </div> : null}
  </article>
}

function ModelPicker({ providers, providerId, model, modelOptions, onSelectProvider, onChangeModel, onOpenSettings, disabled }) {
  const [open, setOpen] = useState(false), [query, setQuery] = useState('')
  const pickerRef = useRef(null), triggerRef = useRef(null), searchRef = useRef(null)
  useEffect(() => {
    if (!open) return
    searchRef.current?.focus()
    const closeOutside = event => { if (!pickerRef.current?.contains(event.target)) setOpen(false) }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [open])

  const selectModel = id => {
    onChangeModel(id)
    setOpen(false)
    triggerRef.current?.focus()
  }
  const provider = providers.find(item => item.id === providerId)
  const customId = query.trim()
  const ids = [...new Set([model, provider?.defaultModel, ...modelOptions].filter(Boolean))]
  const matches = ids.filter(id => id.toLowerCase().includes(customId.toLowerCase()))
  return <div className="modelPicker" ref={pickerRef} onKeyDown={event => {
    if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); setOpen(false); triggerRef.current?.focus() }
  }}>
    <button ref={triggerRef} type="button" className="modelTrigger" disabled={disabled} aria-label="选择模型" aria-expanded={open}
      title={[model, provider?.name].filter(Boolean).join(' · ') || '选择模型'} onClick={() => {
        if (!providers.length) { onOpenSettings(); return }
        setQuery(''); setOpen(value => !value)
      }}><span className="clip">{model || '选择模型'}</span><Icon name="chevron" size={13} /></button>
    {open && !disabled ? <div className="modelPopover" role="group" aria-label="选择模型与服务">
      <label>模型服务<select aria-label="模型服务" value={providerId} onChange={event => { setQuery(''); onSelectProvider(event.target.value) }}>
        {providers.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <input ref={searchRef} type="text" value={query} onChange={event => setQuery(event.target.value)} maxLength={200} spellCheck="false" autoComplete="off"
        aria-label="搜索或输入模型 ID" placeholder="搜索或输入模型 ID" onKeyDown={event => {
          if (event.key !== 'Enter') return
          event.stopPropagation()
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          event.preventDefault()
          if (customId) selectModel(matches.length === 1 ? matches[0] : customId)
        }} />
      <div className="modelChoices">
        {matches.map(id => <button type="button" className="modelChoice" key={id} aria-pressed={id === model} onClick={() => selectModel(id)}>
          <span>{id}</span>{id === model ? <Icon name="check" size={14} /> : null}
        </button>)}
        {customId && !ids.includes(customId) ? <button type="button" className="modelChoice" onClick={() => selectModel(customId)}><span>使用 {customId}</span></button> : null}
      </div>
    </div> : null}
  </div>
}

function ComposerBox({
  snapshot, providers, activeProviderId, activeModel, modelOptions, onSelectProvider, onChangeModel,
  selectedSkillIds, setSelectedSkillIds, onOpenSettings,
  catalog, effective, attachments, setAttachments, addAttachmentFiles, readingAttachments, running, stopping, onStop,
  composerApiRef, errorTextValue, setErrorTextValue, parentProposal
}) {
  const aui = useAui()
  const composerText = useAuiState(state => state.composer?.text ?? '')
  const textareaRef = useRef(null), composingRef = useRef(false), pendingCaretRef = useRef(null)
  const [caret, setCaret] = useState(0), [suggestionIndex, setSuggestionIndex] = useState(0), [suppressedFor, setSuppressedFor] = useState('')
  const [focused, setFocused] = useState(false)
  const fileRef = useRef(null), suggestionRef = useRef(null)

  useEffect(() => {
    if (!composerApiRef) return
    composerApiRef.current = {
      setText: text => {
        try { aui.composer().setText(text) } catch {}
        pendingCaretRef.current = String(text || '').length
        setCaret(String(text || '').length)
      },
      getText: () => textareaRef.current?.value ?? composerText,
      focus: () => textareaRef.current?.focus()
    }
  }, [aui, composerApiRef, composerText])

  // Apply deferred caret position reliably after React commits updated composer text.
  useEffect(() => {
    if (pendingCaretRef.current == null) return
    const nextCaret = Math.min(pendingCaretRef.current, composerText.length)
    pendingCaretRef.current = null
    const element = textareaRef.current
    if (!element) return
    requestAnimationFrame(() => {
      try {
        element.focus()
        element.setSelectionRange(nextCaret, nextCaret)
        setCaret(nextCaret)
      } catch {}
    })
  }, [composerText])

  useEffect(() => {
    const focus = () => { requestAnimationFrame(() => textareaRef.current?.focus()) }
    const open = () => { setSuppressedFor(''); focus() }
    const prefill = event => {
      setSuppressedFor('')
      if (event.detail?.text !== undefined) {
        const nextText = String(event.detail.text || '')
        try { aui.composer().setText(nextText) } catch {}
        pendingCaretRef.current = nextText.length
        setCaret(nextText.length)
      }
      focus()
    }
    window.addEventListener('modelstudio-ai-open', open)
    window.addEventListener('modelstudio-ai-focus-composer', focus)
    window.addEventListener('modelstudio-ai-prefill', prefill)
    return () => {
      window.removeEventListener('modelstudio-ai-open', open)
      window.removeEventListener('modelstudio-ai-focus-composer', focus)
      window.removeEventListener('modelstudio-ai-prefill', prefill)
    }
  }, [aui])

  const updateCaret = () => {
    const element = textareaRef.current
    if (!element) return
    setCaret(element.selectionStart ?? element.value.length)
  }
  const safeCaret = Math.min(caret, composerText.length)
  const before = composerText.slice(0, safeCaret)
  const slashMatch = /(?:^|\s)\/([a-z0-9-]*)$/.exec(before)
  const atMatch = /(?<![A-Za-z0-9_.+-])@([\p{L}\p{N}_-]*)$/u.exec(before)
  const popup = !focused || running || composerText === suppressedFor ? null : (
    slashMatch ? { type: 'skill', query: slashMatch[1], start: safeCaret - slashMatch[1].length - 1 }
      : atMatch ? { type: 'model', query: atMatch[1], start: safeCaret - atMatch[1].length - 1 } : null
  )
  const skillItems = popup?.type === 'skill'
    ? (effective.skills || []).filter(item => item.name.toLowerCase().includes(popup.query.toLowerCase()) || item.description.toLowerCase().includes(popup.query.toLowerCase())).slice(0, 12)
    : []
  const modelItems = popup?.type === 'model'
    ? (catalog || []).filter(item => item.name.toLowerCase().includes(popup.query.toLowerCase()) || item.id.toLowerCase().includes(popup.query.toLowerCase())).slice(0, 12)
    : []
  const items = popup?.type === 'skill' ? skillItems : modelItems
  useEffect(() => { setSuggestionIndex(0) }, [popup?.type, popup?.query])
  const activeIndex = items.length ? suggestionIndex % items.length : -1
  useEffect(() => {
    const option = suggestionRef.current?.children[activeIndex + 1]
    if (activeIndex >= 0) option?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, popup?.query])

  const choose = item => {
    if (!popup) return
    if (popup.type === 'skill') {
      const next = composerText.slice(0, popup.start) + composerText.slice(safeCaret)
      pendingCaretRef.current = popup.start
      aui.composer().setText(next)
      if (!selectedSkillIds.includes(item.id)) setSelectedSkillIds([...selectedSkillIds, item.id])
      setCaret(popup.start)
    } else {
      const token = modelMention(item, catalog)
      const next = composerText.slice(0, popup.start) + token + ' ' + composerText.slice(safeCaret)
      const nextPos = popup.start + token.length + 1
      pendingCaretRef.current = nextPos
      aui.composer().setText(next)
      setCaret(nextPos)
    }
    setSuppressedFor('')
  }
  const onKeyDown = event => {
    const native = event.nativeEvent || event
    if (composingRef.current || native.isComposing || event.keyCode === 229) {
      if (event.key === 'Enter' || event.key === '/') event.stopPropagation()
      return
    }
    if (popup && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (event.key === 'ArrowDown' && items.length) { event.preventDefault(); event.stopPropagation(); setSuggestionIndex(index => (index + 1) % items.length); return }
      if (event.key === 'ArrowUp' && items.length) { event.preventDefault(); event.stopPropagation(); setSuggestionIndex(index => (index - 1 + items.length) % items.length); return }
      if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey && items.length) { event.preventDefault(); event.stopPropagation(); choose(items[activeIndex]); return }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setSuppressedFor(composerText); return }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault(); event.stopPropagation()
      if (!running && !readingAttachments && composerText.trim()) textareaRef.current?.closest('form')?.requestSubmit()
    }
    if (event.key === '/' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's')) event.stopPropagation()
  }
  const hasChips = selectedSkillIds.length > 0 || attachments.length > 0 || !!parentProposal || !!snapshot.dirty
  return <div className="composerArea">
    {errorTextValue ? <div className="composerError" role="alert"><Icon name="alert" size={14} /><span>{errorTextValue}</span><button type="button" className="iconBtn" onClick={() => setErrorTextValue('')} aria-label="关闭提示"><Icon name="close" size={12} /></button></div> : null}
    {hasChips ? <div className="contextChips">
      {parentProposal ? <span className="ctxChip bindingChip" title={parentProposal.summary}><Icon name="edit" size={11} /><span className="clip">待审草稿 · {parentProposal.summary}</span></span> : null}
      {snapshot.dirty ? <span className="ctxChip dirtyChip">未保存，发送前将自动保存</span> : null}
      {selectedSkillIds.map(id => {
        const item = effective.skills?.find(skill => skill.id === id)
        return item ? <span className="ctxChip skillChip" key={id}>/{item.name}{!running ? <button type="button" aria-label={'移除本轮技能 ' + item.name} onClick={() => setSelectedSkillIds(selectedSkillIds.filter(value => value !== id))}>×</button> : null}</span> : null
      })}
      {attachments.map(item => <span className="ctxChip attachChip" key={item.id} title={item.name}><Icon name="file" size={11} /><span className="clip">{item.name}</span>{!running ? <button type="button" aria-label={'移除附件 ' + item.name} onClick={() => setAttachments(previous => previous.filter(entry => entry.id !== item.id))}>×</button> : null}</span>)}
    </div> : null}
    {readingAttachments ? <span className="attachmentStatus" role="status">正在读取附件…</span> : null}
    <ComposerPrimitive.Root className="composer">
      {popup ? <div ref={suggestionRef} id="ai-composer-suggestions" className="suggestions" role="listbox" aria-label={popup.type === 'skill' ? '选择技能' : '选择引用模型'}>
        <div className="suggestionsHead">{popup.type === 'skill' ? '技能' : '引用模型'}<span>{items.length ? '↑↓ · Enter' : '无匹配'}</span></div>
        {items.map((item, index) => <button type="button" role="option" id={"ai-suggestion-" + index} aria-selected={index === activeIndex} key={item.id} className={'suggestionItem ' + (index === activeIndex ? 'active' : '')} onPointerMove={() => setSuggestionIndex(index)} onMouseDown={event => event.preventDefault()} onClick={event => { event.preventDefault(); choose(item) }}>
          <span className="suggestionGlyph"><Icon name={popup.type === 'skill' ? 'file' : 'cube'} size={14} /></span>
          <span className="clip"><b>{popup.type === 'skill' ? '/' + item.name : '@' + item.name}</b><small>{popup.type === 'skill' ? item.description : item.domain}</small></span>
          {popup.type === 'skill' ? <span className={'triggerBadge trigger-' + item.trigger}>{TRIGGER_LABEL[item.trigger]}</span> : null}
        </button>)}
      </div> : null}
      <ComposerPrimitive.Input ref={textareaRef} className="composerInput" placeholder="输入需求，@ 引用模型，/ 调用技能" rows={1} maxRows={7} autoFocus={false} submitMode="none" addAttachmentOnPaste={false}
        aria-label="给 AI 助手发消息" aria-controls={popup ? 'ai-composer-suggestions' : undefined} aria-activedescendant={activeIndex >= 0 ? 'ai-suggestion-' + activeIndex : undefined}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        onKeyDown={onKeyDown} onCompositionStart={() => { composingRef.current = true }} onCompositionEnd={() => { composingRef.current = false; updateCaret() }} onSelect={updateCaret} onKeyUp={updateCaret} onClick={updateCaret} onInput={updateCaret} />
      <div className="composerBar">
        <div className="composerTools">
          <button type="button" className="iconBtn" disabled={running || readingAttachments} title="添加文本附件" aria-label="添加附件" onClick={() => fileRef.current?.click()}><Icon name="plus" size={17} /></button>
          <input ref={fileRef} hidden type="file" multiple onChange={event => { addAttachmentFiles(event.target.files); event.target.value = '' }} />
          <ModelPicker providers={providers} providerId={activeProviderId} model={activeModel} modelOptions={modelOptions}
            onSelectProvider={onSelectProvider} onChangeModel={onChangeModel} onOpenSettings={onOpenSettings} disabled={running} />
        </div>
        {running
          ? <button type="button" className="stopBtn" onClick={onStop} disabled={stopping} aria-label={stopping ? '停止中' : '停止生成'} title="停止生成"><Icon name="stop" size={14} /></button>
          : <ComposerPrimitive.Send className="sendBtn" aria-label="发送消息" title="发送 (Enter)"><Icon name="send" size={16} /></ComposerPrimitive.Send>}
      </div>
    </ComposerPrimitive.Root>
  </div>
}

function HistoryView({ threads, activeThreadId, onSwitch, onNew, onChanges, onRename, onDelete }) {
  return <div className="historyView">
    <div className="subHeader">
      <button type="button" className="ghostBtn tiny" onClick={onChanges}>变更记录</button>
      <button type="button" className="primaryBtn tiny" onClick={onNew}><Icon name="plus" size={14} />新对话</button>
    </div>
    {!threads.length ? <Empty icon="history" title="暂无历史会话">发送消息后会自动保存在本机。</Empty> : <div className="threadList">{threads.map(item => <div className={'threadItem ' + (item.id === activeThreadId ? 'active' : '')} key={item.id}>
      <button type="button" className="threadOpen" onClick={() => onSwitch(item.id)}>
        <b className="clip">{item.title}</b>
        <small className="clip">{item.model || '未选模型'}{item.providerMissing ? '（服务已删）' : ''} · {formatTime(item.updatedAt)}</small>
      </button>
      <div className="threadItemActions">
        <button type="button" className="iconBtn" title="重命名" aria-label={'重命名 ' + item.title} onClick={() => onRename(item)}><Icon name="edit" size={13} /></button>
        <button type="button" className="iconBtn dangerText" title="删除" aria-label={'删除 ' + item.title} onClick={() => onDelete(item)}><Icon name="trash" size={13} /></button>
      </div>
    </div>)}</div>}
  </div>
}

function ChangesView({ changes, snapshot, busy, onUndo, onRestore, onReturn, onOpen }) {
  return <div className="historyView">
    <div className="subHeader"><small>{snapshot.versionName} · 修订 {changes.currentRevision}</small></div>
    {!changes.items.length ? <Empty icon="history" title="暂无变更记录">应用草稿后可在此撤销或恢复。</Empty> : <div className="changeHistory">{changes.items.map(item => {
      const isSnapshot = item.kind === 'apply' && item.mode === 'current'
      const expiredTime = item.expiresAt ? Date.parse(item.expiresAt) : NaN
      const expired = isSnapshot && (item.expired ?? (item.undoStatus === 'expired' || (!Number.isNaN(expiredTime) && expiredTime <= Date.now())))
      const state = expired ? '已到期' : item.undoStatus === 'undone' ? '已撤销' : item.canUndoInPlace ? '可撤销'
        : item.canRestoreCopy ? '可恢复副本' : '不可恢复'
      const title = item.kind === 'undo' ? '撤销修改' : item.kind === 'restore' ? '恢复副本'
        : item.mode === 'new' ? '应用到新版本' : '应用到当前版本'
      return <article className="changeHistoryItem" key={item.id}>
        <strong>{item.note || title}</strong>
        <small>{title} · {item.targetVersionName || snapshot.versionName} · 修订 {item.beforeRevision}→{item.afterRevision} · {formatTime(item.createdAt)}{isSnapshot ? ' · ' + state : ''}</small>
        <div className="changeHistoryActions">
          {item.canUndoInPlace && !expired ? <button type="button" className="secondaryBtn tiny" disabled={busy} onClick={() => onUndo({ ...item, changeId: item.id, proposalSummary: item.note })}>撤销本次修改</button> : null}
          {item.canRestoreCopy && !expired ? <button type="button" className="secondaryBtn tiny" disabled={busy} onClick={() => onRestore(item.id)}>恢复为新版本</button> : null}
          {item.canReturnToSource ? <button type="button" className="ghostBtn tiny" disabled={busy} onClick={() => onReturn(item.sourceVersionId === snapshot.versionId ? item.targetVersionId : item.sourceVersionId)}>{item.sourceVersionId === snapshot.versionId ? '前往 ' + item.targetVersionName : '返回 ' + item.sourceVersionName}</button> : null}
          {item.proposalId && item.sourceVersionId === snapshot.versionId ? <button type="button" className="ghostBtn tiny" onClick={() => onOpen({ id: item.proposalId })}>查看草稿</button> : null}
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
  const canUndo = !isNew && !undone && result.mode === 'current' && !restoreOffer
  return <div className={'applyBanner ' + (undone ? 'undone' : '')} role="status">
    <div className="applyBannerText">
      <strong>{undone ? '本次修改已撤销' : result.restoreMode ? '已从快照恢复新版本' : isNew ? '已应用到新版本 ' + result.targetVersionName : '已应用到 ' + (result.targetVersionName || snapshot.versionName)}</strong>
      <small>{undone ? '修订 ' + result.revision + ' · 原提案不能再次应用' : isNew ? '修订 1 · 原版本保留' : '修订 ' + result.revision}</small>
    </div>
    <div className="applyBannerActions">
      {canUndo ? <button type="button" className="secondaryBtn tiny" disabled={busy} onClick={onUndo}>{busy ? '处理中…' : '撤销本次修改'}</button> : null}
      {!isNew && !undone && result.mode === 'current' && restoreOffer ? <button type="button" className="secondaryBtn tiny" disabled={busy} onClick={onRestore}>恢复为新版本</button> : null}
      {isNew ? (currentTarget ? <button type="button" className="secondaryBtn tiny" onClick={() => onReturn(result.sourceVersionId)}>返回 {result.sourceVersionName || '原版本'}</button> : <button type="button" className="secondaryBtn tiny" onClick={() => onReturn(result.targetVersionId)}>前往 {result.targetVersionName}</button>) : null}
      <button type="button" className="ghostBtn tiny" onClick={onContinue} aria-label="关闭应用提示"><Icon name="close" size={13} /></button>
    </div>
  </div>
}

export default function AIApp() {
  const bridge = getBridge()
  const initial = useMemo(() => bridge?.readSelection?.() || EMPTY_SNAP, [bridge])
  const [snap, setSnap] = useState(initial)
  const [view, setView] = useState('chat'), [settingsTab, setSettingsTab] = useState('providers')
  const [providers, setProviders] = useState([]), [activeProviderId, setActiveProviderId] = useState(''), [activeModel, setActiveModel] = useState('')
  const [modelOptionsByProvider, setModelOptionsByProvider] = useState({})
  const [selectedSkillIds, setSelectedSkillIds] = useState([]), [attachments, setAttachments] = useState([])
  const [readingAttachments, setReadingAttachments] = useState(false)
  const [threads, setThreads] = useState([])
  const [activeThreadId, setActiveThreadId] = useState(null), [thread, setThread] = useState(null), [loadingThread, setLoadingThread] = useState(false)
  const [messages, setMessages] = useState([]), [runsById, setRunsById] = useState({}), [proposals, setProposals] = useState({})
  const [earlierCursor, setEarlierCursor] = useState(null), [loadingEarlier, setLoadingEarlier] = useState(false)
  const [effective, setEffective] = useState({ skills: [], disabled: [] }), [changes, setChanges] = useState({ items: [], currentRevision: 0 })
  const [running, setRunning] = useState(false), [stopping, setStopping] = useState(false), [resumedRunId, setResumedRunId] = useState(null)
  const [errorTextValue, setErrorTextValue] = useState(''), [uiError, setUiError] = useState(null), [notice, setNotice] = useState('')
  const [previewProposal, setPreviewProposal] = useState(null)
  const [applyResult, setApplyResult] = useState(null), [busyProposal, setBusyProposal] = useState(null), [applyBusy, setApplyBusy] = useState(false), [restoreOffer, setRestoreOffer] = useState(null)
  const [showNewIndicator, setShowNewIndicator] = useState(false)
  const [renameTarget, setRenameTarget] = useState(null), [renameValue, setRenameValue] = useState(''), [deleteTarget, setDeleteTarget] = useState(null)
  const [restoreDialog, setRestoreDialog] = useState(null), [restoreName, setRestoreName] = useState('')
  const [skillsRefreshKey, setSkillsRefreshKey] = useState(0)

  const snapRef = useRef(snap); snapRef.current = snap
  const epochRef = useRef(0)
  const flashTimerRef = useRef(null)
  const messagesRef = useRef(messages); messagesRef.current = messages
  const activeThreadIdRef = useRef(activeThreadId); activeThreadIdRef.current = activeThreadId
  const activeThreadRef = useRef(thread); activeThreadRef.current = thread
  const runsByIdRef = useRef(runsById); runsByIdRef.current = runsById
  const proposalsRef = useRef(proposals); proposalsRef.current = proposals
  const activeRef = useRef(null), runningRef = useRef(running); runningRef.current = running
  const providersRef = useRef(providers); providersRef.current = providers
  const activeProviderIdRef = useRef(activeProviderId); activeProviderIdRef.current = activeProviderId
  const activeModelRef = useRef(activeModel); activeModelRef.current = activeModel
  const selectedSkillIdsRef = useRef(selectedSkillIds); selectedSkillIdsRef.current = selectedSkillIds
  const attachmentsRef = useRef(attachments); attachmentsRef.current = attachments
  const attachmentReadRef = useRef(null)
  const effectiveRef = useRef(effective); effectiveRef.current = effective
  const viewportRef = useRef(null), atBottomRef = useRef(true), forceScrollRef = useRef(true)
  const earlierRequestRef = useRef(null), prependScrollRef = useRef(null)
  const composerApiRef = useRef(null), sendHandlerRef = useRef(null), stopRef = useRef(null)
  const prevMessageCountRef = useRef(0)

  const flash = useCallback(text => {
    setNotice(text)
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current)
    flashTimerRef.current = setTimeout(() => { setNotice(''); flashTimerRef.current = null }, 3600)
  }, [])
  useEffect(() => () => { if (flashTimerRef.current) clearTimeout(flashTimerRef.current) }, [])

  const clearAttachments = useCallback(() => {
    attachmentReadRef.current = null
    attachmentsRef.current = []
    setAttachments([])
    setReadingAttachments(false)
  }, [])

  const resetThreadState = useCallback(() => {
    setActiveThreadId(null); activeThreadIdRef.current = null
    setThread(null); activeThreadRef.current = null
    setMessages([]); messagesRef.current = []; prevMessageCountRef.current = 0
    earlierRequestRef.current = prependScrollRef.current = null
    setEarlierCursor(null); setLoadingEarlier(false)
    setRunsById({}); runsByIdRef.current = {}
    setProposals({}); proposalsRef.current = {}
    setResumedRunId(null); setPreviewProposal(null); setShowNewIndicator(false)
  }, [])

  const startEmptyContext = useCallback(message => {
    resetThreadState()
    setEffective({ skills: [], disabled: [] })
    setErrorTextValue(''); setUiError(null)
    if (message) flash(message)
  }, [resetThreadState, flash])

  const loadProposalsForRuns = useCallback(async (runList, snapshotForCalls = snapRef.current) => {
    const tid = activeThreadIdRef.current, epoch = epochRef.current
    const ids = [...new Set((runList || []).flatMap(run => run.proposalIds || []))]
    if (!ids.length) return
    const loaded = await Promise.all(ids.map(id => apiV(snapshotForCalls, '/proposals/' + encodeURIComponent(id)).then(response => response.proposal).catch(() => null)))
    if (epoch !== epochRef.current || tid !== activeThreadIdRef.current || snapshotForCalls.versionId !== snapRef.current.versionId || snapshotForCalls.projectId !== snapRef.current.projectId) return
    setProposals(previous => { const next = { ...previous }; for (const proposal of loaded) if (proposal) next[proposal.id] = proposal; return next })
  }, [])

  const applyMessagesPayload = useCallback(async (tid, value, snapshotForCalls = snapRef.current, epoch = epochRef.current) => {
    if (epoch !== epochRef.current || (activeThreadIdRef.current && activeThreadIdRef.current !== tid)) return
    const recent = value.items || []
    const first = recent[0]
    const previous = messagesRef.current
    const older = first && previous.some(item => item.id === first.id) ? previous.filter(item => item.seq > 0 && item.seq < first.seq) : []
    const items = [...older, ...recent]
    setMessages(items); messagesRef.current = items
    if (!older.length) setEarlierCursor(value.nextBefore ?? null)
    const recentRuns = Object.fromEntries((value.runs || []).map(run => [run.id, run]))
    setRunsById(previousRuns => older.length ? { ...previousRuns, ...recentRuns } : recentRuns)
    await loadProposalsForRuns(value.runs || [], snapshotForCalls)
  }, [loadProposalsForRuns])

  const refreshThreadsFor = useCallback(async (s = snapRef.current, epoch = epochRef.current) => {
    try { const value = await apiV(s, '/threads'); if (epoch !== epochRef.current) return; setThreads(value.threads || []) } catch {}
  }, [])
  const refreshEffectiveFor = useCallback(async (s = snapRef.current, tid = activeThreadIdRef.current, epoch = epochRef.current) => {
    try {
      const value = await apiV(s, '/skills' + (tid ? '?threadId=' + encodeURIComponent(tid) : ''))
      if (epoch !== epochRef.current || tid !== activeThreadIdRef.current) return
      setEffective(value || { skills: [], disabled: [] })
      setSelectedSkillIds(ids => ids.filter(id => (value.skills || []).some(item => item.id === id)))
    } catch {}
  }, [])
  const refreshChangesFor = useCallback(async (s = snapRef.current) => {
    try {
      const value = await apiV(s, '/changes')
      if (s.projectId === snapRef.current.projectId && s.versionId === snapRef.current.versionId) setChanges(value)
    } catch {}
  }, [])

  useEffect(() => {
    if (!activeThreadId) refreshEffectiveFor(snapRef.current, null)
  }, [activeThreadId, refreshEffectiveFor])

  const loadProviders = useCallback(async () => {
    try { const value = await apiA('/providers'); setProviders(value.providers || []); return value.providers || [] }
    catch (error) { setUiError({ message: errorText(error) }); return [] }
  }, [])

  const reloadProposalsInState = useCallback(async () => {
    const runList = Object.values(runsByIdRef.current || {})
    const ids = [...new Set(runList.flatMap(run => run.proposalIds || []))]
    if (!ids.length) return
    const s = snapRef.current, tid = activeThreadIdRef.current, epoch = epochRef.current
    const loaded = await Promise.all(ids.map(id => apiV(s, '/proposals/' + encodeURIComponent(id)).then(response => response.proposal).catch(() => null)))
    if (epoch !== epochRef.current || tid !== activeThreadIdRef.current) return
    setProposals(previous => { const next = { ...previous }; for (const proposal of loaded) if (proposal) next[proposal.id] = proposal; return next })
  }, [])

  const refreshThreadAuthoritative = useCallback(async (tid = activeThreadIdRef.current, extraRunId = null, snapshotForCalls = snapRef.current) => {
    if (!tid) return null
    const epoch = epochRef.current
    try {
      const [threadValue, messagesValue] = await Promise.all([
        apiV(snapshotForCalls, '/threads/' + encodeURIComponent(tid)),
        apiV(snapshotForCalls, '/threads/' + encodeURIComponent(tid) + '/messages?limit=100')
      ])
      if (epoch !== epochRef.current || activeThreadIdRef.current !== tid) return null
      setThread(threadValue.thread); activeThreadRef.current = threadValue.thread
      await applyMessagesPayload(tid, messagesValue, snapshotForCalls, epoch)
      if (extraRunId) {
        try {
          const runValue = await apiV(snapshotForCalls, '/runs/' + encodeURIComponent(extraRunId))
          if (epoch === epochRef.current && activeThreadIdRef.current === tid) {
            setRunsById(previous => ({ ...previous, [runValue.run.id]: runValue.run }))
            await loadProposalsForRuns([runValue.run], snapshotForCalls)
          }
        } catch {}
      }
      return messagesValue
    } catch { return null }
  }, [applyMessagesPayload, loadProposalsForRuns])

  const loadThread = useCallback(async tid => {
    const s = snapRef.current, epoch = epochRef.current
    earlierRequestRef.current = prependScrollRef.current = null
    setLoadingEarlier(false)
    setLoadingThread(true); setErrorTextValue(''); setUiError(null)
    try {
      const [threadValue, messagesValue] = await Promise.all([
        apiV(s, '/threads/' + encodeURIComponent(tid)),
        apiV(s, '/threads/' + encodeURIComponent(tid) + '/messages?limit=100')
      ])
      if (epoch !== epochRef.current) return
      clearAttachments()
      setActiveThreadId(tid); activeThreadIdRef.current = tid
      setThread(threadValue.thread); activeThreadRef.current = threadValue.thread
      setMessages(messagesValue.items || []); messagesRef.current = messagesValue.items || []
      setEarlierCursor(messagesValue.nextBefore ?? null)
      prevMessageCountRef.current = (messagesValue.items || []).length
      setRunsById(Object.fromEntries((messagesValue.runs || []).map(run => [run.id, run])))
      setProposals({})
      await loadProposalsForRuns(messagesValue.runs || [], s)
      if (epoch !== epochRef.current || activeThreadIdRef.current !== tid) return
      const wantedProvider = providersRef.current.find(item => item.id === threadValue.thread.providerId)
      setSelectedSkillIds([]); selectedSkillIdsRef.current = []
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
    finally { if (epoch === epochRef.current) setLoadingThread(false) }
  }, [clearAttachments, loadProposalsForRuns, refreshEffectiveFor])

  async function loadEarlierMessages() {
    const tid = activeThreadIdRef.current, cursor = earlierCursor
    if (!tid || !cursor || earlierRequestRef.current || runningRef.current) return
    const request = { tid, epoch: epochRef.current, snapshot: snapRef.current }
    earlierRequestRef.current = request
    setLoadingEarlier(true)
    const isCurrent = () => earlierRequestRef.current === request && epochRef.current === request.epoch && activeThreadIdRef.current === tid
    try {
      const value = await apiV(request.snapshot, '/threads/' + encodeURIComponent(tid) + '/messages?limit=100&before=' + cursor)
      if (!isCurrent()) return
      const ids = new Set(messagesRef.current.map(item => item.id))
      const merged = [...(value.items || []).filter(item => !ids.has(item.id)), ...messagesRef.current]
      const viewport = viewportRef.current
      if (viewport) prependScrollRef.current = { height: viewport.scrollHeight, top: viewport.scrollTop }
      setEarlierCursor(value.nextBefore ?? null)
      setMessages(merged); messagesRef.current = merged
      const runs = value.runs || []
      setRunsById(previous => ({ ...Object.fromEntries(runs.map(run => [run.id, run])), ...previous }))
      await loadProposalsForRuns(runs, request.snapshot)
    } catch (error) { if (isCurrent()) setUiError({ message: '加载历史失败：' + errorText(error) }) }
    finally {
      if (isCurrent()) { earlierRequestRef.current = null; setLoadingEarlier(false) }
    }
  }

  useEffect(() => {
    const unsubscribe = bridge.subscribe(setSnap)
    loadProviders()
    return unsubscribe
  }, [bridge, loadProviders])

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
      if (cancelled || activeProviderIdRef.current !== activeProviderId) return
      const ids = (value.models || []).map(item => item.id)
      setModelOptionsByProvider(prev => ({ ...prev, [activeProviderId]: ids }))
      if (!activeModelRef.current && ids[0]) { setActiveModel(ids[0]); activeModelRef.current = ids[0] }
    }).catch(() => {})
    return () => { cancelled = true }
  }, [activeProviderId])

  const handleSelectProvider = useCallback(id => {
    if (id === activeProviderIdRef.current || runningRef.current) return
    const nextProvider = providersRef.current.find(item => item.id === id)
    if (activeThreadIdRef.current) {
      startEmptyContext('已切换服务，发送时将新建对话。')
      refreshEffectiveFor(snapRef.current, null)
    }
    setActiveProviderId(id); activeProviderIdRef.current = id
    setActiveModel(nextProvider?.defaultModel || ''); activeModelRef.current = nextProvider?.defaultModel || ''
  }, [startEmptyContext, refreshEffectiveFor])

  const handleChangeModel = useCallback(value => {
    setActiveModel(value); activeModelRef.current = value
  }, [])

  useEffect(() => {
    const onSettings = event => { setSettingsTab(event.detail?.tab || 'providers'); setView('settings') }
    const onPreview = async event => {
      if (!event.detail?.proposalId) return
      try { const value = await apiV(snapRef.current, '/proposals/' + encodeURIComponent(event.detail.proposalId)); setPreviewProposal(value.proposal) } catch {}
    }
    const onClear = () => setPreviewProposal(null)
    window.addEventListener('modelstudio-ai-open-settings', onSettings)
    window.addEventListener('modelstudio-ai-show-preview', onPreview)
    window.addEventListener('modelstudio-ai-clear-preview', onClear)
    return () => {
      window.removeEventListener('modelstudio-ai-open-settings', onSettings)
      window.removeEventListener('modelstudio-ai-show-preview', onPreview)
      window.removeEventListener('modelstudio-ai-clear-preview', onClear)
    }
  }, [])

  useEffect(() => {
    const epoch = ++epochRef.current
    const obsolete = activeRef.current
    obsolete?.controller?.abort()
    if (obsolete?.runId && obsolete.snapshot) apiV(obsolete.snapshot, '/runs/' + encodeURIComponent(obsolete.runId) + '/cancel', { method: 'POST', body: {} }).catch(() => {})
    activeRef.current = null
    setRunning(false); runningRef.current = false; setStopping(false)
    resetThreadState()
    const s = snapRef.current
    clearAttachments()
    setSelectedSkillIds([]); setErrorTextValue(''); setUiError(null); setNotice(''); setView('chat')
    setApplyBusy(false); setBusyProposal(null); setRestoreOffer(null); setRestoreDialog(null)
    setChanges({ items: [], currentRevision: s.revision })
    setApplyResult(previous => previous && previous.projectId === s.projectId && (previous.sourceVersionId === s.versionId || previous.targetVersionId === s.versionId) ? previous : null)
    refreshThreadsFor(s, epoch); refreshEffectiveFor(s, null, epoch); refreshChangesFor(s)
  }, [snap.projectId, snap.versionId, clearAttachments])

  const prevRevisionRef = useRef(snap.revision)
  useEffect(() => {
    if (prevRevisionRef.current === snap.revision) return
    prevRevisionRef.current = snap.revision
    const s = snapRef.current
    refreshChangesFor(s)
    if (activeThreadIdRef.current && !runningRef.current) reloadProposalsInState()
  }, [snap.revision, refreshChangesFor, reloadProposalsInState])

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

  const scrollBottom = useCallback(behavior => {
    const element = viewportRef.current
    if (!element) return
    element.scrollTo({ top: element.scrollHeight, behavior: behavior || 'auto' })
  }, [])
  useLayoutEffect(() => {
    const viewport = viewportRef.current, previous = prependScrollRef.current
    if (!viewport || !previous) return
    prependScrollRef.current = null
    prevMessageCountRef.current = messages.length
    atBottomRef.current = false
    viewport.scrollTop = previous.top + viewport.scrollHeight - previous.height
  }, [messages])
  useEffect(() => {
    const grew = messages.length > prevMessageCountRef.current
    prevMessageCountRef.current = messages.length
    if (forceScrollRef.current) {
      forceScrollRef.current = false; atBottomRef.current = true; setShowNewIndicator(false)
      requestAnimationFrame(() => scrollBottom())
    } else if (atBottomRef.current) scrollBottom()
    else if (grew) setShowNewIndicator(true)
  }, [messages, scrollBottom])
  useEffect(() => {
    if (forceScrollRef.current) {
      forceScrollRef.current = false; atBottomRef.current = true
      requestAnimationFrame(() => scrollBottom())
    }
  }, [activeThreadId, scrollBottom])
  const onViewportScroll = () => {
    const element = viewportRef.current
    if (!element) return
    const bottom = element.scrollHeight - element.scrollTop - element.clientHeight < 48
    atBottomRef.current = bottom
    if (bottom) setShowNewIndicator(false)
  }

  useEffect(() => {
    const listener = event => {
      const detail = event.detail || {}
      const catalog = snapRef.current.modelCatalog
      const model = catalog.find(item => item.id === detail.modelId)
      if (detail.kind !== 'prefill' && (detail.kind !== 'add' || !model)) return
      setView('chat')
      requestAnimationFrame(() => {
        const current = composerApiRef.current?.getText() || ''
        const text = detail.kind === 'add' ? [current.trimEnd(), modelMention(model, catalog)].filter(Boolean).join(' ') + ' '
          : detail.text || ''
        window.dispatchEvent(new CustomEvent('modelstudio-ai-prefill', { detail: { text } }))
      })
    }
    window.addEventListener('modelstudio-ai-context', listener)
    return () => window.removeEventListener('modelstudio-ai-context', listener)
  }, [])

  useEffect(() => { window.dispatchEvent(new CustomEvent('modelstudio-ai-open')) }, [])

  async function addAttachmentFiles(files) {
    const incoming = Array.from(files || [])
    if (!incoming.length || runningRef.current || attachmentReadRef.current) return
    attachmentReadRef.current = incoming
    setReadingAttachments(true)
    setErrorTextValue('')
    const items = [], failed = []
    for (const file of incoming) {
      try {
        const bytes = new Uint8Array(await file.arrayBuffer())
        if (attachmentReadRef.current !== incoming) return
        const content = decodeAttachmentText(bytes)
        items.push({ id: rid('att'), name: file.name, mime: file.type || 'text/plain', content })
      } catch {
        if (attachmentReadRef.current !== incoming) return
        failed.push(file.name)
      }
    }
    attachmentReadRef.current = null
    setReadingAttachments(false)
    if (items.length) setAttachments(previous => [...previous, ...items])
    if (failed.length) {
      const names = failed.slice(0, 3).join('、') + (failed.length > 3 ? ' 等 ' + failed.length + ' 个文件' : '')
      setErrorTextValue('无法读取为文本：' + names + '。支持 UTF-8、带 BOM 的 UTF-16 和 GBK / GB18030。')
    }
  }

  async function refreshAllAfterProviderChange() {
    const list = await loadProviders()
    if (activeProviderIdRef.current && !list.some(item => item.id === activeProviderIdRef.current)) { setActiveProviderId(''); setActiveModel('') }
  }
  function openSettings(tab = 'providers') {
    setSettingsTab(tab); setView('settings')
    refreshEffectiveFor(snapRef.current, activeThreadIdRef.current)
    refreshChangesFor(snapRef.current)
    setSkillsRefreshKey(key => key + 1)
  }
  function handleSettingsChange(kind) {
    if ((typeof kind === 'object' && kind && (kind.provider || kind.id)) || typeof kind === 'string') refreshAllAfterProviderChange()
    if (kind?.type === 'skillChanged' || kind?.type === 'skillBinding' || kind === 'imported') {
      refreshEffectiveFor(snapRef.current, activeThreadIdRef.current)
      reloadProposalsInState()
      refreshChangesFor(snapRef.current)
      refreshThreadsFor(snapRef.current, epochRef.current)
    }
  }

  async function stopRun() {
    const active = activeRef.current
    if (!active) return
    setStopping(true)
    try {
      const snapshot = active.snapshot || snapRef.current
      if (!active.runId && active.threadId && active.requestId) {
        try {
          // Single-response providers return the stream headers only after inference.
          const path = '/threads/' + encodeURIComponent(active.threadId) + '/runs?requestId=' + encodeURIComponent(active.requestId)
          active.runId = (await apiV(snapshot, path)).run.id
        } catch {}
      }
      if (active.runId) { try { await apiV(snapshot, '/runs/' + encodeURIComponent(active.runId) + '/cancel', { method: 'POST', body: {} }) } catch {} }
      if (active.controller) active.controller.abort()
      if (active.external && activeRef.current === active) {
        setRunning(false); runningRef.current = false; setResumedRunId(null); activeRef.current = null; setStopping(false)
        await refreshThreadAuthoritative(active.threadId || activeThreadIdRef.current, active.runId)
      }
    } catch { setStopping(false) }
  }
  stopRef.current = stopRun

  async function newChat() {
    if (runningRef.current) await stopRun()
    resetThreadState(); setView('chat')
    clearAttachments()
    setSelectedSkillIds([]); setErrorTextValue(''); setUiError(null); setApplyResult(null); setRestoreOffer(null)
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
    const nextTitle = renameValue.trim()
    try {
      await apiV(snapRef.current, '/threads/' + encodeURIComponent(renameTarget.id), { method: 'PATCH', body: { title: nextTitle } })
      setThreads(previous => previous.map(item => item.id === renameTarget.id ? { ...item, title: nextTitle } : item))
      if (activeThreadRef.current?.id === renameTarget.id) setThread(previous => ({ ...previous, title: nextTitle }))
      setRenameTarget(null)
    } catch (error) { setUiError({ message: errorText(error) }); setRenameTarget(null) }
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

  function restoreDraftIfEmpty(text) {
    try {
      const current = composerApiRef.current?.getText() || ''
      if (!current.trim() && text) composerApiRef.current?.setText(text)
    } catch {}
  }

  function buildPayload(text, revision, extra = {}) {
    return {
      text, revision, providerId: activeProviderIdRef.current, model: activeModelRef.current.trim(),
      modelIds: mentionedModels(text, snapRef.current.modelCatalog), skillIds: selectedSkillIdsRef.current.slice(),
      attachments: attachmentsRef.current.map(item => ({ name: item.name, content: item.content, mime: item.mime })), ...extra
    }
  }

  async function branchSend(source, text) {
    if (runningRef.current || attachmentReadRef.current) return
    const provider = providersRef.current.find(item => item.id === activeProviderIdRef.current)
    if (!provider) { setUiError({ message: '请先在设置中添加并选择模型服务。' }); return }
    if (!provider.secretConfigured) { setUiError({ message: '所选服务凭据未配置，请先在设置中补齐。' }); return }
    if (!activeModelRef.current.trim()) { setUiError({ message: '请先填写或选择模型 ID。' }); return }
    let captured
    try { captured = await bridge.flushAndCapture() } catch (error) { setUiError({ message: '发送前需要完成保存：' + errorText(error) }); return }
    if (attachmentReadRef.current || activeThreadIdRef.current !== source.threadId) return
    const payload = buildPayload(text, captured.revision, {
      branchFromMessageId: source.id, attachments: historicalAttachments(source), skillIds: []
    })
    await executeSend(payload)
  }

  function regenerateMessage(reply) {
    const source = messagesRef.current.find(item => item.role === 'user' &&
      (reply.runId ? item.runId === reply.runId : item.seq === reply.seq - 1))
    if (!source) { setUiError({ message: '请先加载这条回复对应的用户消息，再重新生成。' }); return }
    const text = messagesText(source.parts)
    if (text) branchSend(source, text)
  }

  async function requestSend(text) {
    if (runningRef.current) return
    if (attachmentReadRef.current) { restoreDraftIfEmpty(text); return }
    if (!text || !text.trim()) return
    const provider = providersRef.current.find(item => item.id === activeProviderIdRef.current)
    if (!provider) { setErrorTextValue('请先在设置中添加并选择模型服务。'); restoreDraftIfEmpty(text); return }
    if (!provider.secretConfigured) { setErrorTextValue('所选服务的凭据未配置，请前往设置补齐。'); restoreDraftIfEmpty(text); return }
    if (!activeModelRef.current.trim()) { setErrorTextValue('请先选择或填写模型 ID。'); restoreDraftIfEmpty(text); return }
    setErrorTextValue(''); setUiError(null)
    let captured
    try { captured = await bridge.flushAndCapture() }
    catch (error) { setErrorTextValue('保存尚未完成：' + errorText(error)); restoreDraftIfEmpty(text); return }
    if (attachmentReadRef.current) { restoreDraftIfEmpty(text); return }
    if (captured.projectId !== snapRef.current.projectId || captured.versionId !== snapRef.current.versionId || captured.generation !== snapRef.current.generation) {
      setErrorTextValue('项目或版本已切换，请重新发送。'); restoreDraftIfEmpty(text); return
    }
    if (captured.dirty) { setErrorTextValue('仍有未保存修改，请先保存后再发送。'); restoreDraftIfEmpty(text); return }
    const payload = buildPayload(text, captured.revision)
    const active = activeThreadRef.current
    if (active && active.providerId !== payload.providerId) {
      startEmptyContext('已切换服务，发送时将新建对话。')
    }
    if (activeThreadIdRef.current && active?.model === payload.model) {
      payload.parentProposalId = latestPending(proposalsRef.current, activeThreadIdRef.current, captured.revision)?.id ?? null
    }
    await executeSend(payload)
  }
  sendHandlerRef.current = requestSend

  async function executeSend(payload) {
    if (runningRef.current) return
    const s = snapRef.current
    setRunning(true); runningRef.current = true; setStopping(false); setUiError(null); setErrorTextValue('')
    setApplyResult(previous => previous && previous.mode === 'current' ? previous : null)
    const requestId = rid('req')
    const localUserId = 'local-user-' + requestId, localAssistantId = 'local-assistant-' + requestId
    let tid = activeThreadIdRef.current
    const submitted = { requestId, runId: null, controller: new AbortController(), threadId: tid, snapshot: s }
    activeRef.current = submitted
    const isCurrent = () => activeRef.current === submitted && s.generation === snapRef.current.generation
    try {
      if (payload.branchFromMessageId || !tid) {
        const body = { providerId: payload.providerId, model: payload.model, ...(payload.branchFromMessageId ? { parentMessageId: payload.branchFromMessageId } : {}) }
        const created = await apiV(s, '/threads', { method: 'POST', body })
        if (!isCurrent() || submitted.controller.signal.aborted) return
        const history = await apiV(s, '/threads/' + encodeURIComponent(created.thread.id) + '/messages?limit=100')
        if (!isCurrent() || submitted.controller.signal.aborted) return
        tid = created.thread.id
        setActiveThreadId(tid); activeThreadIdRef.current = tid; setThread(created.thread); activeThreadRef.current = created.thread
        setProposals({}); setRunsById({})
        setMessages(history.items || []); messagesRef.current = history.items || []
        setEarlierCursor(history.nextBefore ?? null)
        earlierRequestRef.current = prependScrollRef.current = null
        setLoadingEarlier(false)
        prevMessageCountRef.current = (history.items || []).length
        setRunsById(Object.fromEntries((history.runs || []).map(run => [run.id, run])))
        await loadProposalsForRuns(history.runs || [], s)
        submitted.threadId = tid
        refreshEffectiveFor(s, tid, epochRef.current)
      }
      const userParts = [{ type: 'text', text: payload.text }]
      for (const item of payload.attachments) userParts.push({ type: 'attachment', name: item.name, mime: item.mime || 'text/plain', size: utf8Length(item.content), text: item.content })
      const nowIso = new Date().toISOString()
      const optimisticUser = { id: localUserId, threadId: tid, runId: null, seq: -2, role: 'user', parts: userParts, status: 'completed', createdAt: nowIso }
      const optimisticAssistant = { id: localAssistantId, threadId: tid, runId: null, seq: -1, role: 'assistant', parts: [], status: 'streaming', createdAt: nowIso }
      const base = messagesRef.current || []
      setMessages([...base, optimisticUser, optimisticAssistant]); messagesRef.current = [...base, optimisticUser, optimisticAssistant]
      forceScrollRef.current = true
      const { branchFromMessageId, ...body } = { ...payload, requestId }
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
      if (result.duplicate) {
        flash('同一请求正在恢复状态。')
        if (result.run && ['queued', 'running'].includes(result.run.status)) { submitted.runId = result.run.id; submitted.external = true; setResumedRunId(result.run.id); return }
      }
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
      if (!aborted && error?.status && error.status >= 400 && error.status < 500) restoreDraftIfEmpty(payload.text)
    } finally {
      if (isCurrent() && !submitted.external) {
        setRunning(false); runningRef.current = false; setStopping(false); setResumedRunId(null); activeRef.current = null
        if (tid) { refreshThreadsFor(s, epochRef.current); refreshEffectiveFor(s, tid, epochRef.current) }
      }
    }
  }

  function updateProposalState(id, value) { setProposals(previous => ({ ...previous, [id]: value })) }
  async function openProposalPreview(proposal) {
    setUiError(null)
    try { const value = await apiV(snapRef.current, '/proposals/' + encodeURIComponent(proposal.id)); setPreviewProposal(value.proposal) }
    catch (error) { setUiError({ message: errorText(error) }) }
  }
  async function discardProposal(proposal) {
    setBusyProposal(proposal.id); setUiError(null)
    try {
      const value = await apiV(snapRef.current, '/proposals/' + encodeURIComponent(proposal.id) + '/discard', { method: 'POST', body: {} })
      updateProposalState(proposal.id, value.proposal)
      setPreviewProposal(previous => previous?.id === proposal.id ? null : previous)
      flash('草稿已放弃')
      refreshEffectiveFor(snapRef.current, activeThreadIdRef.current)
    } catch (error) { setUiError({ message: errorText(error) }) } finally { setBusyProposal(null) }
  }
  function ackListFor(proposal, acked) { return (proposal.risks || []).filter(risk => risk.requiresAck).map(risk => risk.id).filter(id => acked?.includes(id)) }

  async function applyProposal(proposal, applyMode, newName, acked) {
    if (runningRef.current) return
    setApplyBusy(true); setBusyProposal(proposal.id); setUiError(null)
    const s = snapRef.current
    try {
      try { await bridge.flushAndCapture() } catch (error) { throw new Error('应用前保存未完成：' + errorText(error)) }
      const acknowledgements = ackListFor(proposal, acked)
      bridge.lockEditing?.()
      let result
      try {
        result = await apiV(s, '/proposals/' + encodeURIComponent(proposal.id) + '/apply', {
          method: 'POST',
          body: { requestId: rid('act'), baseRevision: proposal.baseRevision, digest: proposal.digest, mode: applyMode, ...(applyMode === 'new' ? { newVersionName: newName } : {}), acknowledgedRisks: acknowledgements }
        })
        setApplyResult({ ...result, sourceVersionName: s.versionName, proposalSummary: proposal.summary, projectId: s.projectId })
        try { await bridge.syncCommittedVersion(result) } catch (error) {
          setUiError({ message: '服务器已提交，但刷新失败：' + errorText(error) + '。请重新加载页面。' }); return
        }
      } finally { bridge.unlockEditing?.() }
      if (applyMode === 'current') {
        await refreshThreadAuthoritative(activeThreadIdRef.current, null, snapRef.current)
        await refreshChangesFor(snapRef.current)
        await reloadProposalsInState()
      } else {
        setRestoreOffer(null)
      }
      updateProposalState(proposal.id, { ...proposal, state: 'applied', canApply: false, applied: true })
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
      setApplyResult({ ...result, mode: 'current', undone: true, revision: value.revision, undoRecordId: value.changeRecordId, proposalSummary: result.proposalSummary })
      setRestoreOffer(null); setView('chat')
      try { await bridge.syncCommittedVersion({ targetVersionId: value.targetVersionId, projectId: s.projectId, revision: value.revision }) } catch (error) {
        setUiError({ message: '服务器已撤销，但刷新失败：' + errorText(error) + '。请重新加载页面。' }); return
      }
      await refreshThreadAuthoritative(activeThreadIdRef.current, null, snapRef.current)
      await refreshChangesFor(snapRef.current)
      await reloadProposalsInState()
    } catch (error) {
      const canRestore = ['undo_conflict', 'undo_not_latest'].includes(error?.code)
      if (canRestore) setRestoreOffer({ changeId: result.changeId })
      setUiError({ message: errorText(error) + (canRestore ? ' 可将修改前快照恢复为新版本。' : ''), code: error?.code, details: error?.details })
      await refreshChangesFor(s)
    } finally { bridge.unlockEditing?.(); setApplyBusy(false) }
  }

  function openRestore(changeId) { setRestoreOffer(null); setRestoreDialog({ changeId }); setRestoreName(snapRef.current.versionName + '-恢复') }
  async function doRestoreCopy() {
    const dialog = restoreDialog; if (!dialog || applyBusy || runningRef.current) return
    const name = restoreName.trim(); if (!name) return
    setRestoreDialog(null); setApplyBusy(true); setUiError(null)
    const s = snapRef.current
    try {
      await bridge.flushAndCapture()
      bridge.lockEditing?.()
      let value
      try { value = await apiV(s, '/changes/' + encodeURIComponent(dialog.changeId) + '/restore-copy', { method: 'POST', body: { requestId: rid('act'), newVersionName: name } }) }
      finally { bridge.unlockEditing?.() }
      setApplyResult({ ...value, mode: 'new', restoreMode: true, sourceVersionName: s.versionName, projectId: s.projectId, proposalSummary: '从快照恢复' })
      setRestoreOffer(null)
      try { await bridge.syncCommittedVersion(value) } catch (error) {
        setUiError({ message: '服务器已创建恢复版本，但刷新失败：' + errorText(error) + '。请重新加载页面。' }); return
      }
    } catch (error) { setUiError({ message: errorText(error), code: error?.code, details: error?.details }) }
    finally { bridge.unlockEditing?.(); setApplyBusy(false) }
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
      const source = proposal?.runId && messagesRef.current.find(item => item.role === 'user' && item.runId === proposal.runId)
      if (proposal?.runId && !source) throw new Error('请先加载此草稿对应的用户消息。')
      const text = source ? messagesText(source.parts) : '请基于最新版本重新生成刚才的变更方案。'
      if (activeThreadIdRef.current) {
        const payload = buildPayload(text, newSnap.revision, {
          parentProposalId: null, attachments: source ? historicalAttachments(source) : [], skillIds: []
        })
        await executeSend(payload)
      } else { composerApiRef.current?.setText(text) }
    } catch (error) { setUiError({ message: '刷新后重新生成失败：' + errorText(error) }) }
  }

  const runtime = useExternalStoreRuntime({
    messages,
    isRunning: running,
    isSendDisabled: running || readingAttachments,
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
  const parentProposal = !snap.dirty && activeModel === thread?.model ? latestPending(proposals, activeThreadId, snap.revision) : null
  const suggestedVersionName = useMemo(() => {
    const names = new Set([...(snap.versionNames || []), ...(snap.versionName ? [snap.versionName] : [])])
    let index = Math.max(2, names.size + 1)
    while (names.has('V' + index)) index++
    return 'V' + index
  }, [snap.versionNames, snap.versionName, snap.versionId])
  const activeProposalsFor = runId => (runsById[runId]?.proposalIds || []).map(id => proposals[id]).filter(Boolean)
  const emptyChat = !messages.length && !loadingThread
  function prefillDraft(text) {
    const current = composerApiRef.current?.getText()?.trim()
    composerApiRef.current?.setText(current ? current + '\n\n' + text : text)
    composerApiRef.current?.focus()
  }

  const errorAction = uiError?.applyProposalId ? <button type="button" className="secondaryBtn tiny" onClick={regenerateAfterApplyConflict}>刷新并重新生成</button> : null
  const headerTitle = view === 'chat' ? (thread?.title && thread.title !== '新对话' ? thread.title : 'AI 助手') : view === 'history' ? '历史会话' : view === 'changes' ? '变更记录' : '设置'

  return <AssistantRuntimeProvider runtime={runtime}>
    <div className="aiPanel" data-view={view}>
      <header className="aiHeader">
        {view === 'chat' ? <>
          <div className="aiHeaderLeft">
            <strong className="clip">{headerTitle}</strong>
            <span className="versionBadge" title={'修订 ' + snap.revision}>{snap.versionName || 'V1'}</span>
          </div>
          <nav className="aiNav" aria-label="助手导航">
            <button type="button" className="iconBtn" onClick={newChat} title="新对话" aria-label="新对话"><Icon name="compose" size={16} /></button>
            <button type="button" className="iconBtn" onClick={() => { setView('history'); refreshThreadsFor(snapRef.current, epochRef.current) }} title="历史会话" aria-label="历史"><Icon name="history" size={16} /></button>
            <button type="button" className="iconBtn" onClick={() => openSettings('providers')} title="设置与技能" aria-label="设置"><Icon name="gear" size={16} /></button>
            <button type="button" className="iconBtn" onClick={() => bridge.collapse?.()} title="收起面板" aria-label="收起"><Icon name="panelClose" size={16} /></button>
          </nav>
        </> : <nav className="aiNav aiNavSub" aria-label="返回导航">
          <button type="button" className="iconBtn navBack" onClick={() => setView('chat')} aria-label="返回对话" title="返回对话"><Icon name="back" size={16} /></button>
          <strong className="clip aiSubTitle">{headerTitle}</strong>
          <button type="button" className="iconBtn" onClick={() => bridge.collapse?.()} title="收起面板" aria-label="收起"><Icon name="panelClose" size={16} /></button>
        </nav>}
      </header>
      {view === 'chat' ? <>
        <ApplyBanner result={applyResult} snapshot={snap} busy={applyBusy} restoreOffer={restoreOffer} onUndo={() => undoApplied(applyResult)} onContinue={() => { setApplyResult(null); setRestoreOffer(null) }} onReturn={returnToVersion} onRestore={() => openRestore(restoreOffer?.changeId || applyResult?.changeId)} />
        {notice ? <div className="flash" role="status">{notice}</div> : null}
        {uiError ? <div className="errorBanner" role="alert">
          <Icon name="alert" size={15} />
          <div><p>{uiError.message}</p>{errorAction ? <div className="errorActions">{errorAction}</div> : null}</div>
          <button type="button" className="iconBtn" onClick={() => setUiError(null)} aria-label="关闭错误提示"><Icon name="close" size={13} /></button>
        </div> : null}
        {thread?.providerMissing && provider?.id !== thread.providerId ? <div className="notice warn inlineNotice">原服务已删除，请重新选择服务后继续发送。</div> : null}
        <div className="threadShell">
          <ThreadPrimitive.Root className="threadRoot">
            <ThreadPrimitive.Viewport ref={viewportRef} className="threadViewport" autoScroll={false} turnAnchor="bottom" onScroll={onViewportScroll}>
              {loadingThread ? <div className="threadLoading"><Loading text="正在加载…" /></div> : null}
              {!loadingThread && earlierCursor ? <div className="earlierMessages">
                <button type="button" className="ghostBtn" disabled={loadingEarlier || running} onClick={loadEarlierMessages}>
                  {loadingEarlier ? '正在加载…' : '加载更早消息'}
                </button>
              </div> : null}
              {emptyChat ? <div className="welcome">
                <h2>有什么可以帮你？</h2>
              </div> : <ThreadPrimitive.Messages>{({ message }) => {
                const raw = messages.find(item => item.id === message.id)
                if (!raw) return null
                const run = raw.runId ? runsById[raw.runId] : null
                return <MessageView raw={raw} snapshot={snap} run={run} proposals={run ? activeProposalsFor(run.id) : []} running={running}
                  onEdit={branchSend} onRegenerate={regenerateMessage}
                  onLocate={id => { if (!bridge.locateModel?.(id)) setUiError({ message: '对象已从当前版本删除，无法定位。' }) }}
                  onPreview={openProposalPreview} onApply={applyProposal} onDiscard={discardProposal}
                  parentProposalId={parentProposal?.id} onContinueProposal={() => prefillDraft('请继续修改上方待审草稿。')}
                  onApplyBusy={busyProposal} suggestedVersionName={suggestedVersionName} />
              }}</ThreadPrimitive.Messages>}
            </ThreadPrimitive.Viewport>
            {showNewIndicator && messages.length ? <button type="button" className="newBelow" onClick={() => { atBottomRef.current = true; setShowNewIndicator(false); scrollBottom('smooth') }}><Icon name="chevron" size={14} />回到底部</button> : null}
          </ThreadPrimitive.Root>
        </div>
        <div className="composerWrap">
          <ComposerBox
            snapshot={snap} providers={providers} activeProviderId={activeProviderId} activeModel={activeModel}
            modelOptions={modelOptionsByProvider[activeProviderId] || []}
            onSelectProvider={handleSelectProvider} onChangeModel={handleChangeModel}
            parentProposal={parentProposal} onOpenSettings={() => openSettings('providers')}
            selectedSkillIds={selectedSkillIds} setSelectedSkillIds={value => { setSelectedSkillIds(value); selectedSkillIdsRef.current = value }}
            catalog={snap.modelCatalog || []} effective={effective}
            attachments={attachments} setAttachments={setAttachments} addAttachmentFiles={addAttachmentFiles} readingAttachments={readingAttachments}
            running={running} stopping={stopping} onStop={stopRun}
            composerApiRef={composerApiRef} errorTextValue={errorTextValue} setErrorTextValue={setErrorTextValue}
          />
        </div>
      </> : view === 'history' ? <HistoryView threads={threads} activeThreadId={activeThreadId} onSwitch={switchThread} onNew={newChat} onRename={item => { setRenameTarget(item); setRenameValue(item.title) }} onDelete={item => setDeleteTarget(item)} onChanges={() => { refreshChangesFor(snapRef.current); setView('changes') }} />
        : view === 'changes' ? <ChangesView changes={changes} snapshot={snap} busy={applyBusy || running} onUndo={undoApplied} onRestore={openRestore} onReturn={returnToVersion} onOpen={openProposalPreview} />
          : <div className="settingsView">
            <div className="settingsTabs" role="tablist">
              <button type="button" role="tab" aria-selected={settingsTab === 'providers'} className={settingsTab === 'providers' ? 'active' : ''} onClick={() => setSettingsTab('providers')}>模型服务</button>
              <button type="button" role="tab" aria-selected={settingsTab === 'skills'} className={settingsTab === 'skills' ? 'active' : ''} onClick={() => setSettingsTab('skills')}>Skills 管理</button>
            </div>
            <div className="settingsScroll">{settingsTab === 'providers' ? <ProvidersPanel notify={handleSettingsChange} /> : <SkillsPanel key={skillsRefreshKey + ':' + snap.projectId + ':' + snap.versionId + ':' + (activeThreadId || '')} snapshot={snap} activeThreadId={activeThreadId} notify={handleSettingsChange} />}</div>
          </div>}
      {previewProposal ? <PreviewOverlay proposal={previewProposal} onClose={() => setPreviewProposal(null)} onLocateOriginal={(id, diagram) => { if (!bridge.locateModel?.(id, diagram)) { flash('当前版本中已没有此对象。'); return } setPreviewProposal(null) }} /> : null}
      {renameTarget ? <Modal label="重命名会话" onClose={() => setRenameTarget(null)}>
        <div className="modalHead"><div><h3>重命名会话</h3></div></div>
        <label>标题<input autoFocus maxLength={100} value={renameValue} onChange={event => setRenameValue(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') performRename() }} /></label>
        <div className="modalActions"><button type="button" className="ghostBtn" onClick={() => setRenameTarget(null)}>取消</button><button type="button" className="primaryBtn" disabled={!renameValue.trim()} onClick={performRename}>保存</button></div>
      </Modal> : null}
      {deleteTarget ? <Modal label="确认删除会话" onClose={() => setDeleteTarget(null)}>
        <div className="modalHead"><div><h3>删除「{deleteTarget.title}」？</h3><small>会话消息和未应用草稿将一并删除，正式版本不受影响。</small></div></div>
        <div className="modalActions"><button type="button" className="ghostBtn" onClick={() => setDeleteTarget(null)}>取消</button><button type="button" className="dangerBtn" onClick={performDelete}>删除</button></div>
      </Modal> : null}
      {restoreDialog ? <Modal label="恢复为新版本" onClose={() => setRestoreDialog(null)}>
        <div className="modalHead"><div><h3>从快照恢复为新版本</h3><small>不会覆盖当前版本</small></div></div>
        <label>新版本名称<input autoFocus maxLength={40} value={restoreName} onChange={event => setRestoreName(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') doRestoreCopy() }} /></label>
        <div className="modalActions"><button type="button" className="ghostBtn" onClick={() => setRestoreDialog(null)}>取消</button><button type="button" className="primaryBtn" disabled={!restoreName.trim() || applyBusy} onClick={doRestoreCopy}>创建版本</button></div>
      </Modal> : null}
    </div>
  </AssistantRuntimeProvider>
}
