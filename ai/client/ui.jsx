import React, { useMemo, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'

const ICON_PATHS = {
  plus: 'M12 5v14M5 12h14', minus: 'M5 12h14', close: 'M6 6l12 12M18 6 6 18', check: 'm5 12 4 4L19 6',
  send: 'M12 19V5m-6 6 6-6 6 6', stop: 'M7.5 7.5h9v9h-9z', copy: 'M9 9h10v10H9zM5 15V5h10', edit: 'm4 16 13-13 4 4-13 13-5 1zM14 6l4 4',
  compose: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v6m4-6v6', refresh: 'M20 11a8 8 0 1 0-2 6M20 4v7h-7',
  chevron: 'm8 10 4 4 4-4', chevronRight: 'm10 8 4 4-4 4', gear: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM4 12l-1-1 1-3 2 .2.9-1.6L6 5l2-2 1.4 1.3L11 4l1-2h3l.4 2 1.6.7L18 3l2 2-1.3 1.4.7 1.6 2 .4v3l-2 .4-.7 1.6L20 15l-2 2-1.4-1.3-1.6.7L15 20h-3l-.4-2-1.6-.7L9 19l-2-2 1.3-1.4-.7-1.6L6 14v-2z',
  history: 'M3 12a9 9 0 1 0 2-5.6M3 4v5h5M12 7v5l3 2', spark: 'm12 3 1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7z',
  file: 'M6 3h8l4 4v14H6zM14 3v5h4', folder: 'M3 6h7l2 2h9v11H3z', upload: 'M12 16V4m-5 5 5-5 5 5M4 16v4h16v-4',
  database: 'M4 6c0-2 16-2 16 0s-16 2-16 0v12c0 2 16 2 16 0V6M4 12c0 2 16 2 16 0', link: 'M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1.7 1.7M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1.7-1.7',
  alert: 'M12 4 2.5 20h19zM12 9v5m0 3v.1', back: 'M11 5 4 12l7 7M4 12h16', eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  undo: 'M4 10h10a5 5 0 0 1 0 10h-3M4 10l5-5M4 10l5 5', more: 'M5 12h.01M12 12h.01M19 12h.01',
  shield: 'M12 3 4 6v6c0 5 8 9 8 9s8-4 8-9V6zM9 12l2 2 4-4', terminal: 'm5 7 5 5-5 5M12 17h7',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4', search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
  list: 'M4 6h16M4 12h16M4 18h16', cube: 'M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10', graph: 'M9 3h6v5H9zM3 16h6v5H3zM15 16h6v5h-6zM12 8v4M6 16v-4h12v4',
  panelClose: 'M4 5h16v14H4zM14 5v14M9 10l2 2-2 2', clip: 'm21.4 11.1-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5'
}
export function Icon({ name, size = 18, className = '' }) {
  return <svg className={'ms-icon ' + className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={ICON_PATHS[name] || ICON_PATHS.spark} /></svg>
}

function childText(children) {
  if (children == null || typeof children === 'boolean') return ''
  if (typeof children === 'string' || typeof children === 'number') return String(children)
  if (Array.isArray(children)) return children.map(childText).join('')
  if (children?.props) return childText(children.props.children)
  return ''
}
function CodeBlock({ children }) {
  const [copied, setCopied] = useState(false)
  const text = childText(children)
  return <div className="codeBlock"><button type="button" className="codeCopy" onClick={async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500) } catch {}
  }}>{copied ? '已复制' : '复制代码'}</button><pre>{children}</pre></div>
}
function SafeLink({ href, children }) {
  let url = null
  try { if (href?.trim()) { const parsed = new URL(href, location.origin); if (parsed.protocol === 'https:' || parsed.protocol === 'http:') url = parsed.href } } catch {}
  if (!url) return <span className="blockedLink" title="已阻止不安全的链接协议">{children}</span>
  return <a href={url} target="_blank" rel="noopener noreferrer nofollow">{children}</a>
}
const markdownComponents = {
  a: SafeLink,
  img: ({ alt }) => <span className="remoteImageBlocked">图片未自动加载{alt ? ' · ' + alt : ''}</span>,
  pre: CodeBlock
}
export function Markdown({ text }) {
  const content = String(text ?? '')
  return <div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]} skipHtml components={markdownComponents}>{content}</ReactMarkdown></div>
}

export function CopyButton({ text, label = '', ariaLabel = '复制', className = '' }) {
  const [done, setDone] = useState(false)
  return <button type="button" className={'ghostBtn tiny ' + className} onClick={async event => {
    event.stopPropagation()
    try { await navigator.clipboard.writeText(text || ''); setDone(true); setTimeout(() => setDone(false), 1500) } catch {}
  }} title={done ? '已复制' : ariaLabel} aria-label={done ? '已复制' : ariaLabel}><Icon name={done ? 'check' : 'copy'} size={14} />{label ? (done ? '已复制' : label) : null}</button>
}

export function safeHost(url) {
  try { return new URL(url).host } catch { return '模型服务' }
}
export function formatTime(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(date)
}
export function formatBytes(size) {
  if (size < 1024) return size + ' B'
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KiB'
  return (size / 1024 / 1024).toFixed(2) + ' MiB'
}
export const STATUS_LABEL = { pending: '待审', applied: '已应用', discarded: '已放弃', superseded: '已被替代', stale: '已失效', expired: '已过期' }
export const TOOL_LABEL = { list_domains: '列领域', list_models: '列模型', get_model: '读取模型', get_relations: '读取关系', analyze_impact: '分析影响', get_table_mapping: '读取表映射', list_skills: '列技能', load_skill: '加载技能', list_skill_resources: '列参考资料', read_skill_reference: '读参考片段', validate_model: '校验操作', preview_changes: '试算变更', propose_changes: '提交待审草稿' }

export function Loading({ text = '正在加载…' }) { return <div className="ms-loading" role="status"><span className="spinner" />{text}</div> }
export function Empty({ icon = 'spark', title, children }) { return <div className="ms-empty"><div className="emptyIcon"><Icon name={icon} size={26} /></div><strong>{title}</strong><div>{children}</div></div> }

export function LineDiff({ before, after }) {
  const rows = useMemo(() => {
    const a = String(before || '').split('\n'), b = String(after || '').split('\n')
    const dp = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1))
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    const result = []; let i = 0, j = 0, oldLine = 1, newLine = 1
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) { result.push({ kind: 'same', text: a[i], oldLine: oldLine++, newLine: newLine++ }); i++; j++ }
      else if (j < b.length && (i >= a.length || dp[i][j + 1] >= dp[i + 1][j])) { result.push({ kind: 'add', text: b[j], newLine: newLine++ }); j++ }
      else { result.push({ kind: 'remove', text: a[i], oldLine: oldLine++ }); i++ }
    }
    return result
  }, [before, after])
  return <div className="lineDiff" role="region" aria-label="SQL 文本差异">{rows.map((row, index) => <div key={index} className={'diffLine ' + row.kind}><span className="diffSign" aria-hidden="true">{row.kind === 'add' ? '+' : row.kind === 'remove' ? '−' : ' '}</span><span className="diffNo">{row.kind === 'add' ? '' : row.oldLine}</span><span className="diffNo">{row.kind === 'remove' ? '' : row.newLine}</span><code>{row.text || ' '}</code></div>)}</div>
}
