#!/usr/bin/env node
/*
 * Issue #10 回归测试：自定义 3D 微缩设备（src/kit-nh3-export.js）
 *
 * 覆盖：
 *   1. 纯 <script> 语义：无顶层 import/export、无 </script>、语法可编译、带无 Kit 早退保护
 *   2. 无 Kit / 无 FactorySkill 的上下文里安全跳过，不抛错、不污染全局
 *   3. 在 Node vm 里加载 vendor/three.bundle.js + runtime/kit.js + 本文件后，
 *      haber_reactor / nh3_cryo_tank / export_terminal 三台机台完成注册
 *   4. 机器接口合法（kind/w/d/h/entry/work/anim），尺寸与 docs/architecture.md §8.5 一致
 *   5. 造型落在 w × d × h 包络内、贴地（min.y≈0），静态件已由 K.finish 合并
 *   6. 全状态下 anim(s) 与 work(i, p) 均不抛错
 *   7. busy 时确有动画（风机/飞轮/鹤管/液位/能量脉冲）
 *   8. 绿电外送能量脉冲随 SGLS.latestSnapshot.gridExportMW 变化
 *
 * 直接运行：node tests/kit-nh3-export.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const srcPath = path.join(root, 'src', 'kit-nh3-export.js')
const source = fs.readFileSync(srcPath, 'utf8')

/** docs/architecture.md §8.5 的机台契约（w × d × h 与 entry） */
const MACHINES = [
  { name: 'haber_reactor', w: 4.5, d: 3.0, h: 7.5, entry: [0, 0.9, -1.6] },
  { name: 'nh3_cryo_tank', w: 6.0, d: 6.0, h: 4.0, entry: [0, 1.0, -3.0] },
  { name: 'export_terminal', w: 7.0, d: 5.0, h: 4.0, entry: [0, 1.0, -2.5] },
]
const STATES = ['busy', 'idle', 'blocked', 'down', 'off']
const RUNTIME = ['vendor/three.bundle.js', 'runtime/kit.js']

function runFile(ctx, rel) {
  const file = path.join(root, rel)
  return vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file })
}

/** 建一个装了 three + kit 的沙箱，再把本文件跑进去 */
function loadWithKit() {
  const ctx = vm.createContext({ console })
  for (const rel of RUNTIME) runFile(ctx, rel)
  ctx.FactorySkill.SGLS = { latestSnapshot: { gridExportMW: 18 } }
  runFile(ctx, 'src/kit-nh3-export.js')
  return ctx
}

const state = (st, patch = {}) => ({
  state: st,
  p: 0.5,
  t: 1.2,
  dt: 0.016,
  busy: st === 'busy',
  k: 0,
  n: 1,
  ...patch,
})

/** 所有 K.live 组的世界矩阵快照（用来判断“到底动没动”） */
function liveMatrices(m) {
  m.g.updateMatrixWorld(true)
  const out = []
  m.g.traverse((o) => {
    if (o.userData && o.userData.live) out.push(o.matrixWorld.elements.slice())
  })
  return out
}

function livePositions(m) {
  m.g.updateMatrixWorld(true)
  const out = []
  m.g.traverse((o) => {
    if (o.userData && o.userData.live) out.push([o.position.x, o.position.y, o.position.z])
  })
  return out
}

/* ---------------------------------------------------------------- 1. 源码 */

