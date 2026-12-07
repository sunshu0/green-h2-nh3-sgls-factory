#!/usr/bin/env node
/*
 * Issue #03 规格回归测试：9 工位源网荷储 DES 规格（src/spec.js）
 *
 * 覆盖：
 *   1. 规格结构：9 工位 ID/顺序、单汇点树、sizing 实装台数、taktToken、sglsConfig 基线
 *   2. capacity / takt 两种释放模式都能被 scripts/check.mjs 无头跑通（exit 0）
 *   3. 无死锁、无 NaN，产量与瓶颈落在 docs/architecture.md §6.4 的基线
 *   4. 相同 seed 两次运行结果 100% 一致（确定性）
 *   5. scripts/build.mjs 能打包出合法单文件 HTML（临时文件用后清理）
 *
 * 直接运行：node tests/spec-check.test.mjs
 * 也会被 tests/verify-all.mjs（npm test）调用。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadSpecFile } from '../scripts/lib.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const specPath = path.join(root, 'src', 'spec.js')
const node = process.execPath

const STATION_IDS = [
  'wind_gen', 'solar_gen', 'bess_grid', 'electrolyzer', 'h2_storage',
  'asu_n2', 'haber_bosch', 'nh3_storage', 'outbound_export',
]
const SERVERS = [20, 8, 2, 12, 2, 2, 1, 1, 1]
const CT = [2877, 631, 375, 3330, 320, 480, 240, 220, 10800]
const AFTER = [
  [], [], ['wind_gen', 'solar_gen'], ['bess_grid'], ['electrolyzer'],
  [], ['h2_storage', 'asu_n2'], ['haber_bosch'], ['nh3_storage'],
]

function runCheck(release) {
  return execFileSync(
    node,
    ['scripts/check.mjs', specPath, '--days', '5', '--release', release],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
}

/** 递归检查对象里没有 NaN / Infinity */
function assertFinite(value, at = 'root') {
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${at} 不是有限数：${value}`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertFinite(v, `${at}[${i}]`))
    return
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) assertFinite(v, `${at}.${k}`)
  }
}

test('规格结构：9 工位、单汇点树、sizing 与基线一致', () => {
  const loaded = loadSpecFile(specPath)
  const plan = loaded.plan
  // 沙箱（vm）里的对象来自另一个 realm，先 JSON 归一，避免原型不一致影响 deepEqual
  const spec = JSON.parse(JSON.stringify(loaded.spec))
  const stations = JSON.parse(JSON.stringify(plan.stations))

  assert.equal(spec.id, 'green-h2-nh3-sgls-factory')
  assert.equal(spec.demand.perDay, 120)
  assert.equal(spec.product.perToken, 0.5)
  assert.equal(spec.product.unit, 't NH3')
  assert.equal(spec.calendar.shifts, 3)
  assert.equal(spec.calendar.hoursPerShift, 8)
  assert.equal(spec.calendar.startHour, 0)

  assert.equal(plan.stations.length, 9)
  assert.deepEqual(stations.map((s) => s.id), STATION_IDS)
  assert.deepEqual(stations.map((s) => s.after), AFTER)
  assert.equal(plan.sink, 'outbound_export', '必须有且只有一个汇点 outbound_export')

  assert.equal(plan.daySec, 86400)
  assert.equal(plan.perDay, 120)
  assert.equal(plan.perToken, 0.5)
  assert.equal(plan.taktToken, 360, 'taktToken 必须是 360 s/token（文档 §5.1）')
  assert.equal(plan.takt, 720, 'takt 必须是 720 s/t（文档 §5.1）')

  assert.deepEqual(stations.map((s) => s.servers), SERVERS)
  assert.deepEqual(stations.map((s) => s.ct), CT)

  // 每站输入缓冲必须 ≥ batch，尤其 outbound_export：60 ≥ 50 防死锁（文档 §7.2）
  for (const st of stations) {
    assert.ok(st.buffer >= st.batch, `${st.id}: buffer ${st.buffer} < batch ${st.batch} 会死锁`)
  }
  assert.equal(plan.byId.outbound_export.buffer, 60)
  assert.equal(plan.byId.outbound_export.batch, 50)

  // yield 链（文档 §3.1 / §6.3）
  assert.equal(plan.byId.h2_storage.yield, 0.998)
  assert.equal(plan.byId.haber_bosch.yield, 0.995)
  assert.equal(plan.byId.nh3_storage.yield, 0.997)
})

test('sglsConfig 数据契约与 architecture.md 基线一致', () => {
  const { spec } = loadSpecFile(specPath)
  const c = spec.sglsConfig
  assert.ok(c, 'spec 必须附带 sglsConfig，供 Issue #4~#6 与 HUD 读取')

  assert.equal(c.tokens.taktToken, 360)
  assert.equal(c.tokens.tokensPerDay, 240)
  assert.equal(c.tokens.daySec, 86400)

  assert.equal(c.source.wind.installedMW, 120)
  assert.equal(c.source.wind.units, 20)
  assert.equal(c.source.solar.pvKWp, 80000)
  assert.equal(c.source.solar.blocks, 8)
  assert.equal(c.source.annualMWhPerDay, 1501.4)

  assert.equal(c.load.chemMW, 57.99)
  assert.equal(c.load.chemMWhPerDay, 1391.9)
  assert.equal(c.load.mwhPerTonne, 11.6)
  assert.equal(c.load.breakdown.length, 5)
  assert.equal(c.load.breakdown.reduce((a, x) => a + x.mw, 0).toFixed(2), '57.99')
  const weightSum = Object.values(c.load.byStation).reduce((a, x) => a + x.weight, 0)
  assert.ok(Math.abs(weightSum - 1) < 0.001, `工位功率权重之和应为 1，实际 ${weightSum}`)

  assert.equal(c.bess.powerMW, 40)
  assert.equal(c.bess.capacityMWh, 80)
  assert.equal(c.bess.socMin, 0.1)
  assert.equal(c.bess.socMax, 0.9)
  assert.equal(c.bess.socInit, 0.5)

  assert.equal(c.grid.exportMaxMW, 60)
  assert.equal(c.grid.importMaxMW, 50)
  assert.equal(c.grid.voltageKV, 110)

  assert.equal(c.receiver.dayMW, 30)
  assert.equal(c.receiver.nightMW, 18)
  assert.equal(c.receiver.factorMin, 0.5)
  assert.equal(c.receiver.factorMax, 1.2)

  assert.equal(c.h2Storage.desBufferTokens, 48)
  assert.equal(c.nh3Storage.desBufferTokens, 40)
  assert.equal(c.export.truckTonnes, 25)
  assert.equal(c.export.truckHours, 3)

  assert.equal(c.dispatchPriority.join(','), 'chem,bessCharge,parkExport,gridExport,curtail')
  assert.ok(c.scenarios[c.defaultScenario], 'defaultScenario 必须存在于 scenarios')
  assert.equal(c.scenarios.windy.windFactor, 2.0)

  // stages：5 个工艺阶段，shape 为自定义或内置合法形状（文档 §5.3 + Issue #11）
  const legalShapes = ['puck', 'can', 'bottle', 'crate', 'energy_pulse', 'h2_bundle', 'n2_cylinder', 'nh3_drum', 'nh3_out']
  assert.deepEqual(Object.keys(spec.stages), ['energy_pulse', 'h2_bundle', 'n2_cylinder', 'nh3_drum', 'nh3_out'])
  for (const [k, v] of Object.entries(spec.stages)) {
    assert.ok(legalShapes.includes(v.shape), `${k}: 非法 shape ${v.shape}`)
    assert.match(v.color, /^#[0-9a-f]{6}$/i, `${k}: 颜色必须是 #rrggbb`)
  }
})

