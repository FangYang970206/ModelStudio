import { DatabaseSync } from 'node:sqlite'
import { readFileSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, validatePackage, packageFormat } from './model.mjs'

const root = dirname(fileURLToPath(import.meta.url))
const read = file => readFileSync(resolve(root,file), 'utf8')
const seed = parse(read('model.plantuml'))
// 组合为一个页面，使导出的 HTML 在离线环境也能编辑。
function page() {
  const code = ['model.mjs','workspace.js','editor.js','excel.js','excel-reader.js'].map(read).join('\n')
  return read('index.html').replace('/* styles */', () => read('editor.css')+read('studio.css'))
    .replace('/* app */', () => code+'\nstart()')
}
function fail(status,message) { throw Object.assign(new Error(message),{status}) }

function repository(file) {
  const sql = new DatabaseSync(file)
  sql.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS projects(
      id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS versions(
      id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id),
      name TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      content TEXT NOT NULL CHECK(json_valid(content)),
      UNIQUE(project_id,name)
    );
  `)
  function version(project,id) {
    const row=sql.prepare('SELECT id,name,revision,content FROM versions WHERE project_id=? AND id=?').get(project,id)
    if(!row)fail(404,'版本不存在')
    const {content,...meta}=row
    return {...meta,...JSON.parse(content)}
  }
  function save(project,id,{name,domains,data,revision}) {
    try { validatePackage({format:packageFormat,name,domains,data},false) }
    catch { fail(422,'模型、引用或索引配置无效') }
    const content=JSON.stringify({domains,data})
    if(id) {
      if(!Number.isSafeInteger(revision))fail(400,'缺少修订号')
      const result=sql.prepare('UPDATE versions SET name=?,content=?,revision=revision+1 WHERE project_id=? AND id=? AND revision=?')
        .run(name,content,project,id,revision)
      if(!result.changes)fail(409,'版本已在其他窗口更改，请先导出 JSON 备份，再刷新页面')
      return {revision:revision+1}
    }
    const added=sql.prepare('INSERT INTO versions(project_id,name,content) VALUES(?,?,?)').run(project,name,content)
    return version(project,added.lastInsertRowid)
  }
  function create({name,sample=false}) {
    if(typeof name!=='string'||!name.trim()||name.length>60)fail(422,'项目名称无效')
    sql.exec('BEGIN IMMEDIATE')
    try {
      const id=sql.prepare('INSERT INTO projects(name) VALUES(?)').run(name.trim()).lastInsertRowid
      save(id,null,{name:'V1',...(sample?seed:{domains:['默认域'],data:{models:[],edges:[]}})})
      sql.exec('COMMIT')
      return {id}
    } catch(error) { sql.exec('ROLLBACK');throw error }
  }
  const projects=()=>sql.prepare('SELECT id,name FROM projects ORDER BY id').all()
  if(!projects().length)create({name:'目标策略建模',sample:true})

  function api(method,path,body) {
    if(path==='/api/projects') {
      if(method==='GET')return projects()
      if(method==='POST')return create(body)
    }
    const match=/^\/api\/projects\/(\d+)\/versions(?:\/(\d+))?$/.exec(path)
    if(!match)fail(404,'接口不存在')
    const project=Number(match[1]),id=Number(match[2])
    if(!sql.prepare('SELECT 1 FROM projects WHERE id=?').get(project))fail(404,'项目不存在')
    if(method==='GET')return match[2] ? version(project,id) :
      sql.prepare('SELECT id,name,revision FROM versions WHERE project_id=? ORDER BY id').all(project)
    if((method==='POST'&&!match[2])||(method==='PUT'&&id))return save(project,id,body)
    fail(405,'不支持的操作')
  }
  return {api,close:()=>sql.close()}
}

export function studio(file) {
  const html=page(), store=repository(file)
  const server=createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('X-Frame-Options','DENY')
    res.setHeader('Content-Type','application/json; charset=utf-8')
    try {
      const host=req.headers.host
      if(!/^(localhost|127\.0\.0\.1):\d+$/.test(host) ||
        (req.headers.origin && req.headers.origin!=='http://'+host))fail(403,'仅支持本机同源访问')
      const path=req.url.split('?')[0]
      if(path==='/'&&req.method==='GET') {
        res.setHeader('Content-Type','text/html; charset=utf-8')
        return res.end(html)
      }
      let body
      if(req.method!=='GET'){
        if(req.headers['content-type']!=='application/json')fail(415,'请提交 JSON 数据')
        const chunks=[]
        let size=0
        for await(const chunk of req) {
          if((size+=chunk.length)>16*1024*1024)fail(413,'单个版本超出 16 MB')
          chunks.push(chunk)
        }
        try {body=JSON.parse(Buffer.concat(chunks))} catch {fail(400,'JSON 格式无效')}
        if(!body||typeof body!=='object')fail(400,'需要 JSON 对象')
      }
      res.end(JSON.stringify(store.api(req.method,path,body)))
    }catch(error){
      const duplicate=error.errcode===2067
      res.statusCode=duplicate?409:error.status||500
      if(res.statusCode===500)console.error('Request failed',error.code)
      res.end(JSON.stringify({message:duplicate?'项目或版本名称已存在':error.status?error.message:'数据服务异常'}))
    }
  })
  server.once('close',store.close)
  return server
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const directory=resolve(root,'data')
  mkdirSync(directory,{recursive:true})
  const port=Number(process.env.PORT||4317)
  studio(resolve(directory,'studio.sqlite')).listen(port,'127.0.0.1',()=>console.log('ModelStudio listening at http://127.0.0.1:'+port))
}
