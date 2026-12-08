#!/usr/bin/env node
/*
 * Issue #12 回归测试：3D 微缩场站全景增强（src/world-sgls.js）
 * Issue #21 同步：#17 露天紧凑三排布局、#18 昼夜光影联动。
 *
 * 覆盖：
 *   1. 源码静态约束：严格 IIFE、无顶层 import / export、无 script 结束标签、
 *      缺少 THREE / World / Kit / sglsFx 时安全跳过
 *   2. 按 build.mjs 的真实顺序在 Node vm 里加载：
 *      three.bundle.js → des.js → kit.js → 5 个 src/kit-*.js → world.js
 *      → src/world-sgls.js → src/sgls-energy.js → src/spec.js（补最小 canvas 桩），
 *      然后真实调用 FS.createWorld(scene, plan, sim)
 *   3. FS.World 幂等包装：__sglsWorld 标记、baseWorld 保留、重复加载不二次包裹；
 *      非源网荷储 spec 原样放行（无 sglsOverlay）
 *   4. world.sglsOverlay：露天紧凑三排（5 列 × 3 排）、无外围重复装饰机台、
 *      风 / 光 / 化工 / 110 kV 外送四条输电走廊（外送线起自升压站）、
 *      化工管廊与受端园区建筑；各分区包围盒有限、整棵子树无 NaN
 *   5. 三种 SGLS.latestSnapshot（大风外送 / 夜间无风下网 / 空快照 / 无快照）下
 *      连续调用 world.update(0.016, t) 均不抛错，overlay.last 数值有限
 *   6. 昼夜光影：太阳方位 / 强度、半球补光、天色雾色与受端窗灯跟随仿真时钟，
 *      跨日与非法时钟不抛错（Issue #18）
 *
 * 直接运行：node tests/world-sgls.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')

const SRC = read('src/world-sgls.js')
const CHAIN = [
  'vendor/three.bundle.js',
  'runtime/des.js',
  'runtime/kit.js',
  'src/kit-wind-solar.js',
  'src/kit-bess-grid.js',
  'src/kit-h2-n2.js',
  'src/kit-nh3-export.js',
  'src/kit-tokens.js',
  'runtime/world.js',
]
const SOURCES = {}
for (const rel of CHAIN.concat(['src/world-sgls.js', 'src/sgls-energy.js', 'src/spec.js'])) SOURCES[rel] = read(rel)

/* ------------------------------------------------------------ 最小浏览器环境 */
function ctx2d() {
  return {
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
    strokeText() {},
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
  }
}

function makeCanvas() {
  return {
    width: 1,
    height: 1,
    style: {},
    getContext: () => ctx2d(),
    toDataURL: () => 'data:image/png;base64,',
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect() {
      return { width: 1, height: 1, left: 0, top: 0 }
    },
  }
}

function makeEl() {
  return {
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
    getContext: () => ctx2d(),
    getBoundingClientRect() {
      return { width: 1, height: 1, left: 0, top: 0 }
    },
  }
}