test('check.mjs：capacity 模式 exit 0，产量 150 t/day（125%）', () => {
  const out = runCheck('capacity')
  assert.match(out, /forecast over 5 production days: \d+ t NH3\/day/, '缺少 forecast 行')
  assert.match(out, /bottleneck: /, '缺少 bottleneck 行')

  const m = out.match(/forecast over 5 production days: ([\d,.]+) t NH3\/day \(([\d.]+)% of target\)/)
  const perDay = Number(m[1].replace(/,/g, ''))
  const pct = Number(m[2])
  assert.ok(perDay >= 140 && perDay <= 160, `capacity 产量应≈150 t/day，实际 ${perDay}`)
  assert.ok(pct >= 120 && pct <= 130, `capacity 应≈125%，实际 ${pct}%`)
  assert.match(out, /bottleneck: 电解水制氢厂房/, 'capacity 瓶颈应为电解水制氢厂房')
})

test('check.mjs：takt 模式 exit 0，产量 120 t/day（100%）', () => {
  const out = runCheck('takt')
  assert.match(out, /forecast over 5 production days: \d+ t NH3\/day/, '缺少 forecast 行')
  assert.match(out, /bottleneck: /, '缺少 bottleneck 行')

  const m = out.match(/forecast over 5 production days: ([\d,.]+) t NH3\/day \(([\d.]+)% of target\)/)
  const perDay = Number(m[1].replace(/,/g, ''))
  assert.ok(perDay >= 116 && perDay <= 124, `takt 产量应≈120 t/day，实际 ${perDay}`)
  assert.match(out, /bottleneck: 电解水制氢厂房/, 'takt 瓶颈应为电解水制氢厂房')
})

