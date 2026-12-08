#!/usr/bin/env node
/*
 * Issue #20 回归测试：六幕能源科普导览（src/tour-sgls.js / src/tour-sgls.css）
 *
 * 覆盖：
 *   1. 源码静态约束：严格 IIFE、无顶层 import / export、无 script 结束标签、
 *      无 document 时只导出场景数据（Node 无头安全）
 *   2. 六幕脚本：幕数、标题 / 正文 / 高亮 / 时长齐全，工位引用全部落在 9 大工位内，
 *      六幕合起来覆盖全部 9 个工位，标题不重复
 *   3. URL 开关：?tour=1 自动播放、?mode=video 进入纯净视频模式（.sgls-video-mode）
 *   4. 样式：括号配对、离线安全（无 @import / 外链）、导览与纯净视频所需选择器齐全
 *
 * 直接运行：node tests/tour-sgls.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const tourSrc = fs.readFileSync(path.join(root, 'src', 'tour-sgls.js'), 'utf8')
const tourCss = fs.readFileSync(path.join(root, 'src', 'tour-sgls.css'), 'utf8')

const STATION_IDS = [
  'wind_gen', 'solar_gen', 'bess_grid', 'electrolyzer', 'h2_storage',
  'asu_n2', 'haber_bosch', 'nh3_storage', 'outbound_export',
]

/** 无 document 的沙箱：与浏览器一样按「先挂 FactorySkill、再检查 document」的顺序执行。 */
function loadTour() {
  const ctx = { console }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  vm.runInContext(tourSrc, ctx, { filename: 'src/tour-sgls.js' })
  return ctx.FactorySkill.SglsTour
}

test('源码静态检查：严格 IIFE、无顶层 import/export、无 script 结束标签、无 document 安全跳过', () => {
  assert.ok(!/<\/script/i.test(tourSrc), '不得出现 script 结束标签')
  tourSrc.split(/\r?\n/).forEach((line, i) => {
    assert.ok(!/^\s*(?:import|export)\b/.test(line), `第 ${i + 1} 行出现顶层 import/export：${line.trim()}`)
  })
  assert.match(tourSrc, /'use strict'/, '缺少 use strict')
  assert.match(tourSrc, /^;\(function \(root\) \{/m, '必须是 IIFE 包裹')
  assert.match(tourSrc, /FS\.SglsTour/, '必须挂到 FactorySkill.SglsTour')
  assert.match(tourSrc, /if \(!root\.document\) return/, '无 document 时必须提前返回')
  assert.doesNotThrow(() => new vm.Script(tourSrc, { filename: 'tour-sgls.js' }), '源码无法编译')
})

test('六幕脚本：字段齐全、工位引用合法且覆盖全部 9 大工位', () => {
  const Tour = loadTour()
  assert.ok(Tour, 'FactorySkill.SglsTour 未挂载')
  assert.ok(Array.isArray(Tour.scenes), 'scenes 应为数组')
  assert.equal(Tour.scenes.length, 6, `应正好 6 幕，实际 ${Tour.scenes.length}`)

  const titles = new Set()
  const covered = new Set()
  Tour.scenes.forEach((scene, i) => {
    const where = `第 ${i + 1} 幕`
    assert.ok(typeof scene.title === 'string' && scene.title.length >= 4, `${where} 缺少标题`)
    assert.ok(/[一-龥]/.test(scene.title), `${where} 标题应为中文`)
    assert.ok(!titles.has(scene.title), `${where} 标题重复：${scene.title}`)
    titles.add(scene.title)
    assert.ok(typeof scene.body === 'string' && scene.body.length >= 20, `${where} 正文字数不足`)
    assert.ok(typeof scene.highlight === 'string' && scene.highlight.length > 0, `${where} 缺少高亮提示`)
    assert.ok(Number.isFinite(scene.seconds) && scene.seconds >= 4 && scene.seconds <= 30,
      `${where} 时长异常：${scene.seconds}`)
    assert.ok(Array.isArray(scene.stations), `${where} stations 应为数组`)
    for (const id of scene.stations) {
      assert.ok(STATION_IDS.includes(id), `${where} 引用了未知工位 "${id}"`)
      covered.add(id)
    }
  })

  assert.deepEqual(Array.from(covered).sort(), STATION_IDS.slice().sort(), '六幕应覆盖全部 9 大工位')
  // 第一幕是全景总览（不聚焦工位），最后一幕是双向协同对比
  assert.equal(Tour.scenes[0].stations.length, 0, '第一幕应为全景总览')
  assert.ok(Tour.scenes[1].stations.includes('wind_gen') && Tour.scenes[1].stations.includes('solar_gen'),
    '第二幕应讲风光昼夜互补')
  assert.ok(Tour.scenes[5].seconds >= Tour.scenes[1].seconds, '最后一幕的对比展示应不短于单场景')
})

test('URL 开关与交互：?tour=1 自动播放、?mode=video 进入纯净视频模式', () => {
  assert.match(tourSrc, /query\.get\('tour'\) === '1'/, '应支持 ?tour=1')
  assert.match(tourSrc, /query\.get\('mode'\) === 'video'/, '应支持 ?mode=video')
  assert.match(tourSrc, /sgls-video-mode/, '纯净视频模式应切到 .sgls-video-mode')
  assert.match(tourSrc, /window\.factory\.tour|app\.tour = \{/, '应向 window.factory 暴露 tour 控制 API')
  for (const key of ['start', 'stop', 'go', 'next', 'prev', 'setVideoMode', 'getState']) {
    assert.ok(new RegExp(`\\b${key}\\b`).test(tourSrc), `tour API 缺少 ${key}`)
  }
  assert.match(tourSrc, /data-tour="start"/, '缺少「开始科普」按钮')
  assert.match(tourSrc, /data-tour="video"/, '缺少纯净视频模式按钮')
  assert.match(tourSrc, /__film/, '录制模式下应挂到 __film 逐帧推进')
})

test('src/tour-sgls.css：括号配对、离线安全、导览与纯净视频选择器齐全', () => {
  assert.ok(tourCss.length > 800, 'CSS 过短')
  assert.equal((tourCss.match(/\{/g) || []).length, (tourCss.match(/\}/g) || []).length, '花括号不配对')
  assert.equal((tourCss.match(/\(/g) || []).length, (tourCss.match(/\)/g) || []).length, '圆括号不配对')
  assert.ok(!/@import/.test(tourCss), '不得使用 @import')
  assert.ok(!/url\(\s*['"]?https?:/i.test(tourCss), '不得引用外链资源')
  assert.ok(!/<\/style/i.test(tourCss), '不得出现 style 闭合标签')
  for (const sel of ['.sgls-tour', '.sgls-tour-card', '.sgls-tour-controls', '.sgls-tour-energy', '.sgls-video-mode']) {
    assert.ok(tourCss.includes(sel), `缺少选择器 ${sel}`)
  }
})
