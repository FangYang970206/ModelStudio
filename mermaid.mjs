import {primitives,collectionElementType,uniqueName,eligible,hub,packageFormat,validatePackage,tableSnapshot,PackageValidationError,importIssue,modelPath} from './model.mjs'

// Mermaid 图本身定义模型、字段和关系。注释只保存图语法无法表达的 ModelStudio 数据。
const mermaidMarker='%% ModelStudio/v1 '
const mermaidLayouts=['positions','logicalPositions','tablePositions']
const mermaidExtensions=/\.(?:mmd|mermaid)$/i
const mermaidIdentifier='([\\p{L}\\p{N}_-]+|`[^`]+`)'
const mermaidEntity=String.raw`("[^"]+"|[\p{L}\p{N}_-]+)`
const mermaidClassRelation=new RegExp(
 '^'+mermaidIdentifier+String.raw`\s*(?:"([^"]*)"\s*)?(<\|--|--\|>|\*--|--\*|o--|--o|-->|<--|\.\.>|<\.\.|\.\.\|>|<\|\.\.|--|\.\.)\s*(?:"([^"]*)"\s*)?`+
 mermaidIdentifier+String.raw`\s*(?::\s*(.*))?$`,'u')
const mermaidErRelation=new RegExp(
 '^'+mermaidEntity+String.raw`\s+(\|\||\|o|\}[o|])\s*(--|\.\.)\s*(\|\||o\||[o|]\{)\s+`+
 mermaidEntity+String.raw`\s*:\s*(.+)$`,'u')
const mermaidClassDeclaration=new RegExp(
 '^class\\s+'+mermaidIdentifier+String.raw`(?:~[^\n]+?~)?(?:\s*\["([^"]*)"\])?(?:::+[\w-]+)?\s*(?:<<([^>]+)>>\s*)?(?:\{\s*(.*))?$`,'u')
