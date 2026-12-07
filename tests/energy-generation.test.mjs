#!/usr/bin/env node
/*
 * Issue #04 能量引擎回归测试：风光昼夜波动出力（src/sgls-energy.js）
 *
 * 覆盖：
 *   1. 纯 <script> 语义：无顶层 import/export，可在空上下文里执行并挂载
 *      globalThis.FactorySkill.SGLS；重复加载幂等；CJS require 同样可用
 *   2. 夜间光伏严格为 0；正午（12:30）显著出力且不超过装机上限
 *   3. 24h 全时段：0 ≤ wind ≤ windCap、0 ≤ solar ≤ solarCap、
 *      total === wind + solar，无 NaN/Infinity（5 个场景全查）
 *   4. 确定性：同种子多次调用结果 100% 一致；不依赖 Math.random
 *   5. 场景趋势：clear_windy > normal > calm_night；典型日接近
 *      docs/architecture.md §2.3 / §4.6 基线（1150.7 / 350.7 / 1501.4 MWh）
 *   6. 数据契约：SGLS.defaultConfig 与 src/spec.js 的 sglsConfig 逐项一致
 *
 * 直接运行：node tests/energy-generation.test.mjs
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
const SGLS = require(energyPath) // CJS 分支（package.json 无 "type":"module"）
const CFG = SGLS.defaultConfig
const WIND_CAP = CFG.source.wind.installedMW // 120 MW
const SOLAR_CAP = CFG.source.solar.pvACMW // 66.7 MWac
const SCENARIO_IDS = ['normal', 'clear_windy', 'calm_night', 'cloudy_gust', 'grid_limited']

const at = (hour, scenario = 'normal', extra = {}) =>
  SGLS.evaluateGeneration(hour * 3600, CFG, { scenario, ...extra })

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

test('可作为普通 <script> 执行：无顶层 import/export，挂载 FactorySkill.SGLS', () => {
  // 1) 源码里不得出现顶层 ES module 语法（scripts/build.mjs 直接内联进 <script>）
  const moduleLines = source
    .split(/\r?\n/)
    .filter((line) => /^\s*(?:import|export)\b/.test(line))
  assert.deepEqual(moduleLines, [], `src/sgls-energy.js 含顶层 import/export：\n${moduleLines.join('\n')}`)
  assert.ok(!/Math\.random\s*\(/.test(source), '能量引擎不得调用 Math.random()')

  // 2) vm 语法编译：若含 module 语法会在这里抛 SyntaxError
  assert.doesNotThrow(() => new vm.Script(source, { filename: energyPath }))

  // 3) 空上下文（无 FactorySkill）执行后自动初始化并挂载
  const ctx = { console }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  vm.runInContext(source, ctx, { filename: energyPath })
  assert.ok(ctx.FactorySkill, '应自动初始化 globalThis.FactorySkill')
  assert.ok(ctx.FactorySkill.SGLS, '应挂载 globalThis.FactorySkill.SGLS')
  assert.equal(typeof ctx.FactorySkill.SGLS.evaluateGeneration, 'function')
  assert.equal(typeof ctx.FactorySkill.SGLS.sampleDayGeneration, 'function')
  assert.equal(typeof ctx.FactorySkill.SGLS.mulberry32, 'function')
  assert.equal(typeof ctx.FactorySkill.SGLS.SCENARIOS, 'object')

  // 4) 已有 FactorySkill 时不得被覆盖，重复加载幂等
  const ctx2 = { console, FactorySkill: { sentinel: 42 } }
  ctx2.globalThis = ctx2
  vm.createContext(ctx2)
  vm.runInContext(source, ctx2, { filename: energyPath })
  vm.runInContext(source, ctx2, { filename: energyPath })
  assert.equal(ctx2.FactorySkill.sentinel, 42, '已有 FactorySkill 内容不应被覆盖')
  const day = ctx2.FactorySkill.SGLS.sampleDayGeneration(ctx2.FactorySkill.SGLS.defaultConfig, { scenario: 'normal' })
  assert.ok(day.totalMWh > 0, '重复加载后仍应可调用')

  // 5) CJS 分支：require 返回干净的 SGLS API
  assert.equal(SGLS, require(energyPath))
  assert.equal(typeof SGLS.evaluateGeneration, 'function')
  assert.equal(SGLS.version, '1.0.0')
})

test('确定性 PRNG：mulberry32 可复现、范围 [0,1)；同种子多次采样完全一致', () => {
  const a = SGLS.mulberry32(11)
  const b = SGLS.mulberry32(11)
  const first = []
  for (let i = 0; i < 200; i++) {
    const va = a()
    assert.equal(va, b(), `第 ${i} 个随机数不一致`)
    assert.ok(va >= 0 && va < 1, `随机数越界：${va}`)
    first.push(va)
  }
  const c = SGLS.mulberry32(12)
  assert.notDeepEqual([c(), c(), c()], first.slice(0, 3), '不同种子应产生不同序列')

  const dayA = SGLS.sampleDayGeneration(CFG, { scenario: 'normal', seed: 11 })
  const dayB = SGLS.sampleDayGeneration(CFG, { scenario: 'normal', seed: 11 })
  assert.deepEqual(dayB, dayA, '相同 seed 的日采样必须 100% 一致')

  const t = 45123.5
  assert.deepEqual(
    SGLS.evaluateGeneration(t, CFG, { scenario: 'cloudy_gust', seed: 11 }),
    SGLS.evaluateGeneration(t, CFG, { scenario: 'cloudy_gust', seed: 11 }),
    '相同输入的时刻求值必须一致',
  )
  const dayC = SGLS.sampleDayGeneration(CFG, { scenario: 'normal', seed: 3 })
  assert.notEqual(dayC.totalMWh, dayA.totalMWh, '不同 seed 的波动序列应不同')
})

test('夜间光伏严格为 0；12:30 正午显著出力且不超过 AC 装机', () => {
  const nightHours = [0, 0.5, 1, 2, 3, 4, 5, 5.99, 18.51, 19, 20, 21, 22, 23, 23.99]
  for (const scenario of ['normal', 'clear_windy', 'cloudy_gust']) {
    for (const h of nightHours) {
      const g = at(h, scenario)
      assert.equal(g.solarMW, 0, `${scenario} ${h}:00 光伏应严格为 0，实际 ${g.solarMW}`)
      assert.equal(g.irradianceRatio, 0, `${scenario} ${h}:00 辐照比例应为 0`)
    }
  }

  const noon = at(12.5, 'clear_windy')
  assert.ok(noon.solarMW > 20, `12:30 光伏应显著出力，实际 ${noon.solarMW} MW`)
  assert.ok(noon.solarMW <= SOLAR_CAP + 1e-9, `12:30 光伏 ${noon.solarMW} 超过 AC 上限 ${SOLAR_CAP}`)
  assert.ok(noon.irradianceRatio > 0.5 && noon.irradianceRatio <= 1, `正午辐照比例异常：${noon.irradianceRatio}`)

  // 钟形：正午高于上午 9 点与傍晚 17 点
  assert.ok(at(12.5, 'clear_windy').solarMW > at(9, 'clear_windy').solarMW, '正午应高于 09:00')
  assert.ok(at(12.5, 'clear_windy').solarMW > at(17, 'clear_windy').solarMW, '正午应高于 17:00')

  // 日落边界 18:30 后为 0，日出前为 0
  assert.equal(at(18.5, 'clear_windy').solarMW, 0)
  assert.equal(at(5.999, 'clear_windy').solarMW, 0)
})

test('风电物理曲线：切入 3 m/s、额定 11.5 m/s、切出 25 m/s', () => {
  assert.equal(SGLS.windPowerCurve(0), 0)
  assert.equal(SGLS.windPowerCurve(2.99), 0)
  assert.equal(SGLS.windPowerCurve(3), 0)
  assert.ok(SGLS.windPowerCurve(8) > 0.3 && SGLS.windPowerCurve(8) < 0.4)
  assert.equal(SGLS.windPowerCurve(11.5), 1)
  assert.equal(SGLS.windPowerCurve(20), 1)
  assert.equal(SGLS.windPowerCurve(25), 0, '切出风速以上应停机')
  assert.equal(SGLS.windPowerCurve(30), 0)
  // 单调：切入到额定之间风速越大出力越高
  let prev = -1
  for (let v = 3; v <= 11.5; v += 0.25) {
    const f = SGLS.windPowerCurve(v)
    assert.ok(f >= prev, `功率曲线在 ${v} m/s 处不单调`)
    prev = f
  }
})

test('24h 全时段边界：5 个场景均满足容量约束、total 恒等式、无 NaN/Infinity', () => {
  for (const scenario of SCENARIO_IDS) {
    const day = SGLS.sampleDayGeneration(CFG, { scenario, steps: 96 })
    assert.equal(day.points.length, 96)
    assertFinite(day, `sampleDayGeneration(${scenario})`)
    let prevTotal = -Infinity
    for (let i = 0; i < day.points.length; i++) {
      const p = day.points[i]
      assert.ok(p.windMW >= 0 && p.windMW <= WIND_CAP + 1e-9, `${scenario}: 风 ${p.windMW} 越界`)
      assert.ok(p.solarMW >= 0 && p.solarMW <= SOLAR_CAP + 1e-9, `${scenario}: 光 ${p.solarMW} 越界`)
      assert.ok(p.windCapacityFactor >= 0 && p.windCapacityFactor <= 1)
      assert.ok(p.solarCapacityFactor >= 0 && p.solarCapacityFactor <= 1)
      assert.ok(p.windSpeedMs >= 0 && p.windSpeedMs < 100, `${scenario}: 风速 ${p.windSpeedMs} 异常`)
      assert.equal(p.totalRenewableMW, p.windMW + p.solarMW, 'total 必须严格等于风 + 光')
      assert.ok(Number.isFinite(p.totalRenewableMW))
      prevTotal = p.totalRenewableMW
    }
    assert.equal(day.totalMWh, day.windMWh + day.solarMWh)
    assert.ok(prevTotal >= 0)

    // 逐时（密集 5 min 步长）再查一遍 evaluateGeneration
    for (let sec = 0; sec < 86400; sec += 300) {
      const g = SGLS.evaluateGeneration(sec, CFG, { scenario })
      assert.ok(g.windMW >= 0 && g.windMW <= WIND_CAP, `${scenario}@${sec}: 风越界 ${g.windMW}`)
      assert.ok(g.solarMW >= 0 && g.solarMW <= SOLAR_CAP, `${scenario}@${sec}: 光越界 ${g.solarMW}`)
      assert.equal(g.totalRenewableMW, g.windMW + g.solarMW)
      assert.ok(g.hourOfDay >= 0 && g.hourOfDay < 24)
      assert.ok(Number.isFinite(g.windSpeedMs))
      if (!(g.hourOfDay >= 6 && g.hourOfDay <= 18.5)) assert.equal(g.solarMW, 0)
    }
  }
})

test('场景趋势：clear_windy > normal > calm_night，且典型日贴近文档基线', () => {
  const normal = SGLS.sampleDayGeneration(CFG, { scenario: 'normal', steps: 96 })
  const windy = SGLS.sampleDayGeneration(CFG, { scenario: 'clear_windy', steps: 96 })
  const calm = SGLS.sampleDayGeneration(CFG, { scenario: 'calm_night', steps: 96 })
  const cloudy = SGLS.sampleDayGeneration(CFG, { scenario: 'cloudy_gust', steps: 96 })
  const limited = SGLS.sampleDayGeneration(CFG, { scenario: 'grid_limited', steps: 96 })

  // 文档 §2.3 / §4.6：典型日 风 1150.7 + 光 350.7 = 1501.4 MWh
  assert.ok(Math.abs(normal.windMWh - 1150.7) < 60, `典型日风电 ${normal.windMWh.toFixed(1)} 偏离 1150.7 过多`)
  assert.ok(Math.abs(normal.solarMWh - 350.7) < 40, `典型日光伏 ${normal.solarMWh.toFixed(1)} 偏离 350.7 过多`)
  assert.ok(Math.abs(normal.totalMWh - 1501.4) < 80, `典型日合计 ${normal.totalMWh.toFixed(1)} 偏离 1501.4 过多`)
  assert.ok(normal.windCapacityFactor > 0.37 && normal.windCapacityFactor < 0.43, `典型日风电 CF 异常：${normal.windCapacityFactor}`)
  assert.ok(normal.solarCapacityFactor > 0.16 && normal.solarCapacityFactor < 0.22, `典型日光伏 CF 异常：${normal.solarCapacityFactor}`)

  // 文档 §4.6 大风日：风 2301.4 + 光 385.8 = 2687.1 MWh（±8%）
  assert.ok(Math.abs(windy.totalMWh - 2687.1) < 2687.1 * 0.08, `大风日 ${windy.totalMWh.toFixed(1)} 偏离 2687.1 过多`)

  assert.ok(windy.totalMWh > normal.totalMWh, 'clear_windy 日电量应高于 normal')
  assert.ok(normal.totalMWh > calm.totalMWh, 'normal 日电量应高于 calm_night')
  assert.ok(calm.totalMWh < normal.totalMWh * 0.5, 'calm_night 应为极端低风光工况（不足典型日一半）')
  assert.ok(cloudy.solarMWh < normal.solarMWh, 'cloudy_gust 光伏应低于典型日')
  assert.ok(Math.abs(limited.totalMWh - normal.totalMWh) < 60, 'grid_limited 资源侧应与典型日接近（差别只在电网参数）')
  assert.equal(limited.scenario, 'grid_limited')

  // 大风日外送上限参数供 #6/#14 联动
  assert.equal(windy.points[0].windMW > 0, true)
})

test('夜间风电偏高、午后偏低（风光互补）', () => {
  const night = [0, 1, 2, 3, 4, 5].map((h) => at(h, 'normal').windMW)
  const afternoon = [12, 13, 14, 15].map((h) => at(h, 'normal').windMW)
  const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length
  assert.ok(avg(night) > avg(afternoon) * 1.2, `夜间风 ${avg(night).toFixed(1)} 应明显高于午后 ${avg(afternoon).toFixed(1)}`)

  const nightSolar = [0, 1, 2, 3, 4, 5].map((h) => at(h, 'normal').solarMW)
  assert.ok(avg(nightSolar) === 0, '夜间光伏应为 0，与夜间风电形成互补')
})

test('数据契约：defaultConfig 与 src/spec.js 的 sglsConfig 逐项一致', () => {
  const { spec } = loadSpecFile(specPath)
  // vm 沙箱里读出的对象来自另一个 realm，JSON 归一后再逐项比较
  const c = JSON.parse(JSON.stringify(spec.sglsConfig))
  const d = SGLS.defaultConfig

  assert.equal(d.tokens.daySec, c.tokens.daySec)
  for (const key of ['installedMW', 'units', 'unitMW', 'annualHours', 'cf', 'mwhPerDay']) {
    assert.equal(d.source.wind[key], c.source.wind[key], `wind.${key} 与 sglsConfig 不一致`)
  }
  for (const key of ['pvKWp', 'pvACMW', 'dcac', 'blocks', 'annualHours', 'cf', 'mwhPerDay', 'dayStartHour', 'dayEndHour', 'peakACMW', 'curve']) {
    assert.equal(d.source.solar[key], c.source.solar[key], `solar.${key} 与 sglsConfig 不一致`)
  }
  assert.deepEqual(d.source.solar.peakHour, c.source.solar.peakHour)
  assert.equal(d.source.annualMWhPerDay, c.source.annualMWhPerDay)
  assert.equal(d.grid.exportMaxMW, c.grid.exportMaxMW)
  assert.equal(d.grid.importMaxMW, c.grid.importMaxMW)
  assert.ok(c.scenarios && c.scenarios.windy, 'sglsConfig 应保留 windy 场景')
  assert.equal(SGLS.SCENARIOS.clear_windy.windFactor, c.scenarios.windy.windFactor, '大风日风电倍率应与 sglsConfig 一致')
  assert.equal(SGLS.SCENARIOS.clear_windy.pvFactor, c.scenarios.windy.pvFactor, '大风日光伏倍率应与 sglsConfig 一致')
  assert.equal(SGLS.SCENARIOS.clear_windy.receiverFactor, c.scenarios.windy.receiverFactor)

  // 传入整个 spec 或 sglsConfig 都应得到相同的容量口径
  const fromSpec = SGLS.capacities(spec)
  const fromConfig = SGLS.capacities(c)
  assert.deepEqual(fromSpec, fromConfig)
  assert.deepEqual(fromSpec, { windMW: 120, solarACMW: 66.7, solarPeakMW: 42.3, gridExportMaxMW: 60, gridImportMaxMW: 50 })
})

test('采样 API：24 点 / 96 点均可用，日电量一致，points 字段完整', () => {
  const d24 = SGLS.sampleDayGeneration(CFG, { scenario: 'normal', steps: 24 })
  const d96 = SGLS.sampleDayGeneration(CFG, { scenario: 'normal', steps: 96 })
  assert.equal(d24.points.length, 24)
  assert.equal(d96.points.length, 96)
  assert.equal(d24.hours.length, 24)
  assert.equal(d24.windMW.length, 24)
  assert.equal(d24.solarMW.length, 24)
  assert.equal(d24.totalMW.length, 24)
  assert.ok(Math.abs(d24.totalMWh - d96.totalMWh) < d96.totalMWh * 0.02, '24 点与 96 点日电量应接近（<2%）')

  const keys = ['hour', 'windMW', 'solarMW', 'totalRenewableMW', 'windCapacityFactor', 'solarCapacityFactor', 'irradianceRatio', 'windSpeedMs']
  for (const k of keys) assert.ok(k in d96.points[0], `points 缺少字段 ${k}`)
  assert.equal(d96.peakSolarMW, Math.max(...d96.solarMW))
  assert.equal(d96.peakWindMW, Math.max(...d96.windMW))

  // profile 便捷函数与 evaluateGeneration 同源
  const viaProfile = SGLS.profile.solarMW(12.5, 1, CFG)
  const viaEval = SGLS.evaluateGeneration(12.5 * 3600, CFG, {
    scenario: 'normal',
    cloudiness: 0,
  })
  assert.ok(Math.abs(viaProfile - viaEval.solarMW) < 1e-9, 'profile.solarMW 与 evaluateGeneration 应一致')
})
