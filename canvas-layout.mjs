// 领域边界由模型的实测尺寸和世界坐标推导，版本仍只保存各模型的 x、y。
const domainInset=38, domainHeader=96, domainGap=36, modelGap=56

export function domainBounds(items){
 const x=Math.min(...items.map(n=>n.x))-domainInset
 const y=Math.min(...items.map(n=>n.y))-domainHeader
 return {x,y,w:Math.max(...items.map(n=>n.x+n.w))+domainInset-x,
  h:Math.max(...items.map(n=>n.y+n.h))+domainInset-y}
}

export function intersectsBox(a,b,gap=0){
 return a.x<b.x+b.w+gap&&b.x<a.x+a.w+gap&&a.y<b.y+b.h+gap&&b.y<a.y+a.h+gap
}

function separated(items){
 const sorted=items.slice().sort((a,b)=>a.y-b.y)
 for(let i=0;i<sorted.length;i++){
  const a=sorted[i]
  for(let j=i+1;j<sorted.length&&sorted[j].y<a.y+a.h+8;j++){
   if(intersectsBox(a,sorted[j],8))return false
  }
 }
 return true
}

// 增量新增模型时优先填充原领域的空位。仅当原位置无法容纳时才回到全图排布。
function restoreDomains(groups,saved){
 const boxes=[],missing=[]
 for(const group of groups){
  const placed=[]
  for(const n of group.items){
   if(Object.hasOwn(saved,n.id)){
    Object.assign(n,saved[n.id])
    placed.push(n)
   }else missing.push({n,placed})
  }
  if(!separated(placed))return false
  if(placed.length)boxes.push({placed,...domainBounds(placed)})
 }
 if(!boxes.length||!separated(boxes)||missing.length>32)return false
 for(const {n,placed} of missing){
  const current=boxes.find(b=>b.placed===placed)
  const candidates=placed.flatMap(p=>[
   {x:p.x,y:p.y+p.h+modelGap},{x:p.x,y:p.y-n.h-modelGap},
   {x:p.x+p.w+2*domainInset+domainGap,y:p.y}
  ])
  if(!current)candidates.push({x:Math.max(...boxes.map(b=>b.x+b.w))+domainGap+domainInset,y:boxes[0].y+domainHeader})
  let best
  for(const pos of candidates){
   Object.assign(n,pos)
   if(placed.some(p=>intersectsBox(p,n,8)))continue
   const box=domainBounds([...placed,n])
   if(boxes.some(b=>b!==current&&intersectsBox(box,b,8)))continue
   if(!best||box.w*box.h<best.box.w*best.box.h)best={pos,box}
  }
  if(!best)return false
  Object.assign(n,best.pos)
  placed.push(n)
  if(current)Object.assign(current,best.box)
  else boxes.push({placed,...best.box})
 }
 return true
}

// 每种列数对应一种可用的领域形状。高卡优先，随后填入当前最短列。
function domainShape(items,count){
 const columns=Array.from({length:count},()=>[])
 const heights=columns.map(()=>0)
 for(const item of items){
  const i=heights.indexOf(Math.min(...heights))
  columns[i].push(item)
  heights[i]+=item.h+modelGap
 }
 return {columns,h:Math.max(...heights)-modelGap+domainHeader+domainInset}
}

