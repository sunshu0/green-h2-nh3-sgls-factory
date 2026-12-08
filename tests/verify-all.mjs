#!/usr/bin/env node
// 全量端到端验证入口（npm test）。
// Issue #01：确认运行时能在 Node 里跑通无头仿真，并能打包出单文件 HTML。
// Issue #03 起追加 9 工位规格回归：调用 tests/spec-check.test.mjs。
// Issue #15：
//   - 全部 12 个单元测试文件（含 tests/controls-sgls.test.mjs）纳入回归；
//   - check.mjs 步骤升级为完整 5 天无头仿真，同时核验 capacity / takt 两种释放模式，
//     断言日产绿氨 > 0、瓶颈工位可识别、全部数值有限（无 NaN）；
//   - 新增能源引擎 5 天多场景守恒核验（normal / clear_windy / calm_night / grid_limited）：
//     逐步功率平衡 + 逐日与累计能量闭合 + SOC 包线 + 无 NaN；
//   - build.mjs 打包验收升级：全部模块标识内联、零外链依赖、
//     每一个 <script> 块都能用 vm.Script 无错编译；并额外审计 dist/ 正式产物（若已生成）。
// Issue #21：
//   - 回归同步 #17 露天紧凑三排布局、#18 昼夜光影、#19 科普化中文词与源/网工位活跃度、
//     #20 六幕能源科普导览（新增 tests/tour-sgls.test.mjs）；
//   - 单文件产物审计改为 4 个样式块 + 17 个脚本块，并校验 监控 → 调控 → 导览 的内联顺序。
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { loadSpecFile } from '../scripts/lib.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const spec = path.join(root, 'src', 'spec.js')
const node = process.execPath
const require = createRequire(import.meta.url)
let failed = 0

function step(name, fn) {
  try {
    fn()
    console.log(`OK   ${name}`)
  } catch (err) {
    failed += 1
    console.error(`FAIL ${name}: ${err.message}`)
  }
}

