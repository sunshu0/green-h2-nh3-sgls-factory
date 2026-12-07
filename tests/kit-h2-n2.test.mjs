#!/usr/bin/env node
/*
 * Issue #09 定制设备回归测试：电解水制氢槽 / 高压储氢球罐 / 深空分制氮塔（src/kit-h2-n2.js）
 *
 * 覆盖：
 *   1. 脚本语义：可被 vm.Script 解析；无顶层 import / export；无 "</script>" 断行字符
 *   2. Kit 安全跳过：FactorySkill.Kit 不存在时静默返回，不抛错、不创建全局
 *   3. 注册：electrolyzer_unit / h2_sphere_tank / asu_tower 三台机台都注册为 builder
 *   4. 结构契约（references/kit.md）：{ g, kind, w, d, h, entry, work, anim }
 *   5. 尺寸契约（docs/architecture.md §8.5）：5.0×2.6×3.0 / 5.5×5.5×4.2 / 4.0×4.0×12.0
 *   6. 包围盒：整机不超出声明占地，没有低于地面的悬空件，网格位置无 NaN
 *   7. 材质：不使用纯白（ACES 下会过曝）
 *   8. anim 在全状态、连续 240 帧下都不抛错，且不把位置写成 NaN
 *   9. work(i, p) 返回有限坐标；重复构建结果稳定（无 Math.random）
 *
 * 直接运行：node tests/kit-h2-n2.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const kitFile = path.join(root, 'src', 'kit-h2-n2.js')
const source = fs.readFileSync(kitFile, 'utf8')

/** node:test 里的 canvas 桩：Kit 的 HMI 屏与噪声贴图只用到这几个 2D 接口 */
function canvasStub() {
  const ctx2d = {
    fillStyle: '#000', strokeStyle: '#000', lineWidth: 1, font: '', globalAlpha: 1,
    fillRect() {}, strokeRect() {}, clearRect() {}, beginPath() {}, closePath() {},
    arc() {}, moveTo() {}, lineTo() {}, fill() {}, stroke() {}, save() {}, restore() {},
    translate() {}, rotate() {}, scale() {}, drawImage() {}, fillText() {}, strokeText() {},
    setTransform() {}, measureText: () => ({ width: 0 }),
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(Object.assign(w * h * 4, {})) }),
    putImageData() {},
  }
  return { width: 128, height: 80, getContext: () => ctx2d, style: {}, toDataURL: () => '' }
}

/** 在干净的 vm 上下文里按页面顺序加载 three → kit → 本文件 */
function boot({ withKit = true } = {}) {
  const sandbox = {
    console,
    document: { createElement: (tag) => (tag === 'canvas' ? canvasStub() : { style: {}, appendChild() {} }) },
  }
  const ctx = vm.createContext(sandbox)
  if (!withKit) {
    vm.runInContext(source, ctx, { filename: 'kit-h2-n2.js' })
    return ctx
  }
  vm.runInContext(fs.readFileSync(path.join(root, 'vendor', 'three.bundle.js'), 'utf8'), ctx, { filename: 'three.bundle.js' })
  vm.runInContext(fs.readFileSync(path.join(root, 'runtime', 'kit.js'), 'utf8'), ctx, { filename: 'kit.js' })
  vm.runInContext(source, ctx, { filename: 'kit-h2-n2.js' })
  return ctx
}

/* ------------------------------------------------------------------ 1. 语义 */

test('脚本可解析，且无顶层 import / export', () => {
  assert.doesNotThrow(() => new vm.Script(source, { filename: 'kit-h2-n2.js' }), '语法不合法')
  const topLevel = source.split('\n').filter((l) => /^\s*(import|export)\b/.test(l))
  assert.deepEqual(topLevel, [], `发现顶层 import/export：\n${topLevel.join('\n')}`)
})

test('不含 </script> 断行字符（要拼进单文件 HTML）', () => {
  assert.equal(source.includes('</script'), false)
})

