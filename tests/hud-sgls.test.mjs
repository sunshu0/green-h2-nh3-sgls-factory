#!/usr/bin/env node
/*
 * Issue #13 源网荷储实时监控 HUD 回归测试（src/hud-sgls.js / src/hud-sgls.css）
 * Issue #21 同步：#19 科普化中文词表与 wind_gen / solar_gen / bess_grid 实时活跃度。
 *
 * 覆盖：
 *   1. 脚本语义：IIFE、无顶层 import/export、无脚本闭合标签、挂载 FactorySkill.SglsHud
 *   2. Node 无头安全：无 document 时只挂纯函数，不触碰 DOM、不启动定时器
 *   3. CSS 完整性：非空、括号配对、离线安全、配色变量与必需选择器齐全
 *   4. 原生 HUD 中文化字典：标题/标签/状态/动态模板逐条比对，且幂等
 *   4b. buildStationUtilization：源/网三行由能量引擎驱动，夜间光伏 0 %、无假阻塞
 *   5. 真实 SGLS 引擎 normal / clear_windy / calm_night 各 96 步（24 h）：
 *      视图模型全程无 NaN、功率平衡两侧占比合计 100 %、SOC 夹在 10~90 %、
 *      累计外送与液氨外输单调不减
 *   6. 视图模型不改入参、可 JSON 序列化
 *   7. 空快照 / 缺字段的容错（全 0 且无 NaN）
 *   8. buildTrendSeries：24 h 趋势折线坐标合法、刻度齐全、乱序输入自动排序
 *   9. 场景联动：大风日外送显著高于夜间无风低谷，低谷下网显著高于大风日
 *  10. 与 Issue #14 的接口：控制面板插槽 ID、refresh / slot / snapshot 句柄
 *
 * 直接运行：node tests/hud-sgls.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const hudPath = path.join(root, 'src', 'hud-sgls.js')
const cssPath = path.join(root, 'src', 'hud-sgls.css')
const energyPath = path.join(root, 'src', 'sgls-energy.js')
const specPath = path.join(root, 'src', 'spec.js')

const hudSrc = fs.readFileSync(hudPath, 'utf8')
const cssSrc = fs.readFileSync(cssPath, 'utf8')
const energySrc = fs.readFileSync(energyPath, 'utf8')
const specSrc = fs.readFileSync(specPath, 'utf8')

const STEP_SEC = 900 // 15 min，一天 96 步
const STEPS_PER_DAY = 96
const SCENARIOS = ['normal', 'clear_windy', 'calm_night']

/** 模拟浏览器加载顺序：sgls-energy.js → hud-sgls.js → spec.js（define 只收集 spec） */
function loadEnv() {
  const ctx = { console }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  vm.runInContext(energySrc, ctx, { filename: energyPath })
  const before = vm.runInContext('typeof document', ctx)
  vm.runInContext(hudSrc, ctx, { filename: hudPath })
  let spec = null
  ctx.FactorySkill.define = (s) => { spec = s }
  vm.runInContext(specSrc, ctx, { filename: specPath })
  return { ctx, spec, documentType: before }
}

let cached = null
function env() {
  if (!cached) cached = loadEnv()
  return cached
}

function hud() {
  return env().ctx.FactorySkill.SglsHud
}

function sgls() {
  return env().ctx.FactorySkill.SGLS
}