test('无死锁、无 NaN：两种模式产量为正、每站有活动、数值有限', () => {
  const { FS, plan } = loadSpecFile(specPath)
  for (const release of ['capacity', 'takt']) {
    const res = FS.forecast(plan, {}, { days: 3, release })
    assertFinite(res, `${release}.res`)
    assert.ok(res.perDay > 100, `${release}: 产量 ${res.perDay} 过低，疑似死锁`)
    assert.ok(STATION_IDS.includes(res.bottleneck), `${release}: 非法瓶颈 ${res.bottleneck}`)
    for (const id of STATION_IDS) {
      const w = res.st[id]
      assert.ok(w, `${release}: 缺少工位 ${id} 的统计`)
      assert.ok(w.busy > 0, `${release}: ${id} 从未开工，疑似死锁/饿死`)
      assert.ok(w.busy + w.down + w.blocked + w.idle > 0.999, `${release}: ${id} 状态分数之和异常`)
    }
    // 瓶颈定义 = active(busy+down) 最高，必须严格领先其他工位
    const active = STATION_IDS.map((id) => res.st[id].busy + res.st[id].down)
    const max = Math.max(...active)
    const bn = STATION_IDS.indexOf(res.bottleneck)
    assert.equal(active[bn], max, `${release}: 瓶颈 ${res.bottleneck} 并非 active 最高`)
  }
})

test('确定性：相同 seed 两次运行结果 100% 一致', () => {
  const { FS, plan } = loadSpecFile(specPath)
  for (const release of ['capacity', 'takt']) {
    const a = FS.forecast(plan, {}, { days: 3, release, seed: 11 })
    const b = FS.forecast(plan, {}, { days: 3, release, seed: 11 })
    assert.deepEqual(b, a, `${release}: 相同 seed 的结果不一致`)
  }
  // 换 seed 结果仍应稳定（文档 §6.4：seed 11 → 3 结论不变）
  const c = FS.forecast(plan, {}, { days: 3, release: 'capacity', seed: 3 })
  assert.equal(c.bottleneck, 'electrolyzer')
  assert.ok(c.perDay > 140, `换 seed 后产量异常：${c.perDay}`)
})

test('build.mjs：打包出合法单文件 HTML 并清理临时文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgls-spec-check-'))
  const out = path.join(dir, 'sgls.html')
  try {
    const log = execFileSync(node, ['scripts/build.mjs', specPath, out], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    })
    assert.match(log, /9 stations/, 'build 日志应报告 9 个工位')

    const html = fs.readFileSync(out, 'utf8')
    assert.ok(html.startsWith('<!doctype html'), '产物必须以 <!doctype html> 开头')
    assert.ok(html.length > 800000, `产物过小：${html.length} 字节`)
    for (const needle of ['FactorySkill.define', 'THREE', 'Factory Skill (MIT)', 'outbound_export', 'sglsConfig']) {
      assert.ok(html.includes(needle), `产物缺少 "${needle}"`)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
