import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { studio } from '../server.mjs'
import { createSQL, packageFormat, projectTables, tableSnapshot } from '../model.mjs'

const data={
 models:[
  {id:'Order',name:'订单',domain:0,abs:false,fields:[
   {name:'code',type:'string',many:false,length:36},
   {name:'tags',type:'string',many:true,required:true,mark:2},
   {name:'products',type:'@Product',many:true},
   {name:'primaryProduct',type:'@Product',many:false}
  ],keys:{pk:'code',name:'id',indexes:[['code','tags']]}},
  {id:'Product',name:'商品[*]',domain:0,abs:true,fields:[]}
 ],
 edges:[{from:'Order',to:'Product',kind:0,mult:'1..*',note:' 说明 _X0041_ / _x0041_x0042_ / _x0043\r\n第二行 '},
  {from:'Order',to:'Product',kind:2,mult:'1',note:'父类'}],
 positions:{Order:{x:-12.5,y:0}},
 logicalPositions:{},
 tablePositions:{'@relation':{x:0,y:12}},
 relationKeys:{pk:'',name:'id',indexes:[['type','target_id']]}
}
const canonical=JSON.parse(JSON.stringify({name:'集合',format:packageFormat,domains:['业务','空领域'],data,database:tableSnapshot(data)}))
const input=structuredClone(canonical)
Object.assign(input.data.models[0].fields[1],{type:'string[*]',many:false})
Object.assign(input.data.models[0].fields[2],{type:'@Product[]',many:true})