/** 递归断言：数字有限、字符串不含 NaN/Infinity/undefined、null 允许（缺省值） */
function assertNoNaN(value, where) {
  if (value === null) return
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${where} 不是有限数：${value}`)
    return
  }
  if (typeof value === 'string') {
    assert.ok(!/NaN|Infinity|undefined/.test(value), `${where} 含非法片段：${value}`)
    return
  }
  if (typeof value === 'boolean') return
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoNaN(v, `${where}[${i}]`))
    return
  }
  if (typeof value === 'object') {
    for (const k of Object.keys(value)) assertNoNaN(value[k], `${where}.${k}`)
    return
  }
  assert.fail(`${where} 出现不可序列化字段：${typeof value}`)
}

function sumPct(items) {
  return items.reduce((a, it) => a + it.pct, 0)
}

function assertBalance(vm, where) {
  assert.equal(vm.supply.items.length, 4, `${where} 供给侧应有 4 段`)
  assert.equal(vm.demand.items.length, 5, `${where} 负荷侧应有 5 段`)
  for (const it of vm.supply.items.concat(vm.demand.items)) {
    assert.ok(it.pct >= 0 && it.pct <= 100, `${where} ${it.key} 占比越界：${it.pct}`)
    assert.ok(it.mw >= 0, `${where} ${it.key} 功率为负：${it.mw}`)
    assert.ok(it.label && /[一-龥]/.test(it.label), `${where} ${it.key} 缺少中文标签`)
    assert.match(it.width, /^\d+(\.\d+)?%$/, `${where} ${it.key} width 非法：${it.width}`)
  }
  if (vm.supply.totalMW > 1e-9) {
    assert.ok(Math.abs(sumPct(vm.supply.items) - 100) < 0.02, `${where} 供给占比合计 ${sumPct(vm.supply.items)}`)
  }
  if (vm.demand.totalMW > 1e-9) {
    assert.ok(Math.abs(sumPct(vm.demand.items) - 100) < 0.02, `${where} 负荷占比合计 ${sumPct(vm.demand.items)}`)
  }
  assert.ok(vm.scaleMW >= Math.max(vm.supply.totalMW, vm.demand.totalMW) - 1e-6, `${where} 刻度小于两侧总量`)
}

function runScenario(name, desSnapshot) {
  const { spec, ctx } = env()
  const H = ctx.FactorySkill.SglsHud
  const engine = ctx.FactorySkill.SGLS.createSglsEngine(spec, { scenario: name })
  const samples = []
  const views = []
  for (let i = 0; i < STEPS_PER_DAY; i += 1) {
    const snap = engine.step((i + 1) * STEP_SEC, desSnapshot)
    const summary = engine.getSummary()
    const view = H.buildViewModel(snap, summary, desSnapshot, { parameters: engine.getParameters() })
    samples.push(snap)
    views.push({ snap, summary, view })
  }
  return { engine, samples, views }
}

/* ------------------------------------------------------------------ 1 */
test('脚本语义：IIFE、无顶层 import/export、无脚本闭合标签、挂载 FactorySkill.SglsHud', () => {
  assert.ok(hudSrc.length > 6000, 'hud-sgls.js 过短')
  assert.ok(!/^\s*(import|export)\s/m.test(hudSrc), '不得出现顶层 import/export')
  assert.ok(!/<\/script/i.test(hudSrc), '不得出现脚本闭合标签')
  assert.match(hudSrc, /^;\(function \(root\) \{/m, '必须以 IIFE 包裹')
  assert.ok(hudSrc.includes("(root.FactorySkill = root.FactorySkill || {})"), '必须先兜底 FactorySkill')
  assert.ok(hudSrc.includes('FS.SglsHud'), '必须挂到 FactorySkill.SglsHud')

  const H = hud()
  assert.equal(typeof H.buildViewModel, 'function')
  assert.equal(typeof H.buildTrendSeries, 'function')
  assert.equal(typeof H.translateText, 'function')
  assert.equal(typeof H.refresh, 'function')
  assert.equal(typeof H.slot, 'function')
  assert.equal(H.SLOT_ID, 'sgls-controls-slot', 'Issue #14 插槽 ID 必须稳定')
  assert.match(hudSrc, /id="sgls-controls-slot"/, '模板里必须有控制面板插槽容器')
  assert.ok(hudSrc.includes('latestSnapshot'), '必须回写 FactorySkill.SGLS.latestSnapshot')
  assert.ok(hudSrc.includes('style="left:10%"') && hudSrc.includes('style="left:90%"'), 'SOC 条必须有 10 % / 90 % 边界刻度')
  assert.ok(hudSrc.includes('<div class="sgls-panel sgls-strip"'), '必须提供折叠后的紧凑摘要条')
  assert.ok(hudSrc.includes('sgls-toggle'), '必须有折叠/展开按钮')
  assert.ok(hudSrc.includes('activeEngine'), '必须登记 FactorySkill.SGLS.activeEngine')
  assert.ok(hudSrc.includes('window.factory.sim') || hudSrc.includes('app.sim'), '必须从 app.sim 取实时时间')
})

/* ------------------------------------------------------------------ 2 */
test('Node 无头安全：无 document 时只挂纯函数', () => {
  const { ctx, documentType } = env()
  assert.equal(documentType, 'undefined', '沙箱里不应有 document')
  const H = ctx.FactorySkill.SglsHud
  assert.equal(H.isMounted(), false, 'Node 环境不得挂载 DOM')
  assert.equal(H.slot(), null)
  assert.equal(H.refresh(), null, 'Node 下 refresh 应安全返回 null')
  assert.equal(H.engine(), null)
})

/* ------------------------------------------------------------------ 3 */
test('src/hud-sgls.css：非空、括号配对、离线安全、配色与选择器齐全', () => {
  assert.ok(cssSrc.length > 1500, 'CSS 过短')
  assert.equal((cssSrc.match(/\{/g) || []).length, (cssSrc.match(/\}/g) || []).length, '花括号不配对')
  assert.equal((cssSrc.match(/\(/g) || []).length, (cssSrc.match(/\)/g) || []).length, '圆括号不配对')
  assert.ok(!/@import/.test(cssSrc), '不得使用 @import')
  assert.ok(!/url\(\s*['"]?https?:/i.test(cssSrc), '不得引用外链资源')
  assert.ok(!/<\/style/i.test(cssSrc), '不得出现 style 闭合标签')

  const selectors = [
    '#sgls-monitor', '.sgls-panel', '.sgls-head', '.sgls-bal-track', '.sgls-seg',
    '.sgls-legend', '.sgls-soc-track', '.sgls-soc-fill', '.sgls-soc-tick', '.sgls-badge',
    '.sgls-kpis', '.sgls-kpi', '.sgls-spark', '.sgls-axis', '.sgls-strip',
    '.is-collapsed', '.sgls-slot', '@media', 'prefers-reduced-motion',
  ]
  for (const sel of selectors) assert.ok(cssSrc.includes(sel), `缺少选择器 ${sel}`)

  const tones = ['wind', 'solar', 'bessDischarge', 'bessCharge', 'gridImport', 'chem', 'external', 'gridExport', 'curtail']
  for (const tone of tones) {
    assert.ok(cssSrc.includes(`--sgls-${tone}:`), `缺少配色变量 --sgls-${tone}`)
    assert.ok(cssSrc.includes(`.sgls-tone-${tone}`), `缺少配色类 .sgls-tone-${tone}`)
  }
  assert.ok(/\.sgls-soc-tick\s*\{/.test(cssSrc), 'SOC 边界刻度（10 % / 90 %）必须有样式')
  assert.ok(/\.sgls-soc-tick b\s*\{/.test(cssSrc), 'SOC 边界刻度需要有数字标签样式')
})

/* ------------------------------------------------------------------ 4 */
test('原生 HUD 中文化字典：标题/标签/状态/动态模板 + 幂等', () => {
  const T = hud().translateText
  const exact = [
    // Issue #19：右侧面板按源网荷储科普口径命名，不再用离散制造业黑话
    ['Throughput', '绿氨日产'],
    ['Takt', '单吨耗时'],
    ['WIP', '系统存量'],
    ['Lead time', '转化周期'],
    ['Bottleneck', '瓶颈工位'],
    // Issue #19：左上角 factory-skill 水印
    ['Factory skill', '能源科普沙盘'],
    ['FACTORY SKILL', '能源科普沙盘'],
    ['measuring', '评估中…'],
    ['Forecasting…', '预测中…'],
    ['Machines', '设备台数'],
    ['Cycle time', '节拍时间'],
    ['Buffer', '缓冲区'],
    ['busy', '运行'],
    ['blocked', '阻塞'],
    ['starved', '缺料'],
    ['down', '故障'],
    ['paused', '已暂停'],
    ['min', '分钟'],
    ['close', '关闭'],
    ['no more floor space', '没有更多场地了'],
    ['click a station to change it · drag to orbit', '点击工位调整参数 · 拖动旋转视角'],
    ['Forecast, 3 production days, same engine:', '预测（3 个生产日 · 同引擎）：'],
    ['tank', '塔罐'],
    // src/kit-*.js 的专属 3D 模型 machine 代号（检查器首行显示）
    ['wind_turbine', '风机机组'],
    ['export_terminal', '外送装车枢纽'],
  ]
  for (const [en, zh] of exact) assert.equal(T(en), zh, `「${en}」应译作「${zh}」`)

  const dynamic = [
    ['58 % of target', '58 % 目标达成'],
    ['target 120 / day', '目标 120 / 天'],
    ['t NH3 / day', '吨氨 / 天'],
    [' t NH3/day, bottleneck ', ' 吨氨/天 · 瓶颈 '],
    ['last 57 min', '最近 57 分钟'],
    ['last 4 h', '最近 4 小时'],
    // Issue #19：班次改为日间 / 夜间（06:00–18:59 日间）
    ['day 3 · 14:20 · shift A', '第 3 天 · 14:20 · 日间'],
    ['day 3 · 06:00 · shift A', '第 3 天 · 06:00 · 日间'],
    ['day 3 · 18:59 · shift C', '第 3 天 · 18:59 · 日间'],
    ['day 3 · 19:00 · shift C', '第 3 天 · 19:00 · 夜间'],
    ['day 3 · 03:20 · shift C', '第 3 天 · 03:20 · 夜间'],
    ['14:20 · paused', '14:20 · 已暂停'],
    ['87 % busy · 2 % down · 20 machines', '运行 87 % · 停机 2 % · 20 台'],
    ['12.3 s', '12.3 秒'],
    ['0.6 h', '0.6 小时'],
    ['MTBF 2,000 h · MTTR 2,160 min · failures so far 0', '平均无故障 2,000 h · 平均修复 2,160 min · 累计故障 0 次'],
    // Issue #19：良率 / 报废 → 收率 / 工艺损耗
    ['yield 99.0 % · scrapped 4', '收率 99.0 % · 工艺损耗 4 单元'],
    ['tank · batch 2', '塔罐 · 批量 2'],
    ['tank · 3 units inside each', '塔罐 · 每台容 3 件'],
    ['tank · batch 2 · 3 units inside each', '塔罐 · 批量 2 · 每台容 3 件'],
    ['CEIL(120 t NH3/day x 375 s / (86400 s x 0.85)) = 2', '向上取整(120 吨氨/天 × 375 s / (86400 s × 0.85)) = 2'],
    // 原生 HUD 用 &nbsp; 拼句子，必须照样命中（回归：曾经因为只折叠首个空白串漏译）
    ['click a station to change it \u00A0\u00B7\u00A0 drag to orbit', '点击工位调整参数 · 拖动旋转视角'],
  ]
  for (const [en, zh] of dynamic) assert.equal(T(en), zh, `「${en}」应译作「${zh}」`)

  // 数字、纯中文、单位原样保留；重复翻译结果不变（幂等）
  for (const keep of ['120', '87 %', 't NH3', '源网荷储实时监控', 'MW', '2x']) {
    assert.equal(T(keep), keep, `「${keep}」不应被改写`)
  }
  for (const text of ['Throughput', 'day 3 · 14:20 · shift A', 'day 3 · 03:20 · shift C', ' t NH3/day, bottleneck ', 'CEIL(120 t NH3/day x 375 s / (86400 s x 0.85)) = 2']) {
    const once = T(text)
    assert.equal(T(once), once, `「${text}」翻译不幂等：${once}`)
  }
  assert.equal(T(''), '')
  assert.equal(T(null), null)
})

/* ------------------------------------------------------------------ 4b */
test('Issue #19 工位活跃度：wind_gen / solar_gen / bess_grid 由能量引擎驱动', () => {
  const H = hud()
  assert.equal(typeof H.buildStationUtilization, 'function', '必须导出 buildStationUtilization（纯函数）')

  const params = {
    windInstalledMW: 120, solarInstalledMW: 66.7,
    bessChargeMaxMW: 40, bessDischargeMaxMW: 40,
    maxGridExportMW: 60, maxGridImportMW: 50,
  }
  const assertUtil = (util, where) => {
    for (const id of ['wind_gen', 'solar_gen', 'bess_grid']) {
      const u = util[id]
      assert.ok(u, `${where}: 缺少 ${id}`)
      for (const k of ['busy', 'blocked', 'starved', 'down']) {
        assert.ok(Number.isFinite(u[k]) && u[k] >= 0 && u[k] <= 1, `${where}.${id}.${k} 越界：${u[k]}`)
      }
      assert.match(u.u, /^\d+%$/, `${where}.${id} 百分比文本非法：${u.u}`)
      assert.ok(typeof u.title === 'string' && u.title.length > 0, `${where}.${id} 缺少 title`)
      // 源/网工位不再出现假阻塞：橙条只允许出现在风电行的弃风弃光
      if (id !== 'wind_gen') assert.equal(u.blocked, 0, `${where}.${id} 不应有阻塞橙条`)
    }
    return util
  }

  // 夜间无风：三行全部 0%，光伏明确「休眠」，不留任何假阻塞
  const night = assertUtil(H.buildStationUtilization({
    windMW: 0, solarMW: 0, curtailmentMW: 0,
    bessChargeMW: 0, bessDischargeMW: 0, gridExportMW: 0, gridImportMW: 0,
  }, params), '夜间')
  for (const id of ['wind_gen', 'solar_gen', 'bess_grid']) {
    assert.equal(night[id].u, '0%', `夜间 ${id} 应为 0%`)
    assert.equal(night[id].busy, 0, `夜间 ${id} 绿条应清零`)
  }
  assert.ok(night.solar_gen.title.includes('夜间休眠'), `夜间光伏应标注休眠：${night.solar_gen.title}`)

  // 白天：绿条 = 实际出力 / 装机；储能升压站取储能功率与并网潮流的较大占比
  const day = assertUtil(H.buildStationUtilization({
    windMW: 76.8, solarMW: 30.2, curtailmentMW: 0,
    bessChargeMW: 12, bessDischargeMW: 0, gridExportMW: 0, gridImportMW: 8,
  }, params), '白天')
  assert.equal(day.wind_gen.u, '64%', '76.8 / 120 MW 应为 64%')
  assert.equal(day.solar_gen.u, '45%', '30.2 / 66.7 MW 应为 45%')
  assert.equal(day.bess_grid.u, '30%', 'max(12/40, 8/50) 应为 30%')
  assert.ok(Math.abs(day.wind_gen.busy - 76.8 / 120) < 1e-4, '风电 busy 口径不符')

  // 弃风弃光：只有 curtailmentMW > 0.5 才出现橙条，且绿条 + 橙条不超过 100 %
  const curtail = assertUtil(H.buildStationUtilization({
    windMW: 110, solarMW: 0, curtailmentMW: 20,
    bessChargeMW: 0, bessDischargeMW: 0, gridExportMW: 35, gridImportMW: 0,
  }, params), '弃电')
  assert.ok(curtail.wind_gen.blocked > 0, '弃电时风电应有橙条')
  assert.ok(curtail.wind_gen.busy + curtail.wind_gen.blocked <= 1 + 1e-9, '绿条 + 橙条不应超过 100%')
  const tiny = assertUtil(H.buildStationUtilization({ windMW: 60, curtailmentMW: 0.4 }, params), '微弃电')
  assert.equal(tiny.wind_gen.blocked, 0, '弃电 < 0.5 MW 不应画橙条')

  // 缺参数 / 空快照：回落默认装机，绝不产生 NaN
  const bare = assertUtil(H.buildStationUtilization(null, null), '空快照')
  assert.equal(bare.wind_gen.u, '0%')
  assert.equal(bare.solar_gen.u, '0%')
  assert.equal(bare.bess_grid.u, '0%')
  const noParams = assertUtil(H.buildStationUtilization({ windMW: 60, solarMW: 33.35, bessDischargeMW: 20 }, {}), '缺参数')
  assert.equal(noParams.wind_gen.u, '50%', '默认风电装机 120 MW')
  assert.equal(noParams.solar_gen.u, '50%', '默认光伏交流装机 66.7 MW')
  assert.equal(noParams.bess_grid.u, '50%', '默认储能功率 40 MW')

  // 真实引擎 24 h：每一帧都有限、口径与快照一致，夜间光伏恒为 0 %
  const { spec, ctx } = env()
  const engine = ctx.FactorySkill.SGLS.createSglsEngine(spec, { scenario: 'calm_night' })
  let sawNightSolar = false
  for (let i = 0; i < STEPS_PER_DAY; i += 1) {
    const snap = engine.step((i + 1) * STEP_SEC)
    const p = engine.getParameters()
    const util = assertUtil(H.buildStationUtilization(snap, p), `calm_night#${i}`)
    const windBusy = Math.min(1, Math.max(0, snap.windMW / p.windInstalledMW))
    const solarBusy = snap.solarMW < 0.05 ? 0 : Math.min(1, snap.solarMW / p.solarInstalledMW)
    assert.ok(Math.abs(util.wind_gen.busy - windBusy) < 1e-3, `#${i} 风电占比与快照不一致`)
    assert.ok(Math.abs(util.solar_gen.busy - solarBusy) < 1e-3, `#${i} 光伏占比与快照不一致`)
    if (snap.solarMW < 0.05) {
      sawNightSolar = true
      assert.equal(util.solar_gen.u, '0%', `#${i} 夜间光伏应显示 0%`)
    }
  }
  assert.ok(sawNightSolar, 'calm_night 应至少出现一次光伏休眠帧')
})

