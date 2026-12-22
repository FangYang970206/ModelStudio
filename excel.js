// 使用不压缩的 ZIP 条目封装 SpreadsheetML，离线导出无需加载外部脚本。
function excelCRC(bytes){
 let crc=-1
 for(const b of bytes){
  crc^=b
  for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0xedb88320:0)
 }
 return ~crc>>>0
}
function zip(files){
 const bytes=new TextEncoder(),parts=[],directory=[]
 let offset=0
 function header(...values){
  const a=[]
  for(const [v,n] of values)for(let i=0;i<n;i++)a.push((v>>>(8*i))&255)
  return new Uint8Array(a)
 }
 for(const [path,xml] of Object.entries(files)){
  const name=bytes.encode(path),data=bytes.encode(xml)
  const meta=[[20,2],[0,2],[0,2],[0,2],[33,2],[excelCRC(data),4],[data.length,4],[data.length,4],[name.length,2],[0,2]]
  const local=header([0x04034b50,4],...meta)
  parts.push(local,name,data)
  directory.push(header([0x02014b50,4],[20,2],...meta,[0,2],[0,2],[0,2],[0,4],[offset,4]),name)
  offset+=local.length+name.length+data.length
 }
 const count=directory.length/2
 return new Blob([...parts,...directory,header([0x06054b50,4],[0,4],[count,2],[count,2],[directory.reduce((s,a)=>s+a.length,0),4],[offset,4],[0,2])],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'})
}
// 在同一张工作表中保留模型、物理列和索引，关联说明写入 Excel 单元格批注。
const excelXML=value=>esc(String(value)
 // 转义字面量的下划线，保留大小写，也覆盖共用下划线的相邻序列。
 .replace(/_(?=x[0-9a-f]{4})/gi,'_x005F_')
 .replace(/[\x00-\x08\x0b-\x0d\x0e-\x1f\ufffe\uffff]/g,ch=>'_x'+ch.charCodeAt(0).toString(16).padStart(4,'0')+'_'))
function noteFiles(notes,ss){
 const comments=notes.map(({ref,text})=>'<comment ref="'+ref+'" authorId="0"><text><t xml:space="preserve">'+excelXML(text)+'</t></text></comment>').join('')
 const shapes=notes.map(({x,y,text},i)=>{
  const height=Math.min(400,Math.max(90,text.split('\n').length*32))
  return '<v:shape id="_x0000_s'+(1025+i)+'" type="#_x0000_t202" style="position:absolute;margin-left:65pt;margin-top:4pt;width:340pt;height:'+height+'pt;z-index:1;visibility:hidden" fillcolor="#ffffe1" o:insetmode="auto">'+
   '<v:fill color2="#ffffe1"/><v:shadow on="t" color="black" obscured="t"/><v:path o:connecttype="none"/><v:textbox style="mso-direction-alt:auto"><div style="text-align:left"/></v:textbox>'+
   '<x:ClientData ObjectType="Note"><x:MoveWithCells/><x:SizeWithCells/><x:AutoFill>False</x:AutoFill><x:Row>'+y+'</x:Row><x:Column>'+x+'</x:Column></x:ClientData></v:shape>'
 }).join('')
 return {
  'xl/comments1.xml':'<comments xmlns="'+ss+'"><authors><author>ModelStudio</author></authors><commentList>'+comments+'</commentList></comments>',
  'xl/drawings/notes.vml':'<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202" path="m,l,21600r21600,l21600,xe"><v:stroke joinstyle="miter"/><v:path gradientshapeok="t" o:connecttype="rect"/></v:shapetype>'+shapes+'</xml>'
 }
}
function workbook(){
 const rows=[],merges=[],notes=[]
 function row(values,style,merge=false){
  const n=rows.length+1
  if(merge)merges.push('<mergeCell ref="A'+n+':E'+n+'"/>')
  const cells=values.map((v,i)=>'<c r="'+String.fromCharCode(65+i)+n+'" s="'+style+'" t="inlineStr"><is><t xml:space="preserve">'+excelXML(v)+'</t></is></c>').join('')
  rows.push('<row r="'+n+'" ht="'+(merge?26:21)+'" customHeight="1">'+cells+'</row>')
 }
 const {tables,mappings}=projectTables(db)
 const note=(x,text)=>notes.push({ref:String.fromCharCode(65+x)+rows.length,x,y:rows.length-1,text})
 const explain=r=>r.source.name+'.'+r.source.pk+' → t_relation.source_id，t_relation.target_id → '+r.target.name+'.'+r.target.pk+'（type = '+r.type+'）'
 function structure(t){
  row(['数据库表　'+t.name],1,true)
  row(['列名','数据库类型','约束','模型字段 / 用途','非空'],2)
  const related=mappings.filter(r=>r.source===t||r.target===t)
  for(const c of t.columns){
   row([c.name,c.type,c.pk?'PRIMARY KEY':c.required?'NOT NULL':'',c.field?.name||c.description||'运行时 UUID',c.required?'是':'否'],3+(c.field?.mark||0))
   if(c.pk&&related.length)note(0,related.map(explain).join('\n'))
   if(t.id===hub&&!c.pk)note(0,c.name==='type'?'由关系类型区分源表与目标表，详见下方关系映射。':c.name==='source_id'?'存放源表主键值。按 type 选择对应源表。':'存放目标表主键值。按 type 选择对应目标表。')
  }
  for(const i of t.indexes)row([indexLabel(i)],3,true)
 }
 row([project.name+'　/　'+active().name+'　/　'+db.models.length+' 个模型'],1,true)
 row(['导入时请编辑本页下方的「模型导入数据」区。点击前往。'],2,true)
 for(const m of db.models){
  row([],0)
  const alias=!m.id.startsWith('new')&&m.id!==m.name?'　原始标识符 '+m.id:''
  row([m.name+'　·　'+domains[m.domain]+'　·　'+(m.abs?'抽象类':'类')+'　·　'+m.fields.length+' 个字段'+alias],1,true)
  row(['字段名','字段类型','类型分类','集合','标记'],2)
  if(!m.fields.length)row(['未定义字段'],3,true)
  for(const f of m.fields){
   const mark=f.mark||0
   row([f.name,typeName(f),f.type.startsWith('@')?'模型引用':'基础',f.many?'是':'否',marks[mark]],3+mark)
  }
  const edges=db.edges.filter(e=>e.from===m.id)
  if(edges.length){
   row(['显式关系','目标模型','多重性','标注',''],2)
   for(const e of edges)row([kinds[e.kind],by(e.to).name,e.mult,e.note,''],3)
  }
  structure(tables.get(m.id))
 }
 row([],0)
 structure(tables.get(hub))
 row(['关系映射　·　通过 t_relation 关联源表和目标表'],1,true)
 row(['type','源表','源主键','目标表','目标主键'],2)
 for(const r of mappings){
  row([r.type,r.source.name,r.source.pk,r.target.name,r.target.pk],3)
  note(0,explain(r)+(r.ref?'\n模型字段 '+r.source.model.name+'.'+r.ref.note:''))
 }
 row([],0)
 const importStart=rows.length+1
 const recordStyle=3+fills.length
 for(const record of workbookRecords(active()))row(record.cells,record.style??recordStyle)
 const schema='http://schemas.openxmlformats.org/', ss=schema+'spreadsheetml/2006/main',rel=schema+'officeDocument/2006/relationships'
 const types='application/vnd.openxmlformats-officedocument.spreadsheetml.'
 const rels=items=>'<Relationships xmlns="'+schema+'package/2006/relationships">'+items.map(([kind,path],i)=>'<Relationship Id="r'+i+'" Type="'+rel+'/'+kind+'" Target="'+path+'"/>').join('')+'</Relationships>'
 const palette=['234475','E1EAF8',...fills]
 const bg=palette.map(c=>'<fill><patternFill patternType="solid"><fgColor rgb="FF'+c+'"/><bgColor indexed="64"/></patternFill></fill>').join('')
 const xf=palette.map((_,i)=>'<xf numFmtId="0" fontId="'+(i===0?1:i===1?2:0)+'" fillId="'+(i+2)+'" borderId="0" xfId="0" applyFill="1" applyFont="1" applyAlignment="1"><alignment vertical="center" indent="1" horizontal="left" shrinkToFit="1"/></xf>').join('')
 const styles='<styleSheet xmlns="'+ss+'">'+
  '<fonts count="3"><font><sz val="11"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="12"/></font><font><b/><sz val="11"/></font></fonts>'+
  '<fills count="'+(palette.length+2)+'"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'+bg+'</fills>'+
  '<borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'+
  '<cellXfs count="'+(palette.length+2)+'"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'+xf+
  '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>'+
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'
 const cols=[40,34,21,34,21,16,17,12].map((w,i)=>'<col min="'+(i+1)+'" max="'+(i+1)+'" width="'+w+'" customWidth="1"/>').join('')
 const files={
  '[Content_Types].xml':'<Types xmlns="'+schema+'package/2006/content-types"><Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/><Override PartName="/xl/comments1.xml" ContentType="'+types+'comments+xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="'+types+'sheet.main+xml"/><Override PartName="/xl/worksheets/models.xml" ContentType="'+types+'worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="'+types+'styles+xml"/></Types>',
  '_rels/.rels':rels([['officeDocument','xl/workbook.xml']]),
  'xl/workbook.xml':'<workbook xmlns="'+ss+'" xmlns:r="'+rel+'"><sheets><sheet name="模型定义" sheetId="1" r:id="r0"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels':rels([['worksheet','worksheets/models.xml'],['styles','styles.xml']]),
  'xl/styles.xml':styles,
  ...noteFiles(notes,ss),
  'xl/worksheets/_rels/models.xml.rels':rels([['comments','../comments1.xml'],['vmlDrawing','../drawings/notes.vml']]),
  'xl/worksheets/models.xml':'<worksheet xmlns="'+ss+'" xmlns:r="'+rel+'"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><sheetViews><sheetView workbookViewId="0" showGridLines="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>'+cols+'</cols><sheetData>'+rows.join('')+'</sheetData><mergeCells count="'+merges.length+'">'+merges.join('')+'</mergeCells><hyperlinks><hyperlink ref="A2" location="\'模型定义\'!A'+importStart+'"/></hyperlinks><pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/><legacyDrawing r:id="r1"/></worksheet>'
 }
 return zip(files)
}
$('#export').onclick=()=>{
 const a=document.createElement('a')
 a.href=URL.createObjectURL(workbook());a.download=(project.name+'-'+active().name).replace(/[\\/:*?"<>|]/g,'_')+'.xlsx';a.click()
 setTimeout(()=>URL.revokeObjectURL(a.href),30000)
}
$('#exportSQL').onclick=exportSQL