test('是 IIFE 且带 Kit 安全跳过', () => {
  assert.match(source, /^\s*;?\(function \(root\) \{/m, '入口不是 IIFE')
  assert.match(source, /if \(!root\.FactorySkill \|\| !root\.FactorySkill\.Kit\) return/, '缺少 Kit 安全跳过')
})

test('FactorySkill.Kit 不存在时静默返回，不抛错也不建全局', () => {
  const ctx = boot({ withKit: false })
  assert.equal(ctx.FactorySkill, undefined, '没有 Kit 时不应创建 FactorySkill')
})

/* -------------------------------------------------------------- 2. 注册 */

const SPEC = [
  { name: 'electrolyzer_unit', w: 5.0, d: 2.6, h: 3.0, entry: [0, 0.9, -1.3] },
  { name: 'h2_sphere_tank', w: 5.5, d: 5.5, h: 4.2, entry: [0, 1.0, -2.8] },
  { name: 'asu_tower', w: 4.0, d: 4.0, h: 12.0, entry: [0, 0.9, -2.0] },
]

const ctx = boot()
const FS = ctx.FactorySkill
const K = FS && FS.Kit
const T = ctx.THREE

test('三台定制机台都注册到了 Kit.machines', () => {
  assert.ok(K, 'FactorySkill.Kit 未就绪')
  assert.ok(T, 'THREE 未就绪')
  for (const s of SPEC) assert.equal(typeof K.machines[s.name], 'function', `${s.name} 未注册`)
  assert.equal(K.has('electrolyzer_unit') && K.has('h2_sphere_tank') && K.has('asu_tower'), true)
})

/* --------------------------------------------------------- 3. 结构 / 尺寸 */

function build(name) {
  // 走 K.build 而不是直接调 builder，和页面里的取用方式一致
  return K.build(name, { color: '#efe8d8', accent: '#2e7d83' })
}

function meshes(m) {
  const out = []
  m.g.traverse((o) => { if (o.isMesh) out.push(o) })
  return out
}

for (const spec of SPEC) {
  test(`${spec.name}：结构契约与声明尺寸`, () => {
    const m = build(spec.name)
    assert.equal(m.kind, 'side', 'kind 必须是 side')
    assert.equal(m.w, spec.w)
    assert.equal(m.d, spec.d)
    assert.equal(m.h, spec.h)
    assert.ok(m.g && m.g.isObject3D, 'g 不是 THREE 对象')
    assert.equal(typeof m.work, 'function')
    assert.equal(typeof m.anim, 'function')

    // entry：加载面上的落点，必须与声明一致且在本地 -z 面附近
    assert.ok(m.entry && m.entry.isVector3, 'entry 不是 Vector3')
    assert.deepEqual([m.entry.x, m.entry.y, m.entry.z], spec.entry)
    assert.ok(Math.abs(m.entry.z - -spec.d / 2) < 0.35, 'entry 不在加载面 (-z) 上')

    // 静态部件已被合并：网格数量远少于零件数
    const ms = meshes(m)
    assert.ok(ms.length > 6, `${spec.name} 网格太少（${ms.length}），可能没有建出零件`)
    for (const o of ms) {
      assert.ok(o.geometry && o.geometry.attributes.position, '存在没有几何体的网格')
      assert.ok(o.material && o.material.color, '存在没有材质的网格')
    }

    // 包围盒：不超出声明占地、不穿地、没有 NaN
    const box = new T.Box3().setFromObject(m.g)
    for (const v of [box.min, box.max]) {
      assert.ok(Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z), '包围盒含 NaN')
    }
    assert.ok(box.min.y > -0.06, `有零件穿到地面以下：y=${box.min.y.toFixed(3)}`)
    assert.ok(box.max.y <= spec.h + 0.05, `高度超界：${box.max.y.toFixed(2)} > ${spec.h}`)
    assert.ok(box.max.x - box.min.x <= spec.w + 0.05, `横向超界：${(box.max.x - box.min.x).toFixed(2)} > ${spec.w}`)
    assert.ok(box.max.z - box.min.z <= spec.d + 0.05, `纵向超界：${(box.max.z - box.min.z).toFixed(2)} > ${spec.d}`)

    // 无纯白材质（ACES 下过曝）
    for (const o of ms) {
      assert.notEqual(o.material.color.getHex(), 0xffffff, '出现纯白材质')
    }
  })

  test(`${spec.name}：work(i, p) 返回有限坐标`, () => {
    const m = build(spec.name)
    for (const p of [0, 0.25, 0.5, 1]) {
      const v = m.work(0, p)
      assert.ok(v && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z), `work(0, ${p}) 非法`)
      assert.ok(v.y > 0 && v.y < spec.h, 'work 的落点离地或高过机台')
    }
  })

  test(`${spec.name}：全状态 anim 不抛错`, () => {
    const m = build(spec.name)
    const states = ['busy', 'idle', 'blocked', 'down', 'off']
    for (const state of states) {
      for (const t of [0, 1.7, 42.5]) {
        assert.doesNotThrow(() => m.anim({ state, p: 0.5, t, dt: 1 / 60, busy: state === 'busy', k: 0, n: 1 }),
          `anim 在 state=${state} t=${t} 时抛错`)
      }
    }
  })

  test(`${spec.name}：连续 240 帧动画后位置仍有限`, () => {
    const m = build(spec.name)
    let t = 0
    for (let i = 0; i < 240; i++) {
      t += 1 / 60
      const state = i < 120 ? 'busy' : i < 180 ? 'blocked' : 'down'
      m.anim({ state, p: 0.7, t, dt: 1 / 60, busy: state === 'busy', k: 3, n: 2 })
    }
    m.g.traverse((o) => {
      if (!o.position) return
      assert.ok(Number.isFinite(o.position.x) && Number.isFinite(o.position.y) && Number.isFinite(o.position.z),
        '运动部件位置出现 NaN')
    })
  })

  test(`${spec.name}：重复构建零件数一致（无随机）`, () => {
    const a = meshes(build(spec.name)).length
    const b = meshes(build(spec.name)).length
    assert.equal(a, b)
  })
}

