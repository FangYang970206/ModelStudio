// 保留未渲染的页面，生成文件时仅替换数据，避免嵌套界面或重复脚本。
// AI 启动配置与防伪元数据只属于当前在线页面，不进入离线 HTML 模板。
const template='<!doctype html>\n'+document.documentElement.outerHTML
 .replace(/<meta name="modelstudio-ai-csrf"[^>]*>/,'')
 .replace(/<script type="application\/json" id="aiBoot">[\s\S]*?<\/script>/,'')
const embedded=JSON.parse(document.querySelector('#snapshot').textContent||'null')
const aiBoot=JSON.parse(document.querySelector('#aiBoot')?.textContent||'{}')
const $=s=>document.querySelector(s), all=s=>[...document.querySelectorAll(s)]
const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const paths={
 cube:'M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10',
 search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
 edit:'m4 16 13-13 4 4-13 13-5 1zM14 6l4 4',
 plus:'M12 4v16M4 12h16',down:'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',up:'M12 15V3m-5 5 5-5 5 5M4 15v5h16v-5',
 grip:'M9 5h.01M15 5h.01M9 12h.01M15 12h.01M9 19h.01M15 19h.01',
 copy:'M8 8h12v12H8zM16 4H4v12',trash:'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v6m4-6v6',
 graph:'M9 3h6v5H9zM3 16h6v5H3zM15 16h6v5h-6zM12 8v4M6 16v-4h12v4',
 grid:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
 list:'M4 5h16M4 12h16M4 19h16'}
const icon=k=>'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="'+paths[k]+'"/></svg>'
;['#exportMenu','#importMenu','#addMenu','.search','[data-tab="0"]','[data-tab="1"]','[data-tab="2"]'].forEach((s,i)=>$(s).insertAdjacentHTML('afterbegin',icon(['down','up','plus','search','graph','grid','list'][i])))

const colors=Array.from({length:256},(_,i)=>['#08796d','#cb751a','#7956ca','#3272ca','#ca527c'][i%5])
const kinds=['组合','依赖','泛化','字段引用'], inks=['#168475','#7b60ce','#c97718','#337bd1']
let project,book,db,domains,current,tab=3,zoom=1,timer
let generation=0,editEpoch=0,writeFrozen=false,applyLock=false,loadedContextKey=''
const bridgeListeners=new Set()
let lastBroadcastKey=''
const active=()=>book.items[book.active]
const statusBox=$('#status')
function status(message,warning=false){
 statusBox.textContent=message
 statusBox.classList.toggle('warning',warning)
 broadcastSelection()
}
function broadcastSelection(){
 if(!window.ModelStudioBridge||!book||!project)return
 const snapshot=window.ModelStudioBridge.readSelection()
 if(!snapshot)return
 const key=JSON.stringify(snapshot)
 if(key===lastBroadcastKey)return
 lastBroadcastKey=key
 for(const listener of [...bridgeListeners]){try{listener(snapshot)}catch{}}
}
window.ModelStudioNotifySelection=broadcastSelection
async function request(path,method='GET',body){
 const response=await fetch('/api/projects'+path,{
  method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
 })
 const result=await response.json()
 if(!response.ok)throw new Error(result.message)
 return result
}
const versionsPath=id=>'/'+id+'/versions'
function updateVersion(value){
 // 空列表表示编辑器已经计算过映射，没有需要单独保存的 type。
 const data={...value.data,relationTypes:value.data.relationTypes??[]}
 return request(versionsPath(project.id)+'/'+value.id,'PUT',{...value,data})
}
let pending=false,writing,delayed
function persist(){
 pending=true
 editEpoch++
 broadcastSelection()
 if(writeFrozen){status('提交成功，但刷新失败 · 请重新加载',true);return}
 if(embedded){status('待导出',true);return}
 status('保存中')
 clearTimeout(delayed)
 delayed=setTimeout(()=>flush().catch(error=>toast(error.message)),160)
}
// 每次写入使用上次成功返回的修订号。网络请求期间的新编辑合并到下一次写入。
async function flush(){
 if(embedded)return
 if(writing)return writing
 if(!pending)return
 writing=(async()=>{
 try {
   while(pending){
    const value=active()
    pending=false
    const result=await updateVersion(value)
    value.revision=result.revision
   }
   status('已保存')
  }catch(error){
   pending=true
   status('未保存',true)
   throw error
  }finally{writing=null}
  broadcastSelection()
 })()
 return writing
}
window.onbeforeunload=e=>{if(pending||writing||writeFrozen){e.preventDefault();e.returnValue=true}}
statusBox.onclick=()=>embedded?$('#saveHtml').click():flush().catch(error=>toast(error.message))
async function transition(action){
 if(document.body.inert)return
 document.body.inert=true
 try{
  await flush()
  await action()
 }catch(error){
  if(project)$('#projects').value=project.id
  if(book)refreshVersions()
  toast(error.message)
 }finally{document.body.inert=false}
}
function refreshVersions(){
 $('#versions').innerHTML=book.items.map((v,i)=>opt(i,v.name,i===book.active)).join('')
 $('#versions').title='当前版本 · '+active().name
}

