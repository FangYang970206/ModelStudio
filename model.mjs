const primitives=['string','boolean','int','long','float','double','decimal','date','datetime','json','enum','Enum','ValueRangeType','string / condition.expression']
const marks=['无','红色','橙色','黄色','绿色','蓝色','紫色']
const fills=['FFFFFF','FFDCDC','FFE3C6','FFF2B3','D2F4DE','DBEAFF','EADCFF']
function parse(source){
 const domains=[]
 const models=[],edges=[]
 let m
 for(const raw of source.split('\n')){
  const line=raw.trim()
  let x
  if(x=line.match(/^package "(.+?) \(/)) domains.push(x[1])
  else if(x=line.match(/^(abstract )?class (?:"(.+)" as )?(\w+)/)){
   m={id:x[3],name:x[2]||x[3],domain:domains.length-1,abs:!!x[1],fields:[]}
   models.push(m)
  }else if(x=line.match(/^\+(\w+): (.*?)(\[\*\])?$/)){
   m.fields.push({name:x[1],type:x[2],many:!!x[3]})
  }else if(x=line.match(/^(\w+) (\*--|\.\.>|<\|--) (?:"(.+?)" )?(\w+)(?: : (.+))?$/)){
   const kind=['*--','..>','<|--'].indexOf(x[2])
   edges.push({from:kind===2?x[4]:x[1],to:kind===2?x[1]:x[4],kind,mult:x[3]||'',note:x[5]||''})
  }
 }
 for(const m of models) for(const f of m.fields){
  const ref=models.find(t=>t.name===f.type)
  if(ref) f.type='@'+ref.id

 }
 return {domains,data:{models,edges}}
}
function references(data){
 return data.models.flatMap(m=>m.fields.filter(f=>f.type.startsWith('@')).map(f=>({from:m.id,to:f.type.slice(1),kind:3,mult:f.many?'[*]':'',note:f.name})))
}
const relations=(data)=>data.edges.concat(references(data))
// 按方向归组，显式关系和字段引用共同决定统一关联表中的 type。
function relationshipGroups(data){
 const groups=new Map()
 for(const r of relations(data)){
  const key=r.from+'>'+r.to
  if(!groups.has(key))groups.set(key,{from:r.from,to:r.to,fields:[],edges:[]})
  const group=groups.get(key)
  if(r.kind===3)group.fields.push(r)
  else group.edges.push(r)
 }
 return [...groups.values()]
}
function sqlName(name){
 const slug=name.replace(/([A-Z]+)([A-Z][a-z])/g,'$1_$2').replace(/([a-z0-9])([A-Z])/g,'$1_$2')
 return slug.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'_').replace(/^_+|_+$/g,'')||'item'
}
// GaussDB 集中式 V2.0-10.x，PG 兼容模式。标识符按 UTF-8 字节截断并消歧。
const hub='@relation'
function uniqueName(names,base,limit=63){
 const encoder=new TextEncoder()
 for(let i=1;;i++){
  const suffix=i===1?'':'_'+i
  let prefix=''
  for(const ch of base){
   if(encoder.encode(prefix+ch+suffix).length>limit)break
   prefix+=ch
  }
  const name=prefix+suffix
  if(!names.has(name)){names.add(name);return name}
 }
}
const sqlTypes=new Map([['long','BIGINT'],['int','INTEGER'],['boolean','BOOLEAN'],['float','REAL'],['double','DOUBLE PRECISION'],['decimal','NUMERIC(38, 10)'],['date','DATE'],['datetime','TIMESTAMP(6)'],['json','JSONB']])
const isString=f=>!f.many&&!f.type.startsWith('@')&&!sqlTypes.has(f.type)
const defaultLength=f=>f.type.toLowerCase()==='enum'?64:/description|expression/i.test(f.name)?1024:255
const uuidType='VARCHAR(36)'
const primary={name:'id',type:uuidType,pk:true,required:true}
const builtinIndexes=[
 {unique:true,columns:['source_id','type','target_id']},
 {name:'idx_relation_target_type_source',columns:['target_id','type','source_id']}
]
const keyConfig=(t,data)=>t.model?.keys||(!t.model&&data.relationKeys)||{}
const columnRef=c=>c.field?.name??(c.pk?'':c.name)
const eligible=f=>isString(f)&&f.type.toLowerCase()!=='enum'
const indexLabel=i=>(i.unique?'唯一约束':i.name)+' ('+i.columns.join(', ')+')'
function configureTable(t,indexNames,data){
 const config=keyConfig(t,data)
 const cols=t.columns.slice(1)
 const chosen=cols.find(c=>c.field&&c.field.name===config.pk)
 const pk=chosen?{...chosen,pk:true,required:true,type:uuidType}:{...primary,name:config.name||'id'}
 t.columns=[pk,...cols.filter(c=>c!==chosen)]
 t.pk=pk.name
 const names=new Map(t.columns.map(c=>[columnRef(c),c.name]))
 t.indexes=t.id===hub?[...builtinIndexes]:[]
 for(const refs of config.indexes||[]){
  const columns=refs.map(r=>names.get(r))
  const name=uniqueName(indexNames,'idx_'+t.name+'_'+columns.join('_'))
  t.indexes.push({name,columns})
 }
}
function projectTables(data){
 const names=new Set(['t_relation']),tables=new Map()
 for(const m of data.models){
  const name=uniqueName(names,'t_'+sqlName(m.name))
  const taken=new Set(['id',m.keys?.name||'id'])
  const columns=m.fields.filter(f=>!f.type.startsWith('@')).map(f=>{
   const key=sqlName(f.name)
   const length=Number.isInteger(f.length)&&f.length>0&&f.length<=10485760?f.length:defaultLength(f)
   const type=f.many?'JSONB':sqlTypes.get(f.type)||'VARCHAR('+length+')'
   return {field:f,name:uniqueName(taken,key==='id'?'model_id':key),type,required:!!f.required}
  })
  tables.set(m.id,{id:m.id,name,columns:[primary,...columns],model:m,domain:m.domain})
 }
 const types=new Set(),mappings=[]
 for(const g of relationshipGroups(data)){
  const source=tables.get(g.from),target=tables.get(g.to)
  for(const ref of g.fields.length?g.fields:[null]){
   const key=source.name.slice(2)+'_'+(g.fields.length>1?sqlName(ref.note):target.name.slice(2))
   const type=uniqueName(types,key,256)
   mappings.push({source,target,type,ref,edges:g.edges})
  }
 }
 tables.set(hub,{id:hub,name:'t_relation',columns:[primary,
  {name:'type',type:'VARCHAR(256)',required:true,description:'关系类型'},
  {name:'source_id',type:uuidType,required:true,description:'源表主键'},
  {name:'target_id',type:uuidType,required:true,description:'目标表主键'}]})
 const indexNames=new Set(['idx_relation_target_type_source'])
 for(const t of tables.values())configureTable(t,indexNames,data)
 return {tables,mappings}
}
const quoteId=name=>'"'+name.replaceAll('"','""')+'"'
function createSQL({tables}){
 const parts=[]
 for(const t of tables.values()){
  const defs=t.columns.map(c=>{
   const name=quoteId(c.name)
   let definition=name+' '+c.type
   if(c.pk)definition+=' PRIMARY KEY'
   else if(c.required)definition+=' NOT NULL'
   return definition
  })
  for(const i of t.indexes)if(i.unique)defs.push('UNIQUE ('+i.columns.map(quoteId).join(', ')+')')
  parts.push('CREATE TABLE IF NOT EXISTS '+quoteId(t.name)+' (\n    '+defs.join(',\n    ')+'\n);')
 }
 for(const t of tables.values())for(const i of t.indexes){
  if(!i.unique)parts.push('CREATE INDEX IF NOT EXISTS '+quoteId(i.name)+' ON '+quoteId(t.name)+' ('+i.columns.map(quoteId).join(', ')+');')
 }
 return parts.join('\n\n')+'\n'
}
// 只从模型与键配置生成物理表，导入时校验随包表结构，避免两份定义漂移。
function tableSnapshot(data){
 const {tables,mappings}=projectTables(data)
 return {
  tables:Array.from(tables.values(),t=>({
   id:t.id,name:t.name,pk:t.pk,indexes:t.indexes,
   columns:t.columns.map(({name,type,required,field})=>({name,type,required,field:field?.name}))
  })),
  mappings:mappings.map(({source,target,type,ref})=>({from:source.id,to:target.id,type,field:ref?.note}))
 }
}
const packageFormat='model-editor/v1'
const validKeyName=name=>/^[\p{L}_][\p{L}\p{N}_]*$/u.test(name)&&new TextEncoder().encode(name).length<=63
function indexError(indexes,pk,relation){
 const seen=new Set([[pk],...(relation?builtinIndexes.map(i=>i.columns):[])].map(v=>JSON.stringify(v)))
 for(const index of indexes){
  if(!index.length||new Set(index).size!==index.length)return '索引列不能为空或重复。'
  if(pk&&index.includes(''))return '请替换索引中已移除的独立主键。'
  const key=JSON.stringify(index)
  if(seen.has(key))return '索引与主键或其他索引重复。'
  seen.add(key)
 }
}
function validatePackage(value, verifyTables=true){
 const domains=value?.domains
 function check(ok,message){if(!ok)throw new Error(message)}
 const named=v=>typeof v==='string'&&v.trim()===v&&v.length>0
 const unique=items=>new Set(items).size===items.length
 const bool=v=>typeof v==='boolean'
 const object=v=>v&&typeof v==='object'&&!Array.isArray(v)
 check(value?.format===packageFormat&&named(value.name)&&value.name.length<=40&&Array.isArray(domains)&&domains.length&&domains.length<=256&&domains.every(d=>named(d)&&d.length<=64)&&unique(domains),'请选择本页导出的模型与数据库表 JSON 文件')
 const {data}=value
 check(Array.isArray(data?.models)&&Array.isArray(data.edges),'缺少模型或关系列表')
 check(data.models.every(object)&&data.edges.every(object),'模型或关系记录格式无效')
 const ids=new Set(data.models.map(m=>m.id))
 check(ids.size===data.models.length&&unique(data.models.map(m=>m.name)),'模型名称或标识重复')
 function validateKeys(keys,fields){
  if(keys===undefined)return
  check(object(keys),'主键与索引配置格式无效')
  const columns=fields?fields.filter(f=>!f.type.startsWith('@')).map(f=>f.name):['type','source_id','target_id']
  const {pk,name,indexes}=keys
  check(named(name)&&validKeyName(name),'主键列名无效')
  if(pk===''){
   check(fields||!columns.includes(name),'独立主键列名无效')
   columns.push('')
  }else check(named(pk)&&fields?.some(f=>f.name===pk&&eligible(f)),'主键字段无效')
  check(Array.isArray(indexes)&&indexes.every(refs=>Array.isArray(refs)&&refs.every(r=>columns.includes(r))),'索引列无效')
  const error=indexError(indexes,pk,!fields)
  check(!error,error)
 }
 for(const m of data.models){
  check(named(m.id)&&/^\w+$/.test(m.id)&&!(m.id in Object.prototype)&&named(m.name)&&Number.isInteger(m.domain)&&domains[m.domain]&&bool(m.abs),'模型标识、名称或所属域无效')
  check(Array.isArray(m.fields)&&m.fields.every(object)&&unique(m.fields.map(f=>f.name)),'字段列表无效或字段名重复')
  for(const f of m.fields){
   check(named(f.name)&&bool(f.many)&&named(f.type)&&(primitives.includes(f.type)||f.type.startsWith('@')&&ids.has(f.type.slice(1))),'字段类型或引用无效')
   check((f.mark===undefined||Number.isInteger(f.mark)&&marks[f.mark])&&(f.required===undefined||bool(f.required))&&
    (f.length===undefined||Number.isInteger(f.length)&&f.length>0&&f.length<=10485760),'字段标记、必填性或长度无效')
  }
  validateKeys(m.keys,m.fields)
 }
 validateKeys(data.relationKeys)
 const parents=new Map(),edges=new Set()
 for(const e of data.edges){
  const key=[e.from,e.to,e.kind].join(':')
  check(ids.has(e.from)&&ids.has(e.to)&&[0,1,2].includes(e.kind)&&['','1','0..1','0..*','1..*'].includes(e.mult)&&typeof e.note==='string'&&!edges.has(key),'关系无效或重复')
  edges.add(key)
  if(e.kind===2){
   if(!parents.has(e.from))parents.set(e.from,[])
   parents.get(e.from).push(e.to)
  }
 }
 const visiting=new Set()
 function visit(id){
  check(!visiting.has(id),'泛化关系不能循环继承')
  visiting.add(id)
  for(const parent of parents.get(id)||[])visit(parent)
  visiting.delete(id)
  parents.delete(id)
 }
 for(const id of ids)visit(id)
 for(const key of ['positions','logicalPositions','tablePositions']){
  if(data[key]===undefined)continue
  check(object(data[key]),'布局格式无效')
  for(const [id,p] of Object.entries(data[key])){
   check((ids.has(id)||key==='tablePositions'&&id===hub)&&object(p)&&Object.keys(p).length===2&&
    Number.isFinite(p.x)&&Number.isFinite(p.y),'布局坐标无效')
  }
 }
 const canonical=obj=>JSON.stringify(obj,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?
  Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v)
 if(verifyTables)check(canonical(value.database)===canonical(tableSnapshot(data)),'数据库表或映射与模型不一致')
}

const excelMarker='ModelStudio 模型导入数据'
const excelSections=[
 ['领域',['领域名称']],
 ['模型',['模型标识','模型名称','所属领域','抽象类']],
 ['字段',['模型标识','字段名','字段类型','类型分类','集合','标记','VARCHAR 长度','非空']],
 ['显式关系',['源模型标识','目标模型标识','关系类型','多重性','标注']],
 ['主键与索引',['模型标识','主键字段','主键列名','联合索引（JSON 数组）']],
 ['画布布局',['视图','模型标识','X','Y']]
]
const excelPositionKeys=[['全局画布','positions'],['表关系图 · 逻辑','logicalPositions'],['表关系图 · 物理','tablePositions']]
const excelEdgeKinds=['组合','依赖','泛化']
const excelBool=value=>value?'是':'否'
const excelHeading=label=>['【'+label+'】','表头见下一行']

function workbookRecords(value){
 const {data,domains}=value
 const models=new Map(data.models.map(model=>[model.id,model]))
 const keys=(id,config)=>config?[[id,config.pk,config.name,JSON.stringify(config.indexes)]]:[]
 const sections=[
  domains.map(name=>[name]),
  data.models.map(m=>[m.id,m.name,domains[m.domain],excelBool(m.abs)]),
  data.models.flatMap(m=>m.fields.map(f=>{
   const ref=f.type.startsWith('@')
   return [m.id,f.name,ref?models.get(f.type.slice(1)).name:f.type,ref?'模型引用':'基础',excelBool(f.many),
    f.mark===undefined?'':marks[f.mark],f.length??'',f.required===undefined?'':excelBool(f.required)]
  })),
  data.edges.map(e=>[e.from,e.to,excelEdgeKinds[e.kind],e.mult,e.note]),
  data.models.flatMap(m=>keys(m.id,m.keys)).concat(keys(hub,data.relationKeys)),
  excelPositionKeys.flatMap(([label,key])=>data[key]===undefined?[]:[
   [label],...Object.entries(data[key]).map(([id,p])=>[label,id,p.x,p.y])
  ])
 ]
 return [
  {cells:[excelMarker,'1'],style:2},{cells:['版本名称',value.name]},
  ...excelSections.flatMap(([label,headings],i)=>[
   {cells:excelHeading(label),style:1},{cells:headings,style:2},...sections[i].map(cells=>({cells}))
  ])
 ]
}
function packageFromWorkbook(rows){
 const check=(ok,message)=>{if(!ok)throw new Error(message)}
 const start=rows.findIndex(row=>row.cells[0]===excelMarker&&row.cells[1]==='1'&&row.cells.length===2)
 check(start>=0,'Excel 缺少受支持的模型导入数据区。请从 ModelStudio 重新导出 Excel 模板。')
 const records=rows.slice(start+1).filter(row=>row.cells.length)
 const same=(a,b)=>a.length===b.length&&a.every((value,i)=>value===b[i])
 check(records[0]?.cells[0]==='版本名称'&&records[0].cells.length===2,'Excel 的版本名称行无效。')
 const name=records.shift().cells[1]
 let cursor=0
 const groups=excelSections.map(([label,headings],i)=>{
  check(same(records[cursor++]?.cells||[],excelHeading(label))&&same(records[cursor++]?.cells||[],headings),'Excel 的「'+label+'」区标题或表头无效。')
  const output=[]
  const next=excelSections[i+1]?.[0]
  while(cursor<records.length&&!(next&&same(records[cursor].cells,excelHeading(next)))){
   const row=records[cursor++]
   const require=(ok,message)=>check(ok,'Excel 第 '+row.number+' 行（'+label+'）'+message+'。')
   require(row.cells.length<=headings.length,'包含模板之外的列')
   output.push({cells:headings.map((_,j)=>row.cells[j]??''),require})
  }
  return output
 })
 const [domainRows,modelRows,fieldRows,edgeRows,keyRows,layoutRows]=groups
 const domains=domainRows.map(({cells:[domain]})=>domain)
 const truth=(value,require)=>{
  require(value==='是'||value==='否','请用「是」或「否」填写布尔值')
  return value==='是'
 }
 const models=[],byId=new Map(),byName=new Map()
 for(const {cells:[id,modelName,domain,abs],require} of modelRows){
  require(id&&!byId.has(id)&&modelName&&!byName.has(modelName),'模型标识或名称为空或重复')
  require(domains.includes(domain),'所属领域未定义')
  const model={id,name:modelName,domain:domains.indexOf(domain),abs:truth(abs,require),fields:[]}
  models.push(model);byId.set(id,model);byName.set(modelName,model)
 }
 for(const {cells:[id,fieldName,type,category,many,mark,length,required],require} of fieldRows){
  require(byId.has(id),'模型标识未定义')
  require(fieldName&&['基础','模型引用'].includes(category),'字段名或类型分类无效')
  const ref=category==='模型引用'
  require(ref?byName.has(type):primitives.includes(type),'字段类型未定义')
  const field={name:fieldName,type:ref?'@'+byName.get(type).id:type,many:truth(many,require)}
  if(mark){
   require(marks.includes(mark),'标记颜色无效')
   field.mark=marks.indexOf(mark)
  }
  if(length){
   require(/^\d+$/.test(length)&&+length>0&&+length<=10485760,'VARCHAR 长度无效')
   field.length=+length
  }
  if(required)field.required=truth(required,require)
  byId.get(id).fields.push(field)
 }
 const edges=edgeRows.map(({cells:[from,to,kind,mult,note],require})=>{
  require(byId.has(from)&&byId.has(to)&&excelEdgeKinds.includes(kind),'关系的模型标识或类型无效')
  return {from,to,kind:excelEdgeKinds.indexOf(kind),mult,note}
 })
 const data={models,edges}
 const configured=new Set()
 for(const {cells:[id,pk,keyName,value],require} of keyRows){
  require((byId.has(id)||id===hub)&&!configured.has(id),'模型标识未定义或配置重复')
  let indexes
  try{indexes=JSON.parse(value)}catch{require(false,'联合索引需填写为 JSON 数组')}
  require(Array.isArray(indexes),'联合索引需填写为 JSON 数组')
  const config={pk,name:keyName,indexes}
  if(id===hub)data.relationKeys=config
  else byId.get(id).keys=config
  configured.add(id)
 }
 for(const {cells:[label,id,x,y],require} of layoutRows){
  const key=excelPositionKeys.find(([view])=>view===label)?.[1]
  require(key,'画布名称无效')
  if(!id){
   require(!Object.hasOwn(data,key)&&!x&&!y,'画布标记重复或无效')
   data[key]=Object.create(null)
   continue
  }
  require(data[key]&&(byId.has(id)||key==='tablePositions'&&id===hub)&&!Object.hasOwn(data[key],id),'画布或模型标识未定义，或坐标重复')
  require(x.trim()&&y.trim()&&Number.isFinite(+x)&&Number.isFinite(+y),'坐标无效')
  data[key][id]={x:+x,y:+y}
 }
 const result={format:packageFormat,name,domains,data}
 validatePackage(result,false)
 result.database=tableSnapshot(data)
 return result
}

export {
 parse,validatePackage,projectTables,tableSnapshot,createSQL,packageFormat,workbookRecords,packageFromWorkbook,
 // AI 建模规则与编辑器共用同一份定义，浏览器打包时不引入任何 Node 依赖。
 primitives,marks,eligible,indexError,validKeyName,sqlName,hub,relations,uniqueName
}
