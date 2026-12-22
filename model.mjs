const primitives=['string','boolean','int','long','float','double','decimal','date','datetime','json','enum','Enum','ValueRangeType','string / condition.expression']
function collectionElementType(type){
 if(typeof type!=='string')return
 if(type.endsWith('[*]'))return type.slice(0,-3)
 if(type.endsWith('[]'))return type.slice(0,-2)
}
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
const relationTypeKey=({from,to,field})=>JSON.stringify([from,to,field||''])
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
 const overrides=new Map((data.relationTypes||[]).map(entry=>[relationTypeKey(entry),entry.type]))
 const types=new Set(overrides.values()),mappings=[]
 for(const g of relationshipGroups(data)){
  const source=tables.get(g.from),target=tables.get(g.to)
  for(const ref of g.fields.length?g.fields:[null]){
   const key=source.name.slice(2)+'_'+(g.fields.length>1?sqlName(ref.note):target.name.slice(2))
   const type=overrides.get(relationTypeKey({from:g.from,to:g.to,field:ref?.note}))??uniqueName(types,key,256)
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
// 老版本按原规则投影。编辑时优先保留仍存在的映射，再给新增映射分配 type。
function preserveRelationTypes(previous,next){
 const {relationTypes:unused,...data}=next
 const projected=projectTables(data),prior=projectTables(previous)
 const keyOf=({source,target,ref})=>relationTypeKey({from:source.id,to:target.id,field:ref?.note})
 const previousMappings=new Map(prior.mappings.map(entry=>[keyOf(entry),entry]))
 let changed=false
 const retained=projected.mappings.flatMap(entry=>{
  const old=previousMappings.get(keyOf(entry))
  if(!old||old.source.name!==entry.source.name||old.target.name!==entry.target.name)return []
  if(old.type!==entry.type)changed=true
  return [{from:entry.source.id,to:entry.target.id,field:entry.ref?.note||'',type:old.type}]
 })
 return changed?{...data,relationTypes:retained}:data
}
const packageFormat='model-editor/v1'
const validKeyName=name=>/^[\p{L}_][\p{L}\p{N}_]*$/u.test(name)&&new TextEncoder().encode(name).length<=63
function indexError(indexes,pk,relation,report=message=>message){
 const seen=new Set([[pk],...(relation?builtinIndexes.map(i=>i.columns):[])].map(v=>JSON.stringify(v)))
 for(const [i,index] of indexes.entries()){
  if(!index.length||new Set(index).size!==index.length)return report('索引列不能为空或重复。',i)
  if(pk&&index.includes(''))return report('请替换索引中已移除的独立主键。',i)
  const key=JSON.stringify(index)
  if(seen.has(key))return report('索引与主键或其他索引重复。',i)
  seen.add(key)
 }
}
function importPreview(value){
 if(value===undefined)return '（缺失）'
 let text
 try{text=JSON.stringify(value)??String(value)}catch{return '（内容无法显示）'}
 return text.length>400?text.slice(0,400)+'…（已截断）':text
}
function importIssue(location,value,reason){
 return location+'\n内容：'+importPreview(value)+'\n原因：'+reason
}
const modelPath=path=>path.reduce((text,key)=>typeof key==='string'&&/^[a-zA-Z_$][\w$]*$/.test(key)?
 text+(text?'.':'')+key:text+'['+JSON.stringify(key)+']','')||'文件根节点'
class PackageValidationError extends Error{
 constructor(path,value,reason){
  super(importIssue(modelPath(path),value,reason))
  this.path=path
  this.value=value
  this.reason=reason
 }
}
function databaseDifference(actual,expected,path){
 if(actual===expected)return
 if(actual&&expected&&typeof actual==='object'&&typeof expected==='object'&&Array.isArray(actual)===Array.isArray(expected)){
  const keys=new Set([...Object.keys(expected),...Object.keys(actual)])
  for(const key of keys){
   const difference=databaseDifference(Object.hasOwn(actual,key)?actual[key]:undefined,
    Object.hasOwn(expected,key)?expected[key]:undefined,[...path,Array.isArray(expected)?Number(key):key])
   if(difference)return difference
  }
  return
 }
 return new PackageValidationError(path,actual,'数据库表或映射与模型不一致，应为 '+importPreview(expected)+'。')
}
function validatePackage(value, verifyTables=true, {allowCollectionSuffix=false}={}){
 function check(ok,path,actual,reason){if(!ok)throw new PackageValidationError(path,actual,reason)}
 const named=v=>typeof v==='string'&&v.trim()===v&&v.length>0
 const bool=v=>typeof v==='boolean'
 const object=v=>v&&typeof v==='object'&&!Array.isArray(v)
 check(object(value),[],value,'导入数据应为 JSON 对象。')
 const {format,name,domains,data}=value
 check(format===packageFormat,['format'],format,'格式标识应为 '+packageFormat+'。')
 check(named(name)&&name.length<=40,['name'],name,'版本名称应为 1～40 个字符，首尾不能有空白。')
 check(Array.isArray(domains)&&domains.length&&domains.length<=256,['domains'],domains,'领域列表应包含 1～256 个领域。')
 const domainNames=new Set()
 for(const [i,domain] of domains.entries()){
  check(named(domain)&&domain.length<=64,['domains',i],domain,'领域名称应为 1～64 个字符，首尾不能有空白。')
  check(!domainNames.has(domain),['domains',i],domain,'领域名称重复。')
  domainNames.add(domain)
 }
 check(Array.isArray(data?.models),['data','models'],data?.models,'模型列表应为数组。')
 check(Array.isArray(data.edges),['data','edges'],data.edges,'关系列表应为数组。')
 const ids=new Set(),names=new Set()
 for(const [i,m] of data.models.entries()){
  const path=['data','models',i]
  check(object(m),path,m,'模型记录应为对象。')
  check(named(m.id)&&/^\w+$/.test(m.id)&&!(m.id in Object.prototype),[...path,'id'],m.id,'模型标识应为有效的字母、数字或下划线组合。')
  check(!ids.has(m.id),[...path,'id'],m.id,'模型标识重复。')
  check(named(m.name),[...path,'name'],m.name,'模型名称不能为空，首尾不能有空白。')
  check(!names.has(m.name),[...path,'name'],m.name,'模型名称重复。')
  check(Number.isInteger(m.domain)&&domains[m.domain],[...path,'domain'],m.domain,'所属领域索引无效。')
  check(bool(m.abs),[...path,'abs'],m.abs,'抽象类属性应为布尔值。')
  ids.add(m.id)
  names.add(m.name)
 }
 function validateKeys(keys,fields,path){
  if(keys===undefined)return
  check(object(keys),path,keys,'主键与索引配置应为对象。')
  const columns=fields?fields.filter(f=>!f.type.startsWith('@')).map(f=>f.name):['type','source_id','target_id']
  const {pk,name,indexes}=keys
  check(named(name)&&validKeyName(name),[...path,'name'],name,'主键列名无效。')
  if(pk===''){
   check(fields||!columns.includes(name),[...path,'name'],name,'独立主键列名与现有列重复。')
   columns.push('')
  }else check(named(pk)&&fields?.some(f=>f.name===pk&&eligible(f)),[...path,'pk'],pk,'主键字段不存在或不能作为主键。')
  const indexPath=[...path,'indexes']
  check(Array.isArray(indexes),indexPath,indexes,'索引配置应为数组。')
  for(const [i,refs] of indexes.entries()){
   check(Array.isArray(refs),[...indexPath,i],refs,'索引列应为数组。')
   for(const [j,ref] of refs.entries())check(columns.includes(ref),[...indexPath,i,j],ref,'索引引用的列不存在。')
  }
  indexError(indexes,pk,!fields,(reason,i)=>check(false,[...indexPath,i],indexes[i],reason))
 }
 const normalizedModels=allowCollectionSuffix?[]:null
 for(const [i,m] of data.models.entries()){
  const path=['data','models',i],fieldNames=new Set()
  const normalizedFields=allowCollectionSuffix?[]:null
  check(Array.isArray(m.fields),[...path,'fields'],m.fields,'字段列表应为数组。')
  for(const [j,f] of m.fields.entries()){
   const field=[...path,'fields',j]
   check(object(f),field,f,'字段记录应为对象。')
   check(named(f.name),[...field,'name'],f.name,'字段名不能为空，首尾不能有空白。')
   check(!fieldNames.has(f.name),[...field,'name'],f.name,'字段名重复。')
   const elementType=allowCollectionSuffix?collectionElementType(f.type):undefined
   const type=elementType||f.type
   check(bool(f.many)||elementType&&f.many===undefined,[...field,'many'],f.many,'集合属性应为布尔值。')
   check(named(type)&&(primitives.includes(type)||type.startsWith('@')&&ids.has(type.slice(1))),
    [...field,'type'],f.type,'字段类型不受支持，或引用的模型不存在。')
   check(f.mark===undefined||Number.isInteger(f.mark)&&marks[f.mark],[...field,'mark'],f.mark,'字段标记无效。')
   check(f.required===undefined||bool(f.required),[...field,'required'],f.required,'非空属性应为布尔值。')
   check(f.length===undefined||Number.isInteger(f.length)&&f.length>0&&f.length<=10485760,
    [...field,'length'],f.length,'VARCHAR 长度应为 1～10485760 的整数。')
   fieldNames.add(f.name)
   normalizedFields?.push(elementType?{...f,type,many:true}:f)
  }
  validateKeys(m.keys,normalizedFields??m.fields,[...path,'keys'])
  normalizedModels?.push({...m,fields:normalizedFields})
 }
 validateKeys(data.relationKeys,undefined,['data','relationKeys'])
 const parents=new Map(),edges=new Set()
 for(const [i,e] of data.edges.entries()){
  const path=['data','edges',i]
  check(object(e),path,e,'关系记录应为对象。')
  check(ids.has(e.from),[...path,'from'],e.from,'源模型不存在。')
  check(ids.has(e.to),[...path,'to'],e.to,'目标模型不存在。')
  check([0,1,2].includes(e.kind),[...path,'kind'],e.kind,'关系类型应为 0（组合）、1（依赖）或 2（泛化）。')
  check(['','1','0..1','0..*','1..*'].includes(e.mult),[...path,'mult'],e.mult,'多重性应为空、1、0..1、0..* 或 1..*。')
  check(typeof e.note==='string',[...path,'note'],e.note,'关系标注应为字符串。')
  const key=[e.from,e.to,e.kind].join(':')
  check(!edges.has(key),path,e,'相同类型的源模型和目标模型关系重复。')
  edges.add(key)
  if(e.kind===2){
   if(!parents.has(e.from))parents.set(e.from,[])
   parents.get(e.from).push(i)
  }
 }
 const visiting=new Set()
 function visit(id){
  visiting.add(id)
  for(const i of parents.get(id)||[]){
   const {to}=data.edges[i]
   check(!visiting.has(to),['data','edges',i,'to'],to,'泛化关系不能循环继承。')
   visit(to)
  }
  visiting.delete(id)
  parents.delete(id)
 }
 for(const id of ids)visit(id)
 for(const key of ['positions','logicalPositions','tablePositions']){
  if(data[key]===undefined)continue
  check(object(data[key]),['data',key],data[key],'布局应为对象。')
  for(const [id,p] of Object.entries(data[key])){
   const path=['data',key,id]
   check(ids.has(id)||key==='tablePositions'&&id===hub,path,id,'布局引用的模型不存在。')
   check(object(p),path,p,'布局坐标应为对象。')
   check(Number.isFinite(p.x),[...path,'x'],p.x,'X 坐标应为有限数值。')
   check(Number.isFinite(p.y),[...path,'y'],p.y,'Y 坐标应为有限数值。')
   for(const prop of Object.keys(p)){
    check(prop==='x'||prop==='y',[...path,prop],p[prop],'布局只支持 x、y 坐标。')
   }
  }
 }
 const normalizedData=normalizedModels?{...data,models:normalizedModels}:data
 if(data.relationTypes!==undefined){
  const path=['data','relationTypes']
  check(Array.isArray(data.relationTypes),path,data.relationTypes,'关系 type 配置应为数组。')
  const valid=new Set(relationshipGroups(normalizedData).flatMap(({from,to,fields})=>
   (fields.length?fields:[null]).map(ref=>relationTypeKey({from,to,field:ref?.note}))))
  const seen=new Set(),types=new Set(),encoder=new TextEncoder()
  for(const [i,entry] of data.relationTypes.entries()){
   const row=[...path,i]
   check(object(entry),row,entry,'关系 type 配置应为对象。')
   check(typeof entry.field==='string', [...row,'field'],entry.field,'字段名应为字符串，显式关系使用空字符串。')
   const key=relationTypeKey(entry)
   check(valid.has(key)&&!seen.has(key),row,entry,'映射不存在或重复。')
   check(typeof entry.type==='string'&&/^[\p{L}\p{N}_]+$/u.test(entry.type)&&encoder.encode(entry.type).length<=256,
    [...row,'type'],entry.type,'关系 type 只允许字母、数字和下划线，最长 256 字节。')
   check(!types.has(entry.type),[...row,'type'],entry.type,'关系 type 重复。')
   seen.add(key);types.add(entry.type)
  }
 }
 if(verifyTables){
  // 与导出 JSON 一致，忽略快照中的 undefined 属性和对象键顺序。
  const actual=value.database===undefined?undefined:JSON.parse(JSON.stringify(value.database))
  const expected=JSON.parse(JSON.stringify(tableSnapshot(normalizedData)))
  const difference=databaseDifference(actual,expected,['database'])
  if(difference)throw difference
 }
 return normalizedModels?{...value,data:normalizedData}:value
}

const excelMarker='ModelStudio 模型导入数据'
const isExcelImportMarker=cells=>cells.length===2&&cells[0]===excelMarker&&cells[1]==='1'
const excelSections=[
 ['领域',['领域名称']],
 ['模型',['模型标识','模型名称','所属领域','抽象类']],
 ['字段',['模型标识','字段名','字段类型','类型分类','集合','标记','VARCHAR 长度','非空']],
 ['显式关系',['源模型标识','目标模型标识','关系类型','多重性','标注']],
 ['主键与索引',['模型标识','主键字段','主键列名','联合索引（JSON 数组）']],
 ['画布布局',['视图','模型标识','X','Y']]
]
const excelRelationTypes=['关系 type',['源模型标识','目标模型标识','引用字段','type']]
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
 const definitions=[...excelSections]
 if(data.relationTypes?.length){
  definitions.push(excelRelationTypes)
  sections.push(data.relationTypes.map(({from,to,field,type})=>[from,to,field,type]))
 }
 return [
  {cells:[excelMarker,'1'],style:2},{cells:['版本名称',value.name]},
  ...definitions.flatMap(([label,headings],i)=>[
   {cells:excelHeading(label),style:1},{cells:headings,style:2},...sections[i].map(cells=>({cells}))
  ])
 ]
}
function packageFromWorkbook(rows){
 const start=rows.findIndex(row=>isExcelImportMarker(row.cells))
 if(start<0){
  const marker=rows.find(row=>row.cells[0]===excelMarker)
  if(marker)throw new Error(importIssue('Excel 第 '+marker.number+' 行（导入数据区标识）',marker.cells,'导入数据区标识应为 '+importPreview([excelMarker,'1'])+'。'))
  throw new Error('Excel 缺少受支持的模型导入数据区。请从 ModelStudio 重新导出 Excel 模板。')
 }
 const records=rows.slice(start+1).filter(row=>row.cells.length)
 const same=(a,b)=>a.length===b.length&&a.every((value,i)=>value===b[i])
 const versionRow=records.shift()
 if(versionRow?.cells[0]!=='版本名称'||versionRow.cells.length>2){
  throw new Error(importIssue('Excel 版本名称'+(versionRow?'（第 '+versionRow.number+' 行）':''),versionRow?.cells,'应依次填写「版本名称」标签和版本名称。'))
 }
 const name=versionRow.cells[1]??''
 function workbookIssue(row,label,heading,value,reason){
  return new Error(importIssue('Excel 第 '+row.number+' 行（'+label+'）'+(heading?' · '+heading:''),value,reason))
 }
 let cursor=0
 const definitions=records.some(row=>same(row.cells,excelHeading(excelRelationTypes[0])))?
  [...excelSections,excelRelationTypes]:excelSections
 const groups=definitions.map(([label,headings],i)=>{
  for(const [kind,expected] of [['区标题',excelHeading(label)],['表头',headings]]){
   const row=records[cursor++]
   if(!same(row?.cells||[],expected)){
    throw new Error(importIssue('Excel「'+label+'」'+kind+(row?'（第 '+row.number+' 行）':''),row?.cells,'应为 '+importPreview(expected)+'。'))
   }
  }
  const output=[]
  const next=definitions[i+1]?.[0]
  while(cursor<records.length&&!(next&&same(records[cursor].cells,excelHeading(next)))){
   const row=records[cursor++]
   if(row.cells.length>headings.length){
    const column=Math.max(headings.length,row.cells.findIndex((cell,j)=>j>=headings.length&&cell!==''))
    throw workbookIssue(row,label,'第 '+(column+1)+' 列',row.cells[column],'该列超出模板范围。')
   }
   const cells=headings.map((_,j)=>row.cells[j]??'')
   const issue=(column,reason)=>workbookIssue(row,label,headings[column],headings[column]?cells[column]:cells,reason)
   const require=(ok,column,reason)=>{if(!ok)throw issue(column,reason)}
   output.push({cells,require,issue})
  }
  return output
 })
 const [domainRows,modelRows,fieldRows,edgeRows,keyRows,layoutRows,relationTypeRows]=groups
 const domains=domainRows.map(({cells:[domain]})=>domain)
 const truth=(value,require,column)=>{
  require(value==='是'||value==='否',column,'请填写「是」或「否」。')
  return value==='是'
 }
 const models=[],byId=new Map(),byName=new Map()
 for(const {cells:[id,modelName,domain,abs],require} of modelRows){
  require(id&&!byId.has(id),0,'模型标识为空或重复。')
  require(modelName&&!byName.has(modelName),1,'模型名称为空或重复。')
  require(domains.includes(domain),2,'所属领域未定义。')
  const model={id,name:modelName,domain:domains.indexOf(domain),abs:truth(abs,require,3),fields:[]}
  models.push(model);byId.set(id,model);byName.set(modelName,model)
 }
 for(const {cells:[id,fieldName,type,category,many,mark,length,required],require} of fieldRows){
  require(byId.has(id),0,'模型标识未定义。')
  require(fieldName,1,'字段名不能为空。')
  require(['基础','模型引用'].includes(category),3,'请填写「基础」或「模型引用」。')
  const ref=category==='模型引用'
  // 导出的引用使用模型名称。优先查找原名，以保留名称本身包含集合后缀的模型。
  const elementType=ref&&byName.has(type)?undefined:collectionElementType(type)
  const base=elementType||type
  require(ref?byName.has(base):primitives.includes(base),2,'字段类型不受支持，或引用的模型不存在。')
  const isCollection=many===''&&elementType?true:truth(many,require,4)
  const field={name:fieldName,type:ref?'@'+byName.get(base).id:base,many:!!elementType||isCollection}
  if(mark){
   require(marks.includes(mark),5,'标记颜色无效。')
   field.mark=marks.indexOf(mark)
  }
  if(length){
   require(/^\d+$/.test(length)&&+length>0&&+length<=10485760,6,'VARCHAR 长度应为 1～10485760 的整数。')
   field.length=+length
  }
  if(required)field.required=truth(required,require,7)
  byId.get(id).fields.push(field)
 }
 const edges=edgeRows.map(({cells:[from,to,kind,mult,note],require})=>{
  require(byId.has(from),0,'源模型不存在。')
  require(byId.has(to),1,'目标模型不存在。')
  require(excelEdgeKinds.includes(kind),2,'请填写「组合」「依赖」或「泛化」。')
  return {from,to,kind:excelEdgeKinds.indexOf(kind),mult,note}
 })
 const data={models,edges}
 if(relationTypeRows)data.relationTypes=relationTypeRows.map(({cells:[from,to,field,type]})=>({from,to,field,type}))
 const configured=new Set()
 for(const {cells:[id,pk,keyName,value],require} of keyRows){
  require((byId.has(id)||id===hub)&&!configured.has(id),0,'模型标识未定义或配置重复。')
  let indexes
  try{indexes=JSON.parse(value)}catch{require(false,3,'联合索引需填写为 JSON 数组。')}
  require(Array.isArray(indexes),3,'联合索引需填写为 JSON 数组。')
  const config={pk,name:keyName,indexes}
  if(id===hub)data.relationKeys=config
  else byId.get(id).keys=config
  configured.add(id)
 }
 for(const {cells:[label,id,x,y],require} of layoutRows){
  const key=excelPositionKeys.find(([view])=>view===label)?.[1]
  require(key,0,'画布名称无效。')
  if(!id){
   require(!Object.hasOwn(data,key),0,'画布标记重复。')
   require(!x,2,'填写坐标前需要填写模型标识。')
   require(!y,3,'填写坐标前需要填写模型标识。')
   data[key]=Object.create(null)
   continue
  }
  require(data[key],0,'缺少该视图的画布标记。')
  require((byId.has(id)||key==='tablePositions'&&id===hub)&&!Object.hasOwn(data[key],id),1,'模型标识未定义或坐标重复。')
  require(x.trim()&&Number.isFinite(+x),2,'X 坐标应为有限数值。')
  require(y.trim()&&Number.isFinite(+y),3,'Y 坐标应为有限数值。')
  data[key][id]={x:+x,y:+y}
 }
 const result={format:packageFormat,name,domains,data}
 try{validatePackage(result,false)}catch(error){
  if(!(error instanceof PackageValidationError))throw error
  const [root,section,i,prop,j,field]=error.path
  const {reason}=error
  if(root==='name')throw workbookIssue(versionRow,'版本名称','',name,reason)
  if(root==='domains'&&domainRows[section])throw domainRows[section].issue(0,reason)
  if(section==='models'&&prop==='fields'){
   const row=fieldRows.filter(row=>row.cells[0]===models[i].id)[j]
   if(row)throw row.issue(['','name','type','','many','mark','length','required'].indexOf(field),reason)
  }
  if(section==='relationKeys'||section==='models'&&prop==='keys'){
   const row=keyRows.find(row=>row.cells[0]===(section==='relationKeys'?hub:models[i].id))
   const column=['','pk','name','indexes'].indexOf(section==='relationKeys'?i:j)
   if(row)throw row.issue(column,reason)
  }
  if(section==='models'&&modelRows[i])throw modelRows[i].issue(['id','name','domain','abs'].indexOf(prop),reason)
  if(section==='edges'&&edgeRows[i])throw edgeRows[i].issue(['from','to','kind','mult','note'].indexOf(prop),reason)
  if(section==='relationTypes'&&relationTypeRows?.[i])throw relationTypeRows[i].issue(['from','to','field','type'].indexOf(prop),reason)
  throw error
 }
 result.database=tableSnapshot(data)
 return result
}

export {
 parse,validatePackage,projectTables,tableSnapshot,preserveRelationTypes,createSQL,packageFormat,workbookRecords,packageFromWorkbook,
 // AI 建模规则与编辑器共用同一份定义，浏览器打包时不引入任何 Node 依赖。
 primitives,collectionElementType,marks,eligible,indexError,validKeyName,sqlName,hub,relations,uniqueName,
 PackageValidationError,importIssue,importPreview,modelPath
}
