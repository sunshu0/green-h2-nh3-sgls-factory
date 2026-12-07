#!/usr/bin/env node
/*
 * Issue #05 BESS 回归测试：电化学储能充放电控制器与 SOC 状态机（src/sgls-energy.js §E）
 *
 * 覆盖：
 *   1. 脚本语义：无顶层 import/export、可 vm 执行、CJS require 可用
 *   2. 配置归一：spec / spec.sglsConfig / sglsConfig.bess / 裸 bess 配置 / 局部覆盖，
 *      默认值与 src/spec.js 的 sglsConfig.bess（文档 §4.1）逐项一致
 *   3. createBessState 初始状态（SOC 50%）
 *   4. 充电：功率限幅、SOC 上沿限幅、surplus、能量守恒、损耗口径
 *   5. 放电：功率限幅、SOC 下沿限幅、deficit、能量守恒、损耗口径
 *   6. 极端连续大功率充/放电：SOC 严格不越界、无 NaN
 *   7. 状态机：idle / charging / discharging / full / empty 五态转换
 *   8. 非法步长（dt <= 0 / NaN）与非法输入的安全返回
 *   9. 纯函数性：stepBess 不改传入 state
 *  10. 等效满循环次数公式
 *  11. createBessController：step / getState / reset / updateConfig 热调参
 *  12. 与 evaluateGeneration 串联跑 24h 典型日：无 NaN、每步守恒、日内充放趋势
 *
 * 直接运行：node tests/energy-bess.test.mjs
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
const BESS = SGLS.bessDefaults // 80 MWh / 40 MW / 0.94 / 10%~90% / 50%

const ENERGY_TOL = 1e-9 // MWh
const MW_TOL = 1e-9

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

/** 单步能量守恒 + 功率守恒 + SOC 包线，所有用例共用 */
function assertStepInvariants(out, cfg, label = '') {
  const etaC = cfg.chargeEfficiency
  const etaD = cfg.dischargeEfficiency
  const dt = out.dtHours
  const expectedDelta = out.chargeMW * dt * etaC - (out.dischargeMW * dt) / etaD
  assert.ok(
    Math.abs(out.deltaStoredMWh - expectedDelta) < ENERGY_TOL,
    `${label} 能量不守恒：ΔE=${out.deltaStoredMWh} ≠ ${expectedDelta}`,
  )

  if (out.netPowerMW > 0) {
    assert.ok(Math.abs(out.netPowerMW - (out.chargeMW + out.surplusMW)) < MW_TOL, `${label} 充电功率不守恒`)
    assert.ok(out.chargeMW <= cfg.maxChargeMW + MW_TOL, `${label} 充电超额定 ${out.chargeMW}`)
    assert.equal(out.dischargeMW, 0, `${label} 充电时不应放电`)
    assert.ok(Math.abs(out.lossMW - out.chargeMW * (1 - etaC)) < MW_TOL, `${label} 充电损耗口径错误`)
  } else if (out.netPowerMW < 0) {
    const need = -out.netPowerMW
    assert.ok(Math.abs(need - (out.dischargeMW + out.deficitMW)) < MW_TOL, `${label} 放电功率不守恒`)
    assert.ok(out.dischargeMW <= cfg.maxDischargeMW + MW_TOL, `${label} 放电超额定 ${out.dischargeMW}`)
    assert.equal(out.chargeMW, 0, `${label} 放电时不应充电`)
    assert.ok(Math.abs(out.lossMW - out.dischargeMW * (1 / etaD - 1)) < MW_TOL, `${label} 放电损耗口径错误`)
  } else {
    assert.equal(out.chargeMW, 0, `${label} 净功率 0 时不应充电`)
    assert.equal(out.dischargeMW, 0, `${label} 净功率 0 时不应放电`)
  }

  assert.ok(out.state.soc >= cfg.socMin - 1e-12, `${label} SOC 越过下沿：${out.state.soc}`)
  assert.ok(out.state.soc <= cfg.socMax + 1e-12, `${label} SOC 越过上沿：${out.state.soc}`)
  assert.ok(
    Math.abs(out.state.storedMWh - out.state.soc * cfg.capacityMWh) < 1e-9,
    `${label} soc 与 storedMWh 不自洽`,
  )
  assertFinite(out.state, `${label} state`)
  assertFinite(out, `${label} outcome`)
}

