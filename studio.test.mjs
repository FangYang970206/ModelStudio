import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { studio } from './server.mjs'
import { tableSnapshot, projectTables, createSQL, validatePackage, packageFormat, workbookRecords, packageFromWorkbook } from './model.mjs'
import { createMermaid, packageFromMermaid, readMermaid } from './mermaid.mjs'
import { layoutDomains, domainBounds, intersectsBox } from './canvas-layout.mjs'

test('领域布局适应横竖视口，混排坐标只在视图重排，孤立模型与自引用不丢失',()=>{
 const input=Array.from({length:24},(_,i)=>({id:'M'+i,domain:i%7,w:344,h:90+i*29%310}))
 const saved=Object.fromEntries(input.map((m,i)=>[m.id,{x:i%4*450,y:Math.floor(i/4)*500}]))
 const original=structuredClone(saved)
 const run=aspect=>{
  const nodes=new Map(input.map(m=>[m.id,{...m}]))
  const edges=[{from:'M0',to:'M0'},{from:'M0',to:'M1'},{from:'M1',to:'M8'}]
  const groups=layoutDomains(nodes,edges,saved,aspect)
  assert.equal(groups.length,7)
  const frames=groups.map(({items})=>{
   assert.equal(new Set(items.map(n=>n.domain)).size,1)
   assert.ok(items.every(a=>items.every(b=>a===b||!intersectsBox(a,b))))
   return domainBounds(items)
  })
  assert.ok(frames.every(a=>frames.every(b=>a===b||!intersectsBox(a,b))))
  return frames
 }
 const wide=run(2),narrow=run(.5)
 assert.deepEqual(run(2),wide)
 assert.ok(domainBounds(wide).w>domainBounds(narrow).w)
 assert.deepEqual(saved,original)
})

test('领域布局复用手动坐标，新增模型补位，空领域不生成框',()=>{
 const nodes=new Map(['A','B','C'].map((id,i)=>[id,{id,domain:i===1?3:0,w:344,h:150}]))
 const saved={A:{x:-212.5,y:300},B:{x:500,y:120}}
 const groups=layoutDomains(nodes,[],saved,1.6)
 assert.equal(groups.length,2)
 for(const [id,{x,y}] of Object.entries(saved)){
  assert.equal(nodes.get(id).x,x)
  assert.equal(nodes.get(id).y,y)
 }
 assert.ok(!intersectsBox(nodes.get('A'),nodes.get('C')))
 assert.ok(!intersectsBox(...groups.map(g=>domainBounds(g.items))))
 assert.equal(saved.C,undefined)
})