/* ------------------------------------------------------------------ 5 */
test('真实引擎 24 h：视图模型全程无 NaN、平衡条合计 100 %、SOC 夹紧', () => {
  const des = {
    stations: {
      electrolyzer: { running: 11, servers: 12 },
      haber_bosch: { running: 2, servers: 3 },
      asu_n2: { running: 1, servers: 1 },
    },
  }
  for (const scenario of SCENARIOS) {
    const { engine, samples, views } = runScenario(scenario, des)
    assert.equal(samples.length, STEPS_PER_DAY)
    let prevExport = -1
    let prevNh3 = -1
    let prevSec = -1
    for (let i = 0; i < views.length; i += 1) {
      const { snap, summary, view } = views[i]
      const where = `${scenario}#${i}`
      assertNoNaN(view, where)
      assertBalance(view, where)

      // 仿真时间单调推进、占比自洽
      assert.ok(snap.simSec > prevSec, `${where} simSec 未前进`)
      prevSec = snap.simSec
      assert.equal(view.simSec, snap.simSec, `${where} 视图时间与快照不一致`)

      // 功率平衡误差严格为 0（引擎不变量）
      assert.ok(view.balance.ok, `${where} 功率平衡误差 ${view.balance.errorMW}`)
      assert.ok(snap.balanceErrorMW <= 1e-6, `${where} 引擎平衡误差 ${snap.balanceErrorMW}`)
      assert.match(view.balance.text, /^功率平衡误差 [\d.]+ MW$/)

      // SOC 全程夹在 10 % ~ 90 % 之间（文档 §4.1 包线）
      assert.ok(view.soc.pct >= 9.99 && view.soc.pct <= 90.01, `${where} SOC 越界 ${view.soc.pct}`)
      assert.ok(view.soc.inBand, `${where} SOC 未落在带内`)
      assert.match(view.soc.width, /^\d+(\.\d+)?%$/)
      assert.match(view.soc.pctLabel, /^\d+(\.\d+)? %$/)
      assert.ok(['充电中', '放电中', '待机', '满充待机', '放空待机'].includes(view.soc.badgeText), `${where} 徽章异常 ${view.soc.badgeText}`)
      assert.equal(view.soc.minTickPct, 10)
      assert.equal(view.soc.maxTickPct, 90)

      // 状态徽章
      assert.ok(view.status.text.length >= 2, `${where} 状态文案为空`)
      assert.ok(['ok', 'warn', 'danger'].includes(view.status.tone), `${where} 状态色异常`)
      assert.ok(view.status.text === '平稳运行' || view.status.text === '化工降负荷' ||
        ['储能充电', '储能放电', '放电+下网', '绿电外送', '下网补电', '弃风弃光'].includes(view.status.text),
      `${where} 未知状态 ${view.status.text}`)

      // KPI 栅格：10 项，值全部是格式化字符串
      assert.equal(view.kpis.length, 10, `${where} KPI 数量`)
      const keys = view.kpis.map((k) => k.key)
      assert.deepEqual(Array.from(keys), ['wind', 'solar', 'chem', 'gridImport', 'gridExport', 'exported', 'nh3', 'soc', 'selfSuff', 'curtailPct'])
      for (const k of view.kpis) {
        assert.equal(typeof k.value, 'string', `${where} ${k.key} 的值不是字符串`)
        assert.ok(k.value.length > 0, `${where} ${k.key} 的值为空`)
        assert.ok(k.unit.length > 0, `${where} ${k.key} 缺少单位`)
        assert.ok(/[一-龥]/.test(k.label), `${where} ${k.key} 缺少中文标签`)
      }

      // 累计量单调不减
      assert.ok(summary.exportedMWh >= prevExport - 1e-9, `${where} 累计外送回退`)
      assert.ok(summary.estimatedNh3ExportTonnes >= prevNh3 - 1e-9, `${where} 液氨外输回退`)
      prevExport = summary.exportedMWh
      prevNh3 = summary.estimatedNh3ExportTonnes

      assert.match(view.clock.hourLabel, /^\d{2}:\d{2}$/)
      assert.match(view.clock.dayLabel, /^第 \d+ 天$/)
      assert.equal(view.scenario.id, scenario)
      assert.ok(view.scenario.label.length > 0)
      assert.ok(view.footer.includes('功率平衡误差'))
      assert.equal(view.slotId, 'sgls-controls-slot')
      assert.equal(view.empty, false, `${where} 不应是空快照`)
    }

    // 与快照逐字段对账：HUD 的风/光/储/网/荷 MW 必须等于引擎快照
    const last = views[views.length - 1]
    const supply = Object.fromEntries(last.view.supply.items.map((it) => [it.key, it.mw]))
    assert.ok(Math.abs(supply.wind - last.snap.windMW) < 0.01, `${scenario} 风电功率对不上`)
    assert.ok(Math.abs(supply.solar - last.snap.solarMW) < 0.01, `${scenario} 光伏功率对不上`)
    assert.ok(Math.abs(supply.bessDischarge - last.snap.bessDischargeMW) < 0.01, `${scenario} 放电功率对不上`)
    assert.ok(Math.abs(supply.gridImport - last.snap.gridImportMW) < 0.01, `${scenario} 下网功率对不上`)
    const kpiExport = last.view.kpis.find((k) => k.key === 'exported')
    assert.equal(kpiExport.value, (Math.round(last.summary.exportedMWh * 10) / 10).toFixed(1), `${scenario} 累计外送对不上`)
    const kpiNh3 = last.view.kpis.find((k) => k.key === 'nh3')
    assert.equal(kpiNh3.value, (Math.round(last.summary.estimatedNh3ExportTonnes * 100) / 100).toFixed(2), `${scenario} 液氨外输对不上`)

    // 引擎侧 latestSnapshot 约定由 HUD 维护，这里确认快照本身可供 #7~#12 读取
    assert.equal(typeof engine.getSnapshot().windMW, 'number')
  }
})

