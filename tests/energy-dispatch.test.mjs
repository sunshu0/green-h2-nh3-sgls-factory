#!/usr/bin/env node
/*
 * Issue #06 调度引擎回归测试：源-网-荷-储双向互动、多负荷分配与对外传输（§F）
 *
 * 覆盖：
 *   1. 脚本语义：无顶层 import/export、可 vm 执行、CJS require 可用
 *   2. 调度兜底参数与 src/spec.js 的 sglsConfig（load / receiver / grid）逐项一致
 *   3. 化工基线负荷 57.99 MW（文档 §3.2：电解 46.73 + 辅助 11.26）
 *   4. 受端园区目标曲线（文档 §4.5：日 30 MW / 夜 18 MW 平滑过渡）
 *   5. 5 个场景 × 24h（96 步）：每步严格功率平衡 < 1e-6、全部分项非负有限、SOC 不越界
 *   6. 5 个场景 × 120h（480 步）：累计能量闭合、外送通道上限、比率指标
 *   7. 场景对比：clear_windy 外送与自给率显著高于 calm_night
 *   8. 场景对比：calm_night 下网与放电显著激活，并出现化工降负荷
 *   9. 场景对比：压低外送通道上限使弃风弃光显著上升
 *  10. DES 快照耦合：电解槽繁忙率 50% vs 100% 调制化工负荷
 *  11. DES 快照兼容多种形状（扁平数值 / running+servers / 数组 / 百分数）
 *  12. setParam 热调参：装机、BESS、外送上限、受端系数
 *  13. setScenario 切换场景并反映在快照中
 *  14. createEnergy / stepEnergy 契约别名（docs/architecture.md §8.3）
 *  15. simulateDays 单日 / 五日：日汇总、24h 曲线、能量守恒
 *  16. 时间步：首步默认步长、重复时刻不重复积分、时间回退安全
 *  17. 确定性：同序列重复仿真结果逐位一致
 *  18. reset 清空累计、历史与 SOC
 *  19. 环形历史缓冲区长度与最新点
 *  20. updateConfig 整块热更新与非法输入安全
 *
 * 直接运行：node tests/energy-dispatch.test.mjs
 * 也会被 tests/verify-all.mjs（npm test）调用。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { loadSpecFile } from '../scripts/lib.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const energyPath = path.join(root, 'src', 'sgls-energy.js')
const specPath = path.join(root, 'src', 'spec.js')
const require = createRequire(import.meta.url)

const source = fs.readFileSync(energyPath, 'utf8')
const SGLS = require(energyPath)
const CFG = SGLS.defaultConfig
const D = SGLS.dispatchDefaults

const BALANCE_TOL = 1e-6
const MW_TOL = 1e-9
const SCENARIOS = ['normal', 'clear_windy', 'calm_night', 'cloudy_gust', 'grid_limited']
const STEP_SEC = 900 // 15 min
const STEP_HOURS = STEP_SEC / 3600

/** 递归检查对象里没有 NaN / Infinity */
function assertFinite(value, where = 'root') {
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${where} 不是有限数：${value}`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertFinite(v, `${where}[${i}]`))
    return
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) assertFinite(v, `${where}.${k}`)
  }
}

const POWER_KEYS = [
  'windMW', 'solarMW', 'totalRenewableMW',
  'chemicalLoadMW', 'electrolyzerLoadMW', 'baseChemicalLoadMW',
  'chemicalLoadServedMW', 'chemicalUnservedMW',
  'externalLoadMW', 'externalServedMW', 'externalUnservedMW',
  'totalOutboundPowerMW', 'gridExportMW', 'maxGridExportMW',
  'bessChargeMW', 'bessDischargeMW', 'bessLossMW', 'batteryMW',
  'gridImportMW', 'maxGridImportMW',
  'curtailmentMW', 'unservedLoadMW', 'balanceErrorMW',
  'soc', 'socPct', 'storedMWh',
]
const NON_NEGATIVE_KEYS = POWER_KEYS.filter(
  (k) => k !== 'balanceErrorMW' && k !== 'batteryMW',
)

/** 单步不变量：功率平衡、非负有限、SOC 包线、通道与负荷守恒 */
function assertStepInvariants(s, label = '') {
  for (const k of POWER_KEYS) {
    assert.ok(Number.isFinite(s[k]), `${label} ${k} 不是有限数：${s[k]}`)
  }
  for (const k of NON_NEGATIVE_KEYS) {
    assert.ok(s[k] >= -1e-12, `${label} ${k} 为负：${s[k]}`)
  }

  const lhs = s.windMW + s.solarMW + s.bessDischargeMW + s.gridImportMW
  const rhs =
    s.chemicalLoadServedMW + s.externalServedMW + s.bessChargeMW + s.gridExportMW + s.curtailmentMW
  assert.ok(
    Math.abs(lhs - rhs) < BALANCE_TOL,
    `${label} 功率平衡被打破：${lhs} ≠ ${rhs}（差 ${lhs - rhs} MW）`,
  )
  assert.ok(
    Math.abs(s.balanceErrorMW) < BALANCE_TOL,
    `${label} balanceErrorMW 超标：${s.balanceErrorMW}`,
  )

  // 负荷侧守恒：供给 + 未供给 = 需求
  assert.ok(
    Math.abs(s.chemicalLoadServedMW + s.unservedLoadMW - s.chemicalLoadMW) < MW_TOL,
    `${label} 化工负荷不守恒`,
  )
  assert.ok(
    Math.abs(s.externalServedMW + s.externalUnservedMW - s.externalLoadMW) < MW_TOL,
    `${label} 受端负荷不守恒`,
  )
  assert.ok(
    Math.abs(s.totalOutboundPowerMW - (s.externalServedMW + s.gridExportMW)) < MW_TOL,
    `${label} 对外传输合计口径错误`,
  )
  if (s.maxGridExportMW >= 0) {
    assert.ok(
      s.totalOutboundPowerMW <= s.maxGridExportMW + 1e-9,
      `${label} 外送越限：${s.totalOutboundPowerMW} > ${s.maxGridExportMW}`,
    )
  }
  if (s.maxGridImportMW >= 0) {
    assert.ok(
      s.gridImportMW <= s.maxGridImportMW + 1e-9,
      `${label} 下网越限：${s.gridImportMW} > ${s.maxGridImportMW}`,
    )
  }

  // SOC 包线（文档 §4.1：10% ~ 90%）
  assert.ok(s.soc >= 0.1 - 1e-9, `${label} SOC 越过下沿：${s.soc}`)
  assert.ok(s.soc <= 0.9 + 1e-9, `${label} SOC 越过上沿：${s.soc}`)

  assert.equal(typeof s.loadSheddingAlert, 'boolean', `${label} loadSheddingAlert 应为布尔`)
  assertFinite(
    {
      simSec: s.simSec,
      hourOfDay: s.hourOfDay,
      dayIndex: s.dayIndex,
      dtHours: s.dtHours,
      totalWindMWh: s.totalWindMWh,
      totalChemicalMWh: s.totalChemicalMWh,
      importedMWh: s.importedMWh,
      curtailedMWh: s.curtailedMWh,
      exportedMWh: s.exportedMWh,
      greenSelfSufficiencyPct: s.greenSelfSufficiencyPct,
      renewableUtilizationPct: s.renewableUtilizationPct,
      curtailmentPct: s.curtailmentPct,
    },
    label,
  )
}

/** 跑 steps 步（15 min 中点采样），返回引擎与逐步快照。 */
function runSteps(scenario, steps, config) {
  const engine = SGLS.createSglsEngine(config, { scenario, defaultDtHours: STEP_HOURS })
  const snaps = []
  for (let i = 0; i < steps; i++) {
    snaps.push(engine.step((i + 0.5) * STEP_SEC))
  }
  return { engine, snaps }
}

/* =====================================================================
 * 1. 脚本语义
 * ===================================================================*/

test('可作为普通 <script> 执行：无顶层 import/export，挂载调度引擎 API', () => {
  const moduleLines = source
    .split(/\r?\n/)
    .filter((line) => /^\s*(?:import|export)\b/.test(line))
  assert.deepEqual(moduleLines, [], `src/sgls-energy.js 含顶层 import/export：\n${moduleLines.join('\n')}`)
  assert.ok(!/Math\.random\s*\(/.test(source), '能量引擎不得调用 Math.random()')
  assert.ok(!/\bwindow\s*\./.test(source), 'src/sgls-energy.js 不得直接引用 window')

  assert.doesNotThrow(() => new vm.Script(source, { filename: energyPath }))

  const ctx = { console }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  vm.runInContext(source, ctx, { filename: energyPath })
  const S = ctx.FactorySkill.SGLS
  for (const fn of [
    'createSglsEngine', 'createEnergy', 'stepEnergy', 'simulateDays',
    'resolveChemicalLoad', 'receiverTargetMW', 'readStationUtilization',
  ]) {
    assert.equal(typeof S[fn], 'function', `沙箱里缺少 SGLS.${fn}`)
  }
  // 沙箱里跑一段，确认不依赖 window / document
  const e = S.createEnergy()
  const s = e.step(900)
  assert.ok(s.dtHours > 0)
  assert.ok(Math.abs(s.balanceErrorMW) < BALANCE_TOL)

  assert.equal(SGLS, require(energyPath))
  assert.equal(SGLS.createEnergy, SGLS.createSglsEngine, 'createEnergy 必须与 createSglsEngine 同一实现')
})

/* =====================================================================
 * 2. 配置对齐
 * ===================================================================*/

test('调度兜底参数与 src/spec.js 的 sglsConfig（load / receiver / grid）逐项一致', () => {
  const { spec } = loadSpecFile(specPath)
  const c = spec.sglsConfig
  assert.equal(D.chemMW, c.load.chemMW)
  assert.equal(D.chemMWhPerDay, c.load.chemMWhPerDay)
  assert.equal(D.electrolyzerUnits, c.load.electrolyzerUnits)
  assert.equal(D.electrolyzerUnitMW, c.load.electrolyzerUnitMW)
  assert.equal(D.electrolyzerNameplateMW, c.load.electrolyzerNameplateMW)
  assert.equal(D.h2PerTonneKg, c.load.h2PerTonne)
  assert.equal(D.yieldChain, c.load.yieldChain)
  assert.equal(D.dayMW, c.receiver.dayMW)
  assert.equal(D.nightMW, c.receiver.nightMW)
  assert.deepEqual(Array.from(D.dayHours), Array.from(c.receiver.dayHours))

  // 辅助负荷逐项对齐 breakdown 表
  const byId = Object.fromEntries(c.load.breakdown.map((x) => [x.id, x.mw]))
  assert.equal(D.aux.h2_storage, byId.h2_storage)
  assert.equal(D.aux.asu_n2, byId.asu_n2)
  assert.equal(D.aux.haber_bosch, byId.haber_bosch)
  assert.equal(D.aux.utilities, byId.utilities)
  assert.ok(Math.abs(byId.electrolyzer - D.electrolyzerBaseMW) < 1e-9)

  // resolveDispatchConfig 也读同一份 sglsConfig
  const d = SGLS.resolveDispatchConfig(c)
  assert.equal(d.chemMW, c.load.chemMW)
  assert.equal(d.electrolyzer.nameplateMW, 60)
  assert.ok(Math.abs(d.electrolyzer.baseUtil - 46.73 / 60) < 1e-12)
  assert.ok(Math.abs(d.ratedMW - 71.26) < 1e-9)
})

test('化工基线负荷 57.99 MW：电解 46.73 + 辅助 11.26（文档 §3.2）', () => {
  const chem = SGLS.resolveChemicalLoad(CFG, null)
  assert.ok(Math.abs(chem.chemicalLoadMW - 57.99) < 1e-9, `基线 ${chem.chemicalLoadMW}`)
  assert.ok(Math.abs(chem.electrolyzerLoadMW - 46.73) < 1e-9)
  assert.ok(Math.abs(chem.baseChemicalLoadMW - 11.26) < 1e-9)
  assert.ok(Math.abs(chem.electrolyzerUtilization - 46.73 / 60) < 1e-12)

  // 引擎在不传 desSnapshot 时的首步化工负荷同口径
  const e = SGLS.createSglsEngine()
  const s = e.step(900)
  assert.ok(Math.abs(s.chemicalLoadMW - 57.99) < 1e-9)
  assert.ok(Math.abs(s.electrolyzerLoadMW - 46.73) < 1e-9)
  assert.ok(Math.abs(s.baseChemicalLoadMW - 11.26) < 1e-9)
})

test('受端园区目标曲线：日间 30 MW / 夜间 18 MW，日出日落平滑过渡（文档 §4.5）', () => {
  assert.ok(Math.abs(SGLS.receiverTargetMW(0, CFG) - 18) < 1e-9)
  assert.ok(Math.abs(SGLS.receiverTargetMW(3, CFG) - 18) < 1e-9)
  assert.ok(Math.abs(SGLS.receiverTargetMW(12, CFG) - 30) < 1e-9)
  assert.ok(Math.abs(SGLS.receiverTargetMW(16, CFG) - 30) < 1e-9)
  assert.ok(Math.abs(SGLS.receiverTargetMW(23, CFG) - 18) < 1e-9)

  const at6 = SGLS.receiverTargetMW(6, CFG)
  const at18 = SGLS.receiverTargetMW(18, CFG)
  assert.ok(at6 > 18 && at6 < 30, `06:00 应处于过渡区：${at6}`)
  assert.ok(at18 > 18 && at18 < 30, `18:00 应处于过渡区：${at18}`)
  // 单调过渡：04:30 与 07:30 之间逐步抬升
  let prev = SGLS.receiverTargetMW(4.5, CFG)
  for (let h = 4.75; h <= 7.5; h += 0.25) {
    const v = SGLS.receiverTargetMW(h, CFG)
    assert.ok(v >= prev - 1e-12, `日夜切换不单调：${h} h`)
    prev = v
  }

  // 系数与比例
  assert.ok(Math.abs(SGLS.receiverTargetMW(12, CFG, { externalLoadScale: 2 }) - 60) < 1e-9)
  assert.ok(Math.abs(SGLS.receiverTargetMW(12, CFG, { receiverFactor: 0.5 }) - 15) < 1e-9)
  assert.ok(Math.abs(SGLS.receiverTargetMW(12, CFG, { externalLoadScale: 0 }) - 0) < 1e-9)
})

/* =====================================================================
 * 3. 全系统功率平衡：5 场景 × 24h
 * ===================================================================*/

test('5 个场景 × 24h（96 步）：每步功率平衡 < 1e-6、全部分项非负有限、SOC 不越界', () => {
  for (const scenario of SCENARIOS) {
    const { engine, snaps } = runSteps(scenario, 96)
    assert.equal(snaps.length, 96)
    for (let i = 0; i < snaps.length; i++) {
      assertStepInvariants(snaps[i], `${scenario} 第 ${i} 步`)
    }
    // 累计量必须单调不减
    let prev = null
    for (const s of snaps) {
      for (const k of [
        'totalWindMWh', 'totalSolarMWh', 'totalRenewableMWh', 'totalChemicalMWh',
        'totalExternalServedMWh', 'exportedMWh', 'gridExportMWh', 'importedMWh',
        'curtailedMWh', 'bessChargedMWh', 'bessDischargedMWh', 'bessLossMWh',
        'estimatedH2Tonnes', 'estimatedNh3ExportTonnes', 'unservedMWh',
      ]) {
        assert.ok(Number.isFinite(s[k]), `${scenario} ${k} 非有限`)
        if (prev) assert.ok(s[k] >= prev[k] - 1e-12, `${scenario} ${k} 回退`)
      }
      prev = s
    }
    const sum = engine.getSummary()
    assert.equal(sum.steps, 96)
    assert.ok(Math.abs(sum.hoursSimulated - 24) < 1e-9)
  }
})

test('5 个场景 × 120h（480 步）：累计能量闭合、外送通道上限、比率指标自洽', () => {
  for (const scenario of SCENARIOS) {
    const { engine, snaps } = runSteps(scenario, 480)
    for (let i = 0; i < snaps.length; i += 7) assertStepInvariants(snaps[i], `${scenario} 120h 第 ${i} 步`)
    // 末步也要查
    assertStepInvariants(snaps[snaps.length - 1], `${scenario} 120h 末步`)

    const t = engine.getSummary()
    assert.equal(t.steps, 480)
    assert.ok(Math.abs(t.hoursSimulated - 120) < 1e-9)
    assert.equal(t.scenario, scenario)

    // 积分能量闭合：gen + import = chem + 对外传输 + 弃电 + (充电 − 放电)
    const closure =
      t.totalRenewableMWh + t.importedMWh -
      (t.totalChemicalMWh + t.exportedMWh + t.curtailedMWh + t.bessChargedMWh - t.bessDischargedMWh)
    assert.ok(Math.abs(closure) < 1e-6, `${scenario} 能量不闭合：${closure}`)

    // 对外传输 = 园区直供 + 上网
    assert.ok(
      Math.abs(t.exportedMWh - (t.totalExternalServedMWh + t.gridExportMWh)) < 1e-6,
      `${scenario} 对外传输口径错误`,
    )
    // 比率自洽
    assert.ok(t.greenSelfSufficiencyPct >= 0 && t.greenSelfSufficiencyPct <= 100)
    assert.ok(t.renewableUtilizationPct >= 0 && t.renewableUtilizationPct <= 100)
    assert.ok(t.curtailmentPct >= 0 && t.curtailmentPct <= 100)
    assert.ok(Math.abs(t.renewableUtilizationPct + t.curtailmentPct - 100) < 1e-9)
    // H2 只来自电解槽（占化工负荷 46.73/57.99 ≈ 0.806），口径校验放宽到 ±5%
    const h2Ratio = t.estimatedH2Tonnes / (t.totalChemicalMWh / D.kwhPerKgH2)
    assert.ok(h2Ratio > 0.76 && h2Ratio < 0.85, `H2 口径异常：${h2Ratio}`)
    assert.ok(t.estimatedNh3ExportTonnes > 0)

    // 每一步都不超过通道上限（已在 assertStepInvariants 里查过，这里再抽末端快照）
    const last = snaps[snaps.length - 1]
    assert.ok(last.totalOutboundPowerMW <= last.maxGridExportMW + 1e-9)
  }
})

/* =====================================================================
 * 4. 场景对比的物理合理性
 * ===================================================================*/

function dayTotals(scenario) {
  return SGLS.simulateDays(1, CFG, { scenario }).totals
}

test('场景对比：clear_windy 对外绿电传输与绿电自给率显著高于 calm_night', () => {
  const windy = dayTotals('clear_windy')
  const calm = dayTotals('calm_night')
  const normal = dayTotals('normal')

  assert.ok(windy.exportedMWh > 800, `大风日对外传输仅 ${windy.exportedMWh.toFixed(1)} MWh`)
  assert.ok(
    windy.exportedMWh > calm.exportedMWh * 10,
    `大风日 ${windy.exportedMWh.toFixed(1)} 应远高于夜间低谷 ${calm.exportedMWh.toFixed(1)}`,
  )
  assert.ok(windy.exportedMWh > normal.exportedMWh * 3)
  assert.ok(windy.gridExportMWh > calm.gridExportMWh + 100)
  assert.ok(windy.importedMWh < 1, `大风日不应下网：${windy.importedMWh}`)
  assert.ok(windy.greenSelfSufficiencyPct >= 99.9)
  assert.ok(
    windy.greenSelfSufficiencyPct > calm.greenSelfSufficiencyPct + 20,
    `自给率对比：${windy.greenSelfSufficiencyPct} vs ${calm.greenSelfSufficiencyPct}`,
  )
  // 大风日也应触顶通道 → 出现弃电（文档 §4.6）
  assert.ok(windy.curtailedMWh > 1, `大风日应有弃风弃光：${windy.curtailedMWh}`)
  assert.ok(windy.socPct >= 85, `大风日应充满电：${windy.socPct}`)
})

test('场景对比：calm_night 下 BESS 放电与下网补电显著激活，并出现化工降负荷', () => {
  const calm = dayTotals('calm_night')
  const normal = dayTotals('normal')

  assert.ok(calm.bessDischargedMWh > 10, `夜间低谷放电过少：${calm.bessDischargedMWh}`)
  assert.ok(calm.importedMWh > 500, `夜间低谷下网过少：${calm.importedMWh}`)
  assert.ok(calm.importedMWh > normal.importedMWh * 10)
  assert.ok(calm.greenSelfSufficiencyPct < 60, `自给率应显著下降：${calm.greenSelfSufficiencyPct}`)
  assert.ok(calm.curtailedMWh < 1e-9, `夜间低谷不应弃电：${calm.curtailedMWh}`)
  // 下网 50 MW 上限顶死 + 电池放空 → 化工降负荷报警
  assert.ok(calm.unservedMWh > 0.5, `应出现化工降负荷：${calm.unservedMWh}`)

  const { snaps } = runSteps('calm_night', 96)
  const alertSteps = snaps.filter((s) => s.loadSheddingAlert)
  assert.ok(alertSteps.length > 0, 'calm_night 应触发 loadSheddingAlert')
  assert.ok(snaps.some((s) => s.gridImportMW > 1), 'calm_night 应出现下网补电')
  assert.ok(snaps[0].soc <= 0.5 + 1e-9)
  assert.ok(Math.abs(snaps[95].soc - 0.1) < 1e-9, `末 SOC 应放到下沿：${snaps[95].soc}`)
})

test('场景对比：压低外送通道上限使弃风弃光显著上升（grid_limited）', () => {
  const free = runSteps('clear_windy', 96).engine.getSummary()
  const limited = SGLS.createSglsEngine(CFG, { scenario: 'clear_windy', defaultDtHours: STEP_HOURS })
  limited.setParam('maxGridExportMW', 30)
  for (let i = 0; i < 96; i++) limited.step((i + 0.5) * STEP_SEC)
  const cut = limited.getSummary()

  assert.equal(limited.getParameters().maxGridExportMW, 30)
  assert.ok(cut.curtailedMWh > 300, `受限后弃电仅 ${cut.curtailedMWh.toFixed(1)} MWh`)
  assert.ok(cut.curtailedMWh > free.curtailedMWh * 5, `${cut.curtailedMWh} vs ${free.curtailedMWh}`)
  assert.ok(cut.exportedMWh < free.exportedMWh)
  assert.ok(cut.curtailmentPct > free.curtailmentPct + 10)

  // 场景预设本身就带 30 MW 外送上限
  const preset = SGLS.createSglsEngine(CFG, { scenario: 'grid_limited' })
  assert.equal(preset.getParameters().maxGridExportMW, 30)
  const s = preset.step(12 * 3600)
  assert.ok(s.maxGridExportMW <= 30 + 1e-9)

  // 同一 30 MW 通道叠加"大风资源"（把风电装机翻倍模拟大风日）：弃电大幅上升
  const stormy = SGLS.createSglsEngine(CFG, { scenario: 'grid_limited' })
  stormy.setParam('windInstalledMW', 240)
  for (let i = 0; i < 96; i++) stormy.step((i + 0.5) * STEP_SEC)
  const stormyTotal = stormy.getSummary()
  assert.equal(stormy.getParameters().maxGridExportMW, 30)
  assert.ok(stormyTotal.curtailedMWh > 300, `grid_limited 大风工况弃电仅 ${stormyTotal.curtailedMWh}`)
  assert.ok(stormyTotal.curtailedMWh > stormyTotal.exportedMWh * 0.5)
  assert.ok(stormyTotal.curtailmentPct > 10)
})

/* =====================================================================
 * 5. DES 快照耦合
 * ===================================================================*/

test('DES 快照耦合：电解槽繁忙率 50% vs 100% 动态调制化工负荷', () => {
  const one = (snap) => {
    const e = SGLS.createSglsEngine()
    return e.step(900, snap)
  }
  const s50 = one({ stations: { electrolyzer: { utilization: 0.5 } } })
  const s100 = one({ stations: { electrolyzer: { utilization: 1.0 } } })
  const base = one(null)

  assert.ok(Math.abs(s50.electrolyzerLoadMW - 30) < 1e-9, `50% 电解负荷 ${s50.electrolyzerLoadMW}`)
  assert.ok(Math.abs(s100.electrolyzerLoadMW - 60) < 1e-9, `100% 电解负荷 ${s100.electrolyzerLoadMW}`)
  assert.ok(Math.abs(base.electrolyzerLoadMW - 46.73) < 1e-9)
  assert.ok(
    s50.chemicalLoadMW < base.chemicalLoadMW && base.chemicalLoadMW < s100.chemicalLoadMW,
    `化工负荷未随繁忙率单调变化：${s50.chemicalLoadMW} / ${base.chemicalLoadMW} / ${s100.chemicalLoadMW}`,
  )
  // 半刚性辅助负荷：H2 压缩随流量走，但不超过 120% 过载裕度
  const flow50 = Math.min(1.2, 0.5 / (46.73 / 60))
  assert.ok(Math.abs(s50.baseChemicalLoadMW - (1.8 * flow50 + 5.3 + 1.87 + 2.29)) < 1e-9)
  assert.ok(Math.abs(s100.baseChemicalLoadMW - (1.8 * 1.2 + 5.3 + 1.87 + 2.29)) < 1e-9)

  // 100% 运行时供能不足，化工供给按比例扣减但等式仍闭合
  assert.ok(s100.chemicalLoadServedMW <= s100.chemicalLoadMW + 1e-9)
  assert.ok(Math.abs(s100.balanceErrorMW) < BALANCE_TOL)

  // 低负荷时同样调制（10% 繁忙率）
  const s10 = one({ electrolyzer: { busyRate: 0.1 } })
  assert.ok(Math.abs(s10.electrolyzerLoadMW - 6) < 1e-9)
  assert.ok(s10.chemicalLoadMW < s50.chemicalLoadMW)
})

test('DES 快照兼容多种形状：百分数 / running+servers / 数组 / 扁平数值', () => {
  assert.equal(SGLS.readStationUtilization({ stations: { electrolyzer: { busyRate: 50 } } }, 'electrolyzer'), 0.5)
  assert.equal(SGLS.readStationUtilization({ electrolyzer: { running: 6, servers: 12 } }, 'electrolyzer'), 0.5)
  assert.equal(SGLS.readStationUtilization({ byStation: { electrolyzer: { utilizationPct: 25 } } }, 'electrolyzer'), 0.25)
  assert.equal(
    SGLS.readStationUtilization({ stations: [{ id: 'electrolyzer', activeShare: 0.75 }] }, 'electrolyzer'),
    0.75,
  )
  assert.equal(SGLS.readStationUtilization({ electrolyzer: 0.4 }, 'electrolyzer'), 0.4)
  assert.equal(SGLS.readStationUtilization({ electrolyzer: '60%' }, 'electrolyzer'), null) // 非数字字符串不猜
  assert.equal(SGLS.readStationUtilization(null, 'electrolyzer'), null)
  assert.equal(SGLS.readStationUtilization({}, 'electrolyzer'), null)

  // 数组形状端到端
  const e = SGLS.createSglsEngine()
  const s = e.step(900, { stations: [{ id: 'electrolyzer', utilization: 0.5 }] })
  assert.ok(Math.abs(s.electrolyzerLoadMW - 30) < 1e-9)
})

/* =====================================================================
 * 6. 热调参与场景切换
 * ===================================================================*/

test('setParam 热调参：装机、BESS、外送上限、受端系数全部即时生效', () => {
  // 1) 风电停机 → 该步出力严格为 0
  const e = SGLS.createSglsEngine()
  e.setParam('windInstalledMW', 0)
  assert.equal(e.getParameters().windInstalledMW, 0)
  const s0 = e.step(3600)
  assert.equal(s0.windMW, 0)

  // 2) 光伏装机翻倍 → 同一时刻出力精确翻倍（峰值比例保持）
  const a = SGLS.createSglsEngine()
  const b = SGLS.createSglsEngine()
  b.setParam('solarInstalledMW', 133.4)
  const sa = a.step(12 * 3600)
  const sb = b.step(12 * 3600)
  assert.ok(sa.solarMW > 1)
  assert.ok(Math.abs(sb.solarMW - sa.solarMW * 2) < 1e-9, `${sb.solarMW} vs ${sa.solarMW * 2}`)
  assert.ok(Math.abs(b.getParameters().solarPeakMW - 84.6) < 1e-9)

  // 3) BESS 功率 / 容量
  const c = SGLS.createSglsEngine()
  c.setParam('bessPowerMW', 10)
  assert.equal(c.getParameters().bessChargeMaxMW, 10)
  assert.equal(c.getParameters().bessDischargeMaxMW, 10)
  const sc = c.step(3 * 3600)
  assert.ok(sc.bessChargeMW <= 10 + 1e-9)
  c.setParam('bessCapacityMWh', 0)
  assert.equal(c.getParameters().bessCapacityMWh, 0)
  const sc0 = c.step(3 * 3600 + 900)
  assert.equal(sc0.bessChargeMW, 0)
  assert.equal(sc0.soc, 0)

  // 4) 外送上限
  const d = SGLS.createSglsEngine(CFG, { scenario: 'clear_windy' })
  d.setParam('maxGridExportMW', 10)
  const sd = d.step(12 * 3600)
  assert.equal(d.getParameters().maxGridExportMW, 10)
  assert.ok(sd.totalOutboundPowerMW <= 10 + 1e-9)
  assert.ok(sd.curtailmentMW > 0)

  // 5) 受端系数（大装机保证富余充足）
  const mk = (scale) => {
    const x = SGLS.createSglsEngine(CFG, { scenario: 'clear_windy' })
    x.setParam('windInstalledMW', 300)
    x.setParam('maxGridExportMW', 300)
    x.setParam('externalLoadScale', scale)
    return x.step(2 * 3600)
  }
  const x1 = mk(1)
  const x2 = mk(2)
  assert.ok(Math.abs(x1.externalLoadMW - 21.6) < 1e-9)
  assert.ok(Math.abs(x2.externalLoadMW - 43.2) < 1e-9)
  assert.ok(x2.externalServedMW > x1.externalServedMW + 20)

  // 6) 非法参数 / 未知键不破坏引擎
  const before = e.getParameters()
  e.setParam('windInstalledMW', NaN)
  e.setParam('noSuchParam', 123)
  assert.deepEqual(e.getParameters(), before)
  assertStepInvariants(e.step(3600 + 900), '非法参数后')
})

test('setScenario 切换场景并反映在快照中；未知场景保持现状', () => {
  const e = SGLS.createSglsEngine()
  const normal = e.step(3 * 3600)
  assert.equal(e.getScenario(), 'normal')
  assert.equal(normal.scenario, 'normal')

  assert.equal(e.setScenario('clear_windy'), 'clear_windy')
  const windy = e.step(3 * 3600 + 900)
  assert.equal(windy.scenario, 'clear_windy')
  assert.ok(windy.windMW > normal.windMW * 1.5, `切换场景后风电未放大：${windy.windMW} vs ${normal.windMW}`)
  assert.equal(e.getParameters().receiverFactor, 1.2)

  assert.equal(e.setScenario('no_such_scenario'), 'clear_windy')
  assert.equal(e.getScenario(), 'clear_windy')

  // grid_limited 的外送上限来自场景预设
  e.setScenario('grid_limited')
  assert.equal(e.getParameters().maxGridExportMW, 30)
})

/* =====================================================================
 * 7. 契约别名
 * ===================================================================*/

test('createEnergy / stepEnergy 契约别名完全可用（docs/architecture.md §8.3）', () => {
  assert.equal(SGLS.createEnergy, SGLS.createSglsEngine)

  const engine = SGLS.createEnergy(CFG, { scenario: 'normal' })
  for (const m of [
    'step', 'getSnapshot', 'getSummary', 'getHistory', 'setScenario',
    'setParam', 'updateConfig', 'reset',
  ]) {
    assert.equal(typeof engine[m], 'function', `引擎缺少 ${m}()`)
  }

  const s1 = SGLS.stepEnergy(engine, STEP_SEC, null)
  const s2 = engine.step(STEP_SEC * 2)
  assert.equal(s1.dtHours, STEP_HOURS)
  assert.equal(s2.dtHours, STEP_HOURS)
  assert.ok(Math.abs(s1.balanceErrorMW) < BALANCE_TOL)
  assert.ok(Math.abs(s2.balanceErrorMW) < BALANCE_TOL)

  // 与直接使用引擎完全等价（同序列逐步比对）
  const viaAlias = SGLS.createEnergy(CFG, { scenario: 'clear_windy' })
  const direct = SGLS.createSglsEngine(CFG, { scenario: 'clear_windy' })
  for (let i = 0; i < 24; i++) {
    const t = (i + 0.5) * STEP_SEC
    assert.deepEqual(SGLS.stepEnergy(viaAlias, t), direct.step(t))
  }
  assert.deepEqual(viaAlias.getSummary(), direct.getSummary())

  assert.throws(() => SGLS.stepEnergy(null, 0), TypeError)
})

/* =====================================================================
 * 8. simulateDays
 * ===================================================================*/

test('simulateDays 单日：日汇总与 24h 曲线完整、能量守恒', () => {
  const r = SGLS.simulateDays(1, CFG, { scenario: 'normal' })
  assert.equal(r.days, 1)
  assert.equal(r.stepsPerDay, 96)
  assert.equal(r.steps, 96)
  assert.equal(r.daily.length, 1)
  assert.equal(r.curve24h.hours.length, 96)

  const day = r.daily[0]
  assert.equal(day.dayIndex, 0)
  assert.ok(day.renewableMWh > 1000)
  assert.ok(day.chemicalMWh > 1300)
  assert.ok(day.h2Tonnes > 15 && day.h2Tonnes < 25, `H2 日产量 ${day.h2Tonnes}`)
  assert.ok(day.nh3Tonnes > 100 && day.nh3Tonnes < 140, `NH3 日产量 ${day.nh3Tonnes}`)
  assert.ok(day.endSoc >= 0.1 && day.endSoc <= 0.9)

  for (const k of ['windMW', 'solarMW', 'renewableMW', 'chemicalLoadMW', 'soc', 'gridExportMW']) {
    assert.equal(r.curve24h[k].length, 96)
    for (const v of r.curve24h[k]) assert.ok(Number.isFinite(v), `curve24h.${k} 非有限`)
  }
  // 曲线均值 × 24 ≈ 日电量
  const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length
  assert.ok(Math.abs(avg(r.curve24h.windMW) * 24 - day.windMWh) < 1e-6 * Math.max(1, day.windMWh))
  assert.ok(Math.abs(avg(r.curve24h.renewableMW) * 24 - day.renewableMWh) < 1e-6 * day.renewableMWh)

  // 日汇总与引擎累计一致
  assert.deepEqual(r.totals, r.engine.getSummary())
  assert.ok(Math.abs(day.renewableMWh - r.totals.totalRenewableMWh) < 1e-9)
  assert.ok(Math.abs(day.exportedMWh - r.totals.exportedMWh) < 1e-9)
})

test('simulateDays 五日：逐日汇总求和等于总量，曲线为多日平均', () => {
  const r = SGLS.simulateDays(5, CFG, { scenario: 'normal', stepsPerDay: 96 })
  assert.equal(r.daily.length, 5)
  assert.equal(r.steps, 480)
  const sum = (key) => r.daily.reduce((a, d) => a + d[key], 0)
  assert.ok(Math.abs(sum('renewableMWh') - r.totals.totalRenewableMWh) < 1e-6)
  assert.ok(Math.abs(sum('exportedMWh') - r.totals.exportedMWh) < 1e-6)
  assert.ok(Math.abs(sum('curtailedMWh') - r.totals.curtailedMWh) < 1e-6)
  assert.ok(Math.abs(sum('h2Tonnes') - r.totals.estimatedH2Tonnes) < 1e-6)
  assert.ok(r.totals.estimatedNh3ExportTonnes > 500)
  assert.equal(r.history.length, 96) // 环形缓冲上限

  // 多日平均曲线：均值 × 24 ≈ 日均电量
  const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length
  const dayAvgRenewable = r.totals.totalRenewableMWh / 5
  assert.ok(Math.abs(avg(r.curve24h.renewableMW) * 24 - dayAvgRenewable) < 1e-6 * dayAvgRenewable)

  // 步长更粗（stepsPerDay=24）也能跑通
  const coarse = SGLS.simulateDays(1, CFG, { scenario: 'clear_windy', stepsPerDay: 24 })
  assert.equal(coarse.steps, 24)
  assert.ok(coarse.totals.totalRenewableMWh > 2000)
})

/* =====================================================================
 * 9. 时间步与确定性
 * ===================================================================*/

test('时间步：首步默认 0.25 h、可显式覆盖、重复时刻不重复积分、时间回退安全', () => {
  const e = SGLS.createSglsEngine()
  const first = e.step(900)
  assert.equal(first.dtHours, 0.25)
  const afterFirst = e.getSummary().totalRenewableMWh

  // 同一时刻重绘：只刷新视图，不积分
  const redraw = e.step(900)
  assert.equal(redraw.dtHours, 0)
  assert.equal(e.getSummary().totalRenewableMWh, afterFirst)
  assert.equal(e.getSummary().steps, 1)

  // 正常推进：0.5 h
  const next = e.step(900 + 1800)
  assert.equal(next.dtHours, 0.5)
  assert.ok(e.getSummary().totalRenewableMWh > afterFirst)

  // 时间回退：当作重绘，且不把游标退回去
  const beforeRewind = e.getSummary().totalRenewableMWh
  const backward = e.step(100)
  assert.equal(backward.dtHours, 0)
  assert.equal(e.getSummary().totalRenewableMWh, beforeRewind)
  const forward = e.step(900 + 1800 + 900)
  assert.equal(forward.dtHours, 0.25)

  // 非法时间：NaN 时按当前时刻重绘，不产生 NaN
  const nan = e.step(NaN)
  assert.equal(nan.dtHours, 0)
  assertStepInvariants(nan, 'NaN 时刻')

  // 首步显式步长
  const e2 = SGLS.createSglsEngine(CFG, { defaultDtHours: 1 })
  assert.equal(e2.step(3600).dtHours, 1)
  const e3 = SGLS.createSglsEngine()
  assert.equal(e3.step(900, null, { dtHours: 0.1 }).dtHours, 0.1)
})

test('确定性：同一序列重复仿真结果逐位一致', () => {
  const a = SGLS.simulateDays(2, CFG, { scenario: 'cloudy_gust' })
  const b = SGLS.simulateDays(2, CFG, { scenario: 'cloudy_gust' })
  assert.deepEqual(a.totals, b.totals)
  assert.deepEqual(a.daily, b.daily)
  assert.deepEqual(a.curve24h, b.curve24h)
  assert.deepEqual(a.history, b.history)
})

test('reset 清空累计、历史与 SOC，并支持换配置', () => {
  const e = SGLS.createSglsEngine(CFG, { scenario: 'clear_windy' })
  for (let i = 0; i < 12; i++) e.step((i + 0.5) * STEP_SEC)
  assert.ok(e.getSummary().totalRenewableMWh > 0)
  assert.ok(e.getHistory().length > 0)

  const snap = e.reset()
  const t = e.getSummary()
  assert.equal(t.steps, 0)
  assert.equal(t.hoursSimulated, 0)
  assert.equal(t.totalRenewableMWh, 0)
  assert.equal(t.exportedMWh, 0)
  assert.equal(t.curtailedMWh, 0)
  assert.equal(t.estimatedH2Tonnes, 0)
  assert.equal(t.soc, 0.5)
  assert.deepEqual(e.getHistory(), [])
  assert.equal(snap.dtHours, 0)
  assert.equal(e.getScenario(), 'clear_windy') // 场景保留

  // reset 后首步重新取默认步长
  assert.equal(e.step(900).dtHours, 0.25)

  // 换配置重置：容量换小后 SOC 落在新包线内
  const fresh = e.reset({ bess: { capacityMWh: 20 } })
  assert.equal(e.getParameters().bessCapacityMWh, 20)
  assert.ok(fresh.soc >= 0.1 - 1e-9 && fresh.soc <= 0.9 + 1e-9)
})

test('环形历史缓冲区：长度受限、按时间顺序、最新点与末步一致', () => {
  const e = SGLS.createSglsEngine(CFG, { scenario: 'normal', historyLength: 8 })
  for (let i = 0; i < 20; i++) e.step((i + 0.5) * STEP_SEC)
  const h = e.getHistory()
  assert.equal(h.length, 8)
  for (let i = 1; i < h.length; i++) assert.ok(h[i].simSec > h[i - 1].simSec)
  const last = e.getSnapshot()
  assert.equal(h[h.length - 1].simSec, last.simSec)
  assert.equal(h[h.length - 1].soc, last.soc)

  // 重绘不产生历史点
  const n = e.getHistory().length
  e.step(20 * STEP_SEC)
  assert.equal(e.getHistory().length, n)

  // getHistory 返回副本，改动不影响引擎
  h[0].windMW = -1
  assert.ok(e.getHistory()[0].windMW >= 0)
})

/* =====================================================================
 * 10. updateConfig
 * ===================================================================*/

test('updateConfig 整块热更新：分支合并、扁平键、非法输入安全', () => {
  const e = SGLS.createSglsEngine()
  const p = e.updateConfig({
    scenario: 'clear_windy',
    source: { wind: { installedMW: 200 }, solar: { pvACMW: 100 } },
    bess: { capacityMWh: 120, powerMW: 50 },
    grid: { exportMaxMW: 80, importMaxMW: 40 },
    receiver: { dayMW: 40, nightMW: 22 },
    externalLoadScale: 1.5,
  })
  assert.equal(p.scenario, 'clear_windy')
  assert.equal(p.windInstalledMW, 200)
  assert.equal(p.solarInstalledMW, 100)
  assert.equal(p.bessCapacityMWh, 120)
  assert.equal(p.bessChargeMaxMW, 50)
  assert.equal(p.maxGridExportMW, 60) // 场景 preset 30? → min(80, 30) = 30
  assert.equal(p.externalDayMW, 40)
  assert.equal(p.externalNightMW, 22)
  assert.equal(p.externalLoadScale, 1.5)

  const s = e.step(3600)
  assertStepInvariants(s, 'updateConfig 后')
  assert.ok(Math.abs(s.externalLoadMW - 22 * 1.5 * 1.2) < 1e-6) // 夜间 22 × 1.5 × receiverFactor 1.2

  // 非法输入不抛错
  assert.doesNotThrow(() => e.updateConfig(null))
  assert.doesNotThrow(() => e.updateConfig({}))
  e.updateConfig({ grid: { exportMaxMW: NaN }, bess: { capacityMWh: 'x' } })
  assert.equal(e.getParameters().bessCapacityMWh, 120)
  assert.ok(e.getParameters().maxGridExportMW >= 0)
})