function run(script, ...args) {
  try {
    return execFileSync(node, [path.join(root, script), ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (err) {
    const out = `${err.stdout || ''}${err.stderr || ''}`.trim()
    throw new Error(`${script} 退出码 ${err.status}\n${out}`)
  }
}

/** 递归检查对象里没有 NaN / Infinity；返回第一个坏值的位置描述（没有则返回 null）。 */
function findNonFinite(value, where = 'root') {
  if (typeof value === 'number') return Number.isFinite(value) ? null : `${where} = ${value}`
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const bad = findNonFinite(value[i], `${where}[${i}]`)
      if (bad) return bad
    }
    return null
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const bad = findNonFinite(v, `${where}.${k}`)
      if (bad) return bad
    }
  }
  return null
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

/* =====================================================================
 * 1. check.mjs：5 天无头仿真（capacity + takt 两种模式）
 * ===================================================================*/

const { plan } = loadSpecFile(spec)
const stationIds = plan.stations.map((s) => s.id)
const unit = 't NH3'

step('check.mjs 5 天无头仿真（capacity + takt 双模式）', () => {
  const lines = []
  for (const mode of ['capacity', 'takt']) {
    const raw = run('scripts/check.mjs', spec, '--days', '5', '--release', mode, '--json')
    const { res } = JSON.parse(raw)
    const tag = `[${mode}]`

    assert(res.days === 5, `${tag} 仿真天数应为 5，实际 ${res.days}`)
    const bad = findNonFinite(res, `${tag}res`)
    assert(!bad, `${tag} 仿真结果出现非有限数：${bad}`)

    // 日产绿氨
    assert(typeof res.perDay === 'number' && res.perDay > 0, `${tag} 日产绿氨应 > 0，实际 ${res.perDay}`)
    assert(
      res.perDay >= plan.perDay * 0.9,
      `${tag} 日产绿氨 ${res.perDay} ${unit}/day 低于目标 ${plan.perDay} 的 90%`,
    )
    // 两种释放模式的可辨识差异：capacity 至少达标（可超产），takt 贴合目标节拍
    if (mode === 'capacity') {
      assert(res.perDay >= plan.perDay, `${tag} 产能模式应不低于目标 ${plan.perDay}，实际 ${res.perDay}`)
    } else {
      assert(
        Math.abs(res.perDay - plan.perDay) / plan.perDay < 0.05,
        `${tag} 节拍模式应贴合目标 ${plan.perDay}（±5%），实际 ${res.perDay}`,
      )
    }
    assert(res.scrapPerDay >= 0, `${tag} 日废品量不应为负`)

    // 瓶颈识别：必须落在 9 大工位里，且是全厂 active 最高的工位
    assert(stationIds.includes(res.bottleneck), `${tag} 瓶颈工位 "${res.bottleneck}" 不在 9 大工位里`)
    const bnActive = res.st[res.bottleneck].active
    for (const id of stationIds) {
      assert(
        res.st[id].active <= bnActive + 1e-9,
        `${tag} 瓶颈 ${res.bottleneck}（active ${bnActive}）不是最忙工位：${id} active ${res.st[id].active}`,
      )
    }
    // capacity 模式按产能释放，瓶颈必然打满；takt 模式按节拍释放，允许不满负荷
    if (mode === 'capacity') {
      assert(bnActive > 0.9, `${tag} 瓶颈工位利用率应接近满负荷，实际 ${bnActive}`)
    }

    // 9 大工位全部有状态、无死锁（blocked + starved 不应同时为 0 且 busy 为 0）
    for (const id of stationIds) {
      const w = res.st[id]
      assert(w, `${tag} 工位 ${id} 缺少状态`)
      assert(w.busy + w.blocked + w.starved + w.idle + w.down > 0, `${tag} 工位 ${id} 全程无任何状态`)
    }
    assert(res.wip >= 0, `${tag} WIP 不应为负`)
    assert(res.leadTime > 0, `${tag} 生产周期应 > 0`)

    lines.push(
      `     ${tag} ${res.perDay.toFixed(1)} ${unit}/day（目标 ${plan.perDay}，${((res.perDay / plan.perDay) * 100).toFixed(0)}%），` +
        `瓶颈 ${res.bottleneck}，WIP ${res.wip} token，周期 ${(res.leadTime / 60).toFixed(1)} min`,
    )
  }
  // takt 模式按节拍释放，产量应贴合目标；capacity 模式按产能释放，允许超产
  console.log(lines.join('\n'))
})

/* =====================================================================
 * 2. 能源引擎 5 天多场景守恒核验
 * ===================================================================*/

step('能源引擎 5 天多场景守恒核验（normal / clear_windy / calm_night / grid_limited）', () => {
  const SGLS = require(path.join(root, 'src', 'sgls-energy.js'))
  const CFG = SGLS.defaultConfig
  const BALANCE_TOL = 1e-6
  const SCENARIOS = ['normal', 'clear_windy', 'calm_night', 'grid_limited']
  const STEPS_PER_DAY = 96
  const lines = []

  for (const scenario of SCENARIOS) {
    const r = SGLS.simulateDays(5, CFG, { scenario, stepsPerDay: STEPS_PER_DAY, historyLength: 5 * STEPS_PER_DAY })
    assert(r.days === 5, `[${scenario}] 天数应为 5`)
    assert(r.daily.length === 5, `[${scenario}] 逐日汇总应有 5 条`)
    assert(r.steps === 5 * STEPS_PER_DAY, `[${scenario}] 总步数应为 ${5 * STEPS_PER_DAY}`)
    assert(r.scenario === scenario, `[${scenario}] 场景名回显错误：${r.scenario}`)
    assert(r.history.length === 5 * STEPS_PER_DAY, `[${scenario}] 历史缓冲应保留全部 ${5 * STEPS_PER_DAY} 步`)

    // (a) 逐步功率平衡 + 非负 + SOC 包线 + 无 NaN
    let worst = 0
    for (let i = 0; i < r.history.length; i++) {
      const s = r.history[i]
      const bad = findNonFinite(s, `[${scenario}]step${i}`)
      assert(!bad, `[${scenario}] 第 ${i} 步出现非有限数：${bad}`)
      const lhs = s.windMW + s.solarMW + s.bessDischargeMW + s.gridImportMW
      const rhs = s.chemicalLoadServedMW + s.externalServedMW + s.bessChargeMW + s.gridExportMW + s.curtailmentMW
      const err = Math.abs(lhs - rhs)
      assert(err < BALANCE_TOL, `[${scenario}] 第 ${i} 步功率不平衡：${lhs} ≠ ${rhs}（差 ${lhs - rhs} MW）`)
      if (err > worst) worst = err
      for (const k of ['windMW', 'solarMW', 'chemicalLoadServedMW', 'externalServedMW', 'gridExportMW', 'bessChargeMW', 'bessDischargeMW', 'gridImportMW', 'curtailmentMW']) {
        assert(s[k] >= -1e-12, `[${scenario}] 第 ${i} 步 ${k} 为负：${s[k]}`)
      }
      assert(s.soc >= 0.1 - 1e-9 && s.soc <= 0.9 + 1e-9, `[${scenario}] 第 ${i} 步 SOC 越界：${s.soc}`)
    }

    // (b) 逐日能量闭合：发电 + 下网 = 化工 + 对外传输 + 弃电 + (充电 − 放电)
    let dailyWorst = 0
    for (const d of r.daily) {
      const bad = findNonFinite(d, `[${scenario}]day${d.dayIndex}`)
      assert(!bad, `[${scenario}] 第 ${d.dayIndex} 日汇总出现非有限数：${bad}`)
      const closure =
        d.renewableMWh + d.importedMWh -
        (d.chemicalMWh + d.exportedMWh + d.curtailedMWh + d.bessChargedMWh - d.bessDischargedMWh)
      assert(Math.abs(closure) < BALANCE_TOL, `[${scenario}] 第 ${d.dayIndex} 日能量不闭合：${closure}`)
      if (Math.abs(closure) > dailyWorst) dailyWorst = Math.abs(closure)
      assert(d.exportedMWh >= 0 && d.nh3Tonnes > 0, `[${scenario}] 第 ${d.dayIndex} 日外送/产氨异常`)
      assert(d.endSoc >= 0.1 - 1e-9 && d.endSoc <= 0.9 + 1e-9, `[${scenario}] 第 ${d.dayIndex} 日末 SOC 越界：${d.endSoc}`)
    }

    // (c) 累计能量闭合 + 逐日求和 = 总量
    const t = r.totals
    const bad = findNonFinite(t, `[${scenario}]totals`)
    assert(!bad, `[${scenario}] 累计汇总出现非有限数：${bad}`)
    const closure =
      t.totalRenewableMWh + t.importedMWh -
      (t.totalChemicalMWh + t.exportedMWh + t.curtailedMWh + t.bessChargedMWh - t.bessDischargedMWh)
    assert(Math.abs(closure) < BALANCE_TOL, `[${scenario}] 5 天累计能量不闭合：${closure}`)
    assert(Math.abs(t.exportedMWh - (t.totalExternalServedMWh + t.gridExportMWh)) < BALANCE_TOL, `[${scenario}] 对外传输口径错误`)
    const sum = (k) => r.daily.reduce((a, d) => a + d[k], 0)
    assert(Math.abs(sum('renewableMWh') - t.totalRenewableMWh) < BALANCE_TOL, `[${scenario}] 逐日发电求和 ≠ 累计`)
    assert(Math.abs(sum('nh3Tonnes') - t.estimatedNh3ExportTonnes) < BALANCE_TOL, `[${scenario}] 逐日产氨求和 ≠ 累计`)
    assert(t.estimatedNh3ExportTonnes > 0, `[${scenario}] 5 天累计绿氨应 > 0`)
    assert(t.greenSelfSufficiencyPct >= 0 && t.greenSelfSufficiencyPct <= 100, `[${scenario}] 绿电自给率越界`)
    assert(t.renewableUtilizationPct >= 0 && t.renewableUtilizationPct <= 100, `[${scenario}] 新能源利用率越界`)

    lines.push(
      `     [${scenario}] 发电 ${t.totalRenewableMWh.toFixed(1)} MWh，化工 ${t.totalChemicalMWh.toFixed(1)} MWh，` +
        `外送 ${t.exportedMWh.toFixed(1)} MWh，下网 ${t.importedMWh.toFixed(1)} MWh，弃电 ${t.curtailedMWh.toFixed(1)} MWh，` +
        `绿氨 ${t.estimatedNh3ExportTonnes.toFixed(1)} t，自给率 ${t.greenSelfSufficiencyPct.toFixed(1)}%，` +
        `最大功率偏差 ${worst.toExponential(2)} MW，最大日闭合差 ${dailyWorst.toExponential(2)} MWh`,
    )
  }

  // 场景之间必须有可辨识的差异（否则说明场景预设没生效）
  const gen = {}
  for (const scenario of SCENARIOS) gen[scenario] = SGLS.simulateDays(1, CFG, { scenario }).totals.totalRenewableMWh
  assert(gen.clear_windy > gen.normal * 1.5, `clear_windy 发电 ${gen.clear_windy} 应显著高于 normal ${gen.normal}`)
  assert(gen.calm_night < gen.normal * 0.6, `calm_night 发电 ${gen.calm_night} 应显著低于 normal ${gen.normal}`)
  console.log(lines.join('\n'))
})

/* =====================================================================
 * 3. 全部单元测试回归
 * ===================================================================*/

const UNIT_TESTS = [
  ['tests/spec-check.test.mjs', 'spec-check 9 工位规格回归'],
  ['tests/energy-generation.test.mjs', 'energy-generation 风光出力引擎回归'],
  ['tests/energy-bess.test.mjs', 'energy-bess 储能充放电与 SOC 状态机回归'],
  ['tests/energy-dispatch.test.mjs', 'energy-dispatch 源-网-荷-储调度引擎回归'],
  ['tests/kit-wind-solar.test.mjs', 'kit-wind-solar 3D 风机/光伏模型回归'],
  ['tests/kit-bess-grid.test.mjs', 'kit-bess-grid 3D 储能/升压站模型回归'],
  ['tests/kit-h2-n2.test.mjs', 'kit-h2-n2 3D 电解槽/储氢球罐/空分塔回归'],
  ['tests/kit-nh3-export.test.mjs', 'kit-nh3-export 3D 合成氨/液氨罐/外送枢纽回归'],
  ['tests/kit-tokens.test.mjs', 'kit-tokens 自定义 Token 与特效回归'],
  ['tests/hud-sgls.test.mjs', 'hud-sgls 源网荷储 HUD 与中文界面回归'],
  ['tests/world-sgls.test.mjs', 'world-sgls 3D 场站全景沙盘回归'],
  ['tests/controls-sgls.test.mjs', 'controls-sgls 交互参数调控面板回归'],
  ['tests/tour-sgls.test.mjs', 'tour-sgls 六幕能源科普导览回归'],
]

for (const [file, label] of UNIT_TESTS) {
  step(`${file} ${label}`, () => {
    const out = run(file) // 非 0 退出会直接抛错
    if (!out.includes('pass ') || !/fail 0/.test(out)) {
      throw new Error(`${label} 未全部通过；输出：\n${out}`)
    }
  })
}

/* =====================================================================
 * 4. build.mjs 单文件打包验收
 * ===================================================================*/

/** 打包产物审计：模块标识齐全、零外链、每个 <script> 块都能编译。 */
function auditBundle(html, label) {
  assert(html.startsWith('<!doctype html'), `${label} 产物不是 HTML`)
  assert(html.length >= 800000, `${label} 产物过小：${html.length} 字节`)

  // (a) 模块标识：内联顺序里的每个模块都要留下可辨识的痕迹
  for (const needle of [
    'FactorySkill.define', 'THREE', 'Factory Skill (MIT)',
    'SGLS.evaluateGeneration', 'SGLS.simulateDays', 'SglsHud', 'SglsControls', 'SglsTour',
    'sglsOverlay', 'sgls-tour-card', 'sgls-video-mode',
    'wind_turbine', 'solar_array', 'grid_substation', 'electrolyzer_unit', 'h2_sphere_tank',
    'asu_tower', 'haber_reactor', 'nh3_cryo_tank', 'export_terminal', 'sglsFx',
  ]) {
    assert(html.includes(needle), `${label} 产物缺少模块标识 "${needle}"`)
  }

  // (a2) 内联顺序：HUD → 交互控件 → 科普导览（与 scripts/build.mjs 的 INLINE_ORDER 一致）
  const hudAt = html.indexOf('SglsHud')
  const ctlAt = html.indexOf('SglsControls')
  const tourAt = html.indexOf('SglsTour')
  assert(hudAt > 0 && ctlAt > hudAt && tourAt > ctlAt,
    `${label} 中文化/控件/导览的内联顺序不对：HUD ${hudAt} → 控件 ${ctlAt} → 导览 ${tourAt}`)

  // (b) 零外链依赖
  for (const [re, what] of [
    [/<script\b[^>]*\ssrc\s*=/i, '外部 <script src>'],
    [/<link\b[^>]*\shref\s*=/i, '外部 <link href>'],
    [/@import\s+url\s*\(/i, '外部 @import url(...)'],
    [/<(?:img|iframe|video|audio|source|embed|object)\b[^>]*\ssrc\s*=\s*["']?\s*(?:https?:)?\/\//i, '外部媒体 src'],
  ]) {
    assert(!re.test(html), `${label} 产物不是离线自包含：发现 ${what}`)
  }

  // (c) 每一个内联 <script> 块都必须能无错编译（没有未转义的 </script>、没有语法错误）
  const blocks = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
  // Issue #20：新增 src/tour-sgls.js 后共 17 个脚本块（three / des / look / kit / 5×kit-* /
  // world / world-sgls / app / energy / spec / hud / controls / tour）
  assert(blocks.length >= 17, `${label} 内联脚本块数量异常：${blocks.length}（含科普导览应 ≥ 17）`)
  let bytes = 0
  blocks.forEach((m, i) => {
    bytes += m[1].length
    try {
      new vm.Script(m[1], { filename: `${label}#script${i}` })
    } catch (err) {
      throw new Error(`${label} 第 ${i} 个 <script> 块语法错误：${err.message}`)
    }
  })
  const styleBlocks = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)]
  // Issue #20：4 个样式块 = hud.css + hud-sgls.css + controls-sgls.css + tour-sgls.css
  assert(styleBlocks.length === 4,
    `${label} 内联样式块应为 4 个（hud.css + hud-sgls.css + controls-sgls.css + tour-sgls.css），实际 ${styleBlocks.length}`)
  // 样式顺序：基础 HUD → 监控卡 → 调控面板 → 科普导览
  const styleText = styleBlocks.map((m) => m[1])
  const styleAt = (needle) => styleText.findIndex((css) => css.includes(needle))
  const sHud = styleAt('#sgls-monitor')
  const sCtl = styleAt('.sgls-ctl')
  const sTour = styleAt('.sgls-tour')
  assert(sHud > 0 && sCtl > sHud && sTour > sCtl,
    `${label} 样式块顺序不对：监控 ${sHud} → 调控 ${sCtl} → 导览 ${sTour}`)
  return { scripts: blocks.length, styles: styleBlocks.length, scriptBytes: bytes, bytes: html.length }
}

step('build.mjs 单文件离线打包验收', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'green-h2-nh3-'))
  const out = path.join(dir, 'verify.html')
  try {
    run('scripts/build.mjs', spec, out)
    const html = fs.readFileSync(out, 'utf8')
    const info = auditBundle(html, '临时产物')
    console.log(
      `     ${(info.bytes / 1024).toFixed(0)} KB，${info.scripts} 个 <script> 块全部编译通过（${(info.scriptBytes / 1024).toFixed(0)} KB JS），` +
        `${info.styles} 个 <style> 块，0 外链依赖`,
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

step('dist/green-h2-nh3-sgls-factory.html 正式产物审计', () => {
  const dist = path.join(root, 'dist', 'green-h2-nh3-sgls-factory.html')
  if (!fs.existsSync(dist)) {
    console.log('     未生成（先跑 npm run build），跳过')
    return
  }
  const info = auditBundle(fs.readFileSync(dist, 'utf8'), 'dist 产物')
  console.log(
    `     ${(info.bytes / 1024).toFixed(0)} KB，${info.scripts} 个 <script> 块全部编译通过，` +
      `${info.styles} 个 <style> 块，0 外链依赖`,
  )
})

if (failed) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log(`\n全部通过（${UNIT_TESTS.length} 个单元测试 + 5 天无头仿真 + 5 天多场景能源守恒 + 单文件离线打包）`)