/* ------------------------------------------------------------------ 6 */
test('视图模型不改入参、可 JSON 序列化', () => {
  const { views, samples } = runScenario('normal', {
    stations: { electrolyzer: { running: 9, servers: 12 } },
  })
  const H = hud()
  const { snap, summary } = views[6]
  const snapJson = JSON.stringify(snap)
  const summaryJson = JSON.stringify(summary)
  const des = { stations: { electrolyzer: { running: 9, servers: 12 } } }
  const desJson = JSON.stringify(des)

  const view = H.buildViewModel(snap, summary, des, { parameters: views[6].engine ? undefined : null })
  assert.equal(JSON.stringify(snap), snapJson, '快照被改写')
  assert.equal(JSON.stringify(summary), summaryJson, '累计账被改写')
  assert.equal(JSON.stringify(des), desJson, '工位快照被改写')

  const round = JSON.parse(JSON.stringify(view))
  assert.equal(round.supply.totalMW, view.supply.totalMW)
  assert.equal(round.soc.pct, view.soc.pct)
  assert.ok(!/function/.test(JSON.stringify(view)), '视图模型不应含函数')

  // 同一快照连算两次结果一致（确定性）
  const again = H.buildViewModel(snap, summary, des)
  assert.deepEqual(JSON.parse(JSON.stringify(again.supply.items)), JSON.parse(JSON.stringify(view.supply.items)))
  assert.equal(samples.length, STEPS_PER_DAY)
})

