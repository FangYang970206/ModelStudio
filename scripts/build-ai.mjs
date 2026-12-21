// 独立打包 AI 面板。输出到被 .gitignore 忽略的 output/ai，不触碰离线导出或主编辑器脚本。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import * as esbuild from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outdir = path.join(root, 'output', 'ai')

function publishBuild(result) {
  const assets = new Map(result.outputFiles.map(file => [path.basename(file.path), file.contents]))
  const files = ['assistant.css', 'assistant.js']
  if (!files.every(name => assets.has(name))) throw new Error('AI 面板没有生成入口脚本或样式。')
  const hashes = files.map(name => [name, createHash('sha256').update(assets.get(name)).digest('hex')])
  const version = createHash('sha256').update(JSON.stringify(hashes)).digest('hex').slice(0, 16)
  const manifest = { entry: 'assistant.js', css: 'assistant.css', files, version, builtAt: new Date().toISOString() }
  const publishFiles = [...files, 'manifest.json']
  const buildId = randomUUID()
  assets.set('manifest.json', JSON.stringify(manifest, null, 2))
  try {
    for (const name of publishFiles) fs.writeFileSync(path.join(outdir, name + '.' + buildId + '.tmp'), assets.get(name), { flag: 'wx' })
    // 发布清单前先替换两项资产，读者始终可以取得完整文件。
    for (const name of publishFiles) fs.renameSync(path.join(outdir, name + '.' + buildId + '.tmp'), path.join(outdir, name))
  } finally {
    for (const name of publishFiles) fs.rmSync(path.join(outdir, name + '.' + buildId + '.tmp'), { force: true })
  }
  return files
}

export async function buildAi({ silent = false, watch = false } = {}) {
  fs.mkdirSync(outdir, { recursive: true })
  const options = {
    entryPoints: [path.join(root, 'ai', 'client', 'main.jsx')],
    outdir, entryNames: 'assistant', assetNames: 'assets/[name]-[hash]', write: false, bundle: true, format: 'esm', platform: 'browser',
    target: ['es2022'], jsx: 'automatic', minify: !watch && process.env.AI_BUILD_DEBUG !== '1', sourcemap: process.env.AI_BUILD_DEBUG === '1' ? 'inline' : false, legalComments: 'none',
    define: { 'process.env.NODE_ENV': '"production"' }, logLevel: silent ? 'silent' : 'info', color: false
  }
  if (watch) {
    const manifestPlugin = {
      name: 'ai-manifest',
      setup(build) {
        build.onEnd(result => {
          if (result.errors.length) { console.error('AI 面板构建失败', result.errors.length); return }
          publishBuild(result)
          if (!silent) console.log('AI 面板已重建 ' + new Date().toISOString())
        })
      }
    }
    const context = await esbuild.context({ ...options, plugins: [manifestPlugin] })
    await context.watch()
    if (!silent) console.log('正在监听 ai/client/**/*；输出目录 output/ai')
    return context
  }
  const result = await esbuild.build(options)
  if (result.errors.length) throw new Error('AI 面板构建失败。')
  const files = publishBuild(result)
  if (!silent) console.log('AI 面板已构建到 output/ai：' + files.join('、'))
  return result
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try { await buildAi({ watch: process.argv.includes('--watch') }) }
  catch (error) { console.error(error.message || error); process.exitCode = 1 }
}
