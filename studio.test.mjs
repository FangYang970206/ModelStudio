import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { studio } from './server.mjs'
import { tableSnapshot, projectTables, createSQL, validatePackage, packageFormat, workbookRecords, packageFromWorkbook } from './model.mjs'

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
 assert.throws(()=>validatePackage(item))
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
 assert.throws(()=>packageFromWorkbook(rows),/Excel 第 .+ 行（字段）/)
 rows.splice(0,1)
 assert.throws(()=>packageFromWorkbook(rows),/缺少受支持的模型导入数据区/)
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
 await api(target,'PUT',{...copy,revision:2},422)
 await session.close()
 session=await launch(file)
 assert.equal((await session.api(target)).data.models[0].name,'Edited')
 assert.equal((await session.api('/1/versions/1')).data.models[0].name,'Intent')
 assert.deepEqual((await session.api(path)).data.models,[])
})
