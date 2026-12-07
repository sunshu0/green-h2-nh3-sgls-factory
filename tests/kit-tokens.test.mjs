#!/usr/bin/env node
/*
 * Issue #11 回归测试：自定义物料 / 能量 Token 造型与输电·管廊流动特效（src/kit-tokens.js）
 *
 * 覆盖：
 *   1. 源码静态约束：无顶层 import / export、无 </script>、严格 IIFE、Kit 缺失时安全跳过
 *   2. 在 Node vm 里加载 vendor/three.bundle.js → runtime/kit.js → src/kit-tokens.js
 *   3. Kit.product 幂等包装：5 个自定义 shape 返回合并的顶点色几何体，
 *      内置 shape（crate / puck）原样委托原实现；重复加载不二次包裹、缓存复用
 *   4. 每个 Token 几何体：position / normal / color 齐全、无 NaN、包围盒有限、
 *      底面 min.y ≥ -0.02、尺寸能落在 0.7 m 输送带上，且可直接用于 InstancedMesh
 *   5. Kit.sglsFx.powerLine / pipeRack：构造、update(t, ratio[, colorHex])、
 *      光珠 / 指示环沿路径移动、退化输入（空点 / 单点）不抛错
 *
 * 直接运行：node tests/kit-tokens.test.mjs
 * 也会被 tests/verify-all.mjs（npm test）调用。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const threePath = path.join(root, 'vendor', 'three.bundle.js')
const kitPath = path.join(root, 'runtime', 'kit.js')
const tokenPath = path.join(root, 'src', 'kit-tokens.js')

const threeSrc = fs.readFileSync(threePath, 'utf8')
const kitSrc = fs.readFileSync(kitPath, 'utf8')
const tokenSrc = fs.readFileSync(tokenPath, 'utf8')

const CUSTOM_SHAPES = ['energy_pulse', 'h2_bundle', 'n2_cylinder', 'nh3_drum', 'nh3_out']
// 与 src/spec.js 的 stages 对齐（shape / color / scale）
const TOKENS = [
  { shape: 'energy_pulse', color: '#e8b64c', scale: 0.9 },
  { shape: 'h2_bundle', color: '#7fb2e5', scale: 1.0 },
  { shape: 'n2_cylinder', color: '#9fb3c8', scale: 1.0 },
  { shape: 'nh3_drum', color: '#a9d6e8', scale: 1.15 },
  { shape: 'nh3_out', color: '#c49a63', scale: 1.0 },
]

/** 最小浏览器环境：three.bundle.js 与 runtime/kit.js 的加载期只用到 canvas / document 的壳 */
function baseContext() {
  const ctx = { console }
  ctx.globalThis = ctx
  ctx.window = ctx
  ctx.self = ctx

  const ctx2d = () => ({
    fillRect() {},
    clearRect() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    fill() {},
    stroke() {},
    createLinearGradient() {
      return { addColorStop() {} }
    },
    createRadialGradient() {
      return { addColorStop() {} }
    },
    fillText() {},
    save() {},
    restore() {},
    translate() {},
    rotate() {},
    scale() {},
    setTransform() {},
    getImageData() {
      return { data: new Uint8ClampedArray(4) }
    },
    putImageData() {},
    drawImage() {},
    measureText() {
      return { width: 10 }
    },
  })
  const makeCanvas = () => ({
    width: 1,
    height: 1,
    style: {},
    getContext: ctx2d,
    toDataURL() {
      return 'data:image/png;base64,'
    },
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect() {
      return { width: 1, height: 1, left: 0, top: 0 }
    },
  })
  const el = () => ({
    style: {},
    dataset: {},
    children: [],
    appendChild(c) {
      this.children.push(c)
      return c
    },
    removeChild() {},
    remove() {},
    addEventListener() {},
    removeEventListener() {},
    setAttribute() {},
    getAttribute() {
      return null
    },
    querySelector() {
      return null
    },
    querySelectorAll() {
      return []
    },
    getContext: ctx2d,
    getBoundingClientRect() {
      return { width: 1, height: 1, left: 0, top: 0 }
    },
  })

  ctx.document = {
    createElement(tag) {
      return tag === 'canvas' ? makeCanvas() : el()
    },
    createElementNS(ns, tag) {
      return tag === 'canvas' ? makeCanvas() : el()
    },
    body: el(),
    head: el(),
    documentElement: el(),
    getElementById() {
      return null
    },
    querySelector() {
      return null
    },
    querySelectorAll() {
      return []
    },
    addEventListener() {},
    removeEventListener() {},
  }
  ctx.devicePixelRatio = 1
  ctx.performance = { now: () => 0 }
  ctx.requestAnimationFrame = () => 0
  ctx.cancelAnimationFrame = () => {}
  ctx.matchMedia = () => ({ matches: false, addEventListener() {} })
  ctx.navigator = { userAgent: 'node' }
  ctx.Image = class Image {}
  ctx.OffscreenCanvas = class OffscreenCanvas {
    constructor(w, h) {
      this.width = w
      this.height = h
    }
    getContext() {
      return ctx2d()
    }
  }
  return ctx
}

