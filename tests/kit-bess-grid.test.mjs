#!/usr/bin/env node
/*
 * Issue #08 回归测试：src/kit-bess-grid.js
 *
 * 覆盖：
 *   1. 源码形态：严格 IIFE、无顶层 import/export、无 </script>、语法可编译、无 Math.random
 *   2. 无 FactorySkill / 无 Kit 时安全跳过（不抛错、不注册机台）
 *   3. 在 Node vm 里加载 three.bundle + runtime/kit + 本模块，注册并实例化
 *      bess_container / grid_substation，机器接口字段完整
 *   4. 全部 DES 状态 × 多种 SGLS.latestSnapshot（充电/放电/满/空/外送/下网/非法值/函数式/
 *      抛错 getter）下调用 anim(s) 与 work(0, p) 均不抛错、数值有限
 *   5. SOC 灯带随 soc 与 bessState 变化（段数、颜色语义）
 *   6. 双向潮流指示条随 gridExportMW / gridImportMW 切换方向
 *   7. 静态件已按材质合并；无纯白材质；没有低于地面的悬空件
 *
 * 直接运行：node tests/kit-bess-grid.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const modulePath = path.join(root, 'src', 'kit-bess-grid.js')
const source = fs.readFileSync(modulePath, 'utf8')
const threeSource = fs.readFileSync(path.join(root, 'vendor', 'three.bundle.js'), 'utf8')
const kitSource = fs.readFileSync(path.join(root, 'runtime', 'kit.js'), 'utf8')

const STATES = ['busy', 'idle', 'blocked', 'down', 'off']

/* --------------------------------------------------------------- 沙箱 */

/** 最小 canvas 桩：K.panel / K.screenMat 需要 document.createElement('canvas')。 */
function makeContext(withKit) {
  const ctx2d = new Proxy({}, { get: (t, k) => (k in t ? t[k] : () => {}) })
  const canvas = () => ({ width: 0, height: 0, style: {}, getContext: () => ctx2d })
  const ctx = { console, document: { createElement: () => canvas(), createElementNS: () => canvas() } }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  if (!withKit) return ctx
  vm.runInContext(threeSource, ctx, { filename: 'vendor/three.bundle.js' })
  vm.runInContext(kitSource, ctx, { filename: 'runtime/kit.js' })
  vm.runInContext(source, ctx, { filename: modulePath })
  return ctx
}

let cached = null
function world() {
  if (!cached) cached = makeContext(true)
  return cached
}

function build(name) {
  const K = world().FactorySkill.Kit
  return K.build(name, {})
}

function frame(state, t = 1.25) {
  return { state, p: 0.45, t, dt: 0.016, busy: state === 'busy', down: state === 'down', k: 0, n: 1 }
}

function setSnapshot(snap) {
  const FS = world().FactorySkill
  FS.SGLS = FS.SGLS || {}
  Object.defineProperty(FS.SGLS, 'latestSnapshot', { configurable: true, writable: true, value: snap })
}

function collect(machine, role) {
  const out = []
  machine.g.traverse((o) => {
    if (o.userData && o.userData.role === role) out.push(o)
  })
  return out
}

function intensitySum(segs) {
  return segs.reduce((a, s) => a + s.material.emissiveIntensity, 0)
}

/* ------------------------------------------------------------ 1. 源码 */