// 在统一列网上尝试几种画布宽度。每放入一个领域，记录各列下一个可用的 y。
// 保留少量紧凑且相邻领域联系较多的候选，避免穷举全部矩形的排列。
function packDomains(groups,pitch,aspect){
 const area=groups.reduce((sum,g)=>sum+g.area,0)
 const ideal=Math.sqrt(area*aspect/pitch)
 const large=groups.length>16||area>80000
 const radius=large?1:2, limit=large?2:36
 let best
 for(let width=Math.max(1,Math.floor(ideal)-radius);width<=Math.ceil(ideal)+radius;width++){
  let beam=[{tops:Array(width).fill(0),boxes:[],distance:0}]
  for(const group of groups){
   const next=[]
   for(const state of beam)for(const shape of group.shapes){
    const span=shape.columns.length
    if(span>width)continue
    for(let i=0;i<=width-span;i++){
     const x=i*pitch,y=Math.max(...state.tops.slice(i,i+span))
     const tops=state.tops.slice()
     tops.fill(y+shape.h+domainGap,i,i+span)
     const box={group,shape,x,y,cx:x+span*pitch/2,cy:y+shape.h/2}
     let distance=state.distance
     for(const prev of state.boxes){
      const weight=group.weights.get(prev.group)
      if(weight)distance+=weight*(Math.abs(box.cx-prev.cx)+Math.abs(box.cy-prev.cy))
     }
     const cost=Math.max(...tops)+tops.reduce((a,b)=>a+b,0)/width+distance*.018
     next.push({tops,boxes:[...state.boxes,box],distance,cost})
    }
   }
   beam=next.sort((a,b)=>a.cost-b.cost).slice(0,limit)
  }
  for(const {tops,boxes,distance} of beam){
   const w=tops.findLastIndex(h=>h>0)+1
   const h=Math.max(...tops)
   const cost=Math.max(w*pitch/aspect,h)+.28*(w*pitch/aspect+h)+distance*.009
   if(!best||cost<best.cost)best={boxes,cost}
  }
 }
 return best.boxes
}

// 交换域内卡片，缩短实际端点间的距离。交换不允许撑破已排好的领域框。
function assignSlots({slots,shape,x,y},pitch){
 const tops=shape.columns.map(()=>y+domainHeader)
 for(const {i,item} of slots){
  item.x=x+i*pitch+domainInset
  item.y=tops[i]
  tops[i]+=item.h+modelGap
 }
 return Math.max(...tops)-modelGap+domainInset<=y+shape.h
}
function refineDomain(box,pitch){
 const {slots,group}=box
 function cost(){
  if(!assignSlots(box,pitch))return Infinity
  let total=0
  for(const [a,b] of group.edges){
   const dx=Math.abs(a.x-b.x),dy=Math.abs(a.y+a.h/2-b.y-b.h/2)
   total+=(dx+dy+Math.max(0,dx-pitch)*.8)*(a.domain===b.domain?2:1)
  }
  return total
 }
 if(slots.length>40||slots.length*group.edges.length>2400)return
 let best=cost()
 for(let pass=0;pass<3;pass++){
  let changed=false
  for(let i=1;i<slots.length;i++)for(let j=0;j<i;j++){
   const a=slots[i],b=slots[j],temp=a.item
   a.item=b.item;b.item=temp
   const score=cost()
   if(score<best){best=score;changed=true}
   else{b.item=a.item;a.item=temp}
  }
  if(!changed)break
 }
 assignSlots(box,pitch)
}

export function layoutDomains(nodes,edges,saved,aspect){
 const groups=new Map()
 for(const n of nodes.values()){
  if(!groups.has(n.domain))groups.set(n.domain,{items:[],edges:[],weights:new Map()})
  groups.get(n.domain).items.push(n)
 }
 const list=[...groups.values()]
 if(!list.length)return []
 // 完整且互不覆盖的手动布局原样恢复。旧版混排坐标只在视图中重排。
 if(saved&&restoreDomains(list,saved))return list
 for(const {from,to} of edges){
  const a=nodes.get(from),b=nodes.get(to)
  if(a===b)continue
  const ga=groups.get(a.domain),gb=groups.get(b.domain)
  ga.edges.push([a,b])
  if(ga===gb)continue
  gb.edges.push([a,b])
  ga.weights.set(gb,(ga.weights.get(gb)||0)+1)
  gb.weights.set(ga,ga.weights.get(gb))
 }
 const pitch=list[0].items[0].w+2*domainInset+domainGap
 for(const g of list){
  g.items.sort((a,b)=>b.h-a.h)
  g.area=g.items.reduce((sum,n)=>sum+n.h+modelGap,domainHeader+domainInset)
  const count=Math.min(g.items.length,Math.ceil(Math.sqrt(g.area*aspect/pitch))+2)
  g.shapes=Array.from({length:count},(_,i)=>domainShape(g.items,i+1))
 }
 list.sort((a,b)=>b.area-a.area||b.edges.length-a.edges.length)
 const boxes=packDomains(list,pitch,aspect)
 for(const box of boxes){
  box.slots=box.shape.columns.flatMap((col,i)=>col.map(item=>({i,item})))
  assignSlots(box,pitch)
 }
 for(const box of boxes)refineDomain(box,pitch)
 return list
}