async function launch(file=':memory:'){
 const server=studio(file).listen(0,'127.0.0.1')
 await once(server,'listening')
 const api=async(path='',method='GET',body,status=200)=>{
  const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/projects'+path,{
   method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
  })
  assert.equal(res.status,status)
  return res.json()
 }
 return {api,close:()=>new Promise(done=>server.close(done))}
}
test('seed projection and checked JSON round trip',async t=>{
 const {api,close}=await launch()
 t.after(close)
 const v=await api('/1/versions/1')
 const {models,edges}=v.data
 const fields=models.flatMap(m=>m.fields)
 assert.deepEqual([models.length,fields.length,edges.length,fields.filter(f=>f.type.startsWith('@')).length],[22,82,29,36])
 const database=tableSnapshot(v.data)
 assert.deepEqual([database.tables.length,database.mappings.length],[23,45])
 const item=JSON.parse(JSON.stringify({...v,database,format:packageFormat}))
 validatePackage(item)
 assert.equal(createSQL(projectTables(item.data)),createSQL(projectTables(v.data)))
 item.database.tables[0].name='invalid'
 assert.throws(()=>validatePackage(item),/database\.tables\[0\]\.name.*"invalid"/s)
 item.data.models[0].fields[0].type='unknown_type'
 assert.throws(()=>validatePackage(item),/data\.models\[0\]\.fields\[0\]\.type.*"unknown_type"/s)
})
test('旧版本通过版本 API 增加同目标引用后保留已有 type，拒绝无效映射',async t=>{
 const {api,close}=await launch()
 t.after(close)
 const source={id:'Source',name:'订单',domain:0,abs:false,fields:[{name:'mainItem',type:'@Item',many:false}]}
 const data={models:[source,{id:'Item',name:'商品',domain:0,abs:false,fields:[]}],edges:[]}
 const database=tableSnapshot(data)
 const created=await api('/1/versions','POST',{name:'映射兼容',domains:['业务'],data})
 const path='/1/versions/'+created.id
 assert.equal(created.data.relationTypes,undefined)
 source.fields.push({name:'additionalItem',type:'@Item',many:false})
 await api(path,'PUT',{...created,data})
 const saved=await api(path)
 assert.deepEqual(tableSnapshot(saved.data).mappings,[...database.mappings,
  {from:'Source',to:'Item',field:'additionalItem',type:'订单_additional_item'}
 ])
 const invalid=structuredClone(saved)
 invalid.data.relationTypes[0].field='removedField'
 const error=await api(path,'PUT',invalid,422)
 assert.match(error.message,/映射不存在或重复/)
 assert.deepEqual(await api(path),saved)
})
test('JSON accepts inline collection types and re-exports the canonical model and database',async t=>{
 const {api,close}=await launch()
 t.after(close)
 const data={models:[
  {id:'Order',name:'订单',domain:0,abs:false,fields:[
   {name:'tags',type:'string',many:true,required:true},
   {name:'counts',type:'int',many:true,mark:5},
   {name:'products',type:'@Product',many:true},
   {name:'title',type:'string',many:false,length:50}
  ]},
  {id:'Product',name:'商品',domain:0,abs:false,fields:[]}
 ],edges:[{from:'Order',to:'Product',kind:0,mult:'1..*',note:'包含'}]}
 const canonical=JSON.parse(JSON.stringify({format:packageFormat,name:'集合',domains:['业务'],data,database:tableSnapshot(data)}))
 const input=structuredClone(canonical)
 const [tags,counts,products]=input.data.models[0].fields
 Object.assign(tags,{type:'string[*]',many:false})
 counts.type='int[]'
 delete counts.many
 products.type='@Product[*]'
 assert.deepEqual(validatePackage(input,true,{allowCollectionSuffix:true}),canonical)
 assert.equal(tags.type,'string[*]')
 const saved=await api('/1/versions','POST',input)
 assert.deepEqual((await api('/1/versions/'+saved.id)).data,data)
 assert.match(createSQL(projectTables(saved.data)),/"tags" JSONB NOT NULL/)
 assert.deepEqual(canonical.database.mappings,[{from:'Order',to:'Product',type:'订单_商品',field:'products'}])
 assert.deepEqual(packageFromMermaid(createMermaid(canonical)).data,data)
 for(const [type,many,error] of [
  ['unknown[*]',false,/\.type.*"unknown\[\*\]"/s],
  ['@Missing[*]',false,/\.type.*"@Missing\[\*\]"/s],
  ['string[*][*]',true,/\.type.*"string\[\*\]\[\*\]"/s],
  ['string[*]','false',/\.many.*"false"/s],
  ['string',undefined,/\.many.*缺失/s]
 ]){
  const invalid=structuredClone(input)
  Object.assign(invalid.data.models[0].fields[0],{type,many})
  assert.throws(()=>validatePackage(invalid,true,{allowCollectionSuffix:true}),error)
 }
 input.database.tables[0].columns.find(column=>column.field==='tags').type='VARCHAR(255)'
 assert.throws(()=>validatePackage(input,true,{allowCollectionSuffix:true}),/database\.tables\[0\]\.columns\[1\]\.type.*JSONB/s)
})
test('Excel accepts collection suffixes and preserves model names ending in a suffix',()=>{
 const data={models:[
  {id:'Order',name:'订单',domain:0,abs:false,fields:[
   {name:'tags',type:'string',many:true},{name:'counts',type:'int',many:true},
   {name:'products',type:'@Product',many:true},{name:'literal',type:'@Literal',many:false}
  ]},
  {id:'Product',name:'商品',domain:0,abs:false,fields:[]},
  {id:'Literal',name:'报价[*]',domain:0,abs:false,fields:[]}
 ],edges:[]}
 const value={name:'集合',domains:['业务'],data}
 const rows=workbookRecords(value).map(({cells},i)=>({number:i+1,cells:cells.map(String)}))
 const fieldRow=name=>rows.find(({cells})=>cells[0]==='Order'&&cells[1]===name).cells
 fieldRow('tags').splice(2,3,'string[*]','基础','否')
 fieldRow('counts').splice(2,3,'int[]','基础','')
 fieldRow('products').splice(2,3,'商品[*]','模型引用','是')
 const imported=packageFromWorkbook(rows)
 assert.deepEqual(imported.data,data)
 validatePackage(imported)
 const reexported=workbookRecords(imported).flatMap(({cells})=>cells[0]==='Order'&&cells.length===8?[cells.slice(1,5)]:[])
 assert.deepEqual(reexported,[
  ['tags','string','基础','是'],['counts','int','基础','是'],
  ['products','商品','模型引用','是'],['literal','报价[*]','模型引用','否']
 ])
 fieldRow('tags')[4]='错误'
 assert.throws(()=>packageFromWorkbook(rows),/Excel 第 .+ 行（字段）.*集合.*"错误"/s)
 fieldRow('products')[2]='缺失模型[*]'
 fieldRow('tags')[4]=''
 assert.throws(()=>packageFromWorkbook(rows),/Excel 第 .+ 行（字段）.*字段类型.*"缺失模型\[\*\]"/s)
})
test('Excel records preserve model data and reject malformed templates',async t=>{
 const {api,close}=await launch()
 t.after(close)
 const {name,domains,data}=await api('/1/versions/1')
 domains.push('【模型】','空领域')
 const model=data.models[0]
 model.keys={pk:'',name:'model_uuid',indexes:[[model.fields[0].name,'']]}
 model.fields[0]={...model.fields[0],length:128,required:false,mark:3}
 data.relationKeys={pk:'',name:'id',indexes:[['type','target_id']]}
 data.positions={[model.id]:{x:130.5,y:-71}}
 data.logicalPositions={}
 data.tablePositions={'@relation':{x:0,y:20}}
 const rows=workbookRecords({name,domains,data}).map(({cells},i)=>({number:i+1,cells:cells.map(String)}))
 const roundtrip=packageFromWorkbook(rows)
 assert.deepEqual(JSON.parse(JSON.stringify(roundtrip)),JSON.parse(JSON.stringify({format:packageFormat,name,domains,data,database:tableSnapshot(data)})))
 const fieldIndex=rows.findIndex(({cells})=>cells[0]==='模型标识'&&cells[1]==='字段名')+1
 rows[fieldIndex].cells[1]='editedField'
 rows.find(({cells})=>cells[0]===model.id&&cells[2]==='model_uuid').cells[3]='[["editedField",""]]'
 assert.equal(packageFromWorkbook(rows).data.models[0].fields[0].name,'editedField')
 rows[fieldIndex].cells[4]='错误'
 assert.throws(()=>packageFromWorkbook(rows),/Excel 第 .+ 行（字段）.*集合.*"错误"/s)
 rows[fieldIndex].cells[4]='否'
 rows[fieldIndex+1].cells[1]='editedField'
 assert.throws(()=>packageFromWorkbook(rows),new RegExp('Excel 第 '+rows[fieldIndex+1].number+' 行（字段）.*字段名.*"editedField"','s'))
 rows.splice(0,1)
 assert.throws(()=>packageFromWorkbook(rows),/缺少受支持的模型导入数据区/)
})
test('Mermaid class diagram round trips model data and applies diagram edits',async t=>{
 const {api,close}=await launch()
 t.after(close)
 const {domains,data}=await api('/1/versions/1')
 const name='中文版本'
 const model=data.models[0]
 domains.push('空领域')
 model.name='请求 "类型" \n [名称] #32;'
 model.fields[0]={name:'字段 (名称):test',type:'string',many:false,length:32,required:true,mark:4}
 model.keys={pk:'',name:'model_uuid',indexes:[[model.fields[0].name,'']]}
 data.edges[0].note=' 含 %、换行\n、分号; 和 "引号" '
 data.relationKeys={pk:'',name:'id',indexes:[['type','target_id']]}
 data.positions={[model.id]:{x:12.4,y:-7}}
 data.logicalPositions={}
 data.tablePositions={'@relation':{x:0,y:20}}
 const source=createMermaid({name,domains,data})
 const result=await readMermaid(new File([source],'模型.MMD'))
 assert.deepEqual(result,{format:packageFormat,name,domains,data,database:tableSnapshot(data)})
 validatePackage(result)
 const edited=packageFromMermaid(source.replace(' : +boolean enable',' : +boolean enabled'))
 assert.equal(edited.data.models[0].fields.find(f=>f.name==='enabled').type,'boolean')
 const saved=await api('/1/versions','POST',result)
 assert.deepEqual((await api('/1/versions/'+saved.id)).data,data)
 const empty={name:'空版本',domains:['默认域'],data:{models:[],edges:[]}}
 const emptySource=createMermaid(empty)
 assert.match(emptySource,/direction TB/)
 assert.deepEqual(packageFromMermaid(emptySource).data,empty.data)
})
test('Mermaid imports external class and ER diagrams with independent fields and relationships',()=>{
 const classDiagram=`---
title: Sample
---
classDiagram
direction LR
namespace 销售 {
 class Order["订单"] {
  +List~Product~ products
  +total : decimal
  +calculate() decimal
 }
 class Product
}
<<abstract>> Product
Product : +string title
Order *-- "1..*" Product : 包含
Order --|> Record
accTitle: Sales
`
 const fromClass=packageFromMermaid(classDiagram,'外部类图')
 assert.equal(fromClass.name,'外部类图')
 assert.deepEqual(fromClass.domains,['销售','默认域'])
 assert.equal(fromClass.data.models.length,3)
 const [order,product,record]=fromClass.data.models
 assert.equal(order.name,'订单')
 assert.equal(product.abs,true)
 assert.deepEqual(order.fields,[{name:'products',type:'@Product',many:true},{name:'total',type:'decimal',many:false}])
 assert.deepEqual(fromClass.data.edges,[
  {from:order.id,to:product.id,kind:0,mult:'1..*',note:'包含'},
  {from:order.id,to:record.id,kind:2,mult:'',note:''}
 ])
 const erDiagram=`erDiagram
"会员 账号" ||..o{ ORDER : "下单"
"会员 账号" {
 string(36) account PK "主键"
}
ORDER {
 uuid member FK
 int[] quantities
}
`
 const fromEr=packageFromMermaid(erDiagram)
 const [member,commercialOrder]=fromEr.data.models
 assert.equal(member.name,'会员 账号')
 assert.equal(member.keys.pk,'account')
 assert.equal(member.fields[0].length,36)
 assert.deepEqual(commercialOrder.fields,[{name:'member',type:'string',many:false},{name:'quantities',type:'int',many:true}])
 assert.deepEqual(fromEr.data.edges,[{from:member.id,to:commercialOrder.id,kind:1,mult:'0..*',note:'下单'}])
 assert.throws(()=>packageFromMermaid('flowchart TD\nA --> B'),/第 1 行.*classDiagram/s)
 assert.throws(()=>packageFromMermaid(classDiagram.replace('decimal','UnknownType')),/第 9 行.*UnknownType/s)
 assert.throws(()=>packageFromMermaid('classDiagram\nclass Example {\n +string(0) amount\n}'),/第 3 行.*length.*string\(0\) amount/s)
 assert.throws(()=>packageFromMermaid('classDiagram\nclass Unclosed {'),/缺少结束花括号/)
})
test('project isolation, independent copies, conflict handling and restart',async t=>{
 const folder=mkdtempSync(join(tmpdir(),'studio-'))
 const file=join(folder,'test.sqlite')
 let session=await launch(file)
 t.after(async()=>{await session.close();rmSync(folder,{recursive:true,force:true})})
 const {api}=session
 const v=await api('/1/versions/1')
 const {id}=await api('','POST',{name:'Second'})
 await api('','POST',{name:'Second'},409)
 const [empty]=await api('/'+id+'/versions')
 const path='/'+id+'/versions/'+empty.id
 assert.deepEqual((await api(path)).data.models,[])
 await api('/1/versions/'+empty.id,'GET',undefined,404)
 await api('/1/versions/'+empty.id,'PUT',v,409)
 const copy=await api('/1/versions','POST',{...v,name:'V2'})
 copy.data.models[0].name='Edited'
 const target='/1/versions/'+copy.id
 assert.equal((await api(target,'PUT',copy)).revision,2)
 await api(target,'PUT',v,409)
 copy.data.edges[0].to='Missing'
 const rejected=await api(target,'PUT',{...copy,revision:2},422)
 assert.match(rejected.message,/data\.edges\[0\]\.to.*"Missing"/s)
 await session.close()
 session=await launch(file)
 assert.equal((await session.api(target)).data.models[0].name,'Edited')
 assert.equal((await session.api('/1/versions/1')).data.models[0].name,'Intent')
 assert.deepEqual((await session.api(path)).data.models,[])
})
