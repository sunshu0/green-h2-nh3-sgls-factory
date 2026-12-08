#!/usr/bin/env node
// node scripts/build.mjs <spec.js> [out.html]
// Writes ONE self-contained HTML file: three.js, the runtime, the styles and
// the spec are all inlined, so the page opens from disk with no server and no
// network. Default output: <spec dir>/<spec id>.html
//
// Issue #15：
//   - 内联顺序由下面 INLINE_ORDER 一张表固定（改顺序只能改这张表），
//     并在写盘前逐项校验「实际出现的先后次序 = 表里的先后次序」；
//   - 目标目录不存在时自动 mkdir -p（dist/ 首次生成不会因为缺目录而失败）；
//   - 写盘前做离线自包含自检：0 个外部 <script src>、0 个 <link href>、
//     0 个外部 @import url(...)、脚本块里没有未转义的 </script>。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadSpecFile } from './lib.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.join(here, '..')
const [specPath, outArg] = process.argv.slice(2)
if (!specPath) { console.error('usage: node scripts/build.mjs <spec.js> [out.html]'); process.exit(2) }
const specSrc = fs.readFileSync(specPath, 'utf8')
const { spec, plan } = loadSpecFile(path.resolve(specPath)) // validates the spec and sizes the line before writing anything
const out = outArg || path.join(path.dirname(specPath), `${spec.id || 'factory'}.html`)
const read = (p) => fs.readFileSync(path.join(rootDir, p), 'utf8')
const readOpt = (p) => {
  const full = path.join(rootDir, p)
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : ''
}
const js = (s) => s.replace(/<\/script/gi, '<\\/script')
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

/*
 * 内联顺序（Issue #15 冻结）。kind = style 进 <head>，kind = script 进 <body> 末尾。
 * required = false 的文件缺失时静默跳过（保证只有 runtime 的旧 spec 仍可打包）。
 * `@spec` 是被打包的 spec.js 本身。
 */
const INLINE_ORDER = [
  { kind: 'style', file: 'runtime/hud.css', required: true },
  { kind: 'style', file: 'src/hud-sgls.css', required: false },
  { kind: 'style', file: 'src/controls-sgls.css', required: false },
  { kind: 'style', file: 'src/tour-sgls.css', required: false },

  { kind: 'script', file: 'vendor/three.bundle.js', required: true },
  { kind: 'script', file: 'runtime/des.js', required: true },
  { kind: 'script', file: 'runtime/look.js', required: true },
  { kind: 'script', file: 'runtime/kit.js', required: true },
  { kind: 'script', file: 'src/kit-wind-solar.js', required: false },
  { kind: 'script', file: 'src/kit-bess-grid.js', required: false },
  { kind: 'script', file: 'src/kit-h2-n2.js', required: false },
  { kind: 'script', file: 'src/kit-nh3-export.js', required: false },
  { kind: 'script', file: 'src/kit-tokens.js', required: false },
  { kind: 'script', file: 'runtime/world.js', required: true },
  { kind: 'script', file: 'src/world-sgls.js', required: false },
  { kind: 'script', file: 'runtime/app.js', required: true },
  { kind: 'script', file: 'src/sgls-energy.js', required: true },
  { kind: 'script', file: '@spec', required: true },
  { kind: 'script', file: 'src/hud-sgls.js', required: false },
  { kind: 'script', file: 'src/controls-sgls.js', required: false },
  { kind: 'script', file: 'src/tour-sgls.js', required: false },
]

const inlined = [] // 实际内联进去的条目（按出现顺序），供顺序校验与日志
const styleBlocks = []
const scriptBlocks = []
for (const entry of INLINE_ORDER) {
  if (entry.file === '@spec') {
    scriptBlocks.push(`<script>\n${js(specSrc)}\n</script>\n`)
    inlined.push({ kind: 'script', file: entry.file, tag: scriptBlocks[scriptBlocks.length - 1] })
    continue
  }
  const src = entry.required ? read(entry.file) : readOpt(entry.file)
  if (!src) continue
  if (entry.kind === 'style') {
    if (/<\/style/i.test(src)) throw new Error(`${entry.file} 含有未转义的 </style，会截断内联样式块`)
    styleBlocks.push(`<style>${src}</style>\n`)
  } else {
    scriptBlocks.push(`<script>${js(src)}</script>\n`)
  }
  inlined.push({ kind: entry.kind, file: entry.file, tag: (entry.kind === 'style' ? styleBlocks : scriptBlocks).at(-1) })
}

const desc = `${spec.prompt}: a live discrete event simulation of ${spec.title}, built with the Factory Skill.`
const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(spec.title)}</title>
<meta name="description" content="${esc(desc)}">
<meta name="generator" content="Factory Skill (MIT)">
${styleBlocks.join('')}</head>
<body>
${scriptBlocks.join('')}</body>
</html>
`

/* ---- 写盘前自检（Issue #15）--------------------------------------- */

/** 实际出现的先后次序必须与 INLINE_ORDER 完全一致。 */
function assertOrder() {
  let cursor = 0
  for (const item of inlined) {
    const at = html.indexOf(item.tag, cursor)
    if (at < 0) throw new Error(`内联顺序校验失败：${item.file} 没有按预期顺序出现`)
    cursor = at + item.tag.length
  }
}

/** 产物必须完全离线自包含（file:// 直接可开）。 */
function assertOffline() {
  const external = [
    [/<script\b[^>]*\ssrc\s*=/i, '外部 <script src>'],
    [/<link\b[^>]*\shref\s*=/i, '外部 <link href>'],
    [/@import\s+url\s*\(/i, '外部 @import url(...)'],
    [/<(?:img|iframe|video|audio|source|embed|object)\b[^>]*\ssrc\s*=\s*["']?\s*(?:https?:)?\/\//i, '外部媒体 src'],
  ]
  for (const [re, label] of external) {
    if (re.test(html)) throw new Error(`产物不是离线自包含：发现 ${label}`)
  }
  // js() 已把源码里所有 </script 转义成 <\/script，所以成品里出现的 </script
  // 只能是我们自己写的块结束符；多一个就说明有未转义的闭合标签会截断脚本块。
  const closes = (html.match(/<\/script\s*>/gi) || []).length
  if (closes !== scriptBlocks.length) {
    throw new Error(`产物里有未转义的 </script>：块结束符 ${closes} 个、脚本块 ${scriptBlocks.length} 个`)
  }
}

assertOrder()
assertOffline()

fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }) // Issue #15：dist/ 不存在时自动创建
fs.writeFileSync(out, html)
console.log(`wrote ${out} (${(html.length / 1024).toFixed(0)} KB): ${plan.stations.length} stations, ${plan.stations.reduce((a, s) => a + s.servers, 0)} machines/slots, demand ${Math.round(plan.perDay)} ${spec.product?.unit || 'units'}/day`)
console.log(`  inlined ${styleBlocks.length} style + ${scriptBlocks.length} script blocks, offline self-contained, order verified`)