/* =====================================================================
 * 1. 脚本语义
 * ===================================================================*/

test('可作为普通 <script> 执行：无顶层 import/export，挂载 SGLS BESS API', () => {
  const moduleLines = source
    .split(/\r?\n/)
    .filter((line) => /^\s*(?:import|export)\b/.test(line))
  assert.deepEqual(moduleLines, [], `src/sgls-energy.js 含顶层 import/export：\n${moduleLines.join('\n')}`)
  assert.ok(!/Math\.random\s*\(/.test(source), '能量引擎不得调用 Math.random()')

  assert.doesNotThrow(() => new vm.Script(source, { filename: energyPath }))

  const ctx = { console }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  vm.runInContext(source, ctx, { filename: energyPath })
  const S = ctx.FactorySkill.SGLS
  assert.equal(typeof S.createBessState, 'function')
  assert.equal(typeof S.stepBess, 'function')
  assert.equal(typeof S.createBessController, 'function')
  assert.equal(typeof S.resolveBessConfig, 'function')

  // 沙箱里跑一步，确认不依赖 window / document
  const st = S.createBessState()
  const out = S.stepBess(st, 20, 1)
  assert.ok(out.state.storedMWh > st.storedMWh)

  assert.equal(SGLS, require(energyPath))
})

/* =====================================================================
 * 2. 配置归一与默认值
 * ===================================================================*/

test('默认配置对齐文档 §4.1：80 MWh / 40 MW / 单程 94% / SOC 10~90% / 初始 50%', () => {
  const cfg = SGLS.resolveBessConfig()
  assert.deepEqual(
    {
      capacityMWh: cfg.capacityMWh,
      maxChargeMW: cfg.maxChargeMW,
      maxDischargeMW: cfg.maxDischargeMW,
      chargeEfficiency: cfg.chargeEfficiency,
      dischargeEfficiency: cfg.dischargeEfficiency,
      socMin: cfg.socMin,
      socMax: cfg.socMax,
      initialSoc: cfg.initialSoc,
    },
    {
      capacityMWh: 80,
      maxChargeMW: 40,
      maxDischargeMW: 40,
      chargeEfficiency: 0.94,
      dischargeEfficiency: 0.94,
      socMin: 0.1,
      socMax: 0.9,
      initialSoc: 0.5,
    },
  )
  assert.ok(Math.abs(cfg.usableMWh - 64) < 1e-12, `可用容量应为 64 MWh，实际 ${cfg.usableMWh}`)
  assert.ok(Math.abs(cfg.roundTripEfficiency - 0.8836) < 1e-12, `往返效率应 ≈ 0.8836，实际 ${cfg.roundTripEfficiency}`)
  assert.deepEqual(SGLS.bessDefaults, {
    capacityMWh: 80,
    maxChargeMW: 40,
    maxDischargeMW: 40,
    chargeEfficiency: 0.94,
    dischargeEfficiency: 0.94,
    socMin: 0.1,
    socMax: 0.9,
    initialSoc: 0.5,
  })
})

test('配置契约：spec / sglsConfig / 裸 bess 配置 与 src/spec.js 的 sglsConfig.bess 一致', () => {
  const { spec } = loadSpecFile(specPath)
  const c = JSON.parse(JSON.stringify(spec.sglsConfig))
  const b = c.bess

  const fromSpec = SGLS.resolveBessConfig(spec) // { sglsConfig: { bess } }
  const fromSgls = SGLS.resolveBessConfig(c) // { bess, source, ... }
  const fromBare = SGLS.resolveBessConfig(b) // { powerMW, capacityMWh, oneWayEff, socInit, ... }
  const fromDefault = SGLS.resolveBessConfig()

  for (const [name, cfg] of [['spec', fromSpec], ['sglsConfig', fromSgls], ['bare', fromBare]]) {
    assert.equal(cfg.capacityMWh, b.capacityMWh, `${name}: capacityMWh 与 sglsConfig.bess 不一致`)
    assert.equal(cfg.maxChargeMW, b.powerMW, `${name}: maxChargeMW 应取 powerMW`)
    assert.equal(cfg.maxDischargeMW, b.powerMW, `${name}: maxDischargeMW 应取 powerMW`)
    assert.equal(cfg.chargeEfficiency, b.oneWayEff, `${name}: chargeEfficiency 应取 oneWayEff`)
    assert.equal(cfg.dischargeEfficiency, b.oneWayEff, `${name}: dischargeEfficiency 应取 oneWayEff`)
    assert.equal(cfg.socMin, b.socMin, `${name}: socMin 不一致`)
    assert.equal(cfg.socMax, b.socMax, `${name}: socMax 不一致`)
    assert.equal(cfg.initialSoc, b.socInit, `${name}: initialSoc 应取 socInit`)
    assert.deepEqual(cfg, fromDefault, `${name}: 应与兜底默认值等价（防止两套数漂移）`)
  }

  // 自定义覆盖：只覆盖给出的字段，其余沿用默认
  const custom = SGLS.resolveBessConfig({ capacityMWh: 120, maxChargeMW: 60, socMax: 0.95 })
  assert.equal(custom.capacityMWh, 120)
  assert.equal(custom.maxChargeMW, 60)
  assert.equal(custom.maxDischargeMW, 40, '未覆盖的放电功率应保持默认')
  assert.equal(custom.socMax, 0.95)
  assert.equal(custom.chargeEfficiency, 0.94, '未覆盖的效率应保持默认')

  // 往返效率兜底：只给 roundTripEff 时按开方取单程
  const rt = SGLS.resolveBessConfig({ roundTripEff: 0.81 })
  assert.ok(Math.abs(rt.chargeEfficiency - 0.9) < 1e-12, `roundTrip 0.81 应得单程 0.9，实际 ${rt.chargeEfficiency}`)

  // 百分数写法与非法上下限
  const pct = SGLS.resolveBessConfig({ socMin: 20, socMax: 80, initialSoc: 55 })
  assert.deepEqual([pct.socMin, pct.socMax, pct.initialSoc], [0.2, 0.8, 0.55])
  const swapped = SGLS.resolveBessConfig({ socMin: 0.8, socMax: 0.2 })
  assert.deepEqual([swapped.socMin, swapped.socMax], [0.2, 0.8], '上下限写反应自动交换')

  // 四种入口喂给 stepBess 结果必须一致
  const run = (cfg2) => SGLS.stepBess(SGLS.createBessState(cfg2), 30, 1, cfg2)
  const outs = [run(spec), run(c), run(b), run(undefined)]
  for (const o of outs) {
    assert.equal(o.chargeMW, outs[0].chargeMW)
    assert.equal(o.state.storedMWh, outs[0].state.storedMWh)
  }
})

/* =====================================================================
 * 3. 初始状态
 * ===================================================================*/

test('createBessState：初始 SOC 50%、零累计量、idle', () => {
  const s = SGLS.createBessState()
  assert.deepEqual(s, {
    soc: 0.5,
    storedMWh: 40,
    totalChargedMWh: 0,
    totalDischargedMWh: 0,
    totalLossMWh: 0,
    equivalentFullCycles: 0,
    state: 'idle',
    lastChargeMW: 0,
    lastDischargeMW: 0,
  })

  const custom = SGLS.createBessState({ capacityMWh: 100, initialSoc: 0.6 })
  assert.equal(custom.storedMWh, 60)
  assert.equal(custom.soc, 0.6)

  // 初始 SOC 越界时按包线夹住
  assert.equal(SGLS.createBessState({ initialSoc: 0.99 }).soc, 0.9)
  assert.equal(SGLS.createBessState({ initialSoc: 0.01 }).soc, 0.1)
})

/* =====================================================================
 * 4. 充电
 * ===================================================================*/

test('充电：入库按 η_c 折算，损秏按 (1-η_c) 计，无余电时 surplus 为 0', () => {
  const cfg = SGLS.resolveBessConfig()
  const s0 = SGLS.createBessState()
  const out = SGLS.stepBess(s0, 30, 1)

  assert.equal(out.chargeMW, 30)
  assert.equal(out.dischargeMW, 0)
  assert.equal(out.surplusMW, 0)
  assert.equal(out.deficitMW, 0)
  assert.ok(Math.abs(out.deltaStoredMWh - 30 * 0.94) < ENERGY_TOL, `入库应 28.2 MWh，实际 ${out.deltaStoredMWh}`)
  assert.ok(Math.abs(out.state.storedMWh - 68.2) < ENERGY_TOL)
  assert.ok(Math.abs(out.state.soc - 0.8525) < 1e-12)
  assert.ok(Math.abs(out.state.totalChargedMWh - 30) < ENERGY_TOL, '累计充电按交流侧电量计')
  assert.ok(Math.abs(out.state.totalLossMWh - 1.8) < ENERGY_TOL, `损耗应 1.8 MWh，实际 ${out.state.totalLossMWh}`)
  assert.equal(out.bessState, 'charging')
  assert.equal(out.state.state, 'charging')
  assert.equal(out.state.lastChargeMW, 30)
  assert.equal(out.batteryMW, 30)
  assertStepInvariants(out, cfg, 'charge-basic')
})

test('充电限幅：额定 40 MW 与 SOC 上沿剩余空间取小，多余记为 surplus', () => {
  const cfg = SGLS.resolveBessConfig()

  // 功率受限：SOC 40 MWh（50%），dt = 0.5 h 时上沿空间折算 68.1 MW > 40 MW
  const cap = SGLS.stepBess(SGLS.createBessState(), 100, 0.5)
  assert.equal(cap.chargeMW, 40, '应被额定 40 MW 限幅')
  assert.equal(cap.surplusMW, 60, '余下 60 MW 应透出给外送/弃电')
  assert.ok(Math.abs(cap.deltaStoredMWh - 40 * 0.5 * 0.94) < ENERGY_TOL)
  assertStepInvariants(cap, cfg, 'charge-power-cap')

  // 能量受限：SOC 已到 85%（68 MWh），上沿只剩 4 MWh 空间
  const nearlyFull = Object.assign(SGLS.createBessState(), { soc: 0.85, storedMWh: 68 })
  const limited = SGLS.stepBess(nearlyFull, 100, 1)
  assert.ok(Math.abs(limited.chargeMW - 4 / 0.94) < 1e-9, `应被 SOC 空间限幅到 4/0.94 MW，实际 ${limited.chargeMW}`)
  assert.ok(Math.abs(limited.state.storedMWh - 72) < 1e-9, '应刚好顶到 socMax × capacity')
  assert.equal(limited.state.soc, 0.9)
  assert.equal(limited.bessState, 'charging')
  assertStepInvariants(limited, cfg, 'charge-soc-cap')

  // 顶满后再充：0 功率、full 状态、余电全部透出
  const full = SGLS.stepBess(limited.state, 50, 1)
  assert.equal(full.chargeMW, 0)
  assert.equal(full.surplusMW, 50)
  assert.equal(full.bessState, 'full')
  assert.equal(full.state.state, 'full')
  assert.equal(full.deltaStoredMWh, 0)
  assertStepInvariants(full, cfg, 'charge-at-full')
})

/* =====================================================================
 * 5. 放电
 * ===================================================================*/

test('放电：出库按 η_d 反算，损秏按 (1/η_d - 1) 计，缺口记为 deficit', () => {
  const cfg = SGLS.resolveBessConfig()
  const out = SGLS.stepBess(SGLS.createBessState(), -30, 1)

  assert.equal(out.dischargeMW, 30)
  assert.equal(out.chargeMW, 0)
  assert.equal(out.deficitMW, 0)
  assert.equal(out.surplusMW, 0)
  assert.ok(Math.abs(out.deltaStoredMWh + 30 / 0.94) < ENERGY_TOL, `出库应 -31.9149 MWh，实际 ${out.deltaStoredMWh}`)
  assert.ok(Math.abs(out.state.storedMWh - (40 - 30 / 0.94)) < ENERGY_TOL)
  assert.ok(Math.abs(out.state.totalDischargedMWh - 30) < ENERGY_TOL, '累计放电按交流侧电量计')
  const expectLoss = 30 * (1 / 0.94 - 1)
  assert.ok(Math.abs(out.state.totalLossMWh - expectLoss) < ENERGY_TOL, `损耗应 ${expectLoss} MWh`)
  assert.equal(out.bessState, 'discharging')
  assert.equal(out.state.lastDischargeMW, 30)
  assert.equal(out.batteryMW, -30)
  assertStepInvariants(out, cfg, 'discharge-basic')
})

test('放电限幅：额定 40 MW 与 SOC 下沿可用能量取小，缺口记为 deficit', () => {
  const cfg = SGLS.resolveBessConfig()

  // 功率受限：SOC 40 MWh，dt = 0.5 h 时可用空间折算 60.16 MW > 40 MW
  const cap = SGLS.stepBess(SGLS.createBessState(), -100, 0.5)
  assert.equal(cap.dischargeMW, 40, '应被额定 40 MW 限幅')
  assert.equal(cap.deficitMW, 60, '余下 60 MW 缺口应透出给下网/降负荷')
  assertStepInvariants(cap, cfg, 'discharge-power-cap')

  // 能量受限：SOC 只剩 0.2 MWh 可用（10.2 MWh，下沿 8 MWh）
  const lowState = Object.assign(SGLS.createBessState(), { soc: 0.1275, storedMWh: 10.2 })
  const limited = SGLS.stepBess(lowState, -100, 1)
  assert.ok(Math.abs(limited.dischargeMW - 2.2 * 0.94) < 1e-9, `应被 SOC 空间限幅，实际 ${limited.dischargeMW}`)
  assert.ok(Math.abs(limited.state.storedMWh - 8) < 1e-9, '应刚好压到 socMin × capacity')
  assert.equal(limited.state.soc, 0.1)

  // 放空后再放：0 功率、empty 状态、缺口全部透出
  const empty = SGLS.stepBess(limited.state, -25, 1)
  assert.equal(empty.dischargeMW, 0)
  assert.equal(empty.deficitMW, 25)
  assert.equal(empty.bessState, 'empty')
  assert.equal(empty.deltaStoredMWh, 0)
  assertStepInvariants(empty, cfg, 'discharge-at-empty')
})

/* =====================================================================
 * 6. 极端压力测试
 * ===================================================================*/

test('极端连续大功率充/放电 3000 步：SOC 严格不越界，无 NaN', () => {
  const cfg = SGLS.resolveBessConfig()
  let state = SGLS.createBessState()
  const seen = new Set()
  let maxSoc = -Infinity
  let minSoc = Infinity

  for (let i = 0; i < 3000; i++) {
    // 500 MW 充电 → 静置 → 500 MW 放电 → 静置，dt 抖动 0.01~1 h
    // （静置步才能观察到 full / empty 这两种「停在边界」的状态）
    const net = [500, 0, -500, 0][i % 4]
    const dt = 0.01 + ((i * 37) % 100) / 100
    const out = SGLS.stepBess(state, net, dt)
    assertStepInvariants(out, cfg, `stress#${i}`)
    state = out.state
    seen.add(state.state)
    maxSoc = Math.max(maxSoc, state.soc)
    minSoc = Math.min(minSoc, state.soc)
    assert.ok(!Number.isNaN(state.equivalentFullCycles) && state.equivalentFullCycles >= 0)
  }

  assert.ok(maxSoc <= 0.9 + 1e-12, `最大 SOC 越界：${maxSoc}`)
  assert.ok(minSoc >= 0.1 - 1e-12, `最小 SOC 越界：${minSoc}`)
  assert.ok(seen.has('charging') && seen.has('discharging'), '大功率循环应同时出现充/放状态')
  assert.ok(seen.has('full') && seen.has('empty'), '长时间大功率循环应触达 full 与 empty')

  // 累计量单调不减，且与末状态自洽
  assert.ok(state.totalChargedMWh > 0 && state.totalDischargedMWh > 0)
  assert.ok(state.totalLossMWh > 0)
  assert.ok(
    Math.abs(state.equivalentFullCycles - (state.totalChargedMWh + state.totalDischargedMWh) / 160) < 1e-12,
    '等效循环公式应与定义一致',
  )
})

/* =====================================================================
 * 7. 状态机
 * ===================================================================*/

test('状态机五态转换：idle → charging → full → idle → discharging → empty', () => {
  let state = SGLS.createBessState()
  assert.equal(state.state, 'idle', '初始 50% 应静置')

  // 小功率充电不足以顶满：charging，停一步后回到 idle
  let out = SGLS.stepBess(state, 10, 0.5)
  assert.equal(out.state.state, 'charging')
  state = out.state
  out = SGLS.stepBess(state, 0, 0.5)
  assert.equal(out.state.state, 'idle', '净功率 0 且不在边界应回 idle')
  state = out.state

  // 充到顶：charging → full
  out = SGLS.stepBess(state, 40, 2)
  state = out.state
  assert.equal(state.state, 'charging')
  out = SGLS.stepBess(state, 40, 2) // 已没有空间
  assert.equal(out.state.state, 'full')
  assert.equal(out.chargeMW, 0)
  state = out.state
  assert.equal(SGLS.stepBess(state, 0, 1).state.state, 'full', '满电静置应保持 full')

  // 放空：discharging → empty
  out = SGLS.stepBess(state, -40, 2)
  state = out.state
  assert.equal(state.state, 'discharging')
  out = SGLS.stepBess(state, -40, 2)
  assert.equal(out.state.state, 'empty')
  assert.equal(out.dischargeMW, 0)
  state = out.state
  assert.equal(SGLS.stepBess(state, 0, 1).state.state, 'empty', '亏电静置应保持 empty')

  // 从 empty 充电应立刻恢复 charging
  out = SGLS.stepBess(state, 5, 1)
  assert.equal(out.bessState, 'charging')
})

/* =====================================================================
 * 8. 非法输入的安全返回
 * ===================================================================*/

test('dt <= 0 / NaN 输入：安全返回 0 功率，状态不推进，绝不出现 NaN', () => {
  const s0 = SGLS.createBessState()
  for (const dt of [0, -1, -0.5, NaN, undefined, null, 'x']) {
    for (const net of [30, -30, 0, NaN, undefined, Infinity, -Infinity]) {
      const out = SGLS.stepBess(s0, net, dt)
      assert.equal(out.chargeMW, 0, `dt=${dt} net=${net}: 不应充电`)
      assert.equal(out.dischargeMW, 0, `dt=${dt} net=${net}: 不应放电`)
      assert.equal(out.deltaStoredMWh, 0)
      assert.equal(out.state.storedMWh, s0.storedMWh, '状态不应推进')
      assert.equal(out.state.totalChargedMWh, 0)
      assert.equal(out.state.totalLossMWh, 0)
      assertFinite(out, `dt=${dt} net=${net}`)
    }
  }

  // 合法 dt 但 net 非法：按 0 处理
  const zeroNet = SGLS.stepBess(s0, NaN, 1)
  assert.equal(zeroNet.chargeMW, 0)
  assert.equal(zeroNet.dischargeMW, 0)
  assert.equal(zeroNet.bessState, 'idle')

  // 状态字段缺失 / 损坏也能跑
  const broken = SGLS.stepBess({ soc: NaN }, 10, 1)
  assertFinite(broken, 'broken-state')
  assert.ok(broken.state.storedMWh > 0)

  // 容量为 0 的退化配置：不动作，供需透出
  const zeroCap = SGLS.stepBess(SGLS.createBessState({ capacityMWh: 0 }), 25, 1, { capacityMWh: 0 })
  assert.equal(zeroCap.chargeMW, 0)
  assert.equal(zeroCap.surplusMW, 25)
  assertFinite(zeroCap, 'zero-capacity')
})

/* =====================================================================
 * 9. 纯函数性
 * ===================================================================*/

test('纯函数性：stepBess 不修改传入的 state', () => {
  const state = SGLS.createBessState()
  const snapshot = JSON.parse(JSON.stringify(state))
  SGLS.stepBess(state, 35, 1.5)
  SGLS.stepBess(state, -35, 1.5)
  assert.deepEqual(state, snapshot, 'stepBess 不应修改入参 state')

  // 连续两次相同调用结果必须一致（确定性）
  const a = SGLS.stepBess(state, 21.5, 0.75)
  const b = SGLS.stepBess(state, 21.5, 0.75)
  assert.deepEqual(a, b)
})

/* =====================================================================
 * 10. 等效循环
 * ===================================================================*/

test('equivalentFullCycles：充放各走满 1 个容量记 1 次', () => {
  // 从 10% 充到 90% 再放回 10%：交流侧充 ≈ 64/0.94、放 = 64*0.94，按公式 (充+放)/(2×80)
  let state = SGLS.createBessState({ initialSoc: 0.1 })
  let out = SGLS.stepBess(state, 40, 10) // 一直充到顶
  const charged = out.state.totalChargedMWh
  out = SGLS.stepBess(out.state, -40, 10) // 再放空
  const discharged = out.state.totalDischargedMWh
  assert.ok(Math.abs(out.state.storedMWh - 8) < 1e-9, '应放回 socMin')
  const expected = (charged + discharged) / (2 * 80)
  assert.ok(Math.abs(out.state.equivalentFullCycles - expected) < 1e-12)
  // 64/0.94 = 68.09 充、64×0.94 = 60.16 放 → (68.09+60.16)/160 ≈ 0.802
  assert.ok(
    out.state.equivalentFullCycles > 0.79 && out.state.equivalentFullCycles < 0.81,
    `一次完整往返应 ≈ 0.8 次满循环，实际 ${out.state.equivalentFullCycles}`,
  )
})

/* =====================================================================
 * 11. 控制器封装
 * ===================================================================*/

test('createBessController：step / getState / reset / updateConfig 热调参', () => {
  const ctrl = SGLS.createBessController()
  assert.deepEqual(ctrl.getState(), SGLS.createBessState())
  assert.equal(ctrl.getConfig().capacityMWh, 80)
  assert.equal(ctrl.getLastOutcome(), null)

  // step 内部推进状态，返回结算对象
  const out1 = ctrl.step(20, 1)
  assert.equal(out1.chargeMW, 20)
  assert.ok(Math.abs(ctrl.getState().storedMWh - (40 + 18.8)) < 1e-9)
  assert.equal(ctrl.getLastOutcome(), out1)
  assert.deepEqual(ctrl.getState(), ctrl.getState()) // 结构相等
  assert.notEqual(ctrl.getState(), ctrl.getState()) // 但每次返回副本

  // getState 是副本：外部修改不影响控制器
  const copy = ctrl.getState()
  copy.soc = 0.1
  assert.ok(ctrl.getState().soc > 0.5)

  // 热更新：调大容量 → 电量不变、SOC 下降、仍在包线内
  const before = ctrl.getState()
  const newCfg = ctrl.updateConfig({ capacityMWh: 160 })
  assert.equal(newCfg.capacityMWh, 160)
  assert.equal(newCfg.maxChargeMW, 40, '未覆盖字段应保持')
  const after = ctrl.getState()
  assert.equal(after.storedMWh, before.storedMWh, '调大容量不应凭空产生/丢失电量')
  assert.ok(Math.abs(after.soc - before.storedMWh / 160) < 1e-12)
  assert.ok(
    Math.abs(after.equivalentFullCycles - before.equivalentFullCycles / 2) < 1e-12,
    '等效循环次数应按新容量重算',
  )
  assert.ok(after.soc >= 0.1 && after.soc <= 0.9)

  // 热更新：调小容量 → 电量被夹到新上沿，SOC 不越界
  let s = ctrl.step(40, 3).state // 充到接近满
  assert.ok(s.storedMWh > 36)
  ctrl.updateConfig({ capacityMWh: 40 })
  s = ctrl.getState()
  assert.ok(s.storedMWh <= 0.9 * 40 + 1e-9, `调小容量后电量应被夹住，实际 ${s.storedMWh}`)
  assert.ok(s.soc <= 0.9 + 1e-12 && s.soc >= 0.1 - 1e-12)
  assert.equal(s.state, 'full')
  assertFinite(s, 'after-shrink')

  // 热更新：容量放大 + 收紧 socMax → 只夹不充，电量不变、SOC 落在新包线内
  ctrl.updateConfig({ capacityMWh: 80, socMax: 0.5 })
  s = ctrl.getState()
  assert.equal(s.storedMWh, 36, '放宽上沿不应凭空补电')
  assert.ok(Math.abs(s.soc - 36 / 80) < 1e-12, `SOC 应按新容量重算，实际 ${s.soc}`)
  assert.ok(s.soc <= 0.5 + 1e-12)

  // 调松后再充电仍正常，且不越界；本次充电最多充到 0.9×80 = 72 MWh
  ctrl.updateConfig({ socMax: 0.9 })
  const out = ctrl.step(40, 5)
  assertStepInvariants(out, ctrl.getConfig(), 'after-updateConfig')
  assert.ok(Math.abs(ctrl.getState().storedMWh - 72) < 1e-9, `5 h × 40 MW 应充到上沿，实际 ${ctrl.getState().storedMWh}`)
  assert.equal(ctrl.getState().soc, 0.9)

  // reset：回到初始 SOC，累计归零
  const reset = ctrl.reset()
  assert.equal(reset.soc, 0.5)
  assert.equal(reset.totalChargedMWh, 0)
  assert.equal(reset.state, 'idle')
  assert.equal(ctrl.getLastOutcome(), null)

  // reset 可顺带换配置
  const reset2 = ctrl.reset({ capacityMWh: 120, initialSoc: 0.3 })
  assert.equal(reset2.storedMWh, 36)
  assert.equal(ctrl.getConfig().capacityMWh, 120)
})

/* =====================================================================
 * 12. 与 evaluateGeneration 串联跑 24h
 * ===================================================================*/

test('24h 典型日串联：无 NaN、每步守恒、白天充电夜间放电、日能量闭合', () => {
  const { spec } = loadSpecFile(specPath)
  const chemMW = JSON.parse(JSON.stringify(spec.sglsConfig.load.chemMW))
  const cfg = SGLS.resolveBessConfig(spec)
  const day = SGLS.sampleDayGeneration(CFG, { scenario: 'normal', steps: 96 })
  const dt = day.stepSec / 3600 // 0.25 h

  const ctrl = SGLS.createBessController(spec)
  const initialStored = ctrl.getState().storedMWh
  let charged = 0
  let discharged = 0
  let chargeHours = 0
  let dischargeHours = 0
  let dayChargeMWh = 0
  let nightChargeMWh = 0

  for (let i = 0; i < day.points.length; i++) {
    const p = day.points[i]
    const net = p.totalRenewableMW - chemMW // 风光净余电 − 化工刚性负荷
    const out = ctrl.step(net, dt)
    assertFinite(out, `24h#${i}`)
    assertStepInvariants(out, cfg, `24h@${p.hour.toFixed(2)}`)
    charged += out.chargeMW * dt
    discharged += out.dischargeMW * dt
    if (out.chargeMW > 1e-9) chargeHours += 1
    if (out.dischargeMW > 1e-9) dischargeHours += 1
    if (p.hour >= 6 && p.hour < 18) dayChargeMWh += out.chargeMW * dt
    else nightChargeMWh += out.chargeMW * dt
  }

  const final = ctrl.getState()
  assertFinite(final, '24h-final')

  // 日能量闭合：初存量 + 充×η_c − 放/η_d = 末存量
  assert.ok(
    Math.abs(initialStored + charged * cfg.chargeEfficiency - discharged / cfg.dischargeEfficiency - final.storedMWh) < 1e-6,
    '24h 能量不闭合',
  )
  // 累计量口径一致
  assert.ok(Math.abs(final.totalChargedMWh - charged) < 1e-9)
  assert.ok(Math.abs(final.totalDischargedMWh - discharged) < 1e-9)

  // 典型日：白天有余电应充电、夜间应放电（文档 §4.6 趋势）
  assert.ok(chargeHours > 0 && dischargeHours > 0, '典型日应同时出现充/放')
  assert.ok(dayChargeMWh > nightChargeMWh, `白天充电 ${dayChargeMWh.toFixed(1)} 应多于夜间 ${nightChargeMWh.toFixed(1)}`)
  assert.ok(discharged > 20, `夜间缺口应触发足量放电，实际 ${discharged.toFixed(1)} MWh`)
  assert.ok(final.equivalentFullCycles > 0.2 && final.equivalentFullCycles <= 2, `日循环应在 0.2~2 次，实际 ${final.equivalentFullCycles}`)
  assert.ok(final.soc >= cfg.socMin - 1e-12 && final.soc <= cfg.socMax + 1e-12)

  // 同样方式跑大风日（全天余电充足）：不得出现 NaN 或越界；
  // 初始 50% → 90% 的上沿空间只有 32 MWh，故全程充电量恰好 32 / η_c ≈ 34.04 MWh
  const windy = SGLS.sampleDayGeneration(CFG, { scenario: 'clear_windy', steps: 96 })
  const ctrl2 = SGLS.createBessController(spec)
  let charged2 = 0
  let discharged2 = 0
  for (const p of windy.points) {
    const out = ctrl2.step(p.totalRenewableMW - chemMW, dt)
    assertFinite(out, 'windy')
    assertStepInvariants(out, cfg, 'windy')
    charged2 += out.chargeMW * dt
    discharged2 += out.dischargeMW * dt
  }
  const final2 = ctrl2.getState()
  assert.ok(Math.abs(charged2 - 32 / cfg.chargeEfficiency) < 1e-6, `大风日充电应恰好填满上沿空间，实际 ${charged2}`)
  assert.equal(discharged2, 0, '大风日全天余电为正，不应放电')
  assert.equal(final2.soc, 0.9, '大风日余电充足，收工时 SOC 应顶到 90%')
  assert.equal(final2.state, 'full')
})