const mermaidErDeclaration=new RegExp('^'+mermaidEntity+String.raw`(?:\s*\[("[^"]+"|[^\]]+)\])?\s*(?:\{\s*(.*))?$`,'u')
const mermaidMember=new RegExp('^'+mermaidIdentifier+String.raw`\s*:\s*(.+)$`,'u')
const mermaidAnnotation=new RegExp(String.raw`^<<([^>]+)>>\s+`+mermaidIdentifier+'$','u')
const mermaidReverse=new Set(['<|--','<|..','--*','--o','<--','<..'])
const mermaidMultiplicity=new Map([['',''],['1','1'],['0..1','0..1'],['0..*','0..*'],['1..*','1..*'],['*','0..*'],['n','0..*'],['many','0..*'],['0..n','0..*'],['1..n','1..*']])
const mermaidStringLength=/^(string|n?varchar|char)\((\d+)\)$/i
const mermaidDecimalPrecision=/^(numeric|decimal)\(\d+(?:,\s*\d+)?\)$/i
const mermaidPrimitive=new Map([
 ...primitives.map(type=>[type.toLowerCase(),type]),
 ['str','string'],['text','string'],['uuid','string'],['char','string'],['varchar','string'],
 ['nvarchar','string'],['bool','boolean'],['integer','int'],['smallint','int'],['bigint','long'],
 ['real','float'],['number','decimal'],['numeric','decimal'],['timestamp','datetime'],
 ['timestamptz','datetime'],['jsonb','json']
])
// Mermaid 的 #数字; 实体转义可以保留引号、括号、换行等图语法字符。
const mermaidEscape=(value,token=false)=>value.replace(token?/[^\p{L}\p{N}\p{M}_.-]/gu:/[^\p{L}\p{N}\p{M}_. -]/gu,c=>'#'+c.codePointAt(0)+';')
const mermaidUnescape=value=>value.replace(/#(\d+);/g,(match,code)=>+code<=0x10ffff?String.fromCodePoint(+code):match)
const mermaidUnquote=value=>value.startsWith('"')&&value.endsWith('"')||value.startsWith('`')&&value.endsWith('`')?value.slice(1,-1):value

function createMermaid({name,domains,data}){
 const aliases=new Map(data.models.map(m=>[m.id,'Model_'+m.id]))
 const metadata={name,domains,models:data.models.map(({id,domain,keys,fields})=>({
  id,domain,keys,fields:fields.flatMap(({name,mark,length,required})=>
   mark===undefined&&length===undefined&&required===undefined?[]:[{name,mark,length,required}])
 })),relationKeys:data.relationKeys,relationTypes:data.relationTypes}
 for(const key of mermaidLayouts)metadata[key]=data[key]
 const lines=['classDiagram',mermaidMarker+JSON.stringify(metadata).replace(/\u2028|\u2029/g,c=>'\\u'+c.charCodeAt(0).toString(16))]
 if(!data.models.length)lines.push('    direction TB')
 for(const model of data.models){
  const alias=aliases.get(model.id)
  lines.push('    class '+alias+'["'+mermaidEscape(model.name)+'"]')
  if(model.abs)lines.push('    <<abstract>> '+alias)
  for(const field of model.fields){
   const type=field.type.startsWith('@')?aliases.get(field.type.slice(1)):mermaidEscape(field.type,true)
   lines.push('    '+alias+' : +'+(field.many?'List~'+type+'~':type)+' '+mermaidEscape(field.name,true))
  }
 }
 for(const {from,to,kind,mult,note} of data.edges){
  const label=mermaidEscape(note).replace(/^ +| +$/g,spaces=>'#32;'.repeat(spaces.length))
  lines.push('    '+aliases.get(from)+' '+['*--','..>','--|>'][kind]+' '+
   (mult?'"'+mult+'" ':'')+aliases.get(to)+(note?' : '+label:''))
 }
 return lines.join('\n')+'\n'
}

function mermaidField(text,isEr,fail){
 let name,type,primary=false
 if(isEr){
  const match=/^(\S+)\s+(\S+?)(?:\s+((?:PK|FK|UK)(?:\s*,\s*(?:PK|FK|UK))*))?(?:\s+"[^"]*")?$/.exec(text)
  if(!match)fail('实体字段应使用「类型 字段名」')
  ;[,type,name]=match
  primary=match[3]?.split(/\s*,\s*/).includes('PK')??false
 }else{
  text=text.replace(/^[+#~\-]\s*/,'').replace(/[$*]$/,'').trim()
  const colon=/^([^:]+?)\s*:\s*(.+)$/.exec(text)
  const typed=/^(\S+)\s+(.+)$/.exec(text)
  if(colon)[,name,type]=colon
  else if(/^[^\s()]+\([^)]*\)(?:\s+\S+)?$/.test(text)&&
   !mermaidStringLength.test(typed?.[1])&&!mermaidDecimalPrecision.test(typed?.[1]))return
  else if(typed)[,type,name]=typed
  else [name,type]=[text,'string']
 }
 if(!name)fail('字段名不能为空')
 type=mermaidUnescape(type.trim())
 const elementType=/^(?:List|Array|Set|Collection)[~<](.+)[~>]$/i.exec(type)?.[1]||collectionElementType(type)
 if(elementType)type=elementType.trim()
 return {name:mermaidUnescape(name.trim()),type,many:!!elementType,primary}
}

function packageFromMermaid(source,fallbackName){
 const lines=source.split(/\r\n?|\n/)
 const declarations=new Map(),edgeRecords=[],namespaces=[]
 const lineIssue=(index,reason,field)=>new Error(importIssue('Mermaid 第 '+(index+1)+' 行'+(field?' · '+field:''),lines[index],reason))
 let diagram,metadata,metadataLine,block,blockLine,inFrontmatter=false
 for(const [index,raw] of lines.entries()){
  let line=raw.trim()
  const fail=(message,field)=>{throw lineIssue(index,message+'。',field)}
  if(!diagram&&line==='---'){inFrontmatter=!inFrontmatter;continue}
  if(inFrontmatter||!line)continue
  if(line.startsWith(mermaidMarker)){
   if(diagram!=='classDiagram'||metadata)fail('ModelStudio 注释的位置或数量无效')
   try{metadata=JSON.parse(line.slice(mermaidMarker.length))}
   catch{fail('ModelStudio 注释不是有效的 JSON')}
   if(!metadata||typeof metadata!=='object'||Array.isArray(metadata))fail('ModelStudio 注释应为 JSON 对象','ModelStudio 注释')
   if(!Array.isArray(metadata.models))fail('模型注释应为数组','ModelStudio 注释 · models')
   if(!Array.isArray(metadata.domains))fail('领域注释应为数组','ModelStudio 注释 · domains')
   metadataLine=index
   continue
  }
  if(line.startsWith('%%'))continue
  if(!diagram){
   if(!/^(?:classDiagram|erDiagram)$/.test(line))fail('请选择 classDiagram 类图或 erDiagram 实体关系图')
   diagram=line
   continue
  }
  const isEr=diagram==='erDiagram'
  // 分号是语句结尾。数字实体转义中的分号属于字段或标签。
  if(!/#\d+;$/.test(line))line=line.replace(/;$/,'').trimEnd()
  const getModel=token=>{
   const id=mermaidUnescape(mermaidUnquote(token))
   if(!declarations.has(id))declarations.set(id,{alias:id,name:id,domain:namespaces.at(-1)?.name||'默认域',line:index,abs:false,fields:[]})
   return declarations.get(id)
  }
  const addField=(model,member)=>{
   const annotation=/^<<([^>]+)>>$/.exec(member)
   if(!isEr&&annotation){model.abs||=/^(?:abstract|interface)$/i.test(annotation[1]);return}
   const field=mermaidField(member,isEr,fail)
   if(field)model.fields.push({...field,fail,line:index})
  }
  if(block){
   if(line==='}')block=undefined
   else addField(block,line)
   continue
  }
  if(/^(?:accTitle|accDescr)\s*:/.test(line))continue
  const namespace=!isEr&&/^namespace\s+([\p{L}\p{N}_.-]+)(?:\["([^"]+)"\])?\s*\{$/u.exec(line)
  if(namespace){
   namespaces.push({name:mermaidUnescape(namespace[2]||namespace[1]),line:index})
   continue
  }
  if(line==='}'&&namespaces.length){namespaces.pop();continue}
  const relation=(isEr?mermaidErRelation:mermaidClassRelation).exec(line)
  if(relation){
   const [,left,leftMult,arrow,rightMult,right,rawNote='']=relation
   const a=getModel(left),b=getModel(right)
   const reverse=!isEr&&mermaidReverse.has(arrow)
   const kind=isEr?Number(arrow==='..'):arrow.includes('|')?2:/[*o]/.test(arrow)?0:1
   const mult=isEr?{'||':'1','o|':'0..1','o{':'0..*','|{':'1..*'}[rightMult]:
    mermaidMultiplicity.get(((reverse?leftMult:rightMult)||'').trim().toLowerCase())
   if(mult===undefined)fail('不支持此关系基数','多重性')
   const note=mermaidUnescape(isEr?mermaidUnquote(rawNote):rawNote)
   edgeRecords.push({from:reverse?b:a,to:reverse?a:b,kind,mult,note,line:index})
   continue
  }
  const annotation=!isEr&&mermaidAnnotation.exec(line)
  if(annotation){
   getModel(annotation[2]).abs||=/^(?:abstract|interface)$/i.test(annotation[1])
   continue
  }
  const member=!isEr&&mermaidMember.exec(line)
  if(member){addField(getModel(member[1]),member[2]);continue}
  if(/^(?:direction\s+(?:TB|TD|BT|LR|RL)$|(?:note|style|classDef|cssClass|click|callback|link)\s+[^\s{])/.test(line))continue
  const declaration=(isEr?mermaidErDeclaration:mermaidClassDeclaration).exec(line)
  if(!declaration)fail('无法识别此模型、字段或关系语句')
  const [,alias,label,stereotype,body]=isEr?[...declaration.slice(0,3),undefined,declaration[3]]:declaration
  const model=getModel(alias)
  if(label){
   model.name=mermaidUnescape(mermaidUnquote(label.trim()))
   model.line=index
  }
  if(namespaces.length)model.domain=namespaces.at(-1).name
  model.abs||=/^(?:abstract|interface)$/i.test(stereotype||'')
  if(body===undefined)continue
  if(body.endsWith('}')){
   if(body.slice(0,-1).trim())addField(model,body.slice(0,-1).trim())
  }else{
   if(body)fail('请将字段移到下一行')
   block=model
   blockLine=index
  }
 }
 if(!diagram)throw new Error('Mermaid 文件缺少图类型声明。')
 if(block||namespaces.length)throw lineIssue(block?blockLine:namespaces.at(-1).line,'模型或命名空间缺少结束花括号。')

 const modelMetadata=new Map()
 for(const [i,entry] of (metadata?.models||[]).entries()){
  const path='ModelStudio 注释 · models['+i+']'
  const check=(ok,field,value,reason)=>{
   if(!ok)throw new Error(importIssue('Mermaid 第 '+(metadataLine+1)+' 行 · '+path+field,value,reason))
  }
  check(entry&&typeof entry==='object'&&!Array.isArray(entry),'',entry,'模型注释应为对象。')
  check(typeof entry.id==='string'&&!modelMetadata.has('Model_'+entry.id),'.id',entry.id,'模型标识无效或重复。')
  check(Number.isInteger(entry.domain)&&metadata.domains[entry.domain],'.domain',entry.domain,'所属领域索引无效。')
  check(Array.isArray(entry.fields),'.fields',entry.fields,'字段注释应为数组。')
  modelMetadata.set('Model_'+entry.id,entry)
 }
 const domains=[...(metadata?.domains||[])]
 const usedIds=new Set([...declarations.keys()].flatMap(alias=>modelMetadata.has(alias)?[modelMetadata.get(alias).id]:[]))
 const nativeIds=new Set()
 for(const alias of declarations.keys()){
  if(!modelMetadata.has(alias)&&/^\w+$/.test(alias)&&!(alias in Object.prototype)&&!usedIds.has(alias)){
   usedIds.add(alias)
   nativeIds.add(alias)
  }
 }
 for(const model of declarations.values()){
  const extra=modelMetadata.get(model.alias)
  const domain=extra?domains[extra.domain]:model.domain
  if(!domains.includes(domain))domains.push(domain)
  model.domain=domains.indexOf(domain)
  model.id=extra?.id??(nativeIds.has(model.alias)?model.alias:uniqueName(usedIds,'Model',63))
 }
 const declared=[...declarations.values()]
 const byName=new Map(declared.map(m=>[m.name,m]))
 const models=declared.map(({id,alias,name,domain,abs,fields:records})=>{
  const extra=modelMetadata.get(alias)
  const fieldInfo=new Map((extra?.fields||[]).map(f=>[f?.name,f]))
  const fields=records.map(({type,name,many,fail})=>{
   const lengthMatch=mermaidStringLength.exec(type)
   const base=lengthMatch?.[1]||type.replace(mermaidDecimalPrecision,'$1')
   const ref=diagram==='classDiagram'&&!primitives.includes(base)&&(declarations.get(base)||byName.get(base))
   const primitive=primitives.includes(base)?base:mermaidPrimitive.get(base.toLowerCase())
   if(!ref&&!primitive)fail('字段「'+name+'」使用了不支持的类型「'+type+'」','字段类型')
   const field={name,type:ref?'@'+ref.id:primitive,many}
   if(lengthMatch)field.length=Number(lengthMatch[2])
   const info=fieldInfo.get(name)
   for(const key of ['mark','length','required'])if(info?.[key]!==undefined)field[key]=info[key]
   return field
  })
  const model={id,name,domain,abs,fields}
  if(extra?.keys!==undefined)model.keys=extra.keys
  const primary=fields.filter((f,i)=>records[i].primary)
  if(primary.length===1&&eligible(primary[0]))model.keys={pk:primary[0].name,name:'id',indexes:[]}
  return model
 })
 const data={models,edges:edgeRecords.map(({from,to,kind,mult,note})=>({from:from.id,to:to.id,kind,mult,note}))}
 if(metadata?.relationKeys!==undefined)data.relationKeys=metadata.relationKeys
 if(metadata?.relationTypes!==undefined)data.relationTypes=metadata.relationTypes
 const ids=new Set(models.map(m=>m.id))
 for(const key of mermaidLayouts){
  const layout=metadata?.[key]
  if(layout===undefined)continue
  if(!layout||typeof layout!=='object'||Array.isArray(layout)){
   throw new Error(importIssue('Mermaid 第 '+(metadataLine+1)+' 行 · ModelStudio 注释 · '+key,layout,'布局注释应为对象。'))
  }
  data[key]=Object.fromEntries(Object.entries(layout).filter(([id])=>ids.has(id)||key==='tablePositions'&&id===hub))
 }
 const value={format:packageFormat,name:metadata?.name??(fallbackName?.trim().slice(0,40)||'Mermaid'),domains:domains.length?domains:['默认域'],data}
 try{validatePackage(value,false)}catch(error){
  if(!(error instanceof PackageValidationError))throw error
  const [root,section,i,prop,j,field]=error.path
  const model=section==='models'?declared[i]:undefined
  const extra=modelMetadata.get(model?.alias)
  const fieldRecord=prop==='fields'?model?.fields[j]:undefined
  const fieldInfo=extra?.fields.find(f=>f?.name===fieldRecord?.name)
  const path=modelPath(error.path)
  const fromMetadata=metadataLine!==undefined&&(root!=='data'||section==='relationKeys'||section==='relationTypes'||mermaidLayouts.includes(section)||
   extra&&(prop==='id'||prop==='keys'||fieldInfo?.[field]!==undefined))
  if(fromMetadata){
   throw new Error(importIssue('Mermaid 第 '+(metadataLine+1)+' 行 · ModelStudio 注释 · '+path,error.value,error.reason))
  }
  const line=fieldRecord?.line??model?.line??(section==='edges'?edgeRecords[i]?.line:undefined)
  if(line!==undefined)throw lineIssue(line,error.reason,path)
  throw error
 }
 value.database=tableSnapshot(data)
 return value
}

async function readMermaid(file){
 if(!mermaidExtensions.test(file.name))throw new Error('请选择 .mmd 或 .mermaid 文件。')
 return packageFromMermaid(await file.text(),file.name.replace(mermaidExtensions,''))
}

export {createMermaid,packageFromMermaid,readMermaid}