/** 建沙箱：three → kit →（可选）kit-tokens */
function makeSandbox(opts = {}) {
  const ctx = baseContext()
  vm.createContext(ctx)
  vm.runInContext(threeSrc, ctx, { filename: 'three.bundle.js' })
  vm.runInContext(kitSrc, ctx, { filename: 'kit.js' })
  if (opts.tokens !== false) vm.runInContext(tokenSrc, ctx, { filename: 'kit-tokens.js' })
  return ctx
}

function attrArray(geo, name) {
  const a = geo.attributes[name]
  assert.ok(a, `几何体缺少 ${name} 属性`)
  return a.array
}

/** 属性数组必须全部有限 */
function assertFiniteArray(arr, label) {
  for (let i = 0; i < arr.length; i++) {
    assert.ok(Number.isFinite(arr[i]), `${label}[${i}] 不是有限数：${arr[i]}`)
  }
}

function bboxOf(geo) {
  geo.computeBoundingBox()
  assert.ok(geo.boundingBox, 'computeBoundingBox 失败')
  const { min, max } = geo.boundingBox
  for (const v of [min.x, min.y, min.z, max.x, max.y, max.z]) assert.ok(Number.isFinite(v), `包围盒含非有限值：${v}`)
  return { min, max, w: max.x - min.x, h: max.y - min.y, d: max.z - min.z }
}

/* ------------------------------------------------------------------ *
 * 1. 源码静态约束
 * ------------------------------------------------------------------ */
test('源码静态检查：严格 IIFE、无顶层 import/export、无 </script>、含 Kit 守护', () => {
  assert.ok(!/<\/script/i.test(tokenSrc), '不得出现 </script>')
  const lines = tokenSrc.split(/\r?\n/)
  lines.forEach((line, i) => {
    assert.ok(!/^\s*(?:import|export)\b/.test(line), `第 ${i + 1} 行出现顶层 import/export：${line.trim()}`)
  })
  assert.match(tokenSrc, /if \(!root\.FactorySkill \|\| !root\.FactorySkill\.Kit\) return/, '缺少 Kit 安全跳过')
  assert.match(tokenSrc, /'use strict'/, '缺少 use strict')
  assert.match(tokenSrc, /^\s*;?\(function \(root\) \{/m, '必须是 IIFE 包裹')
  assert.match(tokenSrc, /\}\)\(typeof globalThis[^)]*\)\s*$/, 'IIFE 必须以 globalThis 兜底结尾')
  // 语法本身必须能编译
  assert.doesNotThrow(() => new vm.Script(tokenSrc, { filename: 'kit-tokens.js' }))
})

test('缺少 FactorySkill.Kit 时安全跳过，不创建任何全局', () => {
  const ctx = baseContext()
  vm.createContext(ctx)
  assert.doesNotThrow(() => vm.runInContext(tokenSrc, ctx, { filename: 'kit-tokens.js' }))
  assert.equal(ctx.FactorySkill, undefined, '缺少 Kit 时不应初始化 FactorySkill')
})

/* ------------------------------------------------------------------ *
 * 2. 加载与幂等包装
 * ------------------------------------------------------------------ */
test('加载 three + kit + kit-tokens：暴露 Kit.customShapes 与 Kit.sglsFx', () => {
  const ctx = makeSandbox()
  const K = ctx.FactorySkill.Kit
  assert.ok(K, 'FactorySkill.Kit 未挂载')
  assert.deepEqual(Array.from(K.customShapes), CUSTOM_SHAPES)
  assert.equal(typeof K.product, 'function')
  assert.equal(K.product.__sglsTokens, true, 'Kit.product 应被包装')
  assert.equal(typeof K.product.baseProduct, 'function', '应保留原 Kit.product 引用')
  assert.equal(K.sglsFx && typeof K.sglsFx.powerLine, 'function')
  assert.equal(K.sglsFx && typeof K.sglsFx.pipeRack, 'function')
  assert.equal(K.isCustomShape('nh3_out'), true)
  assert.equal(K.isCustomShape('crate'), false)
})

