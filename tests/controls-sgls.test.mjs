#!/usr/bin/env node
/*
 * Issue #14 源网荷储交互参数调控面板回归测试
 * （src/controls-sgls.js / src/controls-sgls.css）
 *
 * 覆盖：
 *   1. 脚本语义：IIFE、无顶层 import/export、无脚本闭合标签、挂载 FactorySkill.SglsControls
 *   2. Node 无头安全：无 document 时只导出纯函数与 controller 工厂，不碰 DOM、不启动定时器
 *   3. CSS 完整性：非空、括号配对、离线安全、作用域与必需选择器齐全
 *   4. 元数据：4 个中文预设场景真实映射 SGLS.SCENARIOS；5 大核心滑块范围/步进/默认值
 *   5. normalizeParam：边界钳位、步进取整、非法值/未知键安全返回
 *   6. 真实调度引擎上的场景一键切换：normal / clear_windy / calm_night / grid_limited
 *      的出力、外送上限、下网行为差异，以及胶囊高亮
 *   7. 5 大调控参数 + 储能功率：实时生效、边界钳位、refresh 回调、非法参数不崩溃
 *   8. resetSglsParams：恢复全部基线默认值与 normal 场景
 *   9. URL ?scenario= 解析与 applyQuery
 *  10. window.factory 自动化句柄：setSglsParam / setScenario / resetSglsParams 返回快照
 *  11. buildPanelModel：滑杆视图模型（百分比换算、填充比例、胶囊激活态）
 *  12. 4 场景 × 96 步（24 h）稳定性：无 NaN、功率平衡、SOC 包线
 *
 * 直接运行：node tests/controls-sgls.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const controlsPath = path.join(root, 'src', 'controls-sgls.js')
const controlsCssPath = path.join(root, 'src', 'controls-sgls.css')
const hudPath = path.join(root, 'src', 'hud-sgls.js')
const energyPath = path.join(root, 'src', 'sgls-energy.js')
const specPath = path.join(root, 'src', 'spec.js')

const controlsSrc = fs.readFileSync(controlsPath, 'utf8')
const cssSrc = fs.readFileSync(controlsCssPath, 'utf8')
const hudSrc = fs.readFileSync(hudPath, 'utf8')
const energySrc = fs.readFileSync(energyPath, 'utf8')
const specSrc = fs.readFileSync(specPath, 'utf8')

const STEP_SEC = 900 // 15 min
const STEPS_PER_DAY = 96
const NOON_SEC = 12 * 3600
const NIGHT_SEC = 20 * 3600

/** 模拟浏览器加载顺序：sgls-energy.js → hud-sgls.js → controls-sgls.js → spec.js */
function loadEnv() {
  const ctx = { console }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  const docBefore = vm.runInContext('typeof document', ctx)
  vm.runInContext(energySrc, ctx, { filename: energyPath })
  vm.runInContext(hudSrc, ctx, { filename: hudPath })
  vm.runInContext(controlsSrc, ctx, { filename: controlsPath })
  let spec = null
  ctx.FactorySkill.define = (s) => { spec = s }
  vm.runInContext(specSrc, ctx, { filename: specPath })
  return { ctx, spec, docBefore }
}

let cached = null
function env() {
  if (!cached) cached = loadEnv()
  return cached
}

function Ctl() {
  return env().ctx.FactorySkill.SglsControls
}

function SGLS() {
  return env().ctx.FactorySkill.SGLS
}

function makeEngine(scenario) {
  const { spec, ctx } = env()
  return ctx.FactorySkill.SGLS.createSglsEngine(spec, scenario ? { scenario } : {})
}

/** 新引擎 + controller；可选先推进到某个仿真时刻（15 min 一步） */
function makeController(options) {
  const o = options || {}
  const engine = makeEngine(o.scenario)
  const counter = { calls: 0 }
  const controller = Ctl().createController(engine, () => { counter.calls += 1 })
  if (o.atSec != null) engine.step(o.atSec, null, { dtHours: o.dtHours != null ? o.dtHours : 0.25 })
  return { engine, controller, counter }
}

/** 递归断言：数字有限、字符串不含 NaN/Infinity/undefined */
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

function assertSnapshotSane(snap, where) {
  assert.ok(snap && typeof snap === 'object', `${where} 快照缺失`)
  for (const k of [
    'windMW', 'solarMW', 'gridExportMW', 'gridImportMW', 'bessChargeMW', 'bessDischargeMW',
    'curtailmentMW', 'externalLoadMW', 'externalServedMW', 'chemicalLoadMW', 'socPct',
    'maxGridExportMW', 'balanceErrorMW',
  ]) {
    assert.ok(Number.isFinite(snap[k]), `${where}.${k} 非有限数：${snap[k]}`)
  }
  assert.ok(Math.abs(snap.balanceErrorMW) <= 1e-6, `${where} 功率不平衡：${snap.balanceErrorMW}`)
  assert.ok(snap.socPct >= 9.999 && snap.socPct <= 90.001, `${where} SOC 越界：${snap.socPct}`)
  assertNoNaN(snap, where)
}