function display(options={}){
 const keepSelection=options.keepSelection&&db?.models.some(m=>m.id===current)?current:null
 db=active().data
 domains=active().domains
 current=keepSelection||db.models.find(m=>m.id==='Expectation')?.id||db.models[0]?.id
 camera=highlight=gesture=null
 $('#query').value=''
 $('#projects').value=project.id
 document.title=project.name+' · '+active().name+' · ModelStudio'
 if(!embedded){
  history.replaceState(null,'','?project='+project.id+'&version='+active().id)
  status('已保存')
 }else status(pending?'待导出':'离线副本',pending)
 const contextKey=project.id+':'+active().id
 if(contextKey!==loadedContextKey){loadedContextKey=contextKey;generation++}
 refreshVersions()
 render()
 broadcastSelection()
}
async function openProject(pid,vid){
 const projects=await request('')
 const target=projects.find(p=>p.id===pid)||projects[0]
 const path=versionsPath(target.id)
 const items=await request(path)
 const index=Math.max(0,items.findIndex(v=>v.id===vid))
 items[index]=await request(path+'/'+items[index].id)
 project=target
 book={items,active:index}
 $('#projects').innerHTML=projects.map(p=>opt(p.id,p.name,p.id===target.id)).join('')
 display()
}
function start(){
 if(embedded){
  ;({project,book}=embedded)
  $('#projects').innerHTML=opt(project.id,project.name,true)
  $('#projects').disabled=true
  $('#newProject').hidden=true
  display()
 }else{
  const params=new URLSearchParams(location.search)
  transition(()=>openProject(+params.get('project'),+params.get('version'))).then(()=>initAi())
 }
}
$('#projects').onchange=e=>transition(()=>openProject(+e.target.value))
$('#versions').onchange=e=>transition(async()=>{
 const index=+e.target.value
 if(!embedded){
  const value=await request(versionsPath(project.id)+'/'+book.items[index].id)
  const old=active()
  book.items[book.active]={id:old.id,name:old.name,revision:old.revision}
  book.items[index]=value
 }
 book.active=index
 display()
})
const projectDialog=$('#projectDialog')
$('#newProject').onclick=()=>{
 $('#projectForm').reset()
 $('#projectError').textContent=''
 projectDialog.showModal()
}
$('#projectCancel').onclick=()=>projectDialog.close()
$('#projectForm').onsubmit=e=>{
 e.preventDefault()
 transition(async()=>{
  try{
   const created=await request('','POST',{name:$('#projectName').value.trim(),sample:$('#initial').value==='sample'})
   await openProject(created.id)
   projectDialog.close()
  }catch(error){$('#projectError').textContent=error.message}
 })
}
const domainDialog=$('#domainDialog'), domainInput=$('#domainName'), domainError=$('#domainError')
function newDomain(){
 $('#domainForm').reset()
 domainError.textContent=''
 domainInput.removeAttribute('aria-invalid')
 domainDialog.showModal()
}
$('#domainAdd').onclick=newDomain
$('#domainClose').onclick=$('#domainCancel').onclick=()=>domainDialog.close()
domainInput.oninput=()=>{
 domainError.textContent=''
 domainInput.removeAttribute('aria-invalid')
}
$('#domainForm').onsubmit=e=>{
 e.preventDefault()
 const name=domainInput.value.trim()
 const error=!name?'请输入领域名称。':domains.includes(name)?'该领域名称已存在。':domains.length>=256?'当前版本最多可包含 256 个领域。':''
 if(error){
  domainError.textContent=error
  domainInput.setAttribute('aria-invalid','true')
  domainInput.focus()
  return
 }
 domains.push(name)
 domainDialog.close()
 persist()
 render()
 toast('已创建领域「'+name+'」')
}
async function addVersion(value){
 const item=embedded?structuredClone(value):await request(versionsPath(project.id),'POST',value)
 if(embedded)pending=true
 book.items.push(item)
 book.active=book.items.length-1
 display()
}
const versionDialog=$('#versionDialog')
function versionEditor(copy){
 $('#versionTitle').textContent=copy?'新建版本':'重命名版本'
 $('#versionHint').textContent=copy?'复制「'+active().name+'」的全部模型、关系和颜色，之后可独立编辑。':'仅修改当前版本的名称。'
 $('#versionError').textContent=''
 let n=book.items.length+1
 while(book.items.some(v=>v.name==='V'+n))n++
 $('#versionName').value=copy?'V'+n:active().name
 versionDialog.showModal()
 $('#versionName').select()
 $('#versionForm').onsubmit=e=>{
  e.preventDefault()
  const name=$('#versionName').value.trim()
  if(!name||book.items.some((v,i)=>v.name===name&&(copy||i!==book.active))){
   $('#versionError').textContent='版本名称不能为空或重复'
   return
  }

  const value={name,domains,data:db}
  transition(async()=>{
   try {
    if(copy)await addVersion(value)
    else{
     const old=active().name
     active().name=name
     if(embedded){pending=true;status('待导出',true)}
     else try{
      const result=await updateVersion(active())
      active().revision=result.revision
     }catch(error){active().name=old;throw error}
     refreshVersions()
     document.title=project.name+' · '+name+' · ModelStudio'
    }
    versionDialog.close()
   }catch(error){$('#versionError').textContent=error.message}
  })
 }
}
$('#rename').innerHTML=icon('edit')
$('#rename').onclick=()=>versionEditor(false)
$('#fork').onclick=()=>versionEditor(true)
$('#versionCancel').onclick=()=>versionDialog.close()
$('#exportJson').onclick=()=>{
 const value={format:packageFormat,domains,name:active().name,data:db,database:tableSnapshot(db)}
 downloadModelFile(JSON.stringify(value,null,2),'模型与数据库表-'+sqlName(active().name)+'.json','application/json')
}
$('#exportMermaid').onclick=()=>{
 const source=createMermaid({name:active().name,domains,data:db})
 downloadModelFile(source,'模型与关系-'+sqlName(active().name)+'.mmd','text/plain;charset=utf-8')
}
function downloadModelFile(content,name,type){
 const a=document.createElement('a')
 a.href=URL.createObjectURL(new Blob([content],{type}))
 a.download=name
 a.click()
 setTimeout(()=>URL.revokeObjectURL(a.href),30000)
}
const importFile=$('#importFile')
const importFormats={
 JSON:{accept:'.json,application/json',read:readJSON},
 Excel:{accept:'.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',read:readWorkbook},
 Mermaid:{accept:'.mmd,.mermaid',read:readMermaid}
}
let importFormat
function chooseImport(format){
 importFormat=importFormats[format]
 importFile.accept=importFormat.accept
 importFile.click()
}
$('#importJson').onclick=()=>chooseImport('JSON')
$('#importExcel').onclick=()=>chooseImport('Excel')
$('#importMermaid').onclick=()=>chooseImport('Mermaid')
importFile.onchange=async()=>{
 const file=importFile.files[0], format=importFormat
 if(!file)return
 importFile.value=''
 let issue
 await transition(async()=>{
  try{
   const value=await format.read(file)
   let name=value.name,n=1
   while(book.items.some(v=>v.name===name)){
    const suffix=' ('+(++n)+')'
    name=value.name.slice(0,40-suffix.length)+suffix
   }
   await addVersion({name,domains:value.domains,data:value.data})
   toast('已导入为新版本「'+name+'」')
  }catch(error){issue=error.message}
 })
 if(issue){
  $('#importError').textContent=file.name+'\n\n'+issue
  $('#importErrorDialog').showModal()
 }
}
async function readJSON(file){
 if(!/\.json$/i.test(file.name))throw new Error('请选择 .json 文件。')
 let source
 try{source=await file.text()}catch{throw new Error('JSON 文件无法读取。')}
 let value
 try{value=JSON.parse(source)}catch(error){
  const match=/\bat position (\d+)(?: \(line \d+ column \d+\))?$/.exec(error.message)
  const ended=error.message==='Unexpected end of JSON input'
  let offset=match?Number(match[1]):ended?source.length:undefined
  let location='JSON 文件开头',excerpt=source.slice(0,120)
  // 浏览器有时只给出非法字符和附近的片段。能唯一定位时再显示行列。
  const token=/^Unexpected token '([\s\S]+?)', (?:\.\.\.)?"([\s\S]*)"(?:\.\.\.)? is not valid JSON$/.exec(error.message)
  if(offset===undefined&&token){
   const [,character,context]=token
   const start=source.indexOf(context),index=context.indexOf(character)
   location='JSON 错误附近'
   excerpt=context
   if(start>=0&&start===source.lastIndexOf(context)&&index>=0&&index===context.lastIndexOf(character))offset=start+index
  }
  if(offset!==undefined){
   const preceding=source.slice(0,offset).split(/\r\n?|\n/)
   location='JSON 第 '+preceding.length+' 行，第 '+(preceding.at(-1).length+1)+' 列'
   excerpt=source.slice(Math.max(0,offset-60),offset+60)
  }
  const reason=ended?'JSON 在此处意外结束，请检查是否缺少内容或闭合符号。':'JSON 语法无效，请检查引号、逗号和括号。'
  throw new Error(importIssue(location,excerpt,reason))
 }
 return validatePackage(value,true,{allowCollectionSuffix:true})
}
function snapshot(payload){
 const data=JSON.stringify(payload).replaceAll('<','\\u003c')
 const start=template.indexOf('>',template.indexOf('id="snapshot"'))+1
 return template.slice(0,start)+data+template.slice(template.indexOf('<',start))
}
$('#saveHtml').onclick=()=>transition(async()=>{
 let copy=book
 if(!embedded){
  const path=versionsPath(project.id)
  const items=await request(path)
  for(let i=0;i<items.length;i++)items[i]=await request(path+'/'+items[i].id)
  copy={items,active:items.findIndex(item=>item.id===active().id)}
 }
 const a=document.createElement('a')
 a.href=URL.createObjectURL(new Blob([snapshot({project,book:copy})],{type:'text/html;charset=utf-8'}))
 a.download=project.name+'.html'
 a.click()
 setTimeout(()=>URL.revokeObjectURL(a.href),30000)
 if(embedded){pending=false;status('已导出')}
})
function positionMenu(menu,x,y,anchorTop=y){
 const {width,height}=menu.getBoundingClientRect()
 menu.style.left=Math.max(8,Math.min(x,document.documentElement.clientWidth-width-8))+'px'
 menu.style.top=Math.max(8,y+height+8>innerHeight?anchorTop-height-6:y)+'px'
}
for(const button of all('[popovertarget]')){
 const menu=document.getElementById(button.getAttribute('popovertarget'))
 menu.addEventListener('toggle',e=>{
  if(e.newState!=='open')return
  const rect=button.getBoundingClientRect()
  positionMenu(menu,rect.right-menu.offsetWidth,rect.bottom+6,rect.top)
 })
 menu.addEventListener('click',e=>{if(e.target.closest('button'))menu.hidePopover()},true)
}
document.addEventListener('keydown',e=>{
 if(document.querySelector('dialog[open],:popover-open'))return
 if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'){
  e.preventDefault()
  statusBox.click()
 }else if(e.key==='/'&&e.target.tagName!=='INPUT'){
  e.preventDefault()
  $('aside').classList.add('open')
  $('#query').focus()
 }else if(e.key==='Escape')$('aside').classList.remove('open')
})