test('重复加载幂等：不再二次包裹，几何体缓存复用', () => {
  const ctx = makeSandbox()
  const K = ctx.FactorySkill.Kit
  const def = { shape: 'energy_pulse', color: '#e8b64c', scale: 0.9 }
  const g1 = K.product(def)
  vm.runInContext(tokenSrc, ctx, { filename: 'kit-tokens.js' })
  const g2 = K.product(def)
  assert.equal(K.product.__sglsTokens, true)
  assert.equal(K.product.baseProduct.__sglsTokens, undefined, '原 product 不应被再次包裹')
  assert.equal(K.customShapes.length, 5)
  assert.strictEqual(g1, g2, '同一 def 应命中缓存，返回同一几何体')
})

/* ------------------------------------------------------------------ *
 * 3. 五个自定义 Token 几何体
 * ------------------------------------------------------------------ */
test('5 个自定义 Token：顶点色几何体、无 NaN、底面贴合、尺寸可上 0.7 m 输送带', () => {
  const ctx = makeSandbox()
  const K = ctx.FactorySkill.Kit
  const T = ctx.THREE
  const summary = []
  for (const tok of TOKENS) {
    const geo = K.product(tok)
    assert.equal(geo.index, null, `${tok.shape} 应是合并后的非索引几何体`)
    const count = geo.attributes.position.count
    assert.ok(count > 0, `${tok.shape} 顶点数为 0`)

    const pos = attrArray(geo, 'position')
    const nor = attrArray(geo, 'normal')
    const col = attrArray(geo, 'color')
    assert.equal(pos.length, count * 3)
    assert.equal(nor.length, count * 3)
    assert.equal(col.length, count * 3, `${tok.shape} 顶点色数量应与顶点数一致`)
    assertFiniteArray(pos, `${tok.shape}.position`)
    assertFiniteArray(nor, `${tok.shape}.normal`)
    assertFiniteArray(col, `${tok.shape}.color`)
    for (let i = 0; i < col.length; i++) {
      assert.ok(col[i] >= 0 && col[i] <= 1, `${tok.shape}.color[${i}] 越界：${col[i]}`)
    }

    // 顶点色至少有两种，说明不是整块单色（底座 / 框架 / 标识环有区分）
    const seen = new Set()
    for (let i = 0; i < col.length; i += 3) seen.add(`${col[i].toFixed(3)},${col[i + 1].toFixed(3)},${col[i + 2].toFixed(3)}`)
    assert.ok(seen.size >= 2, `${tok.shape} 顶点色只有一种，未区分构件`)

    const bb = bboxOf(geo)
    assert.ok(bb.min.y >= -0.02, `${tok.shape} 底部低于传送带：min.y=${bb.min.y}`)
    assert.ok(bb.min.y <= 0.02, `${tok.shape} 没有贴着 y=0：min.y=${bb.min.y}`)
    assert.ok(bb.h > 0.15 && bb.h < 1.2, `${tok.shape} 高度异常：${bb.h}`)
    assert.ok(bb.w <= 0.72, `${tok.shape} 太宽（>0.72 m，超出输送带）：${bb.w}`)
    assert.ok(bb.d <= 0.72, `${tok.shape} 太深（>0.72 m）：${bb.d}`)

    // 可直接用于 InstancedMesh
    const mat = new T.MeshStandardMaterial({ vertexColors: true })
    assert.doesNotThrow(() => new T.InstancedMesh(geo, mat, 128), `${tok.shape} 不能用于 InstancedMesh`)

    summary.push(`${tok.shape}: ${count} 顶点, ${bb.w.toFixed(2)}×${bb.h.toFixed(2)}×${bb.d.toFixed(2)} m`)
  }
  console.log('     Token 几何体摘要：\n       ' + summary.join('\n       '))
})

test('scale 生效：几何体尺寸与 spec.scale 成正比', () => {
  const ctx = makeSandbox()
  const K = ctx.FactorySkill.Kit
  const base = bboxOf(K.product({ shape: 'nh3_drum', color: '#a9d6e8', scale: 1 }))
  const big = bboxOf(K.product({ shape: 'nh3_drum', color: '#a9d6e8', scale: 1.15 }))
  const ratio = big.w / base.w
  assert.ok(Math.abs(ratio - 1.15) < 1e-3, `缩放比应为 1.15，实际 ${ratio}`)
})