/* ------------------------------------------------------------------ 7 */
test('空快照 / 缺字段容错：全 0、无 NaN、结构完整', () => {
  const H = hud()
  const view = H.buildViewModel()
  assertNoNaN(view, 'empty')
  assert.equal(view.empty, true)
  assert.equal(view.supply.totalMW, 0)
  assert.equal(view.demand.totalMW, 0)
  assert.equal(view.scaleMW, 0)
  assert.equal(view.soc.pct, 0)
  assert.equal(view.soc.badgeText, '待机')
  assert.equal(view.balance.ok, true)
  assert.equal(view.coupling.electrolyzerUtilPct, null)
  for (const it of view.supply.items.concat(view.demand.items)) {
    assert.equal(it.pct, 0)
    assert.equal(it.width, '0%')
  }
  assert.equal(view.bootstrap === undefined, true)

  // 非数字 / NaN 字段一律按 0 处理
  const dirty = H.buildViewModel(
    { windMW: NaN, solarMW: 'x', bessChargeMW: Infinity, chemicalLoadServedMW: -5, socPct: NaN, balanceErrorMW: NaN },
    { exportedMWh: NaN, curtailmentPct: undefined, greenSelfSufficiencyPct: null },
    null,
  )
  assertNoNaN(dirty, 'dirty')
  assert.equal(dirty.supply.items.find((i) => i.key === 'wind').mw, 0)
  assert.equal(dirty.supply.items.find((i) => i.key === 'solar').mw, 0)
  assert.equal(dirty.demand.items.find((i) => i.key === 'chem').mw, 0)
  assert.ok(dirty.soc.pct >= 0 && dirty.soc.pct <= 100)
})