// ===== 在线 AI 助手：只读桥接、右栏/抽屉、提交后权威刷新 =====
function initAi(){
 if(embedded||!aiBoot.enabled||window.ModelStudioBridge)return
 const toggle=$('#aiToggle');if(!toggle)return
 toggle.hidden=false
 const main=document.querySelector('main')
 const host=document.createElement('div');host.id='aiPanel';host.className='ms-ai-host';host.hidden=true;host.setAttribute('aria-label','AI 建模助手')
 const resizer=document.createElement('div');resizer.id='aiResizer';resizer.className='aiResizer';resizer.hidden=true;resizer.tabIndex=0;resizer.setAttribute('role','separator');resizer.setAttribute('aria-label','调整 AI 面板宽度');resizer.setAttribute('aria-controls','aiPanel');resizer.setAttribute('aria-orientation','vertical');resizer.title='拖动或用左右方向键调整面板宽度'
 main.append(resizer);main.append(host)
 const backdrop=document.createElement('div');backdrop.id='aiBackdrop';backdrop.className='ms-ai-backdrop';backdrop.hidden=true;backdrop.setAttribute('aria-hidden','true');document.body.append(backdrop)
 const returnButton=document.createElement('button');returnButton.id='aiReturn';returnButton.type='button';returnButton.className='aiReturn';returnButton.hidden=true;returnButton.innerHTML='<span>✦</span> 返回 AI 对话';document.body.append(returnButton)
 let aiOpen=false,aiDrawer=false,aiMounted=false,mounting=null,lockWasInert=false
 const readStored=(key,fallback)=>{try{return localStorage.getItem(key)??fallback}catch{return fallback}}
 const store=(key,value)=>{try{localStorage.setItem(key,value)}catch{}}
 const clampWidth=value=>Math.max(320,Math.min(640,Math.floor(innerWidth*.5),Number(value)||400))
 let aiWidth=clampWidth(readStored('modelstudio.ai.width',400))
 let resizeDrag=null
 function dockLimit(){
  const rail=document.querySelector('main > aside')?.getBoundingClientRect().width||0
  return Math.max(320,Math.min(clampWidth(10000),Math.floor(innerWidth-rail-560-resizer.offsetWidth)))
 }
 function setAiWidth(value,docked=false){
  const wanted=Math.floor(Number(value)||aiWidth)
  aiWidth=docked?Math.max(320,Math.min(dockLimit(),wanted)):clampWidth(wanted)
  store('modelstudio.ai.width',String(aiWidth))
  applyAiLayout()
 }

 function readSelection(){
  if(!book||!project||!active())return null
  const list=db?.models||[]
  return {
   projectId:project.id,versionId:active().id,revision:active().revision,selectedModelId:list.some(m=>m.id===current)?current:null,tab,dirty:pending||!!writing||writeFrozen,
   generation,editEpoch,versionName:active().name,versionNames:book.items.map(v=>v.name),projectName:project.name,
   modelCatalog:list.map(m=>({id:m.id,name:m.name,domain:domains[m.domain]||''})),domains:[...domains]
  }
 }
 function applyAiLayout(){
 if(host.classList.contains('fallback')){
   resizer.hidden=true
   host.hidden=!aiOpen;toggle.setAttribute('aria-expanded',String(aiOpen));toggle.classList.toggle('active',aiOpen)
   return
  }
  if(!aiOpen){host.hidden=true;resizer.hidden=true;backdrop.hidden=true;document.body.classList.remove('ai-drawer-open');toggle.setAttribute('aria-expanded','false');toggle.classList.remove('active');return}
  const rail=document.querySelector('main > aside')?.getBoundingClientRect().width||0
  aiDrawer=(innerWidth-rail-aiWidth)<560
  host.hidden=false;resizer.hidden=aiDrawer;backdrop.hidden=!aiDrawer
  host.classList.toggle('drawer',aiDrawer);host.classList.toggle('docked',!aiDrawer)
  document.body.classList.toggle('ai-drawer-open',aiDrawer)
  host.style.width=(aiDrawer?Math.min(innerWidth,Math.max(390,aiWidth)):aiWidth)+'px'
  host.setAttribute('role',aiDrawer?'dialog':'complementary');host.setAttribute('aria-modal',aiDrawer?'true':'false')
  toggle.setAttribute('aria-expanded','true');toggle.classList.add('active');toggle.title='收起 AI 助手'
  resizer.setAttribute('aria-valuemin','320');resizer.setAttribute('aria-valuemax',String(Math.min(640,Math.floor(innerWidth*.5),innerWidth-(rail||0)-560-resizer.offsetWidth)));resizer.setAttribute('aria-valuenow',String(aiWidth))
  resizer.setAttribute('aria-valuetext',aiWidth+' 像素')
 }
 function collapseAi(options={}){
  if(!aiOpen)return
  aiOpen=false
  if(!host.classList.contains('fallback')){store('modelstudio.ai.collapsed','1');applyAiLayout()}
  else{host.hidden=true;toggle.setAttribute('aria-expanded','false');toggle.classList.remove('active')}
  backdrop.hidden=true;document.body.classList.remove('ai-drawer-open')
  if(options.focusTrigger)toggle.focus({preventScroll:true})
  if(options.fromLocate&&aiDrawer){returnButton.hidden=false;returnButton.focus({preventScroll:true})}
 }
 function showFallback(reason){
  aiOpen=true;aiMounted=false
  const message=reason||'AI 面板静态资源不可用或尚未构建。原有模型编辑、保存和离线导出仍可正常使用。'
 host.className='ms-ai-host fallback';host.hidden=false
 resizer.hidden=true
  host.innerHTML='<div class="aiFallback" role="alert"><div class="aiFallbackMark">✦</div><h2>AI 面板暂不可用</h2><p>'+esc(message)+'</p><p>请在本项目目录运行 <code>npm install</code> 后执行 <code>npm run build:ai</code>，再刷新页面。如仍失败，请检查终端中的构建错误。</p><div class="aiFallbackFoot"><button type="button" id="aiFallbackClose">收起</button></div></div>'
 backdrop.hidden=true;document.body.classList.remove('ai-drawer-open')
 host.setAttribute('role','dialog');host.setAttribute('aria-modal','false')
 host.querySelector('#aiFallbackClose').onclick=()=>{aiOpen=false;host.hidden=true;toggle.setAttribute('aria-expanded','false');toggle.classList.remove('active');toggle.focus({preventScroll:true})}
 toggle.setAttribute('aria-expanded','true');toggle.classList.add('active')
 }
 function endResize(e){
  if(!resizeDrag||(e&&e.pointerId!==undefined&&e.pointerId!==resizeDrag.id))return
  resizeDrag=null;resizer.classList.remove('dragging');document.body.classList.remove('ai-resizing')
  if(e&&resizer.hasPointerCapture?.(e.pointerId)){try{resizer.releasePointerCapture(e.pointerId)}catch{}}
 }
 resizer.addEventListener('pointerdown',e=>{
  if(aiDrawer||host.hidden||(e.pointerType==='mouse'&&e.button!==0))return
  resizeDrag={id:e.pointerId,x:e.clientX,width:host.getBoundingClientRect().width}
  try{resizer.setPointerCapture(e.pointerId)}catch{}
  resizer.classList.add('dragging');document.body.classList.add('ai-resizing');e.preventDefault()
 })
 resizer.addEventListener('pointermove',e=>{
  if(!resizeDrag||e.pointerId!==resizeDrag.id)return
  setAiWidth(resizeDrag.width+(resizeDrag.x-e.clientX),true)
 })
 resizer.addEventListener('pointerup',endResize);resizer.addEventListener('pointercancel',endResize)
 resizer.addEventListener('lostpointercapture',()=>endResize())
 resizer.addEventListener('keydown',e=>{
  if(aiDrawer||host.hidden)return
  const step=e.shiftKey?48:16
  if(e.key==='ArrowLeft'){e.preventDefault();e.stopPropagation();setAiWidth(aiWidth+step,true)}
  else if(e.key==='ArrowRight'){e.preventDefault();e.stopPropagation();setAiWidth(aiWidth-step,true)}
  else if(e.key==='Home'){e.preventDefault();e.stopPropagation();setAiWidth(320,true)}
  else if(e.key==='End'){e.preventDefault();e.stopPropagation();setAiWidth(dockLimit(),true)}
 })
 async function mountAi(){
  if(aiMounted)return
  if(mounting)return mounting
  mounting=(async()=>{
   host.classList.remove('fallback');host.innerHTML='<div id="ms-ai-mount"><div class="aiBootLoading" role="status">正在加载 AI 助手…</div></div>'
   const css=document.createElement('link');css.rel='stylesheet';css.href=aiBoot.cssUrl+'?v='+encodeURIComponent(aiBoot.buildVersion||'');css.dataset.aiAsset='1';document.head.append(css)
   try{
    await import(new URL(aiBoot.entryUrl+'?v='+encodeURIComponent(aiBoot.buildVersion||''),location.href).href)
    aiMounted=true
   }catch(error){
    aiMounted=false;throw error
   }finally{mounting=null}
  })()
  return mounting
 }
 async function openAi(){
  if(aiOpen&&aiMounted){applyAiLayout();window.dispatchEvent(new CustomEvent('modelstudio-ai-open'));return}
  if(!aiBoot.buildAvailable||!aiBoot.entryUrl||aiBoot.initFailed){showFallback(aiBoot.repair);return}
  aiOpen=true;returnButton.hidden=true
  if(!aiMounted){
   applyAiLayout()
   try{await mountAi()}catch(error){aiBoot.buildAvailable=false;showFallback('AI 面板资源加载失败。请重新运行 npm run build:ai 并刷新页面。');return}
  }
  store('modelstudio.ai.collapsed','0');applyAiLayout();window.dispatchEvent(new CustomEvent('modelstudio-ai-open'))
 }
 toggle.onclick=()=>{if(aiOpen)collapseAi({focusTrigger:true});else openAi().catch(()=>showFallback())}
 backdrop.onclick=()=>collapseAi({focusTrigger:true})
 returnButton.onclick=()=>{returnButton.hidden=true;openAi().catch(()=>showFallback())}

 function hasModel(id){return !!db?.models.some(m=>m.id===id)}
 async function flushAndCapture(){
  if(embedded)throw new Error('离线副本不能发送给 AI 服务')
  if(applyLock)throw new Error('正在应用变更，请稍候。')
  if(writeFrozen)throw new Error('页面写入已冻结，请重新加载 ModelStudio。')
  const before=readSelection()
  await flush()
  if(pending||writing)await flush()
  const after=readSelection()
  if(writeFrozen)throw new Error('页面写入已冻结，请重新加载 ModelStudio。')
  if(!after||after.projectId!==before.projectId||after.versionId!==before.versionId||after.generation!==before.generation)throw new Error('项目或版本已切换，请重新发送。')
  if(after.dirty)throw new Error('仍有未保存的编辑，请先保存或取消未保存的修改。')
  return after
 }
 function lockEditing(){if(applyLock)return;applyLock=true;lockWasInert=document.body.inert;document.body.inert=true}
 function unlockEditing(){if(!applyLock)return;applyLock=false;document.body.inert=lockWasInert}
 async function syncCommittedVersion(result){
  if(embedded)throw new Error('离线副本不能同步服务器版本')
  if(!result||!Number.isInteger(Number(result.targetVersionId)))throw new Error('提交结果缺少目标版本标识。')
  if(pending||writing)await flush()
  if(pending||writing)throw new Error('仍有未保存的本地编辑，不能同步版本；请先保存或取消编辑。')
  if(writeFrozen)throw new Error('页面写入已冻结，请重新加载 ModelStudio。')
  const projectId=project.id
  let list,value,index
  try{
   list=await request(versionsPath(projectId))
   index=list.findIndex(v=>v.id===result.targetVersionId)
   if(index<0)throw new Error('missing target version')
   value=await request(versionsPath(projectId)+'/'+result.targetVersionId)
  }catch(error){
   writeFrozen=true;clearTimeout(delayed);pending=false;status('提交成功，但刷新失败 · 请重新加载',true);broadcastSelection()
   throw new Error('版本已提交，但刷新权威内容失败。页面已冻结写入，请重新加载 ModelStudio，避免旧页面自动保存覆盖新版本。')
  }
  clearTimeout(delayed);pending=false;writeFrozen=false
  book={items:list.map((item,i)=>i===index?value:item),active:index}
  display({keepSelection:true})
  broadcastSelection()
  return value
 }
 async function openAndDispatch(type,detail){
  await openAi()
  if(!aiMounted)return
  requestAnimationFrame(()=>window.dispatchEvent(new CustomEvent(type,{detail})))
 }
 const bridge={
  readSelection,subscribe(listener){bridgeListeners.add(listener);try{listener(readSelection())}catch{}return()=>bridgeListeners.delete(listener)},
  flushAndCapture,locateModel(id,diagram='model'){
   if(diagram==='model'){
    if(!hasModel(id))return false
    openModelView(id,3)
   }else{
    if(!projectTables(db).tables.has(id))return false
    relationMode=diagram==='logical'?'logical':'physical'
    openModelView(id,5)
    locate(id)
   }
   if(aiDrawer)collapseAi({fromLocate:true})
   return true
  },hasModel,
  showPreview(proposalId){openAndDispatch('modelstudio-ai-show-preview',{proposalId})},clearPreview(){window.dispatchEvent(new CustomEvent('modelstudio-ai-clear-preview'))},
  syncCommittedVersion,lockEditing,unlockEditing,
  collapse(options){collapseAi(options||{focusTrigger:true})},isDrawerMode(){return aiDrawer},getPanelWidth(){return aiWidth},
  setPanelWidth(value){setAiWidth(value)},
  addContextModel(id){if(!hasModel(id))return;openAndDispatch('modelstudio-ai-context',{kind:'add',modelId:id})},
  prefillAI(kind,modelId){const model=by(modelId);if(!model)return;let text
   if(kind==='explain')text='请解释模型 @'+model.name+' 的职责、关键字段，以及它与其他模型的关系。'
   else if(kind==='modify')text='请评审模型 @'+model.name+'，指出需要修改的地方，并在确认后给出可审查的变更草稿。'
   else text='请分析模型 @'+model.name+' 的变更影响：入边、出边、字段引用、索引、命名与数据库表映射。'
   openAndDispatch('modelstudio-ai-context',{kind:'prefill',text,modelId})},
  reportError(message){toast(message)}
 }
 window.ModelStudioBridge=bridge
 window.addEventListener('resize',()=>{aiWidth=clampWidth(aiWidth);applyAiLayout()})
 window.addEventListener('beforeunload',e=>{if(applyLock){e.preventDefault();e.returnValue=true}})
 document.addEventListener('keydown',e=>{
  if(!aiOpen||!aiDrawer||e.defaultPrevented)return
  if(e.key==='Escape'){
   if(host.querySelector('.previewOverlay, .ms-modal'))return
   collapseAi({focusTrigger:true});e.preventDefault();return
  }
  if(e.key==='Tab'){
   if(host.classList.contains('fallback'))return
   const focusRoot=host.querySelector('.previewOverlay, .ms-modal')||host
   const focusables=[...focusRoot.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])')].filter(el=>el.offsetParent!==null)
   if(!focusables.length)return
   const first=focusables[0],last=focusables[focusables.length-1],inside=focusRoot.contains(document.activeElement)
   if(e.shiftKey&&(document.activeElement===first||!inside)){e.preventDefault();last.focus()}
   else if(!e.shiftKey&&(document.activeElement===last||!inside)){e.preventDefault();first.focus()}
  }
 })
 broadcastSelection()
 if(readStored('modelstudio.ai.collapsed','1')==='0'&&aiBoot.buildAvailable&&aiBoot.entryUrl)openAi().catch(()=>showFallback())
}