test('color 生效：不同阶段色得到不同顶点色', () => {
  const ctx = makeSandbox()
  const K = ctx.FactorySkill.Kit
  const wind = attrArray(K.product({ shape: 'energy_pulse', color: '#3ea6c8', scale: 1 }), 'color')
  const solar = attrArray(K.product({ shape: 'energy_pulse', color: '#e8b64c', scale: 1 }), 'color')
  let diff = 0
  for (let i = 0; i < Math.min(wind.length, solar.length); i++) if (Math.abs(wind[i] - solar[i]) > 1e-6) diff++
  assert.ok(diff > 0, '两种颜色的能量包顶点色相同，color 未生效')
})

test('内置 shape 原样委托：crate / puck 与未加载 kit-tokens 时完全一致', () => {
  const withTokens = makeSandbox()
  const plain = makeSandbox({ tokens: false })
  const K1 = withTokens.FactorySkill.Kit
  const K0 = plain.FactorySkill.Kit

  for (const def of [{ shape: 'crate', color: '#c49a63' }, { shape: 'puck', color: '#e8b64c' }, { shape: 'bottle', color: '#9fb3c8' }]) {
    const a = K1.product(def)
    const b = K0.product(def)
    assert.equal(a.attributes.position.count, b.attributes.position.count, `${def.shape} 顶点数与内置实现不一致`)
    const ba = bboxOf(a)
    const bb = bboxOf(b)
    assert.ok(Math.abs(ba.min.y - bb.min.y) < 1e-6, `${def.shape} 包围盒被改写`)
    assert.ok(Math.abs(ba.w - bb.w) < 1e-6, `${def.shape} 宽度被改写`)
    assert.ok(ba.min.y >= -0.02, `${def.shape} 内置几何体底部异常`)
  }
})

/* ------------------------------------------------------------------ *
 * 4. 输电线 / 管廊特效
 * ------------------------------------------------------------------ */
test('powerLine：架空电缆构造 + update(t, powerRatio, colorHex) 光珠流动', () => {
  const ctx = makeSandbox()
  const K = ctx.FactorySkill.Kit
  const T = ctx.THREE

  const parent = new T.Group()
  const line = K.sglsFx.powerLine(parent, [[0, 4, 0], [10, 4, 0], [10, 4, 8]], { color: '#51d0e8' })
  assert.equal(line.group.isGroup, true, '应返回 THREE.Group')
  assert.equal(line.group.parent, parent, 'group 应挂在传入的 parent 上')
  assert.equal(typeof line.update, 'function')
  assert.ok(line.group.children.length > 0, '输电塔 / 电缆未生成')
  assert.ok(line.length > 0, '路径长度应为正')

  const bead0 = line.beads[0]
  line.update(0, 0.7, '#51d0e8')
  const p0 = bead0.position.clone()
  assert.doesNotThrow(() => line.update(2, 0.7, '#51d0e8'))
  const p1 = bead0.position.clone()
  assert.doesNotThrow(() => line.update(6, 1.0))
  const p2 = bead0.position.clone()
  assert.ok(p0.distanceTo(p1) > 1e-4, 'update 后光珠没有移动')
  assert.ok(p1.distanceTo(p2) > 1e-4, '继续推进时间后光珠没有移动')
  for (const p of [p1, p2]) {
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z), '光珠坐标出现 NaN')
  }

  // 亮度 / 显隐随 powerRatio 变化
  line.update(0, 0)
  assert.equal(bead0.visible, false, 'powerRatio=0 时光珠应隐藏')
  line.update(0, 1)
  assert.equal(bead0.visible, true, 'powerRatio=1 时光珠应可见')
  assert.ok(bead0.scale.x > 1, '满功率时光珠应放大')

  // 所有子节点的几何体不产生 NaN
  for (const child of line.group.children) {
    if (!child.isMesh) continue
    const a = child.geometry.attributes.position
    assertFiniteArray(a.array, 'powerLine.position')
    for (const v of child.position.toArray()) assert.ok(Number.isFinite(v), 'powerLine 子节点坐标 NaN')
  }

  // 地面走向（y=0，不立塔）与 Vector3 / {x,y,z} 两种写法
  const ground = K.sglsFx.powerLine(parent, [new T.Vector3(0, 0, 0), { x: 5, y: 0, z: 0 }], {})
  assert.ok(ground.group.children.length > 0, '地面母线未生成电缆')
  assert.doesNotThrow(() => ground.update(3, 0.4))

  // height：地面点整体抬升，建塔并把光珠抬到高空
  const lifted = K.sglsFx.powerLine(parent, [[0, 0, 0], [6, 0, 0]], { height: 4 })
  assert.ok(lifted.group.children.length > ground.group.children.length, '抬升后应生成杆塔')
  assert.doesNotThrow(() => lifted.update(0, 1))
  assert.ok(lifted.beads[0].position.y > 3., `height 抬升后光珠应在高空，实际 y=${lifted.beads[0].position.y}`)

  // 退化输入：空数组 / 单点不抛错
  for (const pts of [[], [[1, 1, 1]], null, [{ x: NaN, y: 0, z: 0 }, [1, 1, 1]]]) {
    const d = K.sglsFx.powerLine(parent, pts, {})
    assert.equal(typeof d.update, 'function')
    assert.doesNotThrow(() => d.update(1, 0.5))
  }
})

