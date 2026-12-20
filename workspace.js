// 保留未渲染的页面，生成文件时仅替换数据，避免嵌套界面或重复脚本。
const template='<!doctype html>\n'+document.documentElement.outerHTML
const embedded=JSON.parse(document.querySelector('#snapshot').textContent||'null')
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
const active=()=>book.items[book.active]
const statusBox=$('#status')
function status(message,warning=false){
 statusBox.textContent=message
 statusBox.classList.toggle('warning',warning)
}
async function request(path,method='GET',body){
 const response=await fetch('/api/projects'+path,{
  method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
 })
 const result=await response.json()
 if(!response.ok)throw new Error(result.message)
 return result
}
const versionsPath=id=>'/'+id+'/versions'
let pending=false,writing,delayed
function persist(){
 pending=true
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
    const result=await request(versionsPath(project.id)+'/'+value.id,'PUT',value)
    value.revision=result.revision
   }
   status('已保存')
  }catch(error){
   pending=true
   status('未保存',true)
   throw error
  }finally{writing=null}
 })()
 return writing
}
window.onbeforeunload=e=>{if(pending||writing){e.preventDefault();e.returnValue=true}}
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

function display(){
 db=active().data
 domains=active().domains
 current=db.models.find(m=>m.id==='Expectation')?.id||db.models[0]?.id
 camera=highlight=gesture=null
 $('#query').value=''
 $('#projects').value=project.id
 document.title=project.name+' · '+active().name+' · ModelStudio'
 if(!embedded){
  history.replaceState(null,'','?project='+project.id+'&version='+active().id)
  status('已保存')
 }else status(pending?'待导出':'离线副本',pending)
 refreshVersions()
 render()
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
  transition(()=>openProject(+params.get('project'),+params.get('version')))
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
      const result=await request(versionsPath(project.id)+'/'+active().id,'PUT',active())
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
 const a=document.createElement('a')
 a.href=URL.createObjectURL(new Blob([JSON.stringify(value,null,2)],{type:'application/json'}))
 a.download='模型与数据库表-'+sqlName(active().name)+'.json'
 a.click()
 setTimeout(()=>URL.revokeObjectURL(a.href),30000)
}
const importFile=$('#importFile')
let importFormat
function chooseImport(format){
 importFormat=format
 importFile.accept=format==='JSON'?'.json,application/json':'.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
 importFile.click()
}
$('#importJson').onclick=()=>chooseImport('JSON')
$('#importExcel').onclick=()=>chooseImport('Excel')
importFile.onchange=async()=>{
 const file=importFile.files[0], format=importFormat
 if(!file)return
 importFile.value=''
 let issue
 await transition(async()=>{
  try{
   const value=format==='JSON'?await readJSON(file):await readWorkbook(file)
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
  $('#importError').textContent=issue
  $('#importErrorDialog').showModal()
 }
}
async function readJSON(file){
 if(!/\.json$/i.test(file.name))throw new Error('请选择 .json 文件。')
 let value
 try{value=JSON.parse(await file.text())}catch{throw new Error('文件无法读取或 JSON 语法无效。')}
 validatePackage(value)
 return value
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