function baseContext() {
  const ctx = { console }
  ctx.globalThis = ctx
  ctx.window = ctx
  ctx.self = ctx
  ctx.document = {
    createElement(tag) {
      return tag === 'canvas' ? makeCanvas() : makeEl()
    },
    createElementNS(ns, tag) {
      return tag === 'canvas' ? makeCanvas() : makeEl()
    },
    body: makeEl(),
    head: makeEl(),
    documentElement: makeEl(),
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

/** 按 scripts/build.mjs 的真实顺序加载；worldSgls=false 时不加载本例文件。 */
function loadChain(opts = {}) {
  const ctx = baseContext()
  vm.createContext(ctx)
  for (const rel of CHAIN) vm.runInContext(SOURCES[rel], ctx, { filename: rel })
  if (opts.worldSgls !== false) vm.runInContext(SOURCES['src/world-sgls.js'], ctx, { filename: 'src/world-sgls.js' })
  vm.runInContext(SOURCES['src/sgls-energy.js'], ctx, { filename: 'src/sgls-energy.js' })
  // 无头环境用最小 define 兜住 app.js（app.js 需要 DOM，不在本测试链里）
  ctx.FactorySkill.define = (spec) => {
    ctx.FactorySkill.spec = spec
  }
  vm.runInContext(SOURCES['src/spec.js'], ctx, { filename: 'src/spec.js' })
  return ctx
}

function fullSpecPlan(ctx) {
  return ctx.FactorySkill.plan(ctx.FactorySkill.spec)
}

/** 整棵子树的位置 / 缩放 / 四元数必须都是有限数（无 NaN / Infinity）。 */
function assertTreeFinite(obj, label) {
  let n = 0
  obj.traverse((o) => {
    n++
    for (const k of ['x', 'y', 'z']) {
      assert.ok(Number.isFinite(o.position[k]), `${label}: position.${k} 非有限数（${o.type}）`)
      assert.ok(Number.isFinite(o.scale[k]), `${label}: scale.${k} 非有限数（${o.type}）`)
    }
    for (const k of ['x', 'y', 'z', 'w']) {
      assert.ok(Number.isFinite(o.quaternion[k]), `${label}: quaternion.${k} 非有限数（${o.type}）`)
    }
  })
  assert.ok(n > 50, `${label}: 子树节点过少（${n}）`)
  return n
}

function assertRect(r, label) {
  assert.ok(r, `${label} 不存在`)
  for (const k of ['x0', 'x1', 'z0', 'z1']) assert.ok(Number.isFinite(r[k]), `${label}.${k} 非有限数`)
  assert.ok(r.x1 > r.x0 && r.z1 > r.z0, `${label} 尺寸非法`)
}

/* ------------------------------------------------------------------ *
 * 1. 源码静态约束
 * ------------------------------------------------------------------ */
test('源码静态检查：严格 IIFE、无顶层 import/export、无 script 结束标签、含安全跳过', () => {
  assert.ok(!/<\/script/i.test(SRC), '不得出现 script 结束标签')
  SRC.split(/\r?\n/).forEach((line, i) => {
    assert.ok(!/^\s*(?:import|export)\b/.test(line), `第 ${i + 1} 行出现顶层 import/export：${line.trim()}`)
  })
  assert.match(SRC, /'use strict'/, '缺少 use strict')
  assert.match(SRC, /^;\(function \(root\) \{/m, '必须是 IIFE 包裹')
  assert.match(SRC, /typeof globalThis !== 'undefined' \? globalThis : this\)\s*$/, 'IIFE 必须以 globalThis 兜底结尾')
  assert.match(SRC, /if \(!T \|\| typeof T\.Group !== 'function'\) return/, '缺少 THREE 安全跳过')
  assert.match(SRC, /if \(!FS\.World \|\| typeof FS\.World !== 'function'\) return/, '缺少 World 安全跳过')
  assert.match(SRC, /K\.sglsFx/, '缺少 Kit.sglsFx 守卫')
  assert.doesNotThrow(() => new vm.Script(SRC, { filename: 'world-sgls.js' }), '源码无法编译')
})

test('缺少 FactorySkill / THREE / World 时安全跳过，不抛错', () => {
  // 1) 完全没有 FactorySkill
  const bare = baseContext()
  vm.createContext(bare)
  assert.doesNotThrow(() => vm.runInContext(SRC, bare, { filename: 'world-sgls.js' }))
  assert.equal(bare.FactorySkill, undefined)

  // 2) 只有 FactorySkill 壳，没有 THREE / World / Kit
  const shell = baseContext()
  shell.FactorySkill = {}
  vm.createContext(shell)
  assert.doesNotThrow(() => vm.runInContext(SRC, shell, { filename: 'world-sgls.js' }))
  assert.equal(shell.FactorySkill.World, undefined, '不应凭空创建 World')

  // 3) 有 THREE + Kit，但没有 world.js 提供的 World
  const noWorld = loadChain({ worldSgls: false })
  const FS = noWorld.FactorySkill
  assert.equal(typeof FS.World, 'function', '先加载 world.js')
  const before = FS.World
  delete FS.World
  assert.doesNotThrow(() => vm.runInContext(SRC, noWorld, { filename: 'world-sgls.js' }))
  assert.equal(noWorld.FactorySkill.World, undefined)
  noWorld.FactorySkill.World = before
})

/* ------------------------------------------------------------------ *
 * 2. 加载与幂等包装
 * ------------------------------------------------------------------ */
test('加载完整链路：FS.World 被幂等包装，FS.createWorld 门面可用', () => {
  const ctx = loadChain()
  const FS = ctx.FactorySkill
  assert.equal(typeof FS.World, 'function')
  assert.equal(FS.World.__sglsWorld, true, 'World 应被包装')
  assert.equal(typeof FS.World.baseWorld, 'function', '应保留原 World')
  assert.equal(FS.World.baseWorld.__sglsWorld, undefined, '原 World 不应被标记')
  assert.equal(typeof FS.createWorld, 'function', '应提供 createWorld 门面')
  assert.equal(FS.createWorld.__sglsFactory, true)
  assert.equal(FS.worldSgls && FS.worldSgls.version, '1.0.0')

  // 重复加载：不二次包裹，World 引用不变
  const before = FS.World
  vm.runInContext(SRC, ctx, { filename: 'src/world-sgls.js' })
  assert.strictEqual(FS.World, before, '重复加载不应再次包裹')
  assert.equal(FS.World.baseWorld.__sglsWorld, undefined)

  // 非法 scene 参数安全返回 null
  const plan = fullSpecPlan(ctx)
  const sim = new FS.Sim(plan)
  assert.equal(FS.createWorld(null, plan, sim), null)
  assert.equal(FS.createWorld({}, plan, sim), null)
})

test('非源网荷储 spec 原样放行：能正常建世界，但不挂 sglsOverlay', () => {
  const ctx = loadChain()
  const FS = ctx.FactorySkill
  const plan = FS.plan({
    id: 'plain-line',
    product: { name: 'part', unit: 'pc', perToken: 1 },
    demand: { perDay: 240 },
    stations: [
      { id: 'a', name: 'Cutting', machine: 'cnc', ct: 60, servers: 1, buffer: 4, input: 'crate' },
      { id: 'b', name: 'Finishing', machine: 'cnc', ct: 60, servers: 1, buffer: 4, after: ['a'] },
    ],
  })
  const sim = new FS.Sim(plan)
  const world = FS.createWorld(new ctx.THREE.Scene(), plan, sim)
  assert.ok(world, '应构建出世界')
  assert.equal(world.sglsOverlay, undefined, '非 SGLS 规格不应增强')
  assert.doesNotThrow(() => world.update(0.016, 60))
  assert.equal(plan.spec.look, undefined, '非 SGLS 规格不应改写相机配置')
})

/* ------------------------------------------------------------------ *
 * 3. 真实构建源网荷储世界
 * ------------------------------------------------------------------ */
test('真实构建：露天紧凑三排布局、overlay 分区、输电走廊、化工管廊与受端园区齐全', () => {
  const ctx = loadChain()
  const FS = ctx.FactorySkill
  const T = ctx.THREE
  const plan = fullSpecPlan(ctx)
  const sim = new FS.Sim(plan)
  const scene = new T.Scene()
  const world = FS.createWorld(scene, plan, sim)

  assert.ok(world instanceof FS.World)
  const ov = world.sglsOverlay
  assert.ok(ov, 'world.sglsOverlay 未挂载')
  assert.equal(ov.version, '1.0.0')
  assert.ok(ov.group && ov.group.isGroup, 'overlay.group 应为 THREE.Group')

  // Issue #17：露天紧凑三排 —— spec 显式 openAir，9 个工位按 at:[col,row] 落在 3 排 × 5 列
  assert.equal(plan.spec.openAir, true, 'spec 应声明 openAir: true')
  assert.equal(world.openAir, true, 'World 应识别露天布局')
  assert.equal(plan.stations.length, 9, '仍应是 9 大工位')
  for (const s of plan.stations) assert.ok(Array.isArray(s.at), `${s.id} 缺少 at:[col,row] 布局坐标`)
  assert.deepEqual([...new Set(plan.stations.map((s) => s.at[1]))].sort(), [0, 1, 2], '应正好铺成 3 排')
  assert.deepEqual([...new Set(plan.stations.map((s) => s.at[0]))].sort(), [0, 1, 2, 3, 4], '应正好铺成 5 列')
  // 实际建场时每个工位都按列排布，且 9 个工位都建出来了
  assert.equal(Object.keys(world.st).length, 9)
  for (const s of plan.stations) {
    const S = world.st[s.id]
    assert.ok(S, `${s.id} 未建场`)
    assert.equal(S.I.col, s.at[0], `${s.id} 列号与 spec 不一致`)
    assert.equal(S.I.row, s.at[1], `${s.id} 排号与 spec 不一致`)
  }

  // 分区包围盒
  assertRect(ov.zones.wind, 'zones.wind')
  assertRect(ov.zones.solar, 'zones.solar')
  assertRect(ov.zones.bess, 'zones.bess')
  assertRect(ov.zones.external, 'zones.external')
  assertRect(ov.zones.hall, 'zones.hall')
  assertRect(ov.zones.base, 'zones.base')
  assert.ok(Array.isArray(ov.zones.bands) && ov.zones.bands.length >= 3, '室内功能色带不足')
  for (const b of ov.zones.bands) assertRect(b, 'zones.bands[]')

  // Issue #17：外围重复装饰风机 / 光伏 / 储能已移除，只保留 9 个真实工位
  assert.equal(ov.decor, undefined, '不应再有外围重复装饰机台 decor')
  assert.deepEqual(Object.keys(ov.counts).sort(), ['externalBuildings', 'pipeRacks', 'powerLines'], 'counts 只统计 overlay 自身构件')

  // 输电走廊：风 / 光 / 化工 / 110 kV 外送四条，化工管廊与外部受端建筑
  const kinds = Array.from(ov.powerLines, (r) => r.kind).sort()
  assert.deepEqual(kinds, ['chem', 'export', 'solar', 'wind'], `输电走廊种类不符：${kinds}`)
  assert.ok(ov.pipeRacks.length >= 2, `pipeRacks=${ov.pipeRacks.length}，应 ≥ 2`)
  assert.ok(ov.externalBuildings.length >= 1, '缺少外部受端园区建筑')
  for (const rec of ov.powerLines) assert.equal(typeof rec.fx.update, 'function')
  for (const rec of ov.pipeRacks) assert.equal(typeof rec.fx.update, 'function')
  for (const bld of ov.externalBuildings) assert.ok(bld.winMat && bld.winMat.emissive, '建筑缺少发光窗户材质')

  // Issue #17：110 kV 外送线起点改为升压站（不再从物料外送枢纽拉一路长线）
  const exportLine = ov.powerLines.find((r) => r.kind === 'export')
  const bess = ov.zones.bess
  const exp = ov.zones.hall
  const expBox = new T.Box3().setFromObject(exportLine.fx.group)
  assert.ok(Math.abs(expBox.min.x - bess.cx) < 1.0,
    `外送线应起自升压站中心 ${bess.cx.toFixed(1)}，实际 x0=${expBox.min.x.toFixed(1)}`)
  assert.ok(expBox.min.x < exp.x0 + (exp.x1 - exp.x0) * 0.5, '外送线不应从厂房最右侧的物料枢纽起拉')

  // 统计一致 & 相机 framing 有限
  assert.equal(ov.counts.powerLines, ov.powerLines.length)
  assert.equal(ov.counts.pipeRacks, ov.pipeRacks.length)
  assert.equal(ov.counts.externalBuildings, ov.externalBuildings.length)
  assert.ok(ov.framing && Number.isFinite(ov.framing.dist) && ov.framing.dist > 0, '相机 framing 非法')
  assert.ok(plan.spec.look && plan.spec.look.camera, '应写入默认全景相机')

  // 无 NaN：整棵增强子树 + 场景中新建的每个 mesh
  const nodes = assertTreeFinite(ov.group, 'sglsOverlay.group')
  assert.ok(nodes > 100, `增强子树节点偏少（${nodes}）`)
})

/* ------------------------------------------------------------------ *
 * 4. 快照驱动的实时动画
 * ------------------------------------------------------------------ */
test('不同 SGLS.latestSnapshot 下连续 update 不抛错，动画数值有限', () => {
  const ctx = loadChain()
  const FS = ctx.FactorySkill
  const T = ctx.THREE
  const SG = FS.SGLS
  assert.ok(SG, 'FactorySkill.SGLS 未加载')

  const plan = fullSpecPlan(ctx)
  const sim = new FS.Sim(plan)
  const world = FS.createWorld(new T.Scene(), plan, sim)
  const ov = world.sglsOverlay
  assert.ok(ov)

  const scenarios = [
    {
      name: '大风外送',
      snap: {
        windMW: 108, solarMW: 42, gridExportMW: 48, gridImportMW: 0,
        externalLoadMW: 30, externalServedMW: 28,
        chemicalLoadMW: 57.99, chemicalLoadServedMW: 57.99,
        electrolyzerUtilization: 0.96, soc: 0.72, socPct: 72, bessState: 'discharging',
        bessChargeMW: 0, bessDischargeMW: 6,
        windCapacityFactor: 0.9, solarCapacityFactor: 0.63,
      },
    },
    {
      name: '夜间无风下网',
      snap: {
        windMW: 2.4, solarMW: 0, gridExportMW: 0, gridImportMW: 18,
        externalLoadMW: 18, externalServedMW: 12,
        chemicalLoadMW: 57.99, chemicalLoadServedMW: 44,
        electrolyzerUtilization: 0.62, soc: 0.31, socPct: 31, bessState: 'charging',
        bessChargeMW: 4, bessDischargeMW: 0,
        windCapacityFactor: 0.02, solarCapacityFactor: 0,
      },
    },
    { name: '空快照', snap: {} },
    { name: '无快照', snap: null },
  ]

  for (const sc of scenarios) {
    if (sc.snap == null) delete SG.latestSnapshot
    else SG.latestSnapshot = sc.snap
    for (let i = 0; i < 24; i++) {
      assert.doesNotThrow(() => world.update(0.016, 60), `${sc.name}: 第 ${i} 帧抛错`)
    }
    assert.doesNotThrow(() => world.update(0.016, 0), `${sc.name}: 暂停帧抛错`)
    const last = ov.last
    assert.ok(last, `${sc.name}: overlay.last 未生成`)
    for (const k of ['windMW', 'solarMW', 'gridExportMW', 'gridImportMW', 'externalServedMW', 'externalLoadMW', 'chemRatio', 'busy', 'windowLevel', 'flow']) {
      assert.ok(Number.isFinite(last[k]), `${sc.name}: last.${k} 非有限数`)
    }
    assert.ok(last.windowLevel >= 0 && last.windowLevel <= 1, `${sc.name}: windowLevel 越界`)
    assert.ok(last.flow >= 0 && last.flow <= 1, `${sc.name}: flow 越界`)
  }

  // 大风场景：风电线功率比与窗户亮度应上升（亮度做过平滑，至少比空快照更亮）
  SG.latestSnapshot = scenarios[0].snap
  for (let i = 0; i < 60; i++) world.update(0.016, 60)
  const windyLevel = ov.last.windowLevel
  assert.ok(windyLevel > 0.5, `大风外送时受端窗户应点亮（${windyLevel}）`)
  const windLine = ov.powerLines.find((r) => r.kind === 'wind')
  assert.ok(windLine && windLine.ratio > 0.5, `风电线功率比应 > 0.5（${windLine && windLine.ratio}）`)

  // 夜间下网：外送走廊改为琥珀橙低流量，窗灯转暗
  SG.latestSnapshot = scenarios[1].snap
  for (let i = 0; i < 120; i++) world.update(0.016, 60)
  assert.ok(ov.last.windowLevel < windyLevel, '夜间下网时受端窗户应比大风时暗')
  const exportLine = ov.powerLines.find((r) => r.kind === 'export')
  assert.ok(exportLine && exportLine.ratio > 0 && exportLine.ratio < 0.5, '下网时外送走廊应为低流量')

  delete SG.latestSnapshot
})

/* ------------------------------------------------------------------ *
 * 5. Issue #18：昼夜光影联动
 * ------------------------------------------------------------------ */
test('昼夜光影：太阳/半球光、天色雾色与受端窗灯跟随仿真时钟', () => {
  const ctx = loadChain()
  const FS = ctx.FactorySkill
  const T = ctx.THREE
  const SG = FS.SGLS
  const plan = fullSpecPlan(ctx)
  const sim = new FS.Sim(plan)
  const scene = new T.Scene()
  scene.background = new T.Color('#000000')
  scene.fog = new T.Fog('#000000', 120, 420)
  const sun = new T.DirectionalLight(0xffffff, 1)
  const hemi = new T.HemisphereLight(0xffffff, 0x111111, 1)
  const look = { scene, sun, hemi, fitSun() {}, tableColor: '#d9d1c2' }
  const world = FS.createWorld(look, plan, sim)
  const ov = world.sglsOverlay
  assert.ok(ov, 'world.sglsOverlay 未挂载')
  assert.ok(ov.externalBuildings.length >= 1, '缺少受端建筑，无法核验窗灯')

  const snapAt = (hourOfDay, extra) => Object.assign({
    hourOfDay, windMW: 60, solarMW: 40,
    chemicalLoadMW: 57.99, chemicalLoadServedMW: 57.99,
    externalLoadMW: 30, externalServedMW: 30,
  }, extra || {})
  const settle = (hourOfDay, extra) => {
    SG.latestSnapshot = snapAt(hourOfDay, extra)
    for (let i = 0; i < 10; i++) world.update(0.016, 60)
    const dir = sun.position.clone().sub(sun.target.position).normalize()
    return {
      sun: sun.intensity,
      hemi: hemi.intensity,
      bld: ov.externalBuildings[0].winMat.emissiveIntensity,
      dirX: dir.x,
      dirY: dir.y,
      bg: scene.background.getHex(),
      fog: scene.fog.color.getHex(),
    }
  }

  const noon = settle(12)
  const midnight = settle(0, { windMW: 2, solarMW: 0 })
  const dawn = settle(6.5)

  for (const [name, v] of Object.entries({ noon, midnight, dawn })) {
    for (const k of ['sun', 'hemi', 'bld', 'dirX', 'dirY']) assert.ok(Number.isFinite(v[k]), `${name}.${k} 非有限数`)
  }
  // 正午太阳最亮、夜间最暗；半球补光相反，夜里更高一些
  assert.ok(noon.sun > midnight.sun * 3, `正午太阳 ${noon.sun} 应显著亮于午夜 ${midnight.sun}`)
  assert.ok(dawn.sun > midnight.sun, `黎明（${dawn.sun}）应比午夜（${midnight.sun}）亮`)
  assert.ok(midnight.hemi > noon.hemi, '夜间半球补光应高于正午')
  // 受端窗灯：夜里更亮
  assert.ok(midnight.bld > noon.bld, `夜间窗灯 ${midnight.bld} 应亮于正午 ${noon.bld}`)
  // 太阳方向随时钟大幅变化（正午接近头顶，午夜换成月光方向）
  assert.ok(Math.hypot(noon.dirX - midnight.dirX, noon.dirY - midnight.dirY) > 0.2, '太阳方向没有随时钟变化')
  // 天色与雾色：正午与午夜必须不同，且都随光照过渡（没有 NaN 色值）
  assert.notEqual(noon.bg, midnight.bg, '正午与午夜天色应不同')
  assert.notEqual(noon.fog, midnight.fog, '正午与午夜雾色应不同')

  // 跨日边界（23:59 → 00:00）与非法时钟都不得抛错或产生 NaN
  SG.latestSnapshot = snapAt(23.99)
  assert.doesNotThrow(() => world.update(0.016, 61))
  SG.latestSnapshot = { hourOfDay: NaN, windMW: 10, solarMW: 0 }
  assert.doesNotThrow(() => world.update(0.016, 62))
  assert.ok(Number.isFinite(sun.intensity) && Number.isFinite(hemi.intensity), '非法时钟后光照仍应是有限数')
  delete SG.latestSnapshot
})