test('pipeRack：双管管廊构造 + update(t, flowRatio) 指示环流动', () => {
  const ctx = makeSandbox()
  const K = ctx.FactorySkill.Kit
  const T = ctx.THREE

  const parent = new T.Group()
  const rack = K.sglsFx.pipeRack(parent, [[0, 0, 0], [8, 0, 0], [8, 0, 6]], { height: 1.3 })
  assert.equal(rack.group.isGroup, true)
  assert.equal(rack.group.parent, parent)
  assert.equal(typeof rack.update, 'function')
  assert.ok(rack.group.children.length > 0, '管廊支架 / 管道未生成')
  assert.ok(rack.rings.length > 0, '流动指示环未生成')
  assert.ok(rack.length > 0)

  const ring0 = rack.rings[0]
  rack.update(0, 0.6)
  const q0 = ring0.position.clone()
  assert.doesNotThrow(() => rack.update(2, 0.6))
  const q1 = ring0.position.clone()
  assert.doesNotThrow(() => rack.update(5, 1))
  const q2 = ring0.position.clone()
  assert.ok(q0.distanceTo(q1) > 1e-4, 'update 后指示环没有移动')
  assert.ok(q1.distanceTo(q2) > 1e-4, '继续推进时间后指示环没有移动')
  for (const p of [q1, q2]) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z), '指示环坐标出现 NaN')
  // 环的朝向是四元数，必须有限
  for (const v of ring0.quaternion.toArray()) assert.ok(Number.isFinite(v), '指示环四元数出现 NaN')

  rack.update(0, 0)
  assert.equal(ring0.visible, false, 'flowRatio=0 时指示环应隐藏')
  rack.update(0, 1)
  assert.equal(ring0.visible, true)

  for (const child of rack.group.children) {
    if (!child.isMesh) continue
    assertFiniteArray(child.geometry.attributes.position.array, 'pipeRack.position')
  }

  // 已给三维走向的点（不再抬升）
  const elevated = K.sglsFx.pipeRack(parent, [[0, 1.2, 0], [4, 1.2, 0]], {})
  assert.ok(elevated.group.children.length > 0)
  assert.doesNotThrow(() => elevated.update(2, 0.3))

  // 退化输入
  for (const pts of [[], [[0, 0, 0]], undefined]) {
    const d = K.sglsFx.pipeRack(parent, pts, {})
    assert.equal(typeof d.update, 'function')
    assert.doesNotThrow(() => d.update(1, 0.5))
  }
})

test('两个特效互不干扰：可同时挂到同一父节点并连续 update', () => {
  const ctx = makeSandbox()
  const K = ctx.FactorySkill.Kit
  const T = ctx.THREE
  const parent = new T.Group()
  const line = K.sglsFx.powerLine(parent, [[0, 3, 0], [12, 3, 0]], {})
  const rack = K.sglsFx.pipeRack(parent, [[0, 0, 2], [12, 0, 2]], { height: 1.1 })
  assert.equal(parent.children.length, 2)
  for (let i = 0; i < 30; i++) {
    const t = i * 0.5
    assert.doesNotThrow(() => {
      line.update(t, i / 29, '#7fe3c4')
      rack.update(t, 1 - i / 29)
    })
  }
})
