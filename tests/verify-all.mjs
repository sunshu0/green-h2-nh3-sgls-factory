#!/usr/bin/env node
// 脚手架自检（Issue #01）：确认运行时能在 Node 里跑通无头仿真，并能打包出单文件 HTML。
// Issue #03 起追加 9 工位规格回归：调用 tests/spec-check.test.mjs（结构、双模式产能、
// 无死锁/NaN、确定性、打包）。
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const spec = path.join(root, 'src', 'spec.js')
const node = process.execPath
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
  return execFileSync(node, [path.join(root, script), ...args], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

step('check.mjs 无头仿真', () => {
  const out = run('scripts/check.mjs', spec, '--days', '1')
  for (const needle of ['forecast over 1 production days', 'bottleneck:']) {
    if (!out.includes(needle)) throw new Error(`未找到 "${needle}"；输出：\n${out}`)
  }
})

step('spec-check.test.mjs 9 工位规格回归', () => {
  const out = run('tests/spec-check.test.mjs') // 非 0 退出会直接抛错
  if (!out.includes('pass ') || !/fail 0/.test(out)) {
    throw new Error(`规格回归未全部通过；输出：\n${out}`)
  }
})

step('energy-generation.test.mjs 风光出力引擎回归', () => {
  const out = run('tests/energy-generation.test.mjs') // 非 0 退出会直接抛错
  if (!out.includes('pass ') || !/fail 0/.test(out)) {
    throw new Error(`能量引擎回归未全部通过；输出：\n${out}`)
  }
})

step('energy-bess.test.mjs 储能充放电与 SOC 状态机回归', () => {
  const out = run('tests/energy-bess.test.mjs') // 非 0 退出会直接抛错
  if (!out.includes('pass ') || !/fail 0/.test(out)) {
    throw new Error(`储能状态机回归未全部通过；输出：\n${out}`)
  }
})

step('energy-dispatch.test.mjs 源-网-荷-储调度引擎回归', () => {
  const out = run('tests/energy-dispatch.test.mjs') // 非 0 退出会直接抛错
  if (!out.includes('pass ') || !/fail 0/.test(out)) {
    throw new Error(`调度引擎回归未全部通过；输出：\n${out}`)
  }
})

for (const [file, label] of [
  ['tests/kit-wind-solar.test.mjs', 'kit-wind-solar 3D 风机/光伏模型回归'],
  ['tests/kit-bess-grid.test.mjs', 'kit-bess-grid 3D 储能/升压站模型回归'],
  ['tests/kit-h2-n2.test.mjs', 'kit-h2-n2 3D 电解槽/储氢球罐/空分塔回归'],
  ['tests/kit-nh3-export.test.mjs', 'kit-nh3-export 3D 合成氨/液氨罐/外送枢纽回归'],
  ['tests/kit-tokens.test.mjs', 'kit-tokens 自定义 Token 与特效回归'],
  ['tests/hud-sgls.test.mjs', 'hud-sgls 源网荷储 HUD 与中文界面回归'],
  ['tests/world-sgls.test.mjs', 'world-sgls 3D 场站全景沙盘回归'],
]) {
  step(label, () => {
    const out = run(file)
    if (!out.includes('pass ') || !/fail 0/.test(out)) {
      throw new Error(`${label} 未全部通过；输出：\n${out}`)
    }
  })
}

step('build.mjs 单文件打包', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'green-h2-nh3-'))
  const out = path.join(dir, 'verify.html')
  try {
    run('scripts/build.mjs', spec, out)
    const html = fs.readFileSync(out, 'utf8')
    if (!html.startsWith('<!doctype html')) throw new Error('产物不是 HTML')
    if (html.length < 800000) throw new Error(`产物过小：${html.length} 字节`)
    for (const needle of [
      'FactorySkill.define', 'THREE', 'Factory Skill (MIT)', 'SGLS.evaluateGeneration',
      'wind_turbine', 'grid_substation', 'electrolyzer_unit', 'haber_reactor', 'export_terminal', 'sglsFx', 'SglsHud', 'sglsOverlay',
    ]) {
      if (!html.includes(needle)) throw new Error(`产物缺少 "${needle}"`)
    }
    console.log(`     ${(html.length / 1024).toFixed(0)} KB`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

if (failed) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