const server=studio(':memory:').listen(0,'127.0.0.1')
let browser
try{
 await once(server,'listening')
 const base='http://127.0.0.1:'+server.address().port
 browser=await chromium.launch({executablePath:process.env.MODELSTUDIO_CHROMIUM||undefined})
 const page=await browser.newPage({viewport:{width:390,height:844}})
 await page.goto(base)
 const api=async path=>{
  const response=await fetch(base+'/api/projects/1/versions'+path)
  assert.equal(response.status,200)
  return response.json()
 }
 async function upload(selector,name,buffer,target=page){
  await target.click('#importMenu')
  const [chooser]=await Promise.all([target.waitForEvent('filechooser'),target.click(selector)])
  await chooser.setFiles({name,mimeType:'application/octet-stream',buffer})
 }
 async function download(selector,target=page){
  await target.click('#exportMenu')
  const [file]=await Promise.all([target.waitForEvent('download'),target.click(selector)])
  return readFile(await file.path())
 }
 async function verifyImport(name,expected){
  await page.waitForFunction(value=>document.querySelector('#versions').selectedOptions[0]?.text===value,name)
  const {id}=(await api('')).find(version=>version.name===name)
  const saved=await api('/'+id)
  assert.deepEqual({domains:saved.domains,data:saved.data},{domains:expected.domains,data:expected.data},name)
  const exported=JSON.parse(await download('#exportJson'))
  assert.deepEqual(exported,{...expected,name})
 }

 await upload('#importJson','collections.json',Buffer.from(JSON.stringify(input)))
 await verifyImport('集合',canonical)
 await upload('#importJson','canonical.json',await download('#exportJson'))
 await verifyImport('集合 (2)',canonical)
 await upload('#importMermaid','diagram.mmd',await download('#exportMermaid'))
 await verifyImport('集合 (2) (2)',canonical)
 await upload('#importExcel','export.xlsx',await download('#export'))
 await verifyImport('集合 (2) (2) (2)',canonical)
 assert.equal((await download('#exportSQL')).toString(),createSQL(projectTables(data)))

 const exported=unzipSync(await download('#export'))
 const sheet='xl/worksheets/models.xml'
 const withSummaryFormula=strFromU8(exported[sheet]).replace(/<c r="A4"[^>]*>.*?<\/c>/s,'<c r="A4"><f>1+1</f><v>2</v></c>')
 assert.ok(withSummaryFormula.indexOf('<f>1+1</f>')<withSummaryFormula.indexOf('ModelStudio 模型导入数据'))
 assert.match(withSummaryFormula,/<c r="A4"><f>1\+1/)
 let editedRows=0
 exported[sheet]=strToU8(withSummaryFormula.replace(/<row\b[^>]*>.*?<\/row>/gs,row=>{
  if(!row.includes('>Order</t>')||!row.includes('>tags</t>'))return row
  editedRows++
  return row.replace('>string</t>','>string[*]</t>').replace('>是</t>','>否</t>')
 }))
 assert.equal(editedRows,1)
 await upload('#importExcel','edited.xlsx',Buffer.from(zipSync(exported,{level:6})))
 await verifyImport('集合 (2) (2) (2) (2)',canonical)

 const versionCount=(await api('')).length
 const invalid=structuredClone(input)
 invalid.database.tables[0].columns.find(column=>column.field==='tags').type='VARCHAR(255)'
 await upload('#importJson','stale.json',Buffer.from(JSON.stringify(invalid)))
 await page.waitForSelector('#importErrorDialog[open]')
 assert.match(await page.locator('#importError').textContent(),/database\.tables\[0\]\.columns\[1\]\.type.*JSONB/s)
 assert.equal((await api('')).length,versionCount)
 await page.keyboard.press('Escape')

 const formulaAtField=strFromU8(exported[sheet]).replace(/<c r="(C[0-9]+)"[^>]*><is><t[^>]*>string\[\*\]<\/t><\/is><\/c>/,
  '<c r="$1"><f>1+2</f><v>3</v></c>')
 assert.match(formulaAtField,/<f>1\+2<\/f>/)
 await upload('#importExcel','formula.xlsx',Buffer.from(zipSync({...exported,[sheet]:strToU8(formulaAtField)})))
 await page.waitForSelector('#importErrorDialog[open]')
 assert.match(await page.locator('#importError').textContent(),/Excel 第 .+ 行 · C\d+.*=1\+2/s)
 assert.equal((await api('')).length,versionCount)
 await page.keyboard.press('Escape')
 exported[sheet]=strToU8(strFromU8(exported[sheet]).replace('>string[*]</t>','>Unknown[*]</t>'))
 await upload('#importExcel','unknown.xlsx',Buffer.from(zipSync(exported,{level:6})))
 await page.waitForSelector('#importErrorDialog[open]')
 assert.match(await page.locator('#importError').textContent(),/Excel 第 .+ 行（字段）.*字段类型.*Unknown\[\*\]/s)
 assert.equal((await api('')).length,versionCount)
 await page.keyboard.press('Escape')

 const emptyData={models:[],edges:[],positions:{}}
 const empty=JSON.parse(JSON.stringify({format:packageFormat,name:'空版本',domains:['空领域'],data:emptyData,database:tableSnapshot(emptyData)}))
 await upload('#importJson','empty.json',Buffer.from(JSON.stringify(empty)))
 await verifyImport('空版本',empty)
 await upload('#importExcel','empty.xlsx',await download('#export'))
 await verifyImport('空版本 (2)',empty)
 await upload('#importMermaid','empty.mmd',await download('#exportMermaid'))
 await verifyImport('空版本 (2) (2)',empty)

 const folder=await mkdtemp(join(tmpdir(),'modelstudio-roundtrip-'))
 const html=join(folder,'offline.html')
 try{
  await writeFile(html,await download('#saveHtml'))
  const offline=await browser.newPage({offline:true})
  await offline.goto(pathToFileURL(html).href)
  const offlineInput={...input,name:'离线集合'}
  await upload('#importJson','offline.json',Buffer.from(JSON.stringify(offlineInput)),offline)
  await offline.waitForFunction(()=>document.querySelector('#versions').selectedOptions[0]?.text==='离线集合')
  assert.deepEqual(JSON.parse(await download('#exportJson',offline)),{...canonical,name:'离线集合'})
  await offline.close()
 }finally{
  await unlink(html).catch(error=>{if(error.code!=='ENOENT')throw error})
  await rmdir(folder)
 }
 await upload('#importJson','inheritance.json',Buffer.from(JSON.stringify({...canonical,name:'泛化保留'})))
 await page.waitForFunction(()=>document.querySelector('#versions').selectedOptions[0]?.text==='泛化保留')
 await page.click('[data-tab="1"]')
 await page.click('#view [data-edit="Order"]')
 await page.click('#modelForm button.primary')
 await page.waitForFunction(()=>document.querySelector('#status').textContent==='已保存')
 const savedOrder=(await api('')).find(version=>version.name==='泛化保留')
 assert.deepEqual((await api('/'+savedOrder.id)).data.edges,canonical.data.edges)

 await page.click('#view [data-edit="Order"]')
 const removed=page.locator('#rows .entry').filter({has:page.locator('input[value="primaryProduct"]')})
 await removed.locator('.removeField').click()
 await page.click('#modelForm button.primary')
 await page.waitForFunction(()=>document.querySelector('#status').textContent==='已保存')
 const retained=JSON.parse(await download('#exportJson'))
 assert.deepEqual(retained.database.mappings,canonical.database.mappings.filter(mapping=>mapping.field!=='primaryProduct'))
 assert.equal(retained.data.relationTypes[0].type,'订单_products')
 assert.deepEqual((await api('/'+savedOrder.id)).data,retained.data)
 await upload('#importJson','retained.json',Buffer.from(JSON.stringify(retained)))
 await verifyImport('泛化保留 (2)',retained)
 await upload('#importExcel','retained.xlsx',await download('#export'))
 await verifyImport('泛化保留 (2) (2)',retained)
 await upload('#importMermaid','retained.mmd',await download('#exportMermaid'))
 await verifyImport('泛化保留 (2) (2) (2)',retained)
 console.log('导入导出通过：JSON、单页 Excel（展示区与导入区公式）、泛化基数、稳定的关系 type、Mermaid、SQL、离线 HTML 和空版本。')
}finally{
 await browser?.close()
 await new Promise(resolve=>server.close(resolve))
}
