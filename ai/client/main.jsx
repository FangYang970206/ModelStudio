import React, { Component } from 'react'
import { createRoot } from 'react-dom/client'
import AIApp from './App.jsx'
import './ai.css'

class Boundary extends Component {
  constructor(props) { super(props); this.state = { error: null } }
  static getDerivedStateFromError(error) { return { error } }
  componentDidCatch(error) { try { window.ModelStudioBridge?.reportError?.('AI 面板渲染失败。请重新构建后刷新页面。') } catch {} }
  render() {
    if (this.state.error) return <div className="aiFatal" role="alert"><h2>AI 面板暂时无法显示</h2><p>原有模型编辑功能仍然可用。请关闭面板后执行 <code>npm run build:ai</code>，再刷新页面。</p><button type="button" onClick={() => window.ModelStudioBridge?.collapse?.()}>收起面板</button></div>
    return this.props.children
  }
}
const mount = document.getElementById('ms-ai-mount')
if (mount) createRoot(mount).render(<Boundary><AIApp /></Boundary>)
