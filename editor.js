const lookups=new WeakMap()
function by(id){
 if(!lookups.has(db.models))lookups.set(db.models,new Map(db.models.map(m=>[m.id,m])))
 return lookups.get(db.models).get(id)
}
const typeName=f=>f.type.startsWith('@')?by(f.type.slice(1)).name:f.type
const shownType=f=>typeName(f)+(f.many?' · 集合':'')
const multiplicity=e=>e.mult==='[*]'?'集合':e.mult
let schema
const databaseView=()=>tab===4||tab===5
const canvasView=()=>tab===3||tab===5
let relationMode='logical'
const logical=()=>tab===5&&relationMode==='logical'
const positionKey=()=>logical()?'logicalPositions':tab===5?'tablePositions':'positions'
for(const button of all('[data-mode]'))button.onclick=()=>{
 if(relationMode===button.dataset.mode)return
 relationMode=button.dataset.mode
 if(highlight===hub)highlight=null
 camera=null
 render()
}
function exportSQL(){
 const a=document.createElement('a')
 a.href=URL.createObjectURL(new Blob([createSQL(projectTables(db))],{type:'application/sql;charset=utf-8'}))
 a.download='gaussdb-'+sqlName(active().name)+'.sql'
 a.click()
 setTimeout(()=>URL.revokeObjectURL(a.href),30000)
}
function tableTree(){
 const q=$('#query').value.trim().toLowerCase()
 const items=[...schema.tables.values()].filter(t=>[t.name,t.model?.name||'关联表',...t.columns.map(c=>c.name),...(t.model?.fields||[]).map(f=>f.name)].some(v=>v.toLowerCase().includes(q)))
 $('#count').textContent=schema.tables.size+' 张表'
 $('#tree').innerHTML=items.sort((a,b)=>Number(b.id===hub)-Number(a.id===hub)).map(t=>'<button data-table="'+t.id+'" class="'+(t.id===(tab===5?highlight:current)?'active':'')+'"><span style="color:'+(colors[t.domain]||'#008779')+'">'+icon('grid')+'</span><span class="clip">'+esc(t.name)+'</span></button>').join('')||'<p class="muted">没有匹配的表</p>'
}
function tableLink(t){
 return '<button data-table="'+t.id+'">'+esc(t.name+'.'+t.pk)+'</button>'
}
function mappingCard({source,target,type,ref,edges}){
 const notes=edges.map(e=>kinds[e.kind]+' '+e.mult).join(' · ')
 const field=ref?source.model.name+'.'+ref.note+(ref.mult?' · 集合':''):'显式关系'
 const sample='SELECT a.*, b.*\nFROM '+quoteId(source.name)+' a\nJOIN "t_relation" r ON a.'+quoteId(source.pk)+' = r.source_id\nJOIN '+quoteId(target.name)+' b ON b.'+quoteId(target.pk)+' = r.target_id\nWHERE r."type" = \''+type+'\';'
 return '<article class="card mapping"><div class="route">'+tableLink(source)+' → '+tableLink(target)+'<small>'+esc(field+'　'+notes)+'</small><button class="push" data-edit="'+source.id+'">编辑源模型</button></div>'+
  '<div class="indexes"><code>type = '+esc(type)+'</code></div><details><summary>关联查询示例</summary><pre>'+esc(sample)+'</pre></details></article>'
}
const columnLabel=c=>c.type+(c.pk?' · PK':c.required?' · NN':'')
function tableCard(t){
 return '<article class="card"><div class="row head"><span class="badge" style="color:'+(colors[t.domain]||'#008779')+'">'+icon('grid')+'</span><strong>'+esc(t.name)+'</strong><button class="push" data-keys="'+t.id+'" title="主键与索引">键与索引</button><button data-detail="'+t.id+'">详情</button></div><div class="fields">'+
 t.columns.map(c=>'<div class="field" style="background:#'+fills[c.field?.mark||0]+'"><span>'+esc(c.name)+'</span><span>'+columnLabel(c)+'</span></div>').join('')+'</div></article>'
}
function showTables(){
 const t=schema.tables.get(current),m=t.model
 const related=schema.mappings.filter(r=>!m||r.source===t||r.target===t)
 view.className='schema'
 foot.style.display='none'
 view.innerHTML='<div class="row info"><b>'+esc(m?.name||'统一关联表')+'</b><small>GaussDB 集中式 · PG 兼容 · UUID 主键 · 无外键</small><button class="push" data-diagram="'+current+'">定位到表全局图</button>'+(m?'<button data-map="'+current+'">查看模型</button>':'')+'</div>'+
  '<article class="card"><div class="row head"><strong>'+t.name+'</strong><small>'+t.columns.length+' 列</small><button class="push" data-keys="'+current+'">主键与索引</button>'+(m?'<button data-edit="'+current+'">'+icon('edit')+'编辑模型与约束</button>':'')+'</div>'+
  '<table><thead><tr><th>列名</th><th>数据库类型</th><th>约束</th><th>来源</th></tr></thead><tbody>'+
  t.columns.map(c=>'<tr style="background:#'+fills[c.field?.mark||0]+'"><td><code>'+c.name+'</code></td><td>'+c.type+'</td><td>'+(c.pk?'PRIMARY KEY':c.required?'NOT NULL':'可空')+'</td><td>'+esc(c.pk?(c.field?c.field.name+' · ':'')+'运行时提供 UUID':c.field?c.field.name+' · '+shownType(c.field):c.description)+'</td></tr>').join('')+
  '</tbody></table><div class="indexes">'+(t.indexes.length?t.indexes.map(i=>'<code>'+esc(indexLabel(i))+'</code>').join(''):'未设置额外索引')+'</div></article>'+
  '<h3>关系映射 · '+related.length+'</h3>'+(m?'<p><button data-table="'+hub+'">t_relation</button>　<small>通过 source_id 和 target_id 连接两端主键</small></p>':'')+
  (related.map(mappingCard).join('')||'<small>暂无关联关系。</small>')
}
const view=$('#view'), foot=$('footer'), dialog=$('#modelDialog')
function toast(msg){
 clearTimeout(timer);$('#toast').textContent=msg;$('#toast').hidden=false
 timer=setTimeout(()=>$('#toast').hidden=true,3500)
}
function tree(){
 const tables=databaseView()
 if($('#tree').classList.contains('tables')!==tables){
  $('#tree').scrollTop=0
  $('#query').value=''
 }
 $('#tree').classList.toggle('tables',tables)
 $('aside b').textContent=tables?'表目录':'模型目录'
 $('#query').placeholder=tables?'搜索表、模型或字段':'搜索模型或字段'
 $('#query').setAttribute('aria-label',$('#query').placeholder)
 if(tables){tableTree();window.ModelStudioNotifySelection?.();return}
 const q=$('#query').value.trim().toLowerCase()
 $('#count').textContent=db.models.length+' 个模型'
 $('#tree').innerHTML=domains.map((d,i)=>{
  const ms=db.models.filter(m=>m.domain===i&&[m.name,m.id,d,...m.fields.map(f=>f.name)].some(s=>s.toLowerCase().includes(q)))
  return !ms.length&&q?'':'<details open><summary data-domain="'+i+'">'+esc(d)+'<small class="push">'+ms.length+'</small></summary>'+ms.map(m=>
   '<button data-go="'+m.id+'" class="'+((tab===3?highlight:current)===m.id?'active':'')+'" title="'+esc(m.name)+'"><span style="color:'+colors[i]+'">'+icon('cube')+'</span><span class="clip">'+esc(m.name)+'</span><small class="push">'+m.fields.length+'</small></button>').join('')+'</details>'
 }).join('')||'<p class="muted">没有匹配的模型或字段</p>'
 window.ModelStudioNotifySelection?.()
}
const badge=m=>'<span class="badge" style="color:'+colors[m.domain]+'">'+icon('cube')+'</span>'
function card(m){
 return '<article class="card" data-model="'+m.id+'"><div class="row head">'+badge(m)+'<div><strong data-go="'+m.id+'">'+esc(m.name)+'</strong><br><small>'+esc(domains[m.domain])+(m.abs?' · 抽象类':'')+' · '+m.fields.length+' 个字段'+(m.id==='IntentObject'?' · IntentObject':'')+'</small></div><button class="push" data-edit="'+m.id+'">'+icon('edit')+'编辑</button></div><div class="fields">'+
 (m.fields.map(f=>'<div class="field" style="background:#'+fills[f.mark||0]+'"><span>'+esc(f.name)+'</span>'+(f.type.startsWith('@')?'<button data-go="'+f.type.slice(1)+'">'+esc(shownType(f))+'</button>':'<span>'+esc(shownType(f))+'</span>')+'</div>').join('')||'<div class="field muted">未定义字段</div>')+'</div></article>'
}
const jump=id=>'<button data-go="'+id+'">'+esc(by(id).name)+'</button>'
function renderView(){
 if(frame){cancelAnimationFrame(frame);frame=null}
 gesture=null
 if(!canvasView()){nodes=null;domainFrames=[]}
 $('#relationMode').hidden=tab!==5
 if(databaseView()){
  schema=projectTables(db)
  if(logical())schema.tables.delete(hub)
  if(!schema.tables.has(current))current=schema.tables.keys().next().value
 }else if(!by(current))current=db.models[0]?.id
 if(tab===5){
  for(const button of all('[data-mode]'))button.setAttribute('aria-pressed',button.dataset.mode===relationMode)
  $('#relationMode small').textContent=logical()?'箭头从源表指向目标表，连线标注 type':'通过 t_relation 的 source_id 和 target_id 关联业务表'
 }
 tree()
 all('[data-tab]').forEach(b=>b.classList.toggle('active',+b.dataset.tab===tab))
 $('#stats').textContent=domains.length+' 个域 · '+db.models.reduce((n,m)=>n+m.fields.length,0)+' 个字段 · '+db.edges.length+' 条关系'
 if(databaseView())$('#stats').textContent=schema.tables.size+' 张表 · '+schema.mappings.length+' 种映射'
 view.className=canvasView()?'graph map':tab?'':'graph'
 view.scrollTo(0,0)
 foot.style.display=tab===1||tab===2?'none':'flex'
 if(!db.models.length&&(!databaseView()||logical())){
  foot.style.display='none'
  view.className=''
  view.innerHTML='<div class="empty"><strong>从第一个模型开始</strong><p>创建模型并定义字段，或导入 JSON / Excel 生成新版本。</p><button class="primary" data-new>＋ 新建模型</button></div>'
  nodes=null
  return
 }
 if(tab===4)return showTables()
 if(tab===1) view.innerHTML='<div class="grid">'+db.models.map(card).join('')+'</div>'
 else if(tab===2) view.innerHTML='<table><thead><tr><th>源模型</th><th>关系</th><th>目标模型</th><th>多重性</th><th>字段 / 标注</th></tr></thead><tbody>'+relations(db).map(e=>'<tr data-model="'+e.from+'"><td>'+jump(e.from)+'</td><td style="color:'+inks[e.kind]+'">'+kinds[e.kind]+'</td><td>'+jump(e.to)+'</td><td>'+(multiplicity(e)||'—')+'</td><td>'+esc(e.note)+'</td></tr>').join('')+'</tbody></table>'
 else if(canvasView())overview()
 else graph()
}
function render(){renderView();window.ModelStudioNotifySelection?.()}
let width,height
// 全局图坐标按版本保存，视口平移与缩放不改变模型坐标。
let nodes,links,camera,gesture,highlight=null
let domainFrames=[]
function placeCard(n,x,y){
 n.x=x;n.y=y
 n.el.style.left=x+'px';n.el.style.top=y+'px'
}
function updateDomainFrame(frame){
 Object.assign(frame,domainBounds(frame.items))
 const {x,y,w,h}=frame
 Object.assign(frame.el.style,{left:x+'px',top:y+'px',width:w+'px',height:h+'px'})
}
function layoutModels(){
 const aspect=Math.max(.5,Math.min(2.4,view.clientWidth/view.clientHeight))
 domainFrames=layoutDomains(nodes,links.map(([e])=>e),db.positions,aspect)
 for(const n of nodes.values())placeCard(n,n.x,n.y)
 const wires=$('#map .wires')
 for(const frame of domainFrames){
  const domain=frame.items[0].domain
  const el=frame.el=document.createElement('div')
  el.className='domainFrame'
  el.dataset.domain=domain
  el.style.setProperty('--tone',colors[domain])
  el.innerHTML='<button class="domainTitle" title="'+esc(domains[domain])+' · 点击放大，拖动整个领域"><strong class="clip">'+esc(domains[domain])+'</strong><span>'+frame.items.length+'</span></button>'
  el.firstChild.onclick=()=>{
   highlight=null;tree();paintFocus();fitBoxes([frame])
  }
  wires.before(el)
  updateDomainFrame(frame)
 }
}
// 两种表关系图沿用独立布局，不套用模型领域。
const layouts=new WeakMap()
function layoutTables(){
 const signature=JSON.stringify([positionKey(),[...nodes.values()].map(n=>[n.id,n.w,n.h]),links.map(([e])=>[e.from,e.to])])
 let cache=layouts.get(db)
 if(!cache)layouts.set(db,cache=new Map())
 const known=db[positionKey()]||cache.get(signature)
 if(known&&[...nodes.keys()].every(id=>Object.hasOwn(known,id))){
  for(const n of nodes.values()){
   n.x=known[n.id].x;n.y=known[n.id].y
   n.el.style.left=n.x+'px';n.el.style.top=n.y+'px'
  }
  return
 }
 const gap=logical()?134:70
 const list=[...nodes.values()]
 const count=Math.ceil(Math.sqrt(list.length))
 const columns=Array.from({length:count},()=>[])
 const edges=links.map(([e])=>[nodes.get(e.from),nodes.get(e.to)]).filter(([a,b])=>a!==b)
 for(const n of list)n.degree=0
 for(const [a,b] of edges){a.degree++;b.degree++}
 list.sort((a,b)=>b.degree-a.degree)
 const total=list.reduce((sum,n)=>sum+n.h+gap,0)
 const heights=columns.map(()=>0)
 for(const n of list){
  const i=heights.indexOf(Math.min(...heights))
  columns[i].push(n);heights[i]+=n.h+gap
 }
 const slots=columns.flatMap((col,x)=>col.map((n,y)=>({x,y,n})))
 function assign(){
  heights.fill(0)
  for(const {x,n} of slots){
   n.x=x*(logical()?556:472);n.y=heights[x]
   n.cx=x;n.cy=(n.y+n.h/2)/320
   heights[x]+=n.h+gap
  }
 }
 function side(a,b,c){return (b.cx-a.cx)*(c.cy-a.cy)-(b.cy-a.cy)*(c.cx-a.cx)}
 function cost(){
  assign()
  let score=(Math.max(...heights)-total/count)/32
  for(let i=0;i<edges.length;i++){
   const [a,b]=edges[i],dx=Math.abs(a.cx-b.cx),dy=Math.abs(a.cy-b.cy)
   score+=dx*3+dy*2+Math.max(0,dx-1)*6
   if(!dx&&Math.abs(a.y-b.y)>Math.min(a.h,b.h)+110)score+=2
   for(let j=0;j<i;j++){
    const [c,d]=edges[j]
    if(side(a,b,c)*side(a,b,d)<0&&side(c,d,a)*side(c,d,b)<0)score+=9
   }
  }
  return score
 }
 // 大图限制交换次数，避免在编辑时长时间阻塞。
 if(slots.length*edges.length<=1800&&slots.length<=55){
  let best=cost()
  for(let pass=0;pass<4;pass++){
   let changed=false
   for(let i=0;i<slots.length;i++)for(let j=0;j<i;j++){
    const a=slots[i],b=slots[j],temp=a.n
    a.n=b.n;b.n=temp
    const score=cost()
    if(score<best-.01){best=score;changed=true}
    else{b.n=a.n;a.n=temp}
   }
   if(!changed)break
  }
 }
 assign()
 const saved=db[positionKey()]||Object.create(null)
 const fixed=list.filter(n=>saved[n.id])
 for(const n of fixed)Object.assign(n,saved[n.id])
 for(const {n} of slots){
  if(!saved[n.id]){
   for(const b of fixed.slice().sort((a,b)=>a.y-b.y)){
    if(Math.abs(b.x-n.x)<n.w+24&&n.y+n.h+42>b.y&&n.y<b.y+b.h+42)n.y=b.y+b.h+gap
   }
   fixed.push(n)
  }
  n.el.style.left=n.x+'px';n.el.style.top=n.y+'px'
 }
 cache.set(signature,Object.fromEntries(list.map(({id,x,y})=>[id,{x,y}])))
}
// 对每条关系比较多个正交走线，优先避开模型，其次减少共线和交叉。
function route(a,b,sy,ty,used,fieldPort,obstacles){
 const dir=a.x<=b.x?1:-1
 const sx=a.x+(dir>0?a.w:0),tx=b.x+(dir<0?b.w:0)
 // 大规模关系图限制候选走线，避免逐条遍历全部节点与历史线段。
 if(links.length>160&&a!==b){
  const lane=Math.abs(a.x-b.x)<a.w+24?Math.max(a.x,b.x)+a.w+28:(sx+tx)/2
  const end=Math.abs(a.x-b.x)<a.w+24?b.x+b.w:tx
  const start=Math.abs(a.x-b.x)<a.w+24?a.x+a.w:sx
  return 'M'+start+' '+sy+' L'+lane+' '+sy+' L'+lane+' '+ty+' L'+end+' '+ty
 }
 const segments=points=>points.slice(1).map(([x,y],i)=>{
  const [u,v]=points[i],h=y===v
  return {h,k:h?y:x,lo:h?Math.min(x,u):Math.min(y,v),hi:h?Math.max(x,u):Math.max(y,v)}
 })
 let best=Infinity,path,chosen
 function consider(points){
  const parts=segments(points)
  let cost=parts.length*18
  for(const s of parts){
   cost+=s.hi-s.lo
   for(const n of obstacles){
    const start=s.h?n.x:n.y,end=start+(s.h?n.w:n.h)
    const low=s.h?n.y:n.x,high=low+(s.h?n.h:n.w)
    if(s.k>low&&s.k<high&&s.lo<end&&s.hi>start)cost+=100000
   }
   for(const t of used){
    if(s.h===t.h){
     const overlap=Math.min(s.hi,t.hi)-Math.max(s.lo,t.lo)
     if(Math.abs(s.k-t.k)<7&&overlap>0)cost+=logical()?12*overlap:1200
    }else if(s.k>t.lo&&s.k<t.hi&&t.k>s.lo&&t.k<s.hi)cost+=110
   }
   if(cost>=best)return
  }
  best=cost;path=points;chosen=parts
 }
 if(a===b){
  consider([[sx,sy],[sx+36,sy],[sx+36,a.y-28],[sx-42,a.y-28],[sx-42,a.y]])
 }else if(Math.abs(a.x-b.x)<a.w+24){
  const down=b.y>a.y
  const top=down?a.y+a.h:a.y,bottom=down?b.y:b.y+b.h
  if(!fieldPort)for(const offset of [0,-46,46]){
   const x=a.x+a.w/2+offset,u=b.x+b.w/2+offset
   consider(x===u?[[x,top],[u,bottom]]:[[x,top],[x,(top+bottom)/2],[u,(top+bottom)/2],[u,bottom]])
  }
  for(const side of [1,-1])for(let l=20;l<=108;l+=11){
   const x=a.x+(side>0?a.w:0),u=b.x+(side>0?b.w:0),lane=(side>0?Math.max(x,u):Math.min(x,u))+side*l
   consider([[x,sy],[lane,sy],[lane,ty],[u,ty]])
  }
 }else{
  for(let l=18;l<Math.abs(tx-sx)-10&&l<120;l+=10){
   const lane=sx+dir*l
   consider([[sx,sy],[lane,sy],[lane,ty],[tx,ty]])
  }
  // 同一对表的多个 type 在等高端点间借用不同水平通道。
  if(logical()&&Math.abs(tx-sx)>80&&Math.abs(sy-ty)<48){
   for(const delta of [-56,56,-112,112]){
    const y=(sy+ty)/2+delta
    const x=sx+dir*13,u=tx-dir*13
    consider([[sx,sy],[x,sy],[x,y],[u,y],[u,ty],[tx,ty]])
   }
  }
  if(Math.abs(tx-sx)>240||best>90000){
   const gaps=new Set([(sy+ty)/2])
   for(const n of obstacles){
    if(n.x<Math.max(sx,tx)&&n.x+n.w>Math.min(sx,tx)){
     for(const offset of [14,28,42]){
      gaps.add(n.y-offset);gaps.add(n.y+n.h+offset)
     }
    }
   }
   const lanes=[16,27,38,49,60,71,82,93,104]
   for(const y of gaps)for(const l of lanes){
    const x=sx+dir*l,u=tx-dir*(120-l)
    consider([[sx,sy],[x,sy],[x,y],[u,y],[u,ty],[tx,ty]])
   }
  }
 }
 used.push(...chosen)
 return 'M'+path.map(p=>p.join(' ')).join(' L')
}
function overview(){
 const tables=tab===5
 const items=tables?[...schema.tables.values()]:db.models
 view.innerHTML='<div id="map"><svg class="wires"></svg>'+items.map(tables?tableCard:card).join('')+'</div>'
 toolbar()
 foot.insertAdjacentHTML('afterbegin','<button id="arrange" title="按领域重新排列全部模型">自动布局</button>')
 $('#fit').insertAdjacentHTML('beforebegin','<small class="mapTips">'+(tables?'单击聚焦 · 空白处恢复 · 滚轮缩放':'领域标题可点击放大或拖动')+'</small>')
 $('#arrange').onclick=()=>{delete db[positionKey()];layouts.delete(db);camera=null;overview();persist()}
 $('#arrange').insertAdjacentHTML('afterend','<button id="locate" title="以可阅读的大小居中显示选中模型">定位选中</button>')
 if(tables){
  $('#arrange').title='重新排列全部表'
  $('#locate').title='居中显示选中表'
  all('footer .legend').forEach(el=>el.remove())
  if(logical())$('#locate').insertAdjacentHTML('afterend','<small>PK 主键 · NN 非空</small>')
  else $('#locate').insertAdjacentHTML('afterend','<span class="legend"><i style="border-color:'+inks[0]+'"></i>源端</span><span class="legend"><i style="border-color:'+inks[3]+'"></i>目标端</span><small>PK 主键 · NN 非空</small>')
 }
 $('#locate').onclick=()=>locate(current)
 $('#fit').onclick=fitAll
 $('#more').onclick=()=>zoomAt(1.2)
 $('#minus').onclick=()=>zoomAt(1/1.2)
 const cards=all('#map article')
 nodes=new Map(items.map((m,i)=>{
  const el=cards[i]
  el.dataset.id=m.id
  el.style.setProperty('--tone',colors[m.domain]||'#008779')
  el.querySelector('.head').title='拖动标题移动位置'
  return [m.id,{id:m.id,domain:m.domain,el,w:el.offsetWidth,h:el.offsetHeight}]
 }))
 // 每个引用字段独立出线，同端点的显式关系附在字段线上。
 links=tables?tableLinks():relationshipGroups(db).flatMap(({fields,edges})=>
  fields.length?fields.map(f=>[...edges,f]):[edges])
 domainFrames=[]
 if(tables)layoutTables()
 else layoutModels()
 const distance=([e])=>{
  const a=nodes.get(e.from),b=nodes.get(e.to)
  return Math.abs(a.x-b.x)+Math.abs(a.y-b.y)
 }
 links.sort((a,b)=>distance(a)-distance(b))
 drawLinks()
 if(!camera||camera.fit)fitAll()
 else transform()
}
// 每个端点与共享表之间只画一条物理连线，聚焦时按关系类型筛选两段路径。
function tableLinks(){
 if(logical())return schema.mappings.map(({source,target,type})=>[
  {from:source.id,to:target.id,kind:0,start:0,end:0,type}
 ])
 const groups=new Map()
 for(const {source,target,type} of schema.mappings){
  for(const e of [{from:source.id,to:hub,kind:0,start:0,end:2},{from:hub,to:target.id,kind:3,start:3,end:0}]){
   const key=e.from+'>'+e.to
   if(!groups.has(key))groups.set(key,[])
   groups.get(key).push({...e,type})
  }
 }
 return [...groups.values()]
}
function drawLinks(){
 const obstacles=[...nodes.values()]
 for(const {el,x,y} of domainFrames){
  const title=el.firstChild
  obstacles.push({x:x+el.clientLeft+title.offsetLeft,y:y+el.clientTop+title.offsetTop,w:title.offsetWidth,h:title.offsetHeight})
 }
 const markers=inks.map((color,i)=>'<marker id="arrow'+i+'" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto" markerUnits="userSpaceOnUse"><path d="M1 1L9 5L1 9Z" fill="'+(i===2?'white':color)+'" stroke="'+color+'"/></marker>').join('')
 const used=[]
 for(const row of all('#map .port'))row.classList.remove('port','left','right')
 // 同一模型的入线在标题区分配不同端点，避免多条箭头共用末段。
 const ports=new Map()
 for(const [e] of links){
  if(!ports.has(e.to))ports.set(e.to,[])
  ports.get(e.to).push(e)
 }
 for(const incoming of ports.values())incoming.sort((a,b)=>nodes.get(a.from).y-nodes.get(b.from).y)
 const paths=links.map((group,i)=>{
  const e=group[0],a=nodes.get(e.from),b=nodes.get(e.to)
  const field=group.find(r=>r.kind===3)
  const index=tab===5?e.start:field?by(a.id).fields.findIndex(f=>f.name===field.note):-1
  const row=index>=0?a.el.querySelectorAll('.field')[index]:null
  const incoming=ports.get(e.to)
  const sy=a.y+(row?row.offsetTop+row.offsetHeight/2:16+i%4*10)
  const end=tab===5?b.el.querySelectorAll('.field')[e.end]:null
  const ty=end?b.y+end.offsetTop+end.offsetHeight/2:b.y+6+52*(incoming.indexOf(e)+1)/(incoming.length+1)
  const d=route(a,b,sy,ty,used,!!row,obstacles)
  if(row){
   row.classList.add('port',parseFloat(d.slice(1))===a.x?'left':'right')
   row.style.setProperty('--port',inks[e.kind])
  }
  const tip=tab===5?group.map(r=>r.type).join(' / '):by(a.id).name+' → '+by(b.id).name+' · '+group.map(r=>[kinds[r.kind],multiplicity(r),r.note].join(' ')).join(' / ')
  const cross=tab===3&&a.domain!==b.domain?' crossDomain':''
  return '<path class="wire'+cross+'" data-label="type-'+i+'" data-field="'+index+'" data-from="'+a.id+'" data-to="'+b.id+'" d="'+d+'" stroke="'+inks[e.kind]+'" fill="none" stroke-width="2" stroke-linejoin="round" '+([1,3].includes(e.kind)?'stroke-dasharray="7 4"':'')+' marker-end="url(#arrow'+e.kind+')"><title>'+esc(tip)+'</title></path>'
 })
 $('.wires').innerHTML='<defs>'+markers+'</defs>'+paths.join('')
 if(logical())placeTypes()
 paintFocus()
}
// 在线段上选取可读的位置，优先避开表卡、其他标签和折点。
function placeTypes(){
 const map=$('#map')
 const paths=all('#map .wire')
 if(map.querySelectorAll('.typeLabel').length!==paths.length){
  all('#map .typeLabel').forEach(el=>el.remove())
  paths.forEach((wire,i)=>{
   const label=document.createElement('span')
   label.id=wire.dataset.label
   label.className='typeLabel'
   const {from,to}=wire.dataset
   label.innerHTML=esc(links[i][0].type).replaceAll('_','_<wbr>')
   label.title=schema.tables.get(from).name+' → '+schema.tables.get(to).name+' · '+label.textContent
   map.append(label)
  })
 }
 const boxes=[...nodes.values()].map(n=>({x:n.x,y:n.y,w:n.w,h:n.h}))
 const items=paths.map(wire=>{
  const label=document.getElementById(wire.dataset.label)
  const points=wire.getAttribute('d').slice(1).split(' L').map(p=>p.split(' ').map(Number))
  return {label,points,w:label.offsetWidth,h:label.offsetHeight}
 })
 for(const {label,points,w,h} of items){
  let best=Infinity,chosen
  for(let i=1;i<points.length;i++){
   const [a,b]=points[i-1],[c,d]=points[i]
   const size=Math.abs(a-c)+Math.abs(b-d)
   if(!size)continue
   for(const t of paths.length>160?[.5]:[.5,.3,.7,.15,.85,.05,.95])for(const offset of paths.length>160?[0]:[0,-.25,.25,-.45,.45]){
    const x=a+(c-a)*t-w/2+(a===c?w*offset:0),y=b+(d-b)*t-h/2+(a===c?0:h*offset)
    const margin=size*Math.min(t,1-t)-(a===c?h:w)/2
    let cost=(a===c?20:0)+Math.abs(offset)*40+Math.abs(t-.5)*30+Math.max(0,10-margin)
    for(const box of boxes){
     const dx=Math.min(x+w,box.x+box.w)-Math.max(x,box.x)
     const dy=Math.min(y+h,box.y+box.h)-Math.max(y,box.y)
     if(dx>-5&&dy>-5)cost+=(dx+5)*(dy+5)*10
    }
    if(cost<best){best=cost;chosen={x,y,w,h}}
   }
  }
  const box=chosen||{x:points[0][0],y:points[0][1],w,h}
  label.style.left=box.x+w/2+'px'
  label.style.top=box.y+h/2+'px'
  boxes.push(box)
 }
}
function paintFocus(){
 const neighbors=new Set()
 const activeWires=new Set()
 if(tab===5&&!logical()&&highlight){
  for(const {source,target} of schema.mappings){
   if(highlight!==hub&&source.id!==highlight&&target.id!==highlight)continue
   activeWires.add(source.id+'>'+hub)
   activeWires.add(hub+'>'+target.id)
  }
 }
 for(const row of all('#map .related'))row.classList.remove('related')
 for(const wire of all('#map .wire')){
  const {from,to}=wire.dataset
  const direct=tab===5&&!logical()?activeWires.has(from+'>'+to):from===highlight||to===highlight
  wire.classList.toggle('dim',!!highlight&&!direct)
  wire.classList.toggle('lit',direct)
  if(logical()){
   const label=document.getElementById(wire.dataset.label)
   label.classList.toggle('dim',!!highlight&&!direct)
   label.classList.toggle('lit',direct)
  }
  wire.setAttribute('stroke-width',direct?3.5:2)
  if(direct){
   neighbors.add(from);neighbors.add(to)
   if(+wire.dataset.field>=0)nodes.get(from).el.querySelectorAll('.field')[+wire.dataset.field].classList.add('related')
   if(tab===5){
    const fields=nodes.get(to).el.querySelectorAll('.field')
    fields[to===hub?2:0].classList.add('related')
    if(!logical())nodes.get(hub).el.querySelectorAll('.field')[1].classList.add('related')
   }
   wire.parentNode.append(wire)
  }
 }
 for(const n of nodes.values()){
  n.el.classList.toggle('selected',n.id===highlight)
  n.el.classList.toggle('neighbor',n.id!==highlight&&neighbors.has(n.id))
  n.el.classList.toggle('dim',!!highlight&&n.id!==highlight&&!neighbors.has(n.id))
 }
}
function transform(){
 const {x,y,z}=camera
 $('#map').style.transform='translate('+x+'px,'+y+'px) scale('+z+')'
 $('#scale').textContent=Math.round(z*100)+'%'
}
function fitAll(){
 const list=domainFrames.length?domainFrames.slice():[...nodes.values()]
 if(logical())for(const label of all('#map .typeLabel')){
  list.push({x:label.offsetLeft-label.offsetWidth/2,y:label.offsetTop-label.offsetHeight/2,w:label.offsetWidth,h:label.offsetHeight})
 }
 fitBoxes(list)
 camera.fit=tab===3
}
function fitBoxes(list){
 const [left,right,vertical]=tab===3?[32,32,32]:[58,110,44]
 const x=Math.min(...list.map(n=>n.x))-left,y=Math.min(...list.map(n=>n.y))-vertical
 const w=Math.max(...list.map(n=>n.x+n.w))-x+right,h=Math.max(...list.map(n=>n.y+n.h))-y+vertical
 const z=Math.min(1,view.clientWidth/w,view.clientHeight/h)
 camera={x:(view.clientWidth-w*z)/2-x*z,y:(view.clientHeight-h*z)/2-y*z,z}
 transform()
}
function locate(id){
 const n=nodes.get(id),z=Math.min(1,view.clientWidth/(n.w+30),view.clientHeight/(n.h+30))
 camera={x:view.clientWidth/2-(n.x+n.w/2)*z,y:view.clientHeight/2-(n.y+n.h/2)*z,z}
 highlight=current=id;tree();transform();paintFocus()
 window.ModelStudioNotifySelection?.()
}
function zoomAt(factor,x=view.clientWidth/2,y=view.clientHeight/2){
 const z=Math.max(.04,Math.min(2.5,camera.z*factor))
 camera={x:x-(x-camera.x)*z/camera.z,y:y-(y-camera.y)*z/camera.z,z}
 transform()
}
view.addEventListener('dblclick',e=>{
 if(canvasView()&&e.target.closest('article')&&!e.target.closest('button'))locate(current)
})
view.addEventListener('wheel',e=>{
 if(!canvasView()||!nodes)return
 e.preventDefault()
 const rect=view.getBoundingClientRect()
 zoomAt(Math.exp(-Math.sign(e.deltaY)*.16),e.clientX-rect.left,e.clientY-rect.top)
},{passive:false})
function beginMap(e){
 const title=e.target.closest('.domainTitle')
 if(!nodes||e.button!==0||(!title&&e.target.closest('button'))||gesture)return
 const node=nodes.get(e.target.closest('article')?.dataset.id)
 const group=domainFrames.find(f=>title?f.el===title.parentElement:node&&f.items.includes(node))
 const items=title?group.items:node?[node]:[]
 gesture={node,title,group,x:e.clientX,y:e.clientY,left:camera.x,top:camera.y,id:e.pointerId,
  origins:items.map(n=>({n,x:n.x,y:n.y}))}
 view.setPointerCapture(e.pointerId)
 if(node){highlight=current=node.id;tree();paintFocus()}
}
// 拖动时仅预览相邻连线，松开后再进行避障布线。
let frame,lastMove
function moveMap(e){
 if(!gesture||gesture.id!==e.pointerId)return
 lastMove=e
 if(!frame)frame=requestAnimationFrame(()=>{frame=null;applyMove(lastMove)})
}
function applyMove(e){
 if(!gesture||gesture.id!==e.pointerId)return
 const g=gesture,dx=e.clientX-g.x,dy=e.clientY-g.y
 if(!g.moved&&Math.hypot(dx,dy)<3)return
 g.moved=true
 if(g.origins.length){
  for(const {n,x,y} of g.origins)placeCard(n,x+dx/camera.z,y+dy/camera.z)
  if(g.group){
   updateDomainFrame(g.group)
   g.blocked=(g.node&&g.group.items.some(other=>other!==g.node&&intersectsBox(g.node,other,8)))||
    domainFrames.some(other=>other!==g.group&&intersectsBox(g.group,other,8))
   g.group.el.classList.toggle('blocked',g.blocked)
  }
  if(!g.wires){
   const ids=new Set(g.origins.map(({n})=>n.id))
   g.wires=all('#map .wire').filter(w=>ids.has(w.dataset.from)||ids.has(w.dataset.to))
   $('#map').classList.add('moving')
  }
  for(const wire of g.wires){
   const a=nodes.get(wire.dataset.from),b=nodes.get(wire.dataset.to)
   const x=a.x+a.w/2,y=a.y+a.h/2,u=b.x+b.w/2,v=b.y+b.h/2
   wire.setAttribute('d','M'+x+' '+y+' C'+(x+u)/2+' '+y+' '+(x+u)/2+' '+v+' '+u+' '+v)
  }
 }else{camera.fit=false;camera.x=g.left+dx;camera.y=g.top+dy;transform()}
}
function finishMap(e){
 if(!gesture||gesture.id!==e.pointerId)return
 if(frame){cancelAnimationFrame(frame);frame=null;applyMove(lastMove)}
 if(!gesture.node&&!gesture.moved){
  // 指针由画布捕获，未拖动时还原标题按钮的点击行为。
  if(gesture.title)gesture.title.click()
  else{highlight=null;tree();paintFocus()}
 }
 if(gesture.origins.length&&gesture.moved){
  $('#map').classList.remove('moving')
  if(gesture.blocked){
   for(const {n,x,y} of gesture.origins)placeCard(n,x,y)
   gesture.group.el.classList.remove('blocked')
   updateDomainFrame(gesture.group)
   drawLinks();gesture=null
   toast('与其他模型或领域重叠，已恢复原位。')
   return
  }
  drawLinks()
  db[positionKey()]=Object.fromEntries([...nodes].map(([id,n])=>[id,{x:n.x,y:n.y}]))
  persist()
 }
 gesture=null
}
function toolbar(){
 foot.innerHTML=kinds.map((k,i)=>'<span class="legend"><i style="border-color:'+inks[i]+(i===1||i===3?';border-top-style:dashed':'')+'"></i>'+k+'</span>').join('')+'<span class="push"></span><button id="minus" aria-label="缩小">−</button><span id="scale"></span><button id="more" aria-label="放大">＋</button><button id="fit">适应画布</button>'
}
let aiObservedWidth=0,aiObservedHeight=0
new ResizeObserver(()=>{
 const w=view.clientWidth,h=view.clientHeight
 if(!db||!db.models.length){aiObservedWidth=w;aiObservedHeight=h;return}
 if(tab===0){graph();aiObservedWidth=w;aiObservedHeight=h;return}
 if(canvasView()&&nodes?.size){
  if(camera&&aiObservedWidth>0&&aiObservedHeight>0&&(w!==aiObservedWidth||h!==aiObservedHeight)){
   // 全图模式下保持所有领域可见，手动缩放或定位后保留中心和比例。
   if(camera.fit)fitAll()
   else{
    const cx=(aiObservedWidth/2-camera.x)/camera.z,cy=(aiObservedHeight/2-camera.y)/camera.z
    camera={x:w/2-cx*camera.z,y:h/2-cy*camera.z,z:camera.z}
    transform()
   }
  }else if(!camera)fitAll()
 }
 aiObservedWidth=w;aiObservedHeight=h
}).observe(view)
function compactGraph(left,right){
 foot.style.display='none'
 const group=(edges,outgoing)=>{
  if(!edges.length)return ''
  const rows=edges.map(e=>{
   const m=by(outgoing?e.to:e.from)
   return '<button data-go="'+m.id+'">'+badge(m)+'<strong class="clip">'+esc(m.name)+'</strong>'+
    '<small class="push" style="color:'+inks[e.kind]+'">'+kinds[e.kind]+' '+esc(multiplicity(e))+'</small> ›</button>'
  }).join('')
  return '<div class="branch"><small>'+(outgoing?'指向的模型':'指向当前模型')+' · '+edges.length+'</small>'+rows+'</div>'
 }
 view.innerHTML='<div class="compact">'+group(left,false)+card(by(current))+group(right,true)+'</div>'
 view.scrollTop=Math.max(0,view.querySelector('article').offsetTop-120)
}
function graph(){
 // 同向且同目标的字段引用收在显式连线提示中，清单保留每条记录。
 const relevant=relations(db).filter(e=>e.from===current||e.to===current)
 const edges=relevant.filter((e,i)=>e.kind!==3||!relevant.slice(0,i).some(t=>t.from===e.from&&t.to===e.to))
 const left=edges.filter(e=>e.from!==current),right=edges.filter(e=>e.from===current)
 if(view.clientWidth<700)return compactGraph(left,right)
 foot.style.display='flex'
 const x=left.length?416:36,w=364
 width=x+w+(right.length?416:36)
 toolbar()
 view.innerHTML='<div id="stage"><div id="world"><svg id="lines"></svg>'+card(by(current))+'</div></div>'
 const world=$('#world'), root=$('#world article')
 root.style.cssText='width:'+w+'px;left:'+x+'px'
 const h=root.offsetHeight
 height=Math.max(h+64,Math.max(left.length,right.length)*86+44)
 world.style.cssText='width:'+width+'px;height:'+height+'px'
 root.style.top=(height-h)/2+'px'
 let lines=''
 function side(group,dir){
  group.forEach((e,i)=>{
   const m=by(dir===1?e.to:e.from),delta=i-(group.length-1)/2
   const a=x+(dir===1?w:0),b=a+dir*150,y=height/2+delta*86
   const start=height/2+delta*Math.min(46,(h-22)/group.length)
   const color=inks[e.kind], tip=relevant.filter(t=>t.from===e.from&&t.to===e.to).map(t=>[kinds[t.kind],multiplicity(t),t.note].join(' ')).join(' / ')
   const sourceX=dir===1?a:b,sourceY=dir===1?start:y,endX=dir===1?b:a,endY=dir===1?y:start
   lines+='<path fill="none" stroke="'+color+'" stroke-width="1.6" '+([1,3].includes(e.kind)?'stroke-dasharray="5 4"':'')+' d="M'+a+' '+start+' C'+(a+dir*65)+' '+start+' '+(a+dir*50)+' '+y+' '+b+' '+y+'"/>'
   if(e.kind===0) lines+='<path fill="'+color+'" d="M'+sourceX+' '+sourceY+'l7 -4 7 4 -7 4z"/>'
   lines+='<path stroke="'+color+'" fill="'+(e.kind===2?'white':color)+'" d="M'+endX+' '+endY+'l-9 -4v8z"/>'
   world.insertAdjacentHTML('beforeend','<span class="edge" title="'+esc(tip)+'" style="top:'+y+'px;left:'+(b-dir*64)+'px;color:'+color+'">'+(e.from===e.to?'自组合'===e.note?e.note:'自身 · '+kinds[e.kind]:kinds[e.kind])+' '+multiplicity(e)+'</span><button class="node" title="'+esc(m.name+' · '+tip)+'" data-go="'+m.id+'" style="left:'+(dir===1?b:b-230)+'px;top:'+(y-32)+'px;width:230px">'+badge(m)+'<span class="clip"><strong class="clip">'+esc(m.name)+'</strong><small>'+esc(domains[m.domain])+' · '+m.fields.length+' 个字段</small></span></button>')
  })
 }
 side(left,-1);side(right,1)
 $('#lines').innerHTML=lines
 $('#minus').onclick=()=>scale(zoom-.1)
 $('#more').onclick=()=>scale(zoom+.1)
 $('#fit').onclick=()=>scale(Math.min(1,view.clientWidth/width,view.clientHeight/height))
 scale(Math.min(1,Math.max(.72,(view.clientWidth-24)/width),Math.max(.8,(view.clientHeight-24)/height)))
 if(view.clientWidth<width*zoom) view.scrollLeft=Math.max(0,(x+w/2)*zoom-view.clientWidth/2)
 view.scrollTop=Math.max(0,Math.min((height*zoom-view.clientHeight)/2,((height-h)/2-16)*zoom))
}
function scale(z){
 zoom=Math.max(.2,Math.min(2,z))
 $('#world').style.transform='scale('+zoom+')'
 $('#stage').style.cssText='width:'+width*zoom+'px;height:'+height*zoom+'px;margin-top:'+Math.max(0,(view.clientHeight-height*zoom)/2)+'px;overflow:hidden'
 $('#scale').textContent=Math.round(zoom*100)+'%'
}
let drag
view.onpointerdown=e=>{
 if(canvasView())return beginMap(e)
 if(tab||e.button!==0||e.target.closest('button,article')||e.pointerType!=='mouse')return
 drag=[view.scrollLeft+e.clientX,view.scrollTop+e.clientY];view.setPointerCapture(e.pointerId);view.classList.add('drag')
}
view.onpointermove=e=>{if(canvasView())return moveMap(e);if(drag)view.scrollTo(drag[0]-e.clientX,drag[1]-e.clientY)}
view.onlostpointercapture=e=>{finishMap(e);drag=null;view.classList.remove('drag')}
let searchFrame
$('#query').oninput=()=>{cancelAnimationFrame(searchFrame);searchFrame=requestAnimationFrame(tree)}
$('#menu').onclick=()=>$('aside').classList.toggle('open')
document.onclick=e=>{
 if(e.target.closest('[data-new]'))return edit()
 if(!e.target.closest('aside,#menu'))$('aside').classList.remove('open')
 const b=e.target.closest('[data-tab],[data-go],[data-edit],[data-table],[data-detail],[data-diagram],[data-map],[data-keys]')
 if(!b)return
 $('aside').classList.remove('open')
 if(b.dataset.keys)return editKeys(schema.tables.get(b.dataset.keys))
 if(b.dataset.edit)return edit(by(b.dataset.edit))
 if(b.dataset.map){
  current=b.dataset.map;tab=3;camera=null;render();locate(current);return
 }
 if(b.dataset.table||b.dataset.detail||b.dataset.diagram){
  current=b.dataset.table||b.dataset.detail||b.dataset.diagram
  if(tab===5&&b.dataset.table)return locate(current)
  tab=b.dataset.diagram?5:4
  if(tab===5&&current===hub)relationMode='physical'
  highlight=null;camera=null;render()
  if(tab===5)locate(current)
  return
 }
 if(b.dataset.go){
  current=b.dataset.go
  if(tab===3){locate(current);return}
 }
 camera=null;highlight=null;tab=Number(b.dataset.tab||0);render()
}
const contextMenu=$('#contextMenu')
let contextOrigin
function openModelView(id,nextTab){
 current=id;tab=nextTab;camera=null;highlight=null
 render()
 if(tab===3)locate(id)
}
function showContext(e){
 if(!db)return
 const target=e.target
 const tableId=target.closest('[data-table],[data-keys]')?.dataset
 const card=target.closest('article,[data-model]')
 const modelLink=target.closest('.node[data-go],.branch [data-go],#tree [data-go],tr [data-go]')
 const id=modelLink?.dataset.go||card?.dataset.model
 const table=databaseView()?schema.tables.get(
  tableId?.table||tableId?.keys||card?.dataset.id||(tab===4&&card&&!card.classList.contains('mapping')?current:undefined)
 ):undefined
 const model=by(id)||table?.model
 const domain=target.closest('[data-domain]')?.dataset.domain
 const point=tab===3&&camera&&nodes&&!card&&view.contains(target)&&e.button===2?{
  x:(e.clientX-view.getBoundingClientRect().left-camera.x)/camera.z,
  y:(e.clientY-view.getBoundingClientRect().top-camera.y)/camera.z
 }:undefined
 const create=['新建模型','plus',()=>edit(undefined,{domain:domain===undefined?undefined:+domain,point})]
 const groups=[]
 if(model){
 groups.push([
   ['编辑模型','edit',()=>edit(model)],
   ['复制模型','copy',()=>edit(model,{copy:true})],
   ['复制模型名称','copy',async()=>{
    try{await navigator.clipboard.writeText(model.name);toast('已复制模型名称')}
    catch{toast('无法访问剪贴板')}
   }]
  ])
  groups.push([
   ...(tab===0?[]:[['查看模型关系','graph',()=>openModelView(model.id,0)]]),
   ...(tab===3?[]:[['定位到全局画布','grid',()=>openModelView(model.id,3)]])
  ])
  if(window.ModelStudioBridge){
   groups.push([
    ['添加到上下文','plus',()=>window.ModelStudioBridge.addContextModel(model.id)],
    ['AI 解释','search',()=>window.ModelStudioBridge.prefillAI('explain',model.id)],
    ['AI 修改','edit',()=>window.ModelStudioBridge.prefillAI('modify',model.id)],
    ['AI 分析影响','graph',()=>window.ModelStudioBridge.prefillAI('impact',model.id)]
   ])
  }
 }
 if(table)groups.push([
  ['主键与索引','edit',()=>editKeys(table)],
  ...(tab===5?[['查看表详情','grid',()=>openModelView(table.id,4)]]:[])
 ])
 if(!model&&!table){
  groups.push([create,['新建领域','plus',newDomain]])
  if(view.contains(target)&&canvasView()&&nodes)groups.push([
   ['适应画布','grid',fitAll],
   ['自动布局','graph',()=>$('#arrange').click()],
   ...(highlight?[['清除聚焦','list',()=>{highlight=null;tree();paintFocus()}]]:[])
  ])
 }else if(model){
  groups.push([create])
  groups.push([['删除模型','trash',()=>confirmDelete(model)]])
 }
 e.preventDefault()
 contextOrigin=target.closest('button,summary')||view
 contextMenu.replaceChildren()
 for(const group of groups.filter(items=>items.length)){
  const section=document.createElement('div')
  section.setAttribute('role','group')
  contextMenu.append(section)
  for(const [label,glyph,action] of group){
   const button=document.createElement('button')
   button.type='button';button.setAttribute('role','menuitem')
   button.classList.toggle('dangerItem',glyph==='trash')
   button.innerHTML=icon(glyph)+label
   button.onclick=()=>{
    contextMenu.hidePopover()
    action()
   }
   section.append(button)
  }
 }
 if(!contextMenu.matches(':popover-open'))contextMenu.showPopover()
 const rect=target.getBoundingClientRect()
 const x=e.clientX||Math.min(rect.left+12,innerWidth-12)
 const y=e.clientY||Math.min(rect.bottom,innerHeight-12)
 positionMenu(contextMenu,x,y,y)
 contextMenu.querySelector('button').focus({preventScroll:true})
}
view.tabIndex=0
view.setAttribute('aria-label','当前视图')
view.addEventListener('contextmenu',showContext)
$('#tree').addEventListener('contextmenu',showContext)
contextMenu.onkeydown=e=>{
 const buttons=[...contextMenu.querySelectorAll('button')], index=buttons.indexOf(document.activeElement)
 if(e.key==='Escape'||e.key==='Tab'){
  contextMenu.hidePopover()
  contextOrigin.focus({preventScroll:true})
  if(e.key==='Escape'){e.preventDefault();e.stopPropagation()}
 }
 if(['Home','End','ArrowDown','ArrowUp'].includes(e.key)){
  e.preventDefault()
  const next=e.key==='Home'?0:e.key==='End'?buttons.length-1:(index+buttons.length+(e.key==='ArrowDown'?1:-1))%buttons.length
  buttons[next].focus()
 }
}
window.addEventListener('resize',()=>{if(contextMenu.matches(':popover-open'))contextMenu.hidePopover()})
let editing
const opt=(v,label,selected)=>'<option value="'+esc(v)+'"'+(selected?' selected':'')+'>'+esc(label)+'</option>'
function targets(value,prefix=''){
 const options=by(editing)?db.models:[...db.models,{id:editing,name:'当前新模型'}]
 return options.map(m=>opt(prefix+m.id,m.name,value===prefix+m.id)).join('')
}
function editKeys(t){
 const dialog=$('#keyDialog'),list=$('#indexList'),pk=$('#keyField'),name=$('#keyName')
 const config=keyConfig(t,db)
 const columns=t.columns.filter(c=>columnRef(c)!=='')
 $('#keyTable').textContent=t.name
 $('#keyError').textContent=''
 $('#fixedIndexes').textContent=t.id===hub?builtinIndexes.map(indexLabel).join(' · '):''
 pk.innerHTML=opt('','独立主键列',!config.pk)+columns.filter(c=>c.field&&eligible(c.field)).map(c=>opt(columnRef(c),c.name,config.pk===columnRef(c))).join('')
 name.value=config.name||'id'
 list.replaceChildren()
 const refs=row=>[...row.querySelectorAll('select')].map(s=>s.value)
 function refresh(){
  name.hidden=!!pk.value
  name.disabled=!!pk.value
  for(const s of list.querySelectorAll('select')){
   const value=s.value
   s.innerHTML=opt('',pk.value?'独立主键已移除':name.value,!value)+columns.map(c=>opt(columnRef(c),c.name,value===columnRef(c))).join('')
   s.options[0].disabled=!!pk.value
   s.value=value
  }
 }
 function addColumn(row,ref){
  const cell=document.createElement('span')
  cell.className='indexCol'
  cell.innerHTML='<select aria-label="索引字段">'+opt(ref,ref,true)+'</select><button type="button" aria-label="移除索引字段">×</button>'
  cell.lastChild.onclick=()=>cell.remove()
  row.querySelector('.addCol').before(cell)
  refresh()
 }
 function indexRow(values){
  const row=document.createElement('div')
  row.className='row indexRow'
  row.innerHTML='<button type="button" class="addCol">＋ 字段</button><button type="button" class="push">删除索引</button>'
  list.append(row)
  row.lastChild.onclick=()=>row.remove()
  row.firstChild.onclick=()=>{
   const available=columns.map(columnRef).concat(pk.value?[]:['']).find(v=>!refs(row).includes(v))
   if(available===undefined){$('#keyError').textContent='已选中所有可用列。';return}
   addColumn(row,available)
  }
  for(const v of values)addColumn(row,v)
 }
 pk.onchange=name.oninput=refresh
 refresh()
 for(const values of config.indexes||[])indexRow(values)
 $('#newIndex').onclick=()=>{
  const first=columns.find(c=>columnRef(c)!==pk.value&&c.type!=='JSONB')||columns[0]
  indexRow([first?columnRef(first):''])
 }
 $('#keyCancel').onclick=()=>dialog.close()
 $('#keyForm').onsubmit=e=>{
  e.preventDefault()
  const fail=msg=>$('#keyError').textContent=msg
  const keyName=name.value.trim()
  if(!pk.value&&!validKeyName(keyName))return fail('请输入有效列名，最长 63 字节。')
  if(!pk.value&&columns.some(c=>c.name===keyName))return fail('主键列名重复，请选择已有字段或更改列名。')
  const indexes=[...list.children].map(refs)
  const error=indexError(indexes,pk.value,t.id===hub)
  if(error)return fail(error)
  const keys={pk:pk.value,name:pk.value?'id':keyName,indexes}
  if(t.id===hub)db={...db,relationKeys:keys}
  else db={...db,models:db.models.map(m=>m.id===t.id?{...m,keys}:m)}
  active().data=db
  dialog.close();render();persist()
 }
 dialog.showModal()
}
function entry(container,html){
 const row=document.createElement('div')
 row.className='entry'
 row.innerHTML=html+'<button type="button" aria-label="移除">×</button>'
 row.lastChild.onclick=()=>row.remove()
 $(container).append(row)
 return row
}
function fieldRow(f={type:'string',name:''}){
 const row=entry('#rows','<input class="fieldName" required maxlength="80" aria-label="字段名" placeholder="字段名" value="'+esc(f.name)+'"><select class="fieldType" aria-label="字段类型"><optgroup label="基础类型">'+primitives.map(t=>opt(t,t,t===f.type)).join('')+'</optgroup><optgroup label="模型">'+targets(f.type,'@')+'</optgroup></select><label class="collection"><input type="checkbox" aria-label="集合" '+(f.many?'checked':'')+'><span>集合</span></label>')
 row.originalName=f.name
 const picker=document.createElement('select')
 picker.className='fieldMark'
 picker.setAttribute('aria-label','标记颜色')
 picker.innerHTML=marks.map((name,i)=>opt(i,name,i===(f.mark||0))).join('')
 picker.onchange=()=>picker.style.backgroundColor='#'+fills[picker.value]
 picker.onchange()
 row.insertBefore(picker,row.lastChild)
 row.lastChild.className='removeField'
 const options=document.createElement('div')
 options.className='constraints'
 options.innerHTML='<span></span><label>长度（字符）<input type="number" aria-label="VARCHAR 长度" min="1" max="10485760" step="1"></label><label><input type="checkbox" aria-label="非空">非空</label>'
 const [name,type,collection]=row.children
 const many=collection.firstElementChild
 const [length,required]=options.querySelectorAll('input')
 length.value=f.length||''
 required.checked=!!f.required
 function update(){
  const field={type:type.value,name:name.value,many:many.checked}
  options.hidden=type.value.startsWith('@')
  length.disabled=!isString(field)
  const primaryField=f.name&&editingKeys?.pk===f.name
  length.parentElement.hidden=length.disabled||primaryField
  required.parentElement.hidden=!!primaryField
  length.placeholder=defaultLength(field)
  required.disabled=options.hidden
  options.firstElementChild.textContent=primaryField?'主键 · VARCHAR(36) · 非空':field.many?'JSONB':sqlTypes.get(type.value)||'VARCHAR'
 }
 name.oninput=type.onchange=many.onchange=update
 const grip=document.createElement('button')
 grip.type='button'
 grip.className='fieldGrip'
 grip.title='拖动调整顺序，也可用 ↑ / ↓ 键'
 grip.setAttribute('aria-keyshortcuts','ArrowUp ArrowDown')
 grip.innerHTML=icon('grip')
 grip.onpointerdown=e=>startFieldDrag(e,row,grip)
 grip.onkeydown=e=>{
  const sibling=e.key==='ArrowUp'?row.previousElementSibling:e.key==='ArrowDown'?row.nextElementSibling:null
  if(e.key!=='ArrowUp'&&e.key!=='ArrowDown')return
  e.preventDefault()
  if(!sibling)return
  if(e.key==='ArrowUp')sibling.before(row)
  else sibling.after(row)
  grip.focus()
  announceFieldMove(row)
 }
 row.prepend(grip)
 row.append(options)
 function labelGrip(){
  grip.setAttribute('aria-label','调整字段顺序'+(name.value?' · '+name.value:''))
 }
 name.addEventListener('input',labelGrip)
 labelGrip()
 update()
 return row
}
const fieldRows=$('#rows'), modelBody=$('#body')
function announceFieldMove(row){
 const position=[...fieldRows.children].indexOf(row)+1
 $('#fieldOrderStatus').textContent=(row.querySelector('.fieldName').value||'字段')+'已移到第 '+position+' 位'
 row.scrollIntoView({block:'nearest'})
}
function startFieldDrag(event,row,grip){
 if(event.button!==0||!event.isPrimary||fieldRows.children.length<2)return
 const others=[...fieldRows.children].filter(item=>item!==row)
 const ghost=document.createElement('div'), line=document.createElement('div')
 ghost.className='fieldGhost';line.className='fieldDropLine'
 ghost.textContent=row.querySelector('.fieldName').value||'未命名字段'
 let {clientX:x,clientY:y}=event
 const startY=y
 let frame,dragging=false
 const insertBefore=y=>others.find(item=>{
  const bounds=item.getBoundingClientRect()
  return y<bounds.top+bounds.height/2
 })
 function update(){
  const rect=modelBody.getBoundingClientRect()
  if(y<rect.top+38)modelBody.scrollTop-=Math.min(18,(rect.top+38-y)/3)
  else if(y>rect.bottom-38)modelBody.scrollTop+=Math.min(18,(y-rect.bottom+38)/3)
  const before=insertBefore(y)
  const rowsRect=fieldRows.getBoundingClientRect()
  const top=before?before.getBoundingClientRect().top:rowsRect.bottom
  line.hidden=top<rect.top||top>rect.bottom
  line.style.cssText='left:'+rowsRect.left+'px;top:'+top+'px;width:'+rowsRect.width+'px'
  ghost.style.left=Math.min(x+12,innerWidth-ghost.offsetWidth-8)+'px'
  ghost.style.top=Math.max(8,Math.min(y+10,innerHeight-ghost.offsetHeight-8))+'px'
  frame=requestAnimationFrame(update)
 }
 function move(e){
  x=e.clientX;y=e.clientY
  if(dragging||Math.abs(y-startY)<4)return
  dragging=true
  row.classList.add('fieldDragging')
  dialog.append(ghost,line)
  update()
 }
 function finish(e){
  cancelAnimationFrame(frame)
  grip.onpointermove=grip.onpointerup=grip.onlostpointercapture=null
  if(!dragging)return
  ghost.remove();line.remove();row.classList.remove('fieldDragging')
  const rect=modelBody.getBoundingClientRect()
  if(e.type!=='pointerup'||e.clientX<rect.left||e.clientX>rect.right||e.clientY<rect.top||e.clientY>rect.bottom)return
  fieldRows.insertBefore(row,insertBefore(e.clientY)||null)
  grip.focus({preventScroll:true})
  announceFieldMove(row)
 }
 grip.setPointerCapture(event.pointerId)
 grip.onpointermove=move
 grip.onpointerup=grip.onlostpointercapture=finish
}
function edgeRow(e={kind:0,mult:''}){
 const row=entry('#links','<select aria-label="关系类型">'+kinds.slice(0,3).map((k,i)=>opt(i,k,e.kind===i)).join('')+'</select><select aria-label="目标模型">'+targets(e.to)+'</select><select aria-label="多重性">'+['','1','0..1','0..*','1..*'].map(t=>opt(t,t||'—',e.mult===t)).join('')+'</select>')
 row.originalEdge=e
 const [kind,target,mult]=row.querySelectorAll('select')
 kind.onchange=target.onchange=()=>{
  mult.disabled=kind.value==='2'
  if(mult.disabled)mult.value=e.kind===2&&e.to===target.value?e.mult:''
 }
 kind.onchange()
 return row
}
let editingKeys, canvasPoint
function edit(m,{copy=false,domain,point}={}){
 $('#deleteModel').hidden=!m||copy
 let stamp=Date.now()
 while(by('new'+stamp))stamp++
 editing=m&&!copy?m.id:'new'+stamp
 editingKeys=m?.keys
 canvasPoint=point
 $('#modelTitle').textContent=copy?'复制模型':m?'编辑模型':'新建模型'
 let name=m?.name||''
 if(copy){
  let n=0
  do{
   const suffix=' 副本'+(n?' '+n:'')
   name=m.name.slice(0,80-suffix.length).trimEnd()+suffix
   n++
  }while(db.models.some(item=>item.name===name||item.id===name))
 }
 $('#name').value=name
 $('#domain').innerHTML=domains.map((d,i)=>opt(i,d,i===(domain??(m||by(current))?.domain??0))).join('')
 $('#abs').checked=!!m?.abs
 $('#rows').replaceChildren();$('#links').replaceChildren();$('#err').textContent=''
 $('#fieldOrderStatus').textContent=''
 m?.fields.forEach(f=>fieldRow(copy&&f.type==='@'+m.id?{...f,type:'@'+editing}:f))
 if(m)db.edges.filter(e=>e.from===m.id).forEach(e=>edgeRow(copy&&e.to===m.id?{...e,to:editing}:e))
 dialog.showModal();$('#body').scrollTop=0;$('#name').focus()
 if(copy)$('#name').select()
}
const deleteDialog=$('#deleteDialog')
let deleting
function confirmDelete(model){
 deleting=model.id
 const incoming=references(db).filter(e=>e.to===deleting&&e.from!==deleting)
 const affected=incoming.map(e=>by(e.from).name+'.'+e.note)
 const count=db.edges.filter(e=>e.from===deleting||e.to===deleting).length
 $('#deleteSummary').textContent='将从「'+active().name+'」删除模型「'+model.name+'」、它的全部字段和 '+count+' 条显式关系。此操作无法撤销。'
 $('#deleteReferences').textContent=affected.length?'同时移除 '+affected.length+' 个引用字段，包括 '+affected.slice(0,4).join('、')+(affected.length>4?' 等。':'。'):''
 deleteDialog.showModal()
}
$('#deleteCancel').onclick=()=>deleteDialog.close()
$('#deleteModel').onclick=()=>confirmDelete(by(editing))
$('#deleteForm').onsubmit=e=>{
 e.preventDefault()
 const name=by(deleting).name
 const edges=db.edges.filter(e=>e.from!==deleting&&e.to!==deleting)
 const models=db.models.filter(m=>m.id!==deleting).map(m=>({...m,fields:m.fields.filter(f=>f.type!=='@'+deleting)}))
 db=preserveRelationTypes(db,{...db,models,edges})
 for(const key of ['positions','tablePositions','logicalPositions']){
  if(!db[key])continue
  db[key]={...db[key]}
  delete db[key][deleting]
 }
 active().data=db
 if(current===deleting)current=models[0]?.id
 if(highlight===deleting)highlight=null
 deleteDialog.close()
 if(dialog.open)dialog.close()
 render();persist()
 toast('已删除模型「'+name+'」')
}
$('#create').onclick=()=>edit()
$('#add').onclick=()=>fieldRow().querySelector('.fieldName').focus()
$('#link').onclick=()=>edgeRow().firstChild.focus()
$('#cancel').onclick=$('#close').onclick=()=>dialog.close()
$('#modelForm').onsubmit=ev=>{
 ev.preventDefault()
 const fail=s=>$('#err').textContent=s
 const name=$('#name').value.trim()
 if(!name||primitives.includes(name)||db.models.some(m=>m.id!==editing&&(m.name===name||m.id===name)))return fail('请输入唯一的模型名，避开基础类型和已有别名。')
 const fields=all('#rows .entry').map(row=>{
  const [,n,t,c,picker]=row.children
  const field={name:n.value.trim(),type:t.value,many:c.firstChild.checked,mark:+picker.value}
  const [length,required]=row.querySelectorAll('.constraints input')
  if(!length.disabled&&length.value)field.length=length.valueAsNumber
  if(!required.disabled&&required.checked)field.required=true
  return field
 })
 if(fields.some(f=>!f.name)||new Set(fields.map(f=>f.name)).size!==fields.length)return fail('字段名不能为空或重复。')
 const edges=all('#links .entry').map(({children:[k,t,u],originalEdge})=>({
  from:editing,to:t.value,kind:+k.value,mult:u.value,
  note:originalEdge.to===t.value&&originalEdge.kind===+k.value?originalEdge.note:t.value===editing&&k.value==='0'?'自组合':''
 }))
 if(new Set(edges.map(e=>e.kind+':'+e.to)).size!==edges.length)return fail('同一目标的关系类型重复。')
 const next=db.edges.filter(e=>e.from!==editing).concat(edges)
 const seen=new Set()
 function cycle(id){
  if(id===editing)return true
  if(seen.has(id))return false
  seen.add(id)
  return next.some(e=>e.kind===2&&e.from===id&&cycle(e.to))
 }
 if(edges.some(e=>e.kind===2&&cycle(e.to)))return fail('泛化关系不能循环继承。')
 const m={id:editing,name,domain:+$('#domain').value,abs:$('#abs').checked,fields}
 const keys=editingKeys
 if(keys){
  const replacements=new Map(all('#rows .entry').map((row,i)=>[row.originalName,fields[i]]))
  const replace=ref=>ref?replacements.get(ref)?.name:''
  const pk=replace(keys.pk)
  if(keys.pk&&(!replacements.has(keys.pk)||!eligible(replacements.get(keys.pk))))return fail('请先在数据库表中更换主键，再移除或更改主键字段类型。')
  const indexes=keys.indexes.map(index=>index.map(replace))
  if(keys.indexes.flat().some(ref=>ref&&(!replacements.has(ref)||replacements.get(ref).type.startsWith('@'))))return fail('请先在数据库表中移除该字段的索引。')
  if(!pk&&fields.some(f=>!f.type.startsWith('@')&&sqlName(f.name)===keys.name&&keys.name!=='id'))return fail('字段与独立主键列名冲突。')
  m.keys={...keys,pk,indexes}
 }
 const added=!by(editing)
 db=preserveRelationTypes(db,{...db,models:added?db.models.concat(m):db.models.map(t=>t.id===editing?m:t),edges:next})
 if(added&&canvasPoint){
  db.positions=Object.fromEntries([...nodes].map(([id,n])=>[id,{x:n.x,y:n.y}]))
  db.positions[editing]=canvasPoint
 }
 current=editing;highlight=canvasView()?editing:null;if(!canvasView()&&tab!==4)tab=0;dialog.close();$('#query').value='';render()
 if(canvasView()&&added){
  const placed=nodes.get(current)
  if(!canvasPoint||placed.x!==canvasPoint.x||placed.y!==canvasPoint.y)locate(current)
 }
 active().data=db
 persist()
}
$('[data-tab="5"]').insertAdjacentHTML('afterbegin',icon('graph'))
$('[data-tab="4"]').insertAdjacentHTML('afterbegin',icon('grid'))
$('[data-tab="3"]').insertAdjacentHTML('afterbegin',icon('graph'))
