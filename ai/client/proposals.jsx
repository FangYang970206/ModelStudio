import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Icon, LineDiff, STATUS_LABEL, formatTime } from './ui.jsx'
import PreviewDiagram from './PreviewDiagram.jsx'

const CATEGORY_LABEL = { model: '模型', field: '字段', edge: '显式关系', reference: '字段引用', primaryKey: '主键', index: '索引', domain: '领域', table: '物理表', mapping: '表映射' }
const KIND_LABEL = { add: '新增', remove: '删除', change: '修改', reorder: '重排' }
const KIND_ICON = { add: '+', remove: '−', change: 'Δ', reorder: '↕' }
export function kindText(kind) { return (KIND_ICON[kind] || 'Δ') + ' ' + (KIND_LABEL[kind] || kind) }

function riskSummary(risks) { return risks.reduce((count, risk) => count + (risk.requiresAck ? 1 : 0), 0) }

export function ProposalCard({ proposal, snapshot, onPreview, onApply, onDiscard, busy, suggestedVersionName, onContinue }) {
  const [acked, setAcked] = useState(() => new Set())
  const [newName, setNewName] = useState(suggestedVersionName || 'V2')
  const [showNew, setShowNew] = useState(false)
  const pending = proposal.state === 'pending'
  const revisionMismatch = snapshot.revision !== proposal.baseRevision || !!snapshot.dirty
  const canApply = pending && proposal.canApply && !revisionMismatch && !busy
  const required = useMemo(() => (proposal.risks || []).filter(risk => risk.requiresAck).map(risk => risk.id), [proposal])
  const allAcked = required.every(id => acked.has(id))
  useEffect(() => { setNewName(suggestedVersionName || 'V2') }, [suggestedVersionName, proposal.id])
  const toggle = id => setAcked(previous => { const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next })
  const stateLabel = STATUS_LABEL[proposal.state] || proposal.state
  return <article className={'proposalCard state-' + proposal.state} aria-label={'变更草稿：' + proposal.summary}>
    <header className="proposalHead">
      <span className="proposalSeal"><Icon name="spark" size={16} /></span>
      <div><strong>变更草稿</strong><small>基于修订 {proposal.baseRevision} · {stateLabel}</small></div>
      <span className={'stateBadge state-' + proposal.state}>{stateLabel}</span>
    </header>
    <h4>{proposal.summary || '未命名方案'}</h4>
    <div className="proposalCounts">
      {proposal.diff?.summary ? <><span className="countAdd">＋ 新增 {proposal.diff.summary.add}</span><span className="countRemove">− 删除 {proposal.diff.summary.remove}</span><span className="countChange">Δ 修改 {proposal.diff.summary.change}</span></> : null}
      <span>修订 {proposal.baseRevision}</span>
    </div>
    {proposal.diff?.changes?.length ? <div className="proposalChanges">
      {proposal.diff.changes.slice(0, 5).map((change, index) => <div className={'changeMini ' + change.kind} key={index}><span className="kindMark" aria-hidden="true">{KIND_ICON[change.kind] || 'Δ'}</span><span className="clip">{change.title}</span></div>)}
      {proposal.diff.changes.length > 5 ? <small>另有 {proposal.diff.changes.length - 5} 项差异，在预览中查看完整列表</small> : null}
    </div> : null}
    {proposal.risks?.length ? <div className="riskBox">
      <div className="riskTitle"><Icon name="alert" size={15} />可能影响已有数据 · {riskSummary(proposal.risks)} 项需确认</div>
      {proposal.risks.map(risk => <label key={risk.id} className="riskItem"><input type="checkbox" checked={acked.has(risk.id)} disabled={!pending} onChange={() => toggle(risk.id)} /><span><b>{risk.title}</b><small>{risk.detail}</small></span></label>)}
    </div> : <div className="noRisk"><Icon name="shield" size={14} />未发现需要确认的数据影响风险</div>}
    {pending && revisionMismatch ? <div className="notice warn">当前版本已在草稿生成后变化。旧草稿不能覆盖新数据，请刷新后基于最新版本重新生成。</div> : null}
    {pending && !proposal.canApply && !revisionMismatch ? <div className="notice warn">服务端尚未确认该草稿可应用，请刷新会话或重新生成。</div> : null}
    <div className="proposalActions">
      <button type="button" className="ghostBtn" onClick={() => onPreview(proposal)}><Icon name="eye" size={15} />预览与差异</button>
      {canApply && onContinue ? <button type="button" className="ghostBtn" onClick={onContinue}>继续修改</button> : null}
      {pending ? <button type="button" className="ghostBtn dangerText" disabled={busy} onClick={() => onDiscard(proposal)}>放弃</button> : null}
    </div>
    {canApply ? <div className="applyArea">
      <div className="applyRow">
        <button type="button" className="secondaryBtn" disabled={!allAcked || busy} onClick={() => onApply(proposal, 'current', undefined, [...acked])}>应用到 {snapshot.versionName || '当前版本'}</button>
        <button type="button" className="primaryBtn" disabled={!allAcked || busy} onClick={() => setShowNew(value => !value)}>应用到新版本 <Icon name="chevron" size={14} /></button>
      </div>
      {proposal.expiresAt ? <small className="expireHint">待审草稿有效期至 {formatTime(proposal.expiresAt)}。仅整批应用或放弃；排除某项请继续对话生成新草稿。</small> : null}
      {showNew ? <div className="newVersionRow"><input aria-label="新版本名称" maxLength={40} value={newName} onChange={event => setNewName(event.target.value)} placeholder="新版本名称，例如 V2" /><button type="button" className="primaryBtn" disabled={!allAcked || !newName.trim() || busy} onClick={() => onApply(proposal, 'new', newName.trim(), [...acked])}>确认另存</button></div> : null}
      {required.length && !allAcked ? <small className="ackHint">请先勾选上方全部风险项，确认已阅读数据影响。</small> : null}
      <small className="applyGuide">推荐应用到新版本。原位应用成功后，可在变更结果中撤销本次修改。</small>
    </div> : null}
    {proposal.state === 'applied' ? <div className="stateNote appliedNote"><Icon name="check" size={15} />本方案已由用户确认应用；原草稿不能再次应用。</div> : null}
    {proposal.state === 'superseded' ? <div className="stateNote"><Icon name="refresh" size={15} />已有新的替代方案，旧方案已失效。</div> : null}
    {proposal.state === 'stale' || proposal.state === 'expired' ? <div className="stateNote"><Icon name="alert" size={15} />旧方案不可应用。请基于最新版本重新生成。</div> : null}
  </article>
}