/* ------------------------------------------------------------------ 8 */
test('buildTrendSeries：24 h 折线坐标合法、刻度齐全、乱序安全', () => {
  const H = hud()
  const { views } = runScenario('normal')
  const points = views.map(({ snap }) => ({
    simSec: snap.simSec,
    hourOfDay: snap.hourOfDay,
    windMW: snap.windMW,
    solarMW: snap.solarMW,
    chemicalLoadMW: snap.chemicalLoadMW,
    curtailmentMW: snap.curtailmentMW,
  }))

  const trend = H.buildTrendSeries(points, { width: 300, height: 52, hours: 24 })
  assertNoNaN(trend, 'trend')
  assert.equal(trend.empty, false)
  assert.equal(trend.count, points.length)
  assert.ok(trend.peakMW > 0, '峰值应大于 0')
  assert.ok(trend.maxMW >= trend.peakMW, '轴上限应不小于峰值')
  assert.equal(trend.ticks.length, 5)
  for (const tick of trend.ticks) {
    assert.match(tick.label, /^\d{2}:00$/)
    assert.ok(tick.pct >= 0 && tick.pct <= 100)
  }

  for (const key of ['wind', 'solar', 'load', 'curtail']) {
    const line = trend.lines[key]
    assert.equal(typeof line, 'string')
    assert.ok(line.length > 0, `${key} 折线为空`)
    const pts = line.split(' ').map((pair) => pair.split(',').map(Number))
    assert.ok(pts.length >= 2, `${key} 折线点不足`)
    for (const [x, y] of pts) {
      assert.ok(Number.isFinite(x) && Number.isFinite(y), `${key} 折线坐标非法`)
      assert.ok(x >= 0 && x <= 300, `${key} x 越界 ${x}`)
      assert.ok(y >= 0 && y <= 52, `${key} y 越界 ${y}`)
    }
    // x 单调不减（按仿真时间画）
    for (let i = 1; i < pts.length; i += 1) assert.ok(pts[i][0] >= pts[i - 1][0] - 1e-6, `${key} x 非单调`)
  }

  // 空历史 / 缺字段 / 乱序输入
  const emptyTrend = H.buildTrendSeries([], {})
  assert.equal(emptyTrend.empty, true)
  assert.equal(emptyTrend.count, 0)
  assert.equal(emptyTrend.lines.wind, '')

  const shuffled = points.slice().reverse()
  const shuffleTrend = H.buildTrendSeries(shuffled, { width: 300, height: 52 })
  assert.equal(shuffleTrend.count, points.length)
  assert.equal(shuffleTrend.lines.load, trend.lines.load)

  const junk = H.buildTrendSeries([{ simSec: 0 }, { simSec: 900, windMW: NaN }, null, 7], {})
  assertNoNaN(junk, 'junk-trend')
  assert.equal(junk.empty, false)
})

