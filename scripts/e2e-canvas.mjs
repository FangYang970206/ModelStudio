import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chromium } from 'playwright'
import { studio } from '../server.mjs'

const server=studio(':memory:').listen(0,'127.0.0.1')
let browser
try{
 await once(server,'listening')
 const base='http://127.0.0.1:'+server.address().port
 const version=async()=> (await fetch(base+'/api/projects/1/versions/1')).json()
 const {domains,data}=await version()
 browser=await chromium.launch({executablePath:process.env.MODELSTUDIO_CHROMIUM||undefined})
 for(const [width,height] of [[390,844],[1366,768],[1024,768],[1500,960]]){
  const page=await browser.newPage({viewport:{width,height}})
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.goto(base)
  await page.waitForSelector('.domainTitle')
  const geometry=()=>page.evaluate(()=>{
   const rect=el=>el.getBoundingClientRect()
   const frames=[...document.querySelectorAll('#map .domainFrame')]
   const cards=[...document.querySelectorAll('#map article')]
   const contains=(a,b)=>a.left<=b.left&&a.top<=b.top&&a.right>=b.right&&a.bottom>=b.bottom
   const overlaps=(a,b)=>a.left<b.right&&b.left<a.right&&a.top<b.bottom&&b.top<a.bottom
   const view=rect(document.querySelector('#view'))
   const obstacles=[...cards,...document.querySelectorAll('.domainTitle')].map(el=>({box:rect(el),id:el.dataset.id||el.innerText}))
   const hits=[]
   for(const wire of document.querySelectorAll('.wire')){
    const points=wire.getAttribute('d').slice(1).split(' L').map(p=>{
     const [x,y]=p.split(' ').map(Number)
     return new DOMPoint(x,y).matrixTransform(wire.getScreenCTM())
    })
    for(let i=1;i<points.length;i++){
     const a=points[i-1],b=points[i]
     for(const {box,id} of obstacles){
      if(Math.min(a.x,b.x)<box.right-1&&Math.max(a.x,b.x)>box.left+1&&
         Math.min(a.y,b.y)<box.bottom-1&&Math.max(a.y,b.y)>box.top+1)hits.push([wire.dataset.from,wire.dataset.to,id])
     }
    }
   }
   return {
    clipped:frames.filter(f=>!contains(view,rect(f))).length,
    overlaps:frames.filter(f=>frames.some(g=>g!==f&&overlaps(rect(f),rect(g)))).length,
    groups:frames.map(f=>({domain:+f.dataset.domain,name:f.querySelector('strong').innerText,
     ids:cards.filter(c=>contains(rect(f),rect(c))).map(c=>c.dataset.id)})),hits
   }
  })
  const result=await geometry()
  assert.deepEqual(result.hits,[],width+'px 的连线穿过了卡片或领域标题')
  assert.equal(result.clipped,0)
  assert.equal(result.overlaps,0)
  assert.equal(result.groups.length,domains.length)
  for(const {domain,name,ids} of result.groups){
   assert.equal(name,domains[domain])
   assert.deepEqual(ids,data.models.filter(m=>m.domain===domain).map(m=>m.id))
  }
  assert.equal(await page.locator('.wire').count(),45)
  const scale=async()=>parseInt(await page.locator('#scale').innerText())
  const initial=await scale()
  await page.click('.domainFrame[data-domain="1"] button')
  assert.ok(await scale()>initial)
  await page.click('#fit')
  assert.equal(await scale(),initial)
  if(width===1500){
   const positions=()=>page.locator('#map article').evaluateAll(cards=>Object.fromEntries(cards.map(c=>[
    c.dataset.id,{x:parseFloat(c.style.left),y:parseFloat(c.style.top)}
   ])))
   const start=await positions()
   const drag=async(selector,dx,dy)=>{
    const box=await page.locator(selector).boundingBox()
    const x=box.x+box.width/2,y=box.y+box.height/2
    await page.mouse.move(x,y)
    await page.mouse.down()
    await page.mouse.move(x+dx,y+dy,{steps:5})
    await page.mouse.up()
   }
   // 向下移动整个约束域，另一次拖动与相邻领域相撞，恢复到上次保存的位置。
   const title='.domainFrame[data-domain="1"] button'
   await drag(title,0,20)
   const moved=await positions()
   for(const m of data.models){
    if(m.domain===1)assert.ok(moved[m.id].y>start[m.id].y+30)
    else assert.deepEqual(moved[m.id],start[m.id])
   }
   assert.equal(await scale(),initial)
   await drag(title,0,-140)
   assert.deepEqual(await positions(),moved)
   await drag('[data-model="Constraint"] .head',0,10)
   const final=await positions()
   assert.ok(final.Constraint.y>moved.Constraint.y)
   assert.ok(await page.locator('.wire.crossDomain.lit').count()>0)
   await page.click('#status')
   await page.waitForFunction(()=>document.querySelector('#status').textContent==='已保存')
   const saved=await version()
   for(const [id,p] of Object.entries(saved.data.positions)){
    assert.ok(Math.abs(final[id].y-p.y)<.01)
   }
   await page.reload()
   await page.waitForSelector('.domainFrame')
   assert.deepEqual(await positions(),final)
   for(const mode of ['logical','physical']){
    await page.click('[data-tab="5"]')
    await page.click('[data-mode="'+mode+'"]')
    assert.equal(await page.locator('.domainFrame').count(),0)
    assert.ok(await page.locator('#map article').count()>=data.models.length)
   }
   await page.click('[data-tab="3"]')
   assert.deepEqual(await positions(),final)
   await page.click('#arrange')
   assert.deepEqual(await positions(),start)
   await page.click('#status')
   await page.waitForFunction(()=>document.querySelector('#status').textContent==='已保存')
   assert.equal((await version()).data.positions,undefined)
  }
  console.log(width+'px 领域边界、连线路径与缩放通过')
  assert.deepEqual(errors,[])
  await page.close()
 }
}finally{
 await browser?.close()
 server.close()
}