/* ------------------------------------------------------------ 4. 行为细节 */

test('电解槽：产氢负荷会改变脉冲微光亮度', () => {
  const m = build('electrolyzer_unit')
  const glowMat = []
  m.g.traverse((o) => { if (o.isMesh && o.material && o.material.emissiveIntensity != null) glowMat.push(o.material) })
  assert.ok(glowMat.length > 0, '没有找到发光材质')
  m.anim({ state: 'down', p: 1, t: 0, dt: 0.016, busy: false })
  const dark = glowMat.map((mm) => mm.emissiveIntensity)
  m.anim({ state: 'busy', p: 1, t: 0.5, dt: 0.016, busy: true })
  const lit = glowMat.map((mm) => mm.emissiveIntensity)
  assert.ok(lit.some((v, i) => v > dark[i]), 'busy 时发光没有增强')
})

test('球罐：只有 down 状态才点火炬', () => {
  const m = build('h2_sphere_tank')
  const flameMeshes = []
  m.g.traverse((o) => { if (o.isMesh && o.parent && o.parent.userData && o.parent.userData.live && o.material.emissive) flameMeshes.push(o) })
  m.anim({ state: 'busy', p: 1, t: 0, dt: 0.016, busy: true })
  const busyVisible = m.g.children.filter((c) => c.visible === false).length
  m.anim({ state: 'down', p: 1, t: 0, dt: 0.016, busy: false })
  const downHidden = m.g.children.filter((c) => c.visible === false).length
  assert.ok(downHidden < busyVisible, 'down 时没有把火炬打开')
  assert.ok(flameMeshes.length > 0, '火炬网格不在 K.live 组里（会被合并掉）')
})

test('空分塔：风扇在运行状态会转、停机状态不转', () => {
  const m = build('asu_tower')
  const liveGroups = []
  m.g.traverse((o) => { if (o.userData && o.userData.live && o.isObject3D) liveGroups.push(o) })
  assert.ok(liveGroups.length > 0, '没有 live 组（风扇会被合并，无法旋转）')
  const fan = liveGroups.find((o) => o.children.some((c) => c.isMesh))
  assert.ok(fan, '没有可旋转的风扇组')
  const before = fan.rotation.z
  m.anim({ state: 'busy', p: 1, t: 0, dt: 0.2, busy: true })
  const spun = fan.rotation.z
  assert.notEqual(spun, before, 'busy 时风扇没有转')
  m.anim({ state: 'down', p: 1, t: 0, dt: 0.2, busy: false })
  assert.equal(fan.rotation.z, spun, 'down 时风扇应该停下')
})

test('regression：src/kit-h2-n2.js 与内置近似机型不冲突', () => {
  // 内置近似仍可用：spec.js 在迁移前还会用它们
  for (const name of ['bay', 'chamber', 'tank']) assert.equal(K.has(name), true, `${name} 内置近似缺失`)
})
