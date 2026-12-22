const excelSizeLimit=64*1024*1024
function excelCheck(ok,message='Excel 工作簿结构无效或文件已损坏。'){
 if(!ok)throw new Error(message)
}
async function excelZip(file){
 excelCheck(file.size<=excelSizeLimit,'Excel 文件超过 64 MB。')
 const bytes=new Uint8Array(await file.arrayBuffer())
 const view=new DataView(bytes.buffer)
 const u16=at=>view.getUint16(at,true), u32=at=>view.getUint32(at,true)
 let end=bytes.length-22
 const earliest=Math.max(0,end-65535)
 while(end>=earliest&&(u32(end)!==0x06054b50||end+22+u16(end+20)!==bytes.length))end--
 excelCheck(end>=earliest&&u16(end+4)===0&&u16(end+6)===0&&u16(end+8)===u16(end+10))
 let cursor=u32(end+16)
 excelCheck(cursor+u32(end+12)===end)
 const decoder=new TextDecoder('utf-8',{fatal:true}), entries=new Map()
 for(let i=0;i<u16(end+10);i++){
  excelCheck(cursor+46<=end&&u32(cursor)===0x02014b50)
  const flags=u16(cursor+8), method=u16(cursor+10)
  const checksum=u32(cursor+16),packed=u32(cursor+20),size=u32(cursor+24),offset=u32(cursor+42)
  const nameEnd=cursor+46+u16(cursor+28)
  const next=nameEnd+u16(cursor+30)+u16(cursor+32)
  excelCheck(next<=end)
  const name=decoder.decode(bytes.subarray(cursor+46,nameEnd))
  excelCheck(!entries.has(name))
  entries.set(name,{flags,method,checksum,packed,size,offset})
  cursor=next
 }
 excelCheck(cursor===end)
 const directory=u32(end+16)
 let expanded=0
 return async name=>{
  const entry=entries.get(name)
  excelCheck(entry,'Excel 缺少必要的工作簿内容。')
  const {flags,method,checksum,packed,size,offset}=entry
  excelCheck(!(flags&1)&&(method===0||method===8),'Excel 使用了加密或不支持的压缩格式。')
  excelCheck((expanded+=size)<=excelSizeLimit,'Excel 工作簿解压后超过 64 MB。')
  excelCheck(offset+30<=directory&&u32(offset)===0x04034b50&&u16(offset+8)===method)
  const nameEnd=offset+30+u16(offset+26)
  const start=nameEnd+u16(offset+28)
  excelCheck(start+packed<=directory&&decoder.decode(bytes.subarray(offset+30,nameEnd))===name)
  const content=bytes.subarray(start,start+packed)
  if(method===0){
   excelCheck(content.length===size&&excelCRC(content)===checksum)
   return decoder.decode(content)
  }
  const reader=new Blob([content]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader()
  const decoded=new Uint8Array(size)
  let written=0
  try{
   for(;;){
    const {done,value}=await reader.read()
    if(done)break
    excelCheck(written+value.length<=size)
    decoded.set(value,written)
    written+=value.length
   }
  }finally{await reader.cancel()}
  excelCheck(written===size&&excelCRC(decoded)===checksum)
  return decoder.decode(decoded)
 }
}

const excelNodes=(node,name)=>[...node.getElementsByTagNameNS('*',name)]
function excelPath(from,target){
 excelCheck(target&&!/[:\\]/.test(target))
 const parts=target.startsWith('/')?[]:from.split('/').slice(0,-1)
 for(const part of target.split('/')){
  if(!part||part==='.')continue
  if(part==='..'){
   excelCheck(parts.length)
   parts.pop()
  }else parts.push(part)
 }
 return parts.join('/')
}
function excelCellText(node){
 const text=excelNodes(node,'t').filter(t=>t.parentElement.localName!=='rPh').map(t=>t.textContent).join('')
 return text.replace(/_x([0-9a-f]{4})_/gi,(_,hex)=>String.fromCharCode(parseInt(hex,16)))
}
async function readWorkbook(file){
 excelCheck(/\.xlsx$/i.test(file.name),'请选择 .xlsx 文件。')
 let rows
 try{
  const get=await excelZip(file)
  const xml=async(path,root)=>{
   const doc=new DOMParser().parseFromString(await get(path),'application/xml')
   excelCheck(!doc.doctype&&doc.documentElement.localName===root&&!excelNodes(doc,'parsererror').length)
   return doc
  }
  const rels=async path=>excelNodes(await xml(path,'Relationships'),'Relationship')
  const type=(r,kind)=>r.getAttribute('Type')?.endsWith('/'+kind)&&r.getAttribute('TargetMode')!=='External'
  const target=(from,r)=>excelPath(from,r?.getAttribute('Target'))
  const workbookPath=target('',(await rels('_rels/.rels')).find(r=>type(r,'officeDocument')))
  const sheets=excelNodes(await xml(workbookPath,'workbook'),'sheet')
  if(sheets.length!==1)throw new Error(importIssue('Excel 工作表',sheets.map(sheet=>sheet.getAttribute('name')),'工作簿应只包含一张「模型定义」工作表。'))
  const sheet=sheets[0]
  const sheetName=sheet.getAttribute('name')
  if(sheetName!=='模型定义')throw new Error(importIssue('Excel 工作表名称',sheetName,'工作表名称应为「模型定义」。'))
  const parts=workbookPath.split('/')
  parts.splice(parts.length-1,0,'_rels')
  const links=await rels(parts.join('/')+'.rels')
  const sheetId=[...sheet.attributes].find(attr=>attr.localName==='id'&&attr.namespaceURI)?.value
  const stringsLink=links.find(r=>type(r,'sharedStrings'))
  const strings=stringsLink?excelNodes(await xml(target(workbookPath,stringsLink),'sst'),'si').map(excelCellText):[]
  const sheetXML=await xml(target(workbookPath,links.find(r=>type(r,'worksheet')&&r.getAttribute('Id')===sheetId)),'worksheet')
  let inImportData=false
  rows=excelNodes(sheetXML,'row').map((row,i)=>{
   const number=row.getAttribute('r')||i+1
   const cells=[]
   let next=0
   for(const cell of row.children){
    if(cell.localName!=='c')continue
    const address=cell.getAttribute('r')
    const column=address?.match(/^([A-Z]{1,3})[1-9]\d*$/)?.[1]
    excelCheck(!address||column)
    const index=column?[...column].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0)-1:next
    excelCheck(index>=next&&index<16384)
    next=index+1
    const kind=cell.getAttribute('t')
    const v=excelNodes(cell,'v')[0]?.textContent||''
    const formula=excelNodes(cell,'f')[0]
    if(formula||kind==='e'){
     if(!inImportData)continue
     const location='Excel 第 '+number+' 行 · '+(address||('第 '+(index+1)+' 列'))
     throw new Error(importIssue(location,formula?'='+formula.textContent:v,'请用文本或数值替换公式或错误值。'))
    }
    excelCheck(kind!=='s'||/^\d+$/.test(v)&&+v<strings.length)
    const value=kind==='inlineStr'?excelCellText(cell):kind==='s'?strings[+v]:v
    if(value!=='')cells[index]=value
   }
   const values=Array.from(cells,value=>value??'')
   if(isExcelImportMarker(values))inImportData=true
   return {number,cells:values}
  })
 }catch(error){
  if(error.message.startsWith('Excel'))throw error
  throw new Error('Excel 工作簿结构无效或文件已损坏。')
 }
 return packageFromWorkbook(rows)
}