/* ------------------------------------------------------------------ 9 */
test('场景联动：大风日外送 / 弃电显著高于夜间无风低谷，低谷下网显著更高', () => {
  const windy = runScenario('clear_windy')
  const calm = runScenario('calm_night')

  const stat = (run) => {
    let exportMWh = 0
    let maxImport = 0
    let maxCurtail = 0
    let maxCharge = 0
    let maxDischarge = 0
    let minSoc = 100
    for (const { snap } of run.views) {
      exportMWh += snap.gridExportMW * (STEP_SEC / 3600)
      maxImport = Math.max(maxImport, snap.gridImportMW)
      maxCurtail = Math.max(maxCurtail, snap.curtailmentMW)
      maxCharge = Math.max(maxCharge, snap.bessChargeMW)
      maxDischarge = Math.max(maxDischarge, snap.bessDischargeMW)
      minSoc = Math.min(minSoc, snap.socPct)
    }
    return { exportMWh, maxImport, maxCurtail, maxCharge, maxDischarge, minSoc }
  }

  const w = stat(windy)
  const c = stat(calm)
  assert.ok(w.exportMWh > c.exportMWh * 2, `大风日外送 ${w.exportMWh.toFixed(1)} 应显著高于低谷 ${c.exportMWh.toFixed(1)} MWh`)
  assert.ok(w.maxCurtail > c.maxCurtail, `大风日弃电 ${w.maxCurtail.toFixed(1)} 应高于低谷 ${c.maxCurtail.toFixed(1)} MW`)
  assert.ok(c.maxImport > w.maxImport, `低谷下网 ${c.maxImport.toFixed(1)} 应高于大风日 ${w.maxImport.toFixed(1)} MW`)
  assert.ok(c.maxDischarge > 0 && c.maxDischarge > w.maxDischarge * 0.5, '低谷应明显动用储能放电')
  assert.ok(w.maxCharge > 0, '大风日应出现储能充电')

  // 低谷场景的状态徽章与视图模型一致（至少出现一次下网/放电类状态）
  const calmKeys = new Set(calm.views.map(({ view }) => view.status.key))
  assert.ok(
    [...calmKeys].some((k) => k === 'discharge' || k === 'dischargeImport' || k === 'import'),
    `低谷状态集异常：${[...calmKeys]}`,
  )
  assert.ok(calmKeys.has('derate'), `低谷应出现化工降负荷：${[...calmKeys]}`)

  // 大风日必然出现富余类状态（充电 / 外送 / 弃电）
  const windyKeys = new Set(windy.views.map(({ view }) => view.status.key))
  assert.ok(
    windyKeys.has('charging') || windyKeys.has('export') || windyKeys.has('curtail'),
    `大风日状态集异常：${[...windyKeys]}`,
  )
})

/* ----------------------------------------------------------------- 10 */
test('Issue #14 接口：插槽 / refresh / slot / snapshot 句柄齐备', () => {
  const H = hud()
  assert.equal(H.SLOT_ID, 'sgls-controls-slot')
  assert.match(hudSrc, /Hud\.refresh = function refresh\(\)/)
  assert.match(hudSrc, /Hud\.slot = function/)
  assert.match(hudSrc, /Hud\.snapshot = function/)
  assert.match(hudSrc, /Hud\.engine = function/)
  // 插槽容器真实存在于模板中，且折叠时不隐藏（由 CSS 的 :empty 规则控制）
  assert.ok(hudSrc.includes('<div class="sgls-slot" id="sgls-controls-slot"></div>'))
  assert.ok(cssSrc.includes('.sgls-slot:empty'))
})

/* --------------------------------------------------------------- 统计 */
test('测试统计', () => {
  const { views } = runScenario('normal')
  assert.ok(views.length === STEPS_PER_DAY)
  console.log(`    覆盖 ${SCENARIOS.length} 个场景 × ${STEPS_PER_DAY} 步 = ${SCENARIOS.length * STEPS_PER_DAY} 个实时视图模型`)
})