export function PreviewOverlay({ proposal, onClose, onLocateOriginal }) {
  const [tab, setTab] = useState('all')
  const closeRef = useRef(null)
  const preview = proposal.preview
  const diff = preview?.diff || proposal.diff
  const sql = diff?.tables?.sql || preview?.candidate?.database?.sql || null
  useEffect(() => {
    const previousFocus = document.activeElement
    closeRef.current?.focus()
    return () => {
      if (previousFocus instanceof HTMLElement && previousFocus.offsetParent !== null && !document.activeElement?.closest('#aiReturn')) previousFocus.focus()
    }
  }, [])
  const handleKeyDown = event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose() }
    if (event.key === 'Tab') {
      const controls = [...event.currentTarget.querySelectorAll('button:not([disabled]),select,[tabindex="0"]')]
      const first = controls[0], last = controls.at(-1)
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
    }
  }
  if (!diff) return <div className="previewOverlay" role="dialog" aria-modal="true" aria-label="变更预览" onKeyDown={handleKeyDown}><div className="previewTop"><strong>变更预览</strong><button className="ghostBtn" ref={closeRef} onClick={onClose}><Icon name="close" size={16} />关闭</button></div><div className="previewBody"><div className="notice warn">该草稿的差异记录不完整，无法打开预览。请重新生成。</div></div></div>
  const tabs = [['all', '全部'], ['model', '模型'], ['field', '字段'], ['relation', '关系'], ['key', '键与索引'], ['table', '表与映射'], ['sql', 'SQL']]
  const changeMatches = change => {
    if (tab === 'all') return true
    if (tab === 'model') return change.category === 'model' || change.category === 'domain'
    if (tab === 'field') return change.category === 'field'
    if (tab === 'relation') return ['edge', 'reference'].includes(change.category)
    if (tab === 'key') return ['primaryKey', 'index'].includes(change.category)
    if (tab === 'table') return ['table', 'mapping'].includes(change.category)
    return false
  }
  return <div className="previewOverlay" role="dialog" aria-modal="true" aria-label="只读变更预览" onKeyDown={handleKeyDown}>
    <div className="previewTop">
      <div><strong>只读变更预览</strong><small>{proposal.summary}</small></div>
      <button type="button" className="ghostBtn" ref={closeRef} onClick={onClose}><Icon name="close" size={16} />关闭预览</button>
    </div>
    <div className="previewReadonly"><Icon name="eye" size={14} />预览不写入版本、不修改三张图的布局，也不会触发自动保存。</div>
    <div className="previewTabs" role="tablist" aria-label="预览分类">
      {tabs.map(([value, label]) => <button key={value} role="tab" aria-selected={tab === value} type="button" className={tab === value ? 'active' : ''} onClick={() => setTab(value)}>{label}</button>)}
    </div>
    <div className="previewBody">
      {!preview ? <div className="notice warn">候选数据当前不可重放（基础版本或技能已变化）。仍可查看已保存的差异记录，不能应用。</div> : null}
      {tab === 'sql' ? <div className="previewSection"><h4>建表与索引 SQL 差异</h4><p className="previewHint">由现有 createSQL 对前后投影生成，仅供审查；首版不执行 DDL，也不生成自动迁移。</p>{sql ? <LineDiff before={sql.before} after={sql.after} /> : <div className="notice">没有可展示的 SQL 投影。</div>}</div> : null}
      {tab === 'all' || tab === 'model' ? <PreviewDiagram candidate={preview?.candidate} diff={diff} onLocateOriginal={onLocateOriginal} /> : null}
      {tab !== 'sql' ? <section className="previewSection">
        <div className="sectionHead"><h4>差异列表</h4><small>{tab === 'all' ? '全部对象' : tabs.find(item => item[0] === tab)?.[1]}</small></div>
        <div className="previewChanges">{[...(diff.changes || [])].filter(changeMatches).map((change, index) => <details key={index} className={'previewChange ' + change.kind}>
          <summary><span className={'kindMark ' + change.kind} aria-hidden="true">{KIND_ICON[change.kind] || 'Δ'}</span><span className="categoryChip">{CATEGORY_LABEL[change.category] || change.category}</span><span className="clip"><b>{KIND_LABEL[change.kind] || change.kind}</b>　{change.title}</span></summary>
          {change.before !== null && change.before !== undefined ? <div className="beforeAfter"><div><small>变更前</small><pre>{typeof change.before === 'string' ? change.before : JSON.stringify(change.before, null, 2)}</pre></div>{change.after !== null && change.after !== undefined ? <div><small>变更后</small><pre>{typeof change.after === 'string' ? change.after : JSON.stringify(change.after, null, 2)}</pre></div> : null}</div> : (change.after !== null && change.after !== undefined ? <div className="beforeAfter afterOnly"><div><small>变更后</small><pre>{typeof change.after === 'string' ? change.after : JSON.stringify(change.after, null, 2)}</pre></div></div> : null)}
        </details>)}</div>
        {tab === 'all' && (diff.changes || []).length === 0 ? <small>没有差异。</small> : null}
      </section> : null}
    </div>
  </div>
}
