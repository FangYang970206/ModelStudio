import React, { useRef, useState } from 'react'
import { Icon } from './ui.jsx'

const kinds = ['组合', '依赖', '泛化', '字段引用']
const badges = { add: '新增', remove: '删除', change: '修改' }
const marks = { add: '+', remove: '−', change: 'Δ' }
const hub = '@relation'
const columnWidth = 236
const rowHeight = 228

function modelGraph(candidate, diff) {
  const data = candidate?.data
  const models = new Map((data?.models || []).map(model => [model.id, { ...model, rows: model.fields }]))
  const affected = new Map([
    ...(diff.models?.added || []).map(id => [id, 'add']),
    ...(diff.models?.changed || []).map(id => [id, 'change']),
    ...(diff.models?.removed || []).map(id => [id, 'remove'])
  ])
  const edges = (data?.edges || []).map(edge => ({ ...edge, label: kinds[edge.kind] + (edge.note ? ' · ' + edge.note : '') }))
  for (const model of models.values()) for (const field of model.rows) {
    if (field.type.startsWith('@')) edges.push({ from: model.id, to: field.type.slice(1), kind: 3, label: '字段引用 · ' + field.name })
  }
  for (const change of diff.changes || []) {
    if (change.category === 'model' && change.kind === 'remove') {
      models.set(change.modelId, { id: change.modelId, name: change.before?.name || change.before || change.modelId, rows: change.before?.fields || [] })
    }
    if (change.category === 'reference' && change.kind === 'remove' && change.before?.type?.startsWith('@')) {
      edges.push({ from: change.modelId, to: change.before.type.slice(1), kind: 3, label: '删除字段引用 · ' + change.before.name, removed: true })
    }
    if (change.category !== 'edge') continue
    const edge = change.after || change.before
    if (!edge) continue
    for (const id of [edge.from, edge.to]) if (!affected.has(id)) affected.set(id, 'change')
    if (change.kind === 'remove') edges.push({ ...edge, label: '删除 · ' + kinds[edge.kind], removed: true })
  }
  return { nodes: models, affected, edges }
}

function tableGraph(diff, diagram) {
  const tables = new Map((diff.tables?.after?.tables || []).map(table => [table.id, { ...table, rows: table.columns }]))
  const affected = new Map()
  for (const change of diff.changes || []) {
    if (change.category === 'table') {
      affected.set(change.tableId, change.kind)
      if (change.kind === 'remove' && change.before) tables.set(change.tableId, { ...change.before, rows: change.before.columns })
    }
    if (change.category === 'mapping') {
      const mapping = change.after || change.before
      for (const id of [mapping?.from, mapping?.to]) if (id && !affected.has(id)) affected.set(id, 'change')
    }
  }
  const edges = []
  const mappings = [
    ...(diff.tables?.after?.mappings || []),
    ...(diff.changes || []).filter(change => change.category === 'mapping' && change.kind === 'remove').map(change => ({ ...change.before, removed: true }))
  ]
  for (const { from, to, type, removed } of mappings) {
    if (diagram === 'logical') edges.push({ from, to, label: type, removed })
    else {
      edges.push({ from, to: hub, label: '来源 · ' + type, removed })
      edges.push({ from: hub, to, label: '目标 · ' + type, removed })
    }
  }
  return { nodes: tables, affected, edges }
}