test('源码：严格 IIFE、无顶层 import/export、无 </script>、语法合法', () => {
  const moduleLines = source.split(/\r?\n/).filter((line) => /^\s*(?:import|export)\b/.test(line))
  assert.deepEqual(moduleLines, [], `不得含顶层 import/export：\n${moduleLines.join('\n')}`)

  assert.ok(!source.includes('</script'), '不得包含 </script>，否则内联进单文件 HTML 会截断脚本')
  assert.ok(!/Math\.random\s*\(/.test(source), '机台不得依赖 Math.random，保持确定性')
  assert.match(source, /^\s*;?\(function\s*\(root\)/m, '必须是 (function (root) { ... })(...) 形式的 IIFE')

  // 无 Kit 安全跳过的判空守卫
  assert.ok(source.includes('root.FactorySkill') && source.includes('root.FactorySkill.Kit'), '缺少 root.FactorySkill.Kit 判空守卫')
  assert.ok(/if\s*\(!root[\s\S]{0,60}return/.test(source), '守卫应直接 return')

  assert.ok(source.includes("K.def('bess_container'"), '缺少 bess_container 注册')
  assert.ok(source.includes("K.def('grid_substation'"), '缺少 grid_substation 注册')
  assert.ok(source.includes('latestSnapshot'), '必须读取 SGLS.latestSnapshot')

  assert.doesNotThrow(() => new vm.Script(source, { filename: modulePath }), '源码语法非法')
  assert.ok(source.length > 4000, `源码过短，疑似被截断：${source.length}`)
})

/* -------------------------------------------------------- 2. 安全跳过 */

test('无 FactorySkill / 无 Kit 时安全跳过，不抛错也不注册', () => {
  const bare = makeContext(false)
  assert.doesNotThrow(() => vm.runInContext(source, bare, { filename: modulePath }))
  assert.equal(bare.FactorySkill, undefined, '没有 FactorySkill 时不应创建全局对象')

  const noKit = makeContext(false)
  noKit.FactorySkill = {}
  assert.doesNotThrow(() => vm.runInContext(source, noKit, { filename: modulePath }))
  assert.equal(noKit.FactorySkill.Kit, undefined, '没有 Kit 时不应注册任何机台')
})

/* ------------------------------------------------------ 3. 注册与接口 */

test('注册并实例化两台机台：kind/尺寸/entry/work/anim 契约完整', () => {
  const FS = world().FactorySkill
  const K = FS.Kit
  assert.equal(typeof K.machines.bess_container, 'function', 'bess_container 未注册')
  assert.equal(typeof K.machines.grid_substation, 'function', 'grid_substation 未注册')

  for (const name of ['bess_container', 'grid_substation']) {
    const m = build(name)
    assert.equal(m.kind, 'side', `${name}: kind 应为 side`)
    for (const k of ['w', 'd', 'h']) {
      assert.equal(typeof m[k], 'number', `${name}: 缺少 ${k}`)
      assert.ok(Number.isFinite(m[k]) && m[k] > 0, `${name}: ${k} 非法（${m[k]}）`)
    }
    assert.ok(m.g && typeof m.g.traverse === 'function', `${name}: 缺少 THREE.Group`)
    assert.ok(m.entry && Number.isFinite(m.entry.x) && Number.isFinite(m.entry.y) && Number.isFinite(m.entry.z), `${name}: entry 不是合法向量`)
    assert.ok(m.entry.z < 0, `${name}: side 机台的 loading face 应在局部 -z`)
    assert.equal(typeof m.work, 'function', `${name}: 缺少 work(i, p)`)
    assert.equal(typeof m.anim, 'function', `${name}: 缺少 anim(s)`)

    for (const p of [0, 0.5, 1]) {
      const pos = m.work(0, p)
      for (const ax of ['x', 'y', 'z']) assert.ok(Number.isFinite(pos[ax]), `${name}: work(0, ${p}).${ax} 非有限数`)
      assert.ok(Math.abs(pos.x) <= m.w && Math.abs(pos.z) <= m.d, `${name}: work 位置超出机台占地`)
    }
  }

  const bess = build('bess_container')
  assert.ok(bess.w >= 5.5 && bess.w <= 8, `bess_container 宽度异常：${bess.w}`)
  assert.ok(bess.d >= 2.4 && bess.d <= 3.4, `bess_container 深度异常：${bess.d}`)
  const grid = build('grid_substation')
  assert.equal(grid.w, 6.0, 'grid_substation 宽度应对齐 docs/architecture.md §8.5 的 6.0 m')
  assert.equal(grid.d, 4.0, 'grid_substation 深度应对齐 docs/architecture.md §8.5 的 4.0 m')
})

/* ------------------------------------------- 4. 全状态 × 全快照鲁棒性 */

test('全部状态 × 各种快照下 anim/work 不抛错且发光值有限', () => {
  const snaps = [
    ['无 SGLS.latestSnapshot', undefined],
    ['null', null],
    ['空对象', {}],
    ['充电', { soc: 0.35, bessState: 'charging' }],
    ['放电 + 外送', { soc: 0.72, bessState: 'discharging', gridExportMW: 12, gridImportMW: 0 }],
    ['满电 + 下网', { socPct: 88, bessState: 'full', gridExportMW: 0, gridImportMW: 20 }],
    ['放空', { soc: 0.1, bessState: 'empty', gridExportMW: 0, gridImportMW: 0 }],
    ['非法数值', { soc: NaN, socPct: 'x', bessState: 42, gridExportMW: NaN, gridImportMW: Infinity }],
    ['函数式快照', () => ({ soc: 0.5, bessState: 'charging', gridExportMW: 3 })],
    ['函数返回 null', () => null],
    ['getter 抛错', Object.defineProperty({}, 'latestSnapshot', { get() { throw new Error('boom') } })],
  ]

  for (const name of ['bess_container', 'grid_substation']) {
    for (const [label, snap] of snaps) {
      // 特例：getter 抛错对象本身就是快照对象，需要作为 SGLS.latestSnapshot 的容器
      if (label === 'getter 抛错') {
        const FS = world().FactorySkill
        FS.SGLS = FS.SGLS || {}
        Object.defineProperty(FS.SGLS, 'latestSnapshot', { configurable: true, get() { throw new Error('boom') } })
      } else {
        setSnapshot(snap)
      }
      const m = build(name)
      for (const state of STATES) {
        for (const t of [0, 1.25, 97.4]) {
          assert.doesNotThrow(() => {
            m.anim(frame(state, t))
            m.work(0, 0)
            m.work(0, 0.5)
            m.work(0, 1)
          }, `${name} / ${label} / ${state} / t=${t} 抛错`)
        }
      }
      m.g.traverse((o) => {
        if (!o.isMesh) return
        const mm = o.material
        if (mm && typeof mm.emissiveIntensity === 'number') {
          assert.ok(Number.isFinite(mm.emissiveIntensity), `${name} / ${label}: emissiveIntensity 非有限数`)
          assert.ok(mm.emissiveIntensity >= 0 && mm.emissiveIntensity <= 6, `${name} / ${label}: emissiveIntensity 越界 ${mm.emissiveIntensity}`)
        }
      })
    }
  }

  // 复原 getter，避免影响后续用例
  const FS = world().FactorySkill
  Object.defineProperty(FS.SGLS, 'latestSnapshot', { configurable: true, writable: true, value: undefined })
})

/* ------------------------------------------------------- 5. SOC 灯带 */

test('SOC 灯带：段数固定 12，点亮段数随 soc 变化，颜色随 bessState 变化', () => {
  const m = build('bess_container')
  const segs = collect(m, 'socBar')
  assert.equal(segs.length, 12, `SOC 灯带应为 12 段，实际 ${segs.length}`)
  for (const seg of segs) {
    assert.ok(seg.userData.live, '灯带段必须标记 live，不能被 K.freeze 合并')
  }

  // 充电 90% → 11 段点亮，青绿（g 通道最高）
  setSnapshot({ soc: 0.9, bessState: 'charging' })
  m.anim(frame('busy', 2.4))
  const litHigh = segs.filter((s) => s.material.emissiveIntensity > 0.5).length
  assert.equal(litHigh, 11, `soc=0.9 应点亮 11 段，实际 ${litHigh}`)
  const charge = segs[0].material.emissive
  assert.ok(charge.g > charge.r && charge.g > charge.b, `充电应为青绿：${charge.getHexString()}`)

  // 放电 25% → 3 段点亮，琥珀橙（r 通道最高）
  setSnapshot({ soc: 0.25, bessState: 'discharging' })
  m.anim(frame('busy', 3.1))
  const litLow = segs.filter((s) => s.material.emissiveIntensity > 0.5).length
  assert.equal(litLow, 3, `soc=0.25 应点亮 3 段，实际 ${litLow}`)
  const dis = segs[0].material.emissive
  assert.ok(dis.r > dis.g && dis.g > dis.b, `放电应为琥珀橙：${dis.getHexString()}`)

  // 待机 50% → 6 段，淡蓝（b 通道最高）
  setSnapshot({ soc: 0.5, bessState: 'idle' })
  m.anim(frame('idle', 4.2))
  const litMid = segs.filter((s) => s.material.emissiveIntensity > 0.5).length
  assert.equal(litMid, 6, `soc=0.5 应点亮 6 段，实际 ${litMid}`)
  const idle = segs[0].material.emissive
  assert.ok(idle.b > idle.g && idle.g > idle.r, `待机应为淡蓝：${idle.getHexString()}`)

  // 放空 → 警示红（r 最高，且 g 明显低于充电态）
  setSnapshot({ soc: 0.08, bessState: 'empty' })
  m.anim(frame('idle', 5.3))
  const empty = segs[0].material.emissive
  assert.ok(empty.r > empty.g && empty.r > empty.b, `放空应为警示红：${empty.getHexString()}`)
  assert.equal(segs.filter((s) => s.material.emissiveIntensity > 0.5).length, 1, 'soc=0.08 只点亮 1 段')

  // 无快照也能工作：按 DES 状态回退
  setSnapshot(undefined)
  assert.doesNotThrow(() => m.anim(frame('busy', 6)))
  assert.ok(segs[0].material.emissiveIntensity > 0.2, '无快照时 busy 也应点亮灯带')
})

/* -------------------------------------------------- 6. 双向潮流指示条 */

test('双向潮流指示条：外送翠绿脉冲，下网琥珀橙脉冲，无潮流则熄灭', () => {
  const m = build('grid_substation')
  const exp = collect(m, 'flowExport')
  const imp = collect(m, 'flowImport')
  assert.equal(exp.length, 6, `外送指示应为 6 段，实际 ${exp.length}`)
  assert.equal(imp.length, 6, `下网指示应为 6 段，实际 ${imp.length}`)

  setSnapshot({ gridExportMW: 30, gridImportMW: 0, soc: 0.5, bessState: 'idle' })
  m.anim(frame('busy', 2.2))
  assert.ok(intensitySum(exp) > intensitySum(imp) * 3, '外送时绿色行应显著亮于橙色行')
  const green = exp[0].material.emissive
  assert.ok(green.g > green.r && green.g > green.b, `外送应为翠绿：${green.getHexString()}`)
  assert.ok(intensitySum(exp) > 3, '外送时绿色行应处于脉冲点亮状态')

  setSnapshot({ gridExportMW: 0, gridImportMW: 18, soc: 0.5, bessState: 'idle' })
  m.anim(frame('busy', 2.2))
  assert.ok(intensitySum(imp) > intensitySum(exp) * 3, '下网时橙色行应显著亮于绿色行')
  const amber = imp[0].material.emissive
  assert.ok(amber.r > amber.g && amber.g > amber.b, `下网应为琥珀橙：${amber.getHexString()}`)

  setSnapshot({ gridExportMW: 0, gridImportMW: 0, soc: 0.5, bessState: 'idle' })
  m.anim(frame('idle', 2.2))
  assert.ok(intensitySum(exp) < 1.2 && intensitySum(imp) < 1.2, '双向均无潮流时指示条应熄灭')
  assert.ok(exp[0].userData.live && imp[0].userData.live, '潮流指示段必须标记 live')
})

/* --------------------------------------- 7. 合并、材质与落地（无悬空） */

test('静态件已合并、无纯白材质、无低于地面的悬空件', () => {
  for (const name of ['bess_container', 'grid_substation']) {
    const m = build(name)
    setSnapshot({ soc: 0.6, bessState: 'charging', gridExportMW: 8, gridImportMW: 0 })
    m.anim(frame('busy', 1.7))
    m.g.updateMatrixWorld(true)

    let meshes = 0
    let white = []
    let below = []
    let above = []
    m.g.traverse((o) => {
      if (!o.isMesh) return
      meshes += 1
      const mat = o.material
      if (mat && mat.color && typeof mat.color.getHex === 'function' && mat.color.getHex() === 0xffffff) white.push(mat.color.getHexString())
      if (!o.geometry) return
      o.geometry.computeBoundingBox()
      const bb = o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld)
      if (bb.min.y < -0.06) below.push([bb.min.y.toFixed(3), o.geometry.type])
      if (bb.max.y > m.h + 0.6) above.push([bb.max.y.toFixed(3), o.geometry.type])
    })

    assert.ok(meshes > 20, `${name}: 网格数异常地少（${meshes}），可能没有建出模型`)
    assert.ok(meshes < 160, `${name}: 网格数 ${meshes} 过多，静态件疑似未合并`)
    assert.deepEqual(white, [], `${name}: 存在纯白材质，ACES 下会过曝`)
    assert.deepEqual(below, [], `${name}: 存在低于地面的悬空件：${JSON.stringify(below)}`)
    assert.deepEqual(above, [], `${name}: 存在超出机台高度 ${m.h} 的部件：${JSON.stringify(above)}`)
  }
})

/* --------------------------------------------------------- 8. 确定性 */

test('确定性：同参数两次构建尺寸与网格数一致', () => {
  for (const name of ['bess_container', 'grid_substation']) {
    const a = build(name), b = build(name)
    assert.equal(a.w, b.w)
    assert.equal(a.d, b.d)
    assert.equal(a.h, b.h)
    let na = 0, nb = 0
    a.g.traverse((o) => { if (o.isMesh) na += 1 })
    b.g.traverse((o) => { if (o.isMesh) nb += 1 })
    assert.equal(na, nb, `${name}: 两次构建网格数不一致（${na} vs ${nb}）`)
    assert.equal(a.entry.z, b.entry.z)
  }
})