/* ------------------------------------------------------------------ 1 */
test('脚本语义：IIFE、无顶层 import/export、无脚本闭合标签、挂载 FactorySkill.SglsControls', () => {
  assert.ok(controlsSrc.length > 8000, 'controls-sgls.js 过短')
  assert.ok(!/^\s*(import|export)\s/m.test(controlsSrc), '不得出现顶层 import/export')
  assert.ok(!/<\/script/i.test(controlsSrc), '不得出现脚本闭合标签')
  assert.match(controlsSrc, /^;\(function \(root\) \{/m, '必须以 IIFE 包裹')
  assert.ok(controlsSrc.includes('(root.FactorySkill = root.FactorySkill || {})'), '必须先兜底 FactorySkill')
  assert.ok(controlsSrc.includes('FS.SglsControls'), '必须挂到 FactorySkill.SglsControls')
  assert.ok(controlsSrc.includes('SglsHud'), '必须与 SglsHud 对接')
  assert.ok(controlsSrc.includes('H.refresh'), '生效后必须调用 SglsHud.refresh()')
  assert.ok(controlsSrc.includes('sgls-controls-slot'), '必须等待 #sgls-controls-slot 插槽')
  assert.ok(controlsSrc.includes('window.factory') || controlsSrc.includes('root.factory'), '必须挂自动化句柄到 window.factory')

  const C = Ctl()
  assert.equal(C.SLOT_ID, 'sgls-controls-slot')
  for (const fn of [
    'createController', 'normalizeParam', 'parseScenarioQuery', 'buildPanelModel',
    'installFactoryApi', 'formatValue', 'isKnownScenario', 'scenarioLabel',
  ]) {
    assert.equal(typeof C[fn], 'function', `缺少 ${fn}()`)
  }
  assert.ok(Array.isArray(C.SCENARIO_PRESETS) && C.SCENARIO_PRESETS.length === 4)
  assert.ok(Array.isArray(C.PARAM_DEFS) && C.PARAM_DEFS.length >= 5)
  assert.ok(Array.isArray(C.CORE_PARAM_KEYS) && C.CORE_PARAM_KEYS.length === 5)
})

/* ------------------------------------------------------------------ 2 */
test('Node 无头安全：无 document 时只挂纯函数，不触碰 DOM、不启动定时器', () => {
  const { ctx, docBefore } = env()
  assert.equal(docBefore, 'undefined', '沙箱里不应有 document')
  const C = ctx.FactorySkill.SglsControls
  assert.equal(C.isMounted(), false, 'Node 环境不得挂载 DOM')
  assert.equal(C.isStarted(), false, 'Node 环境不得启动轮询')
  assert.equal(C.slot(), null)
  assert.equal(C.root(), null)
  assert.equal(C.controller(), null)
  assert.equal(C.tryMount(), false, '无 HUD 时 tryMount 应安全返回 false')
  assert.equal(typeof ctx.setTimeout, 'undefined', 'vm 沙箱没有计时器，脚本也不应依赖它')

  // controls 不依赖 hud-sgls.js 也能独立加载并导出全部纯函数
  const solo = { console }
  solo.globalThis = solo
  vm.createContext(solo)
  vm.runInContext(energySrc, solo, { filename: energyPath })
  vm.runInContext(controlsSrc, solo, { filename: controlsPath })
  const CS = solo.FactorySkill.SglsControls
  assert.equal(typeof CS.createController, 'function')
  assert.equal(CS.isMounted(), false)
})

/* ------------------------------------------------------------------ 3 */
test('src/controls-sgls.css：非空、括号配对、离线安全、作用域与选择器齐全', () => {
  assert.ok(cssSrc.length > 3000, 'CSS 过短')
  assert.equal((cssSrc.match(/\{/g) || []).length, (cssSrc.match(/\}/g) || []).length, '花括号不配对')
  assert.equal((cssSrc.match(/\(/g) || []).length, (cssSrc.match(/\)/g) || []).length, '圆括号不配对')
  assert.ok(!/@import/.test(cssSrc), '不得使用 @import')
  assert.ok(!/url\(\s*['"]?https?:/i.test(cssSrc), '不得引用外链资源')
  assert.ok(!/<\/style/i.test(cssSrc), '不得出现 style 闭合标签')
  assert.ok(!/#sgls-monitor\s*[{,]/.test(cssSrc), '不得重写 Issue #13 的 #sgls-monitor 样式')

  const selectors = [
    '.sgls-ctl', '.sgls-ctl-bar', '.sgls-ctl-chips', '.sgls-ctl-chip', '.is-active',
    '.sgls-ctl-toggle', '.sgls-ctl-caret', '.sgls-ctl-drawer', '[hidden]',
    '.sgls-ctl-row', '.is-sub', '.sgls-ctl-row-lab', '.sgls-ctl-row-val',
    '.sgls-ctl-range', '.sgls-ctl-reset', '.sgls-ctl-actions',
    '::-webkit-slider-runnable-track', '::-webkit-slider-thumb',
    '::-moz-range-track', '::-moz-range-thumb', '@media', 'prefers-reduced-motion',
  ]
  for (const sel of selectors) assert.ok(cssSrc.includes(sel), `缺少选择器 ${sel}`)

  for (const key of ['windInstalledMW', 'solarInstalledMW', 'bessCapacityMWh', 'bessPowerMW', 'maxGridExportMW', 'externalLoadScale']) {
    assert.ok(cssSrc.includes(`data-key="${key}"`), `缺少滑块配色 data-key="${key}"`)
  }
  assert.ok(cssSrc.includes('--fill'), '滑块必须有进度填充变量')
})

/* ------------------------------------------------------------------ 4 */
test('元数据：4 个中文预设场景与 5 大核心滑块的范围/步进/默认值', () => {
  const C = Ctl()
  const S = SGLS()

  const expectedScenarios = [
    ['normal', '典型风光互补日'],
    ['clear_windy', '晴朗大风高外送'],
    ['calm_night', '夜间无风低谷'],
    ['grid_limited', '高外送电网受限'],
  ]
  assert.equal(C.SCENARIO_PRESETS.length, 4)
  for (const [id, label] of expectedScenarios) {
    const pz = C.SCENARIO_PRESETS.filter((x) => x.id === id)[0]
    assert.ok(pz, `缺少预设 ${id}`)
    assert.equal(pz.scenario, id, '预设必须映射到真实场景键')
    assert.equal(pz.label, label, `${id} 中文名不符`)
    assert.ok(/[一-龥]/.test(pz.label) && /[一-龥]/.test(pz.short), '预设名称必须是中文')
    assert.ok(S.SCENARIOS[id], `SGLS.SCENARIOS 缺少 ${id}`)
    assert.ok(pz.hint && /[一-龥]/.test(pz.hint), `${id} 缺少中文场景说明`)
  }
  assert.ok(C.EXTRA_SCENARIOS.includes('cloudy_gust'), 'cloudy_gust 必须可通过 API 切换')
  assert.ok(C.isKnownScenario('cloudy_gust'))
  assert.equal(C.scenarioLabel('cloudy_gust'), '多云强阵风')
  assert.ok(!C.isKnownScenario('bogus'))
  assert.ok(!C.isKnownScenario(''))

  const expectedParams = {
    windInstalledMW: { min: 40, max: 240, step: 10, def: 120, unit: 'MW' },
    solarInstalledMW: { min: 20, max: 160, step: 10, def: 80, unit: 'MW' },
    bessCapacityMWh: { min: 20, max: 200, step: 10, def: 80, unit: 'MWh' },
    maxGridExportMW: { min: 10, max: 120, step: 5, def: 60, unit: 'MW' },
    externalLoadScale: { min: 0.5, max: 1.5, step: 0.05, def: 1, unit: '%' },
  }
  assert.deepEqual([...C.CORE_PARAM_KEYS], Object.keys(expectedParams))
  for (const [key, exp] of Object.entries(expectedParams)) {
    const def = C.findParamDef(key)
    assert.ok(def, `缺少参数定义 ${key}`)
    assert.equal(def.min, exp.min, `${key} 下限`)
    assert.equal(def.max, exp.max, `${key} 上限`)
    assert.equal(def.step, exp.step, `${key} 步进`)
    assert.equal(def.default, exp.def, `${key} 默认值`)
    assert.equal(def.unit, exp.unit, `${key} 单位`)
    assert.ok(/[一-龥]/.test(def.label), `${key} 缺少中文标签`)
    assert.equal(C.DEFAULTS[key], exp.def)
  }

  const power = C.findParamDef('bessPowerMW')
  assert.ok(power && power.sub === true, 'bessPowerMW 必须作为储能容量的二级微调')
  assert.equal(power.default, 40)
  assert.equal(C.formatValue('windInstalledMW', 120), '120 MW')
  assert.equal(C.formatValue('bessCapacityMWh', 80), '80 MWh')
  assert.equal(C.formatValue('externalLoadScale', 1.25), '125 %')
})

/* ------------------------------------------------------------------ 5 */
test('normalizeParam：边界钳位、步进取整、非法值/未知键安全返回', () => {
  const C = Ctl()
  const cases = [
    ['windInstalledMW', 120, 120, false],
    ['windInstalledMW', 124, 120, true],
    ['windInstalledMW', 126, 130, true],
    ['windInstalledMW', 9999, 240, true],
    ['windInstalledMW', -5, 40, true],
    ['windInstalledMW', '150', 150, false],
    ['solarInstalledMW', 5, 20, true],
    ['solarInstalledMW', 400, 160, true],
    ['bessCapacityMWh', 20, 20, false],
    ['bessCapacityMWh', 205, 200, true],
    ['bessPowerMW', 7, 10, true],
    ['bessPowerMW', 100, 100, false],
    ['maxGridExportMW', 123, 120, true],
    ['maxGridExportMW', 10, 10, false],
    ['externalLoadScale', 0.57, 0.55, true],
    ['externalLoadScale', 1.23, 1.25, true],
    ['externalLoadScale', 1.5, 1.5, false],
    ['externalLoadScale', 0.2, 0.5, true],
  ]
  for (const [key, input, expected, adjusted] of cases) {
    const r = C.normalizeParam(key, input)
    assert.equal(r.ok, true, `${key} ${input} 应通过`)
    assert.equal(r.value, expected, `${key} ${input} 应归一为 ${expected}，实际 ${r.value}`)
    assert.equal(r.adjusted, adjusted, `${key} ${input} adjusted 标记`)
  }

  for (const bad of [null, undefined, NaN, Infinity, -Infinity, 'abc', '', '  ', {}, [], true]) {
    const r = C.normalizeParam('windInstalledMW', bad)
    assert.equal(r.ok, false, `非法值 ${String(bad)} 必须被拒绝`)
    assert.equal(r.error, 'invalid-value')
  }
  const unknown = C.normalizeParam('bogusKey', 1)
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error, 'unknown-key')
})

/* ------------------------------------------------------------------ 6 */
test('场景一键切换：4 个预设都真实改变引擎场景、快照出力与胶囊高亮', () => {
  const C = Ctl()
  const S = SGLS()
  const { controller, counter, engine } = makeController({ atSec: NOON_SEC })
  const baselineWind = engine.getSnapshot().windMW

  for (const pz of C.SCENARIO_PRESETS) {
    const before = counter.calls
    const res = controller.setScenario(pz.scenario)
    assert.equal(res.ok, true, `${pz.label} 切换失败`)
    assert.equal(res.scenario, pz.scenario)
    assert.equal(engine.getScenario(), pz.scenario, '引擎场景必须真的切换')
    assert.equal(res.snapshot.scenario, pz.scenario, '快照场景必须同步')
    assert.equal(res.snapshot.scenarioName, S.SCENARIOS[pz.scenario].name, '快照场景中文名必须同步')
    assert.equal(counter.calls, before + 1, `${pz.label} 必须触发一次 refresh 回调`)
    assertSnapshotSane(res.snapshot, pz.id)

    const model = C.buildPanelModel(res.params, res.scenario)
    const active = model.chips.filter((c) => c.active)
    assert.equal(active.length, 1, `${pz.label} 必须有且仅有一个胶囊高亮`)
    assert.equal(active[0].scenario, pz.scenario)
    // 预设同时恢复基线参数，保证可复现
    assert.equal(res.params.windInstalledMW, 120, `${pz.label} 应恢复风电装机基线`)
    assert.equal(res.params.solarInstalledMW, 80, `${pz.label} 应恢复光伏装机基线`)
    assert.equal(res.params.externalLoadScale, 1, `${pz.label} 应恢复受端系数基线`)
  }

  // 同一时刻下三个场景的出力差异必须显著
  const windy = (controller.setScenario('clear_windy'), engine.getSnapshot())
  const calm = (controller.setScenario('calm_night'), engine.getSnapshot())
  const normal = (controller.setScenario('normal'), engine.getSnapshot())
  assert.ok(windy.windMW > baselineWind * 1.5, `大风日风电 ${windy.windMW} 应显著高于基线 ${baselineWind}`)
  assert.ok(windy.windMW > calm.windMW * 3, `大风日风电 ${windy.windMW} 应远高于无风夜 ${calm.windMW}`)
  assert.ok(calm.windMW < normal.windMW, `无风夜风电 ${calm.windMW} 应低于典型日 ${normal.windMW}`)
  assert.ok(windy.externalLoadMW > calm.externalLoadMW, '大风日受端负荷系数更高')

  // 夜间 2:00：无风夜必须下网补电，大风日不需要
  const nightCalm = makeController({ scenario: 'calm_night', atSec: 2 * 3600 }).engine.getSnapshot()
  const nightWindy = makeController({ scenario: 'clear_windy', atSec: 2 * 3600 }).engine.getSnapshot()
  assert.ok(nightCalm.gridImportMW > 0, `无风夜应下网补电，实际 ${nightCalm.gridImportMW}`)
  assert.equal(nightWindy.gridImportMW, 0, `大风日不应下网，实际 ${nightWindy.gridImportMW}`)

  // 电网受限：外送通道压到 30 MW
  const limited = controller.setScenario('grid_limited')
  assert.equal(limited.snapshot.maxGridExportMW, 30, '电网受限场景外送上限应为 30 MW')
  assert.equal(controller.setScenario('normal').snapshot.maxGridExportMW, 60, '典型日外送上限应为 60 MW')
  assert.equal(controller.setScenario('cloudy_gust').ok, true, 'cloudy_gust 应可通过 API 切换')
  assert.equal(engine.getScenario(), 'cloudy_gust')
})

/* ------------------------------------------------------------------ 7 */
test('5 大核心滑块 + 储能功率：实时生效、边界钳位、refresh 回调', () => {
  const C = Ctl()
  const { controller, counter, engine } = makeController({ atSec: NOON_SEC })
  const simSec = engine.getSnapshot().simSec
  const baseWind = engine.getSnapshot().windMW
  const baseSolar = engine.getSnapshot().solarMW

  // 1) 风电装机 200 MW → 午间出力按容量比例放大
  let r = controller.setParam('windInstalledMW', 200)
  assert.equal(r.ok, true)
  assert.equal(r.value, 200)
  assert.equal(r.effective, 200)
  assert.equal(r.params.windInstalledMW, 200)
  assert.ok(Math.abs(r.snapshot.windMW - baseWind * (200 / 120)) < 1e-6, `风电出力应随装机按比例变化：${r.snapshot.windMW} vs ${baseWind}`)
  assert.equal(r.snapshot.simSec, simSec, '改参数不得推进仿真时间')
  assert.equal(counter.calls, 1)

  // 2) 光伏装机 60 → 120 MW：午间出力正好翻倍
  r = controller.setParam('solarInstalledMW', 60)
  const solar60 = r.snapshot.solarMW
  assert.equal(r.params.solarInstalledMW, 60)
  r = controller.setParam('solarInstalledMW', 120)
  assert.equal(r.params.solarInstalledMW, 120)
  assert.ok(Math.abs(r.snapshot.solarMW - solar60 * 2) < 1e-6, `光伏 60→120 出力应翻倍：${solar60} → ${r.snapshot.solarMW}`)
  assert.ok(r.snapshot.solarMW > baseSolar)

  // 3) 储能容量 160 MWh：SOC 与 storedMWh 口径一致
  r = controller.setParam('bessCapacityMWh', 160)
  assert.equal(r.params.bessCapacityMWh, 160)
  assert.ok(Math.abs(r.snapshot.storedMWh - r.snapshot.soc * 160) < 1e-6, 'storedMWh 必须等于 soc × 容量')
  assertSnapshotSane(r.snapshot, 'bess-capacity')

  // 4) 储能功率 80 MW：充放电上限同步
  r = controller.setParam('bessPowerMW', 80)
  assert.equal(r.params.bessChargeMaxMW, 80)
  assert.equal(r.params.bessDischargeMaxMW, 80)

  // 5) 外送通道上限：下调立即生效；上调受线路/场景约束（normal 上限 60）
  r = controller.setParam('maxGridExportMW', 25)
  assert.equal(r.value, 25)
  assert.equal(r.effective, 25)
  assert.equal(r.snapshot.maxGridExportMW, 25, '外送上限下调必须立即生效')
  r = controller.setParam('maxGridExportMW', 120)
  assert.equal(r.ok, true)
  assert.equal(r.value, 120, '控制值应钳到 120 上限内')
  assert.equal(r.effective, 60, '实际生效取线路/场景较小值')
  assert.equal(r.snapshot.maxGridExportMW, 60)

  // 6) 受端负荷系数：20:00 夜间目标 18 MW × 系数
  const night = makeController({ atSec: NIGHT_SEC })
  let nr = night.controller.setParam('externalLoadScale', 1.5)
  assert.ok(Math.abs(nr.snapshot.externalLoadMW - 27) < 1e-6, `1.5 倍应得 27 MW，实际 ${nr.snapshot.externalLoadMW}`)
  nr = night.controller.setParam('externalLoadScale', 0.5)
  assert.ok(Math.abs(nr.snapshot.externalLoadMW - 9) < 1e-6, `0.5 倍应得 9 MW，实际 ${nr.snapshot.externalLoadMW}`)
  nr = night.controller.setParam('externalLoadScale', 2)
  assert.equal(nr.value, 1.5, '受端系数必须钳到 150 %')
  assert.equal(nr.snapshot.externalLoadMW, 27)

  // 7) 边界钳位：每个核心键都给一次越界值
  const bounds = [
    ['windInstalledMW', 0, 40, 240],
    ['solarInstalledMW', 0, 20, 160],
    ['bessCapacityMWh', 0, 20, 200],
    ['maxGridExportMW', 0, 10, 120],
    ['externalLoadScale', 0, 0.5, 1.5],
  ]
  for (const [key, below, min, max] of bounds) {
    const lo = controller.setParam(key, below)
    assert.equal(lo.ok, true, `${key} 越界值不应崩`)
    assert.equal(lo.value, min, `${key} 下限`)
    const hi = controller.setParam(key, 1e9)
    assert.equal(hi.value, max, `${key} 上限`)
  }

  const callsBefore = counter.calls
  assert.ok(callsBefore >= 10, '每次成功调参都必须触发 refresh 回调')
})

/* ------------------------------------------------------------------ 7b */
test('onChange 钩子：每次生效后同步界面，失败时不触发', () => {
  const C = Ctl()
  const engine = makeEngine()
  let changes = 0
  let refreshes = 0
  const controller = C.createController(engine, () => { refreshes += 1 }, { onChange: () => { changes += 1 } })
  controller.setParam('windInstalledMW', 150)
  assert.equal(changes, 1, 'setParam 生效后应通知界面同步')
  assert.equal(refreshes, 1)
  controller.setScenario('calm_night')
  assert.equal(changes, 2, 'setScenario 生效后应通知界面同步')
  controller.reset()
  assert.equal(changes, 3, 'reset 生效后应通知界面同步')
  controller.setParam('windInstalledMW', 'bad')
  controller.setScenario('bogus')
  assert.equal(changes, 3, '失败操作不得触发界面同步')
  assert.equal(refreshes, 3, '失败操作不得触发 refresh')
})

/* ------------------------------------------------------------------ 8 */
test('非法参数不崩溃：未知键 / 非数字 / 对象值都不生效、不触发刷新', () => {
  const { controller, counter, engine } = makeController({ atSec: NOON_SEC })
  const before = JSON.stringify(engine.getParameters())
  const callsBefore = counter.calls

  const badKeys = ['bogusKey', '', null, undefined, 42]
  for (const key of badKeys) {
    const r = controller.setParam(key, 10)
    assert.equal(r.ok, false)
    assert.equal(r.error, 'unknown-key')
    assert.ok(r.snapshot && typeof r.snapshot === 'object', '失败时也要返回当前快照')
  }
  for (const value of [null, undefined, NaN, Infinity, -Infinity, 'abc', '', {}, []]) {
    const r = controller.setParam('windInstalledMW', value)
    assert.equal(r.ok, false)
    assert.equal(r.error, 'invalid-value')
    assert.ok(r.snapshot && typeof r.snapshot === 'object')
  }
  assert.equal(JSON.stringify(engine.getParameters()), before, '非法输入不得改动引擎参数')
  assert.equal(counter.calls, callsBefore, '非法输入不得触发 refresh')

  const badScenario = controller.setScenario('no-such-scene')
  assert.equal(badScenario.ok, false)
  assert.equal(badScenario.error, 'unknown-scenario')
  assert.equal(engine.getScenario(), 'normal')

  const isTypeError = (err) => err && err.name === 'TypeError'
  assert.throws(() => Ctl().createController(null, () => {}), isTypeError, '缺引擎时必须明确报错')
  assert.throws(() => Ctl().createController({}, () => {}), isTypeError)
})

/* ------------------------------------------------------------------ 9 */
test('resetSglsParams：恢复全部基线默认值与 normal 场景', () => {
  const { controller, counter, engine } = makeController({ atSec: NOON_SEC })
  controller.setScenario('grid_limited')
  controller.setParam('windInstalledMW', 40)
  controller.setParam('solarInstalledMW', 160)
  controller.setParam('bessCapacityMWh', 200)
  controller.setParam('bessPowerMW', 90)
  controller.setParam('maxGridExportMW', 15)
  controller.setParam('externalLoadScale', 0.55)

  const before = counter.calls
  const res = controller.reset()
  assert.equal(res.ok, true)
  assert.equal(res.reset, true)
  assert.equal(res.scenario, 'normal')
  assert.equal(engine.getScenario(), 'normal')
  assert.equal(res.snapshot.scenario, 'normal', '快照必须回到 typical 场景')
  assert.equal(counter.calls, before + 1, '重置只触发一次刷新')

  const params = engine.getParameters()
  assert.equal(params.windInstalledMW, 120)
  assert.equal(params.solarInstalledMW, 80)
  assert.equal(params.bessCapacityMWh, 80)
  assert.equal(params.bessChargeMaxMW, 40)
  assert.equal(params.bessDischargeMaxMW, 40)
  assert.equal(params.maxGridExportMW, 60)
  assert.equal(params.externalLoadScale, 1)

  const C = Ctl()
  for (const def of C.PARAM_DEFS) {
    assert.equal(res.values[def.key], def.default, `${def.key} 应恢复默认值 ${def.default}`)
  }
  assertSnapshotSane(res.snapshot, 'reset')
})

/* ----------------------------------------------------------------- 10 */
test('URL 查询参数：?scenario= 解析与 applyQuery', () => {
  const C = Ctl()
  const cases = [
    ['?scenario=calm_night', 'calm_night'],
    ['scenario=clear_windy', 'clear_windy'],
    ['?foo=1&scenario=grid_limited&bar=2', 'grid_limited'],
    ['?scenario=cloudy_gust', 'cloudy_gust'],
    ['?scenario=normal&scenario=calm_night', 'normal'],
    ['?scenario=bogus', ''],
    ['?scenario=', ''],
    ['?scenario', ''],
    ['', ''],
    ['?other=1', ''],
    [null, ''],
  ]
  for (const [input, expected] of cases) {
    assert.equal(C.parseScenarioQuery(input), expected, `parseScenarioQuery(${JSON.stringify(input)})`)
  }
  assert.equal(C.parseScenarioQuery('?scenario=%63alm_night'), 'calm_night', '应支持百分号编码')

  const { controller, engine } = makeController({ atSec: NOON_SEC })
  const res = controller.applyQuery('?scenario=calm_night')
  assert.equal(res.ok, true)
  assert.equal(res.fromQuery, true)
  assert.equal(res.scenario, 'calm_night')
  assert.equal(engine.getScenario(), 'calm_night')

  const none = controller.applyQuery('?foo=1')
  assert.equal(none.ok, false)
  assert.equal(none.error, 'no-scenario')
  assert.equal(engine.getScenario(), 'calm_night', '无场景参数时不得改动当前场景')
})

/* ----------------------------------------------------------------- 11 */
test('window.factory 自动化句柄：三个方法都返回更新后的快照', () => {
  const C = Ctl()
  const { controller, engine } = makeController({ atSec: NOON_SEC })
  const factory = {}
  assert.equal(C.installFactoryApi(factory, controller), factory)

  assert.equal(typeof factory.setSglsParam, 'function')
  assert.equal(typeof factory.setScenario, 'function')
  assert.equal(typeof factory.resetSglsParams, 'function')
  assert.equal(factory.sglsControls, controller)

  let snap = factory.setSglsParam('windInstalledMW', 180)
  assert.ok(snap && typeof snap === 'object', 'setSglsParam 必须返回快照')
  assert.equal(snap.scenario, 'normal')
  assert.ok(Number.isFinite(snap.windMW))
  assert.equal(engine.getParameters().windInstalledMW, 180)

  snap = factory.setSglsParam('bogusKey', 1)
  assert.ok(snap && typeof snap === 'object', '非法键也要返回当前快照')

  snap = factory.setScenario('calm_night')
  assert.equal(snap.scenario, 'calm_night')
  assert.equal(engine.getScenario(), 'calm_night')

  snap = factory.setScenario('bogus')
  assert.equal(snap.scenario, 'calm_night', '非法场景不得改变现状')

  snap = factory.resetSglsParams()
  assert.equal(snap.scenario, 'normal')
  assert.equal(engine.getParameters().windInstalledMW, 120)

  // 缺 factory 时安全返回 null
  assert.equal(C.installFactoryApi(null, controller), null)
})

/* ----------------------------------------------------------------- 12 */
test('buildPanelModel：滑杆视图模型、百分比换算与胶囊激活态', () => {
  const C = Ctl()
  const engine = makeEngine()
  const params = engine.getParameters()
  const model = C.buildPanelModel(params, 'normal')

  assert.equal(model.scenario, 'normal')
  assert.equal(model.scenarioLabel, '典型风光互补日')
  assert.equal(model.scenarioShort, '典型日')
  assert.equal(model.rows.length, C.PARAM_DEFS.length)
  assert.equal(model.rows.filter((r) => r.primary).length, 5)
  assert.equal(model.chips.length, 4)
  assert.equal(model.chips.filter((c) => c.active).length, 1)
  assert.equal(model.chips.filter((c) => c.active)[0].scenario, 'normal')

  const wind = model.rows.filter((r) => r.key === 'windInstalledMW')[0]
  assert.equal(wind.sliderMin, 40)
  assert.equal(wind.sliderMax, 240)
  assert.equal(wind.sliderStep, 10)
  assert.ok(Math.abs(wind.fillPct - 40) < 1e-6, `风电 120/40~240 填充应为 40 %，实际 ${wind.fillPct}`)

  const ext = model.rows.filter((r) => r.key === 'externalLoadScale')[0]
  assert.equal(ext.sliderMin, 50)
  assert.equal(ext.sliderMax, 150)
  assert.equal(ext.sliderStep, 5)
  assert.equal(ext.sliderValue, 100)
  assert.equal(ext.display, '100 %')

  const pct = C.buildPanelModel({ externalLoadScale: 1.25 }, 'normal')
  const ext2 = pct.rows.filter((r) => r.key === 'externalLoadScale')[0]
  assert.equal(ext2.sliderValue, 125)
  assert.equal(ext2.display, '125 %')
  assert.ok(Math.abs(ext2.fillPct - 75) < 1e-6)

  // 引擎初始光伏 66.7 MW 必须如实显示，不被步进取整成 70
  const solar = model.rows.filter((r) => r.key === 'solarInstalledMW')[0]
  assert.ok(Math.abs(solar.value - 66.7) < 1e-6, `初始光伏应约为 66.7 MW，实际 ${solar.value}`)
  assert.equal(solar.display, '66.7 MW')

  // 不在 4 个胶囊里的场景：可以显示中文名，但没有胶囊高亮
  const gust = C.buildPanelModel(params, 'cloudy_gust')
  assert.equal(gust.scenarioShort, '多云强阵风')
  assert.equal(gust.chips.filter((c) => c.active).length, 0)
  assertNoNaN(model, 'panel-model')
})

/* ----------------------------------------------------------------- 13 */
test('4 场景 × 96 步稳定性：无 NaN、功率平衡、SOC 包线', () => {
  const C = Ctl()
  const totals = {}
  for (const pz of C.SCENARIO_PRESETS) {
    const { engine, controller } = makeController()
    const res = controller.setScenario(pz.scenario)
    assert.equal(res.ok, true)
    let windMWh = 0
    let exportMWh = 0
    let curtailMWh = 0
    for (let i = 0; i < STEPS_PER_DAY; i += 1) {
      const snap = engine.step((i + 1) * STEP_SEC, null)
      assertSnapshotSane(snap, `${pz.id} step ${i}`)
      assert.equal(snap.scenario, pz.scenario)
      windMWh += snap.windMW * (STEP_SEC / 3600)
      exportMWh += snap.gridExportMW * (STEP_SEC / 3600)
      curtailMWh += snap.curtailmentMW * (STEP_SEC / 3600)
    }
    totals[pz.id] = { windMWh, exportMWh, curtailMWh }
  }
  assert.ok(totals.clear_windy.windMWh > totals.calm_night.windMWh * 4, '大风日风电显著高于无风夜')
  assert.ok(totals.clear_windy.exportMWh > totals.calm_night.exportMWh, '大风日绿电外送更高')
  assert.ok(totals.normal.windMWh > 0 && totals.grid_limited.exportMWh >= 0)
  console.log(
    `    场景日发电量：大风 ${totals.clear_windy.windMWh.toFixed(0)} / 典型 ${totals.normal.windMWh.toFixed(0)}` +
    ` / 无风夜 ${totals.calm_night.windMWh.toFixed(0)} MWh`,
  )
})

/* ----------------------------------------------------------------- 14 */
test('与 Issue #13 HUD 的接口契约：插槽 ID / refresh / engine / slot 均一致', () => {
  const C = Ctl()
  const H = env().ctx.FactorySkill.SglsHud
  assert.equal(C.SLOT_ID, H.SLOT_ID)
  assert.equal(H.SLOT_ID, 'sgls-controls-slot')
  assert.match(hudSrc, /id="sgls-controls-slot"/)
  // controls 只通过公开句柄与 HUD 交互，不直接读 HUD 内部状态
  assert.ok(controlsSrc.includes('SglsHud'))
  assert.ok(controlsSrc.includes('.slot()'))
  assert.ok(controlsSrc.includes('.engine()'))
  assert.ok(controlsSrc.includes('.refresh()'))
})