export default function PreviewDiagram({ candidate, diff, onLocateOriginal }) {
  const [diagram, setDiagram] = useState('model')
  const [zoom, setZoom] = useState(1)
  const [focused, setFocused] = useState('')
  const refs = useRef(new Map())
  const graph = diagram === 'model' ? modelGraph(candidate, diff) : tableGraph(diff, diagram)
  const connections = graph.edges.filter(edge => graph.affected.has(edge.from) || graph.affected.has(edge.to))
  const ids = new Set(graph.affected.keys())
  for (const edge of connections) {
    ids.add(edge.from); ids.add(edge.to)
  }
  const cards = [...ids].filter(id => graph.nodes.has(id)).map((id, index) => ({
    ...graph.nodes.get(id), status: graph.affected.get(id), x: 16 + (index % 3) * columnWidth, y: 16 + Math.floor(index / 3) * rowHeight
  }))
  const byId = new Map(cards.map(card => [card.id, card]))
  const width = Math.max(1, Math.min(cards.length, 3)) * columnWidth + 16
  const height = Math.max(1, Math.ceil(cards.length / 3)) * rowHeight
  const wires = new Map()
  for (const edge of connections) {
    if (!byId.has(edge.from) || !byId.has(edge.to)) continue
    const key = JSON.stringify([edge.from, edge.to, !!edge.removed, edge.kind ?? null])
    if (!wires.has(key)) wires.set(key, { ...edge, labels: [] })
    wires.get(key).labels.push(edge.label)
  }
  function locate(id) {
    const card = byId.get(id)
    if (card?.status === 'remove') {
      onLocateOriginal(id, diagram)
      return
    }
    setFocused(id)
    const element = refs.current.get(id)
    element?.focus({ preventScroll: true })
    element?.scrollIntoView({ block: 'nearest', inline: 'center' })
  }
  return <section className="previewSection">
    <div className="sectionHead"><h4>关系图预览</h4><small>受影响对象及其关联</small></div>
    <div className="diagramControls">
      <div role="group" aria-label="图类型" className="diagramTypes">
        {[['model', '模型图'], ['logical', '逻辑关系图'], ['physical', '物理表图']].map(([key, label]) =>
          <button type="button" key={key} className="secondaryBtn tiny" aria-pressed={diagram === key} onClick={() => { setDiagram(key); setFocused('') }}>{label}</button>)}
      </div>
      <div role="group" aria-label="预览缩放">
        <button type="button" className="ghostBtn tiny" aria-label="缩小预览图" disabled={zoom <= 0.5} onClick={() => setZoom(value => Math.max(0.5, value - 0.25))}>−</button>
        <button type="button" className="ghostBtn tiny" aria-label="重置预览缩放" onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
        <button type="button" className="ghostBtn tiny" aria-label="放大预览图" disabled={zoom >= 1.5} onClick={() => setZoom(value => Math.min(1.5, value + 0.25))}>+</button>
      </div>
    </div>
    {cards.length ? <>
      <div className="diagramLocate">
        <label>定位对象<select aria-label="定位预览对象" value={focused || ''} onChange={event => locate(event.target.value)}>
          <option value="" disabled>选择受影响对象</option>
          {cards.filter(card => card.status).map(card => <option value={card.id} key={card.id}>{badges[card.status]} · {card.name}</option>)}
        </select></label>
      </div>
      <div className="previewGraphScroll" tabIndex={0} aria-label="只读关系画布">
        <div style={{ width: width * zoom, height: height * zoom }} className="previewGraphBounds">
          <div className="previewDiagram" style={{ width, height, transform: 'scale(' + zoom + ')' }}>
            <svg width={width} height={height} className="previewWires" role="img" aria-label="对象连线">
              <defs><marker id="ai-preview-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0 L8 4 L0 8Z" fill="#557480" /></marker></defs>
              {[...wires.entries()].map(([key, wire]) => {
                const from = byId.get(wire.from), to = byId.get(wire.to)
                const leftward = from.x > to.x
                const x1 = from.x + (leftward ? 0 : 192), x2 = to.x + (leftward || from.x === to.x ? 192 : 0)
                const y1 = from.y + 53, y2 = to.y + (from === to ? 91 : 80)
                const bend = from.x === to.x ? x1 + 22 : (x1 + x2) / 2
                return <path key={key} className={wire.removed ? 'wireRemoved' : wire.kind === 3 ? 'wireReference' : ''} markerEnd="url(#ai-preview-arrow)"
                  d={`M${x1} ${y1} C${bend} ${y1}, ${bend} ${y2}, ${x2} ${y2}`}><title>{from.name} → {to.name}　{[...new Set(wire.labels)].join('、')}</title></path>
              })}
            </svg>
            {cards.map(card => <article key={card.id} ref={element => { if (element) refs.current.set(card.id, element); else refs.current.delete(card.id) }} tabIndex={-1}
              className={'previewModel diagramNode ' + (card.status || '') + (focused === card.id ? ' focused' : '')} data-model-id={card.id} style={{ left: card.x, top: card.y }}>
              <header><span className={'previewMark ' + (card.status || '')} aria-hidden="true">{marks[card.status] || '·'}</span><div><strong>{card.name}</strong><small>{badges[card.status] || '相关对象'}</small></div></header>
              <div className="previewFields">{(card.rows || []).map(field => {
                const kind = diagram === 'model' ? diff.changes?.find(change => ['field', 'reference'].includes(change.category) && change.modelId === card.id && (change.after?.name || change.fieldName || change.before?.name) === field.name)?.kind : null
                return <div key={field.name} className={'previewField ' + (kind || '')}><span className="fieldMark">{marks[kind] || ''}</span><code>{field.name}</code><small>{field.type}</small></div>
              })}</div>
            </article>)}
          </div>
        </div>
      </div>
      {diagram === 'model' && connections.some(edge => edge.kind === 3) ? <small className="diagramLegend"><Icon name="link" size={12} />虚线表示字段引用</small> : null}
    </> : <small>此图没有受影响对象。</small>}
  </section>
}