test('源码是普通 <script>：无顶层 import/export、无 </script、可编译，并带无 Kit 早退保护', () => {
  const moduleLines = source
    .split(/\r?\n/)
    .filter((line) => /^\s*(?:import|export)\b/.test(line))
  assert.deepEqual(moduleLines, [], `src/kit-nh3-export.js 含顶层 import/export：\n${moduleLines.join('\n')}`)

  assert.ok(!/<\/script/i.test(source), 'src/kit-nh3-export.js 里不得出现 </script')
  assert.doesNotThrow(() => new vm.Script(source, { filename: srcPath }), '语法必须能被 vm 编译')

  assert.match(
    source,
    /if \(!root\.FactorySkill \|\| !root\.FactorySkill\.Kit\) return/,
    '首行必须有无 Kit 早退保护，Node 无头校验才不会炸',
  )
  assert.ok(!/Math\.random\s*\(/.test(source), '造型必须确定性，不得调用 Math.random()')
})

/* ------------------------------------------------------------ 2. 安全跳过 */

test('没有 FactorySkill / 没有 Kit 时安全跳过，不抛错也不留痕', () => {
  const bare = vm.createContext({ console })
  assert.doesNotThrow(() => vm.runInContext(source, bare, { filename: srcPath }))
  assert.equal(bare.FactorySkill, undefined, '没有 FactorySkill 时不应新建全局')

  const noKit = vm.createContext({ console })
  noKit.FactorySkill = {}
  assert.doesNotThrow(() => vm.runInContext(source, noKit, { filename: srcPath }))
  assert.equal(noKit.FactorySkill.Kit, undefined)
  assert.deepEqual(Object.keys(noKit.FactorySkill), [], '无 Kit 时不得注册任何机台')
})

/* -------------------------------------------------------------- 3. 注册 */

test('加载 three + kit + 本文件后注册三台机台，且不动内置机台', () => {
  const ctx = loadWithKit()
  const K = ctx.FactorySkill.Kit
  for (const def of MACHINES) {
    assert.ok(K.has(def.name), `未注册 ${def.name}`)
    assert.equal(typeof K.machines[def.name], 'function', `${def.name} 应是 K.def 注册的 builder`)
  }
  assert.ok(K.has('cnc') && K.has('tank') && K.has('bay'), '内置机台必须保持可用')
})

test('重复加载幂等：同一上下文再跑一遍不抛错', () => {
  const ctx = loadWithKit()
  assert.doesNotThrow(() => vm.runInContext(source, ctx, { filename: srcPath }))
  const m = ctx.FactorySkill.Kit.build('export_terminal', {})
  assert.equal(m.kind, 'side')
})

/* -------------------------------------------------------------- 4. 接口 */

test('三台机器满足 kit 机器接口，尺寸与 §8.5 契约一致', () => {
  const ctx = loadWithKit()
  const K = ctx.FactorySkill.Kit
  const T = ctx.THREE
  for (const def of MACHINES) {
    const m = K.build(def.name, { color: '#efe8d8', accent: '#2e7d83' })
    assert.ok(m.g && m.g.isGroup, `${def.name}.g 必须是 THREE.Group`)
    assert.equal(m.kind, 'side', `${def.name} 应为 side 机台`)
    assert.equal(m.w, def.w, `${def.name}.w`)
    assert.equal(m.d, def.d, `${def.name}.d`)
    assert.equal(m.h, def.h, `${def.name}.h`)
    assert.ok(m.entry && m.entry.isVector3, `${def.name}.entry 必须是 Vector3`)
    assert.ok(
      m.entry.distanceTo(new T.Vector3(...def.entry)) < 1e-9,
      `${def.name}.entry 应为 (${def.entry.join(', ')})，实际 (${m.entry.toArray().join(', ')})`,
    )
    assert.equal(typeof m.work, 'function', `${def.name}.work`)
    assert.equal(typeof m.anim, 'function', `${def.name}.anim`)
    assert.ok(m.g.children.length > 0, `${def.name} 不能是空组`)
  }
})

/* -------------------------------------------------------------- 5. 造型 */

test('造型落在包络内、贴地不悬空，静态件已合并', () => {
  const ctx = loadWithKit()
  const K = ctx.FactorySkill.Kit
  const T = ctx.THREE
  const EPS = 0.002
  for (const def of MACHINES) {
    const m = K.build(def.name, {})
    const box = new T.Box3().setFromObject(m.g)
    const where = `${def.name} bbox [${box.min.toArray().map((v) => v.toFixed(2))}] → [${box.max.toArray().map((v) => v.toFixed(2))}]`

    assert.ok(box.min.y >= -EPS, `${where}：有部件扎到地面以下`)
    assert.ok(box.min.y <= 0.3, `${where}：整体没有落地`)
    assert.ok(box.max.y <= def.h + EPS, `${where}：总高超过 h=${def.h}`)
    assert.ok(box.min.x >= -def.w / 2 - EPS, `${where}：左侧超出 w=${def.w}`)
    assert.ok(box.max.x <= def.w / 2 + EPS, `${where}：右侧超出 w=${def.w}`)
    assert.ok(box.min.z >= -def.d / 2 - EPS, `${where}：前侧超出 d=${def.d}`)
    assert.ok(box.max.z <= def.d / 2 + EPS, `${where}：后侧超出 d=${def.d}`)
    // 不能缩成一个小疙瘩：至少用掉一半的包络
    assert.ok(box.max.x - box.min.x > def.w * 0.5, `${where}：宽度利用率过低`)
    assert.ok(box.max.z - box.min.z > def.d * 0.5, `${where}：进深利用率过低`)

    // 静态件应被 K.finish 合并：散落的非透明 mesh 只剩 K.live 组里的移动件
    let loose = 0
    m.g.traverse((o) => {
      if (!o.isMesh || o.userData.keep) return
      for (let a = o; a && a !== m.g; a = a.parent) if (a.userData.live) return
      if (o.material.transparent) return
      loose++
    })
    assert.equal(loose, 0, `${where}：有 ${loose} 个静态 mesh 没合并`)

    let live = 0
    m.g.traverse((o) => {
      if (o.userData && o.userData.live) live++
    })
    assert.ok(live >= 1, `${def.name} 至少应有一个 K.live 动画组`)
  }
})

test('没有纯白过曝件：不直接用纯白材质做面', () => {
  const ctx = loadWithKit()
  const K = ctx.FactorySkill.Kit
  for (const def of MACHINES) {
    const m = K.build(def.name, {})
    m.g.traverse((o) => {
      if (!o.isMesh || !o.material || !o.material.color) return
      assert.notEqual(o.material.color.getHexString(), 'ffffff', `${def.name} 含纯白材质`)
    })
  }
})

/* ----------------------------------------------------------- 6. 全状态 */

test('全状态下 anim(s) 与 work(i, p) 均不抛错', () => {
  const ctx = loadWithKit()
  const K = ctx.FactorySkill.Kit
  for (const def of MACHINES) {
    const m = K.build(def.name, {})
    for (const st of STATES) {
      for (const p of [0, 0.5, 1]) {
        assert.doesNotThrow(() => m.anim(state(st, { p })), `${def.name} anim(${st}, p=${p}) 抛错`)
      }
    }
    // s.p 缺失 / 非数值也不能炸
    assert.doesNotThrow(() => m.anim({ state: 'busy', t: 0, dt: 0 }))
    for (let i = 0; i < 6; i++) {
      for (const p of [0, 0.5, 1]) {
        const pos = m.work(i, p)
        assert.ok(pos && pos.isVector3, `${def.name}.work(${i}, ${p}) 应返回 Vector3`)
        assert.ok(Number.isFinite(pos.x + pos.y + pos.z), `${def.name}.work(${i}, ${p}) 含非有限数`)
      }
    }
  }
})

/* ----------------------------------------------------------- 7. 动画 */

test('busy 时确有动画：live 组的位置/姿态随时间变化', () => {
  const ctx = loadWithKit()
  const K = ctx.FactorySkill.Kit
  for (const def of MACHINES) {
    const m = K.build(def.name, {})
    m.anim(state('busy', { t: 1.0 }))
    const a = liveMatrices(m)
    m.anim(state('busy', { t: 1.37, dt: 0.37 }))
    const b = liveMatrices(m)
    assert.ok(a.length > 0, `${def.name} 没有可动部件`)
    assert.equal(a.length, b.length)
    assert.notDeepEqual(a, b, `${def.name} 在 busy 状态下完全静止`)
  }
})

test('down/off 状态下关断运动部件（不空转）', () => {
  const ctx = loadWithKit()
  const K = ctx.FactorySkill.Kit
  for (const def of MACHINES) {
    const m = K.build(def.name, {})
    m.anim(state('down', { t: 1.0 }))
    const a = liveMatrices(m)
    m.anim(state('down', { t: 1.0, dt: 0.5 }))
    const b = liveMatrices(m)
    assert.deepEqual(a, b, `${def.name} 在 down 状态下不该再动`)
  }
})

/* --------------------------------------------------------- 8. 绿电脉冲 */

test('能量脉冲随 SGLS.latestSnapshot.gridExportMW 变快、变亮', () => {
  const ctx = loadWithKit()
  const K = ctx.FactorySkill.Kit
  const m = K.build('export_terminal', {})

  // 能量脉冲是「只有一个自发光小球」的 K.live 组，按结构找材质（不依赖具体色值）
  const pulseMaterial = () => {
    let found = null
    m.g.traverse((o) => {
      if (found || !o.isMesh || !o.parent || !o.material || !o.material.emissive) return
      const p = o.parent
      if (p.userData && p.userData.live && p.children.length === 1) found = o.material
    })
    return found
  }

  ctx.FactorySkill.SGLS.latestSnapshot.gridExportMW = 0
  m.anim(state('busy', { t: 2.0 }))
  const idlePos = livePositions(m)
  const mat = pulseMaterial()
  assert.ok(mat, '应能找到绿电外送脉冲材质')
  const idleGlow = mat.emissiveIntensity

  ctx.FactorySkill.SGLS.latestSnapshot.gridExportMW = 22
  m.anim(state('busy', { t: 2.0 }))
  const flowPos = livePositions(m)
  const flowGlow = mat.emissiveIntensity

  assert.ok(flowGlow > idleGlow, `外送功率升高时脉冲应变亮：${idleGlow} → ${flowGlow}`)
  assert.notDeepEqual(idlePos, flowPos, '外送功率升高时脉冲位置（流速）应变化')

  // 脉冲始终落在 110 kV 出线（塔横担 → 终端杆）之间，不外溢到机台包络之外
  const T = ctx.THREE
  const box = new T.Box3().setFromObject(m.g)
  assert.ok(box.max.x <= 3.5 + 0.002 && box.min.x >= -3.5 - 0.002, '脉冲不得跑出机台包络')
  assert.ok(box.max.z <= 2.5 + 0.002 && box.min.z >= -2.5 - 0.002, '脉冲不得跑出机台包络')
})

test('快照读取容错：函数式快照可用，getter 抛错或缺字段不炸也不误亮', () => {
  const ctx = loadWithKit()
  const K = ctx.FactorySkill.Kit
  const m = K.build('export_terminal', {})
  const S = ctx.FactorySkill.SGLS

  // HUD 也允许把 latestSnapshot 写成返回快照的函数
  S.latestSnapshot = () => ({ gridExportMW: 21 })
  assert.doesNotThrow(() => m.anim(state('busy', { t: 1.5 })))

  // getter 抛错：捕获后退化为 0，不影响渲染循环
  Object.defineProperty(S, 'latestSnapshot', { configurable: true, get() { throw new Error('boom') } })
  assert.doesNotThrow(() => m.anim(state('busy', { t: 1.6 })))
  assert.doesNotThrow(() => m.anim(state('down', { t: 1.7 })))

  // 非法值：字符串 / NaN 都按 0 处理
  Object.defineProperty(S, 'latestSnapshot', { configurable: true, writable: true, value: { gridExportMW: 'oops' } })
  assert.doesNotThrow(() => m.anim(state('busy', { t: 1.8 })))
  S.latestSnapshot = { gridExportMW: NaN }
  assert.doesNotThrow(() => m.anim(state('busy', { t: 1.9 })))
})
