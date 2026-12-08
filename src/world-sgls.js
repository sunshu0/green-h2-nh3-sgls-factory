/*
 * 源网荷储一体化 × 风光制氢制氨 × 对外传输 —— 3D 微缩场站全景增强（Issue #12）
 *
 * 本文件只做一件事：在 runtime/world.js 建好厂房与产线之后，以**非侵入式包装**的
 * 方式给 `FactorySkill.World` 叠一层「源网储户外景观 + 化工管廊 + 对外送电走廊 +
 * 受端工业园区」的场站外景，并在 `world.update` 之后驱动实时数据动画。
 *
 * 为什么包装 `World` 而不再造一个工厂：
 *   - runtime/app.js 直接 `new FS.World(look, plan, sim)`；scripts/build.mjs 又在
 *     runtime/world.js 之后、app.js 之前内联本文件。因此这里把 `FS.World` 换成
 *     幂等的子类，构造完成后调用 `createSglsEnhancement(world, plan)`，每帧在
 *     `super.update(dt, speed)` 之后再跑 overlay.update(dt)，原产线、令牌、人流、
 *     摄像机、HUD 全部保持原样。
 *   - 同时补一个 `FS.createWorld(scene, plan, sim)` 门面（仓库原本没有），供无头
 *     测试与后续 HUD 调用；两者都幂等，重复加载本文件不会二次包裹。
 *   - 只对 `plan.spec.id === 'green-h2-nh3-sgls-factory'` 或带 `sglsConfig` 的规格
 *     激活增强，其它 spec 原样放行。
 *
 * 坐标纪律（绝不写死坐标）：
 *   - 全部区域、铁塔、管廊、标牌的位置都由 `world.st[*].I`（布局算出的真实厂房
 *     包围盒）与 `world.bounds` / `world.base`（厂房与沙盘底盘）自适应推导；
 *   - 室内色带逐条检查是否与其他工位包围盒、输送线路包围盒相交，相交就跳过该条；
 *   - 户外景观只铺在沙盘底盘的环形草坪里（左 / 后 / 右），不越出 `world.base`。
 *
 * 实时数据：只读 `globalThis.FactorySkill.SGLS.latestSnapshot`（由 HUD / 主循环写入）；
 *   没有快照时回退到 DES 的机器 busy 比例与慢速待机动画，任何异常都不影响主循环。
 *
 * 运行环境：浏览器里由 build.mjs 作为普通 <script> 内联；Node 下可被 vm 直接执行
 * （tests/world-sgls.test.mjs）。文件内无顶层 import / export，缺少 THREE / Kit /
 * World 时直接 return，不抛错、不产生全局副作用。
 */
;(function (root) {
  'use strict'

  const FS = root.FactorySkill
  if (!FS || typeof FS !== 'object') return
  const T = root.THREE
  if (!T || typeof T.Group !== 'function') return
  if (!FS.World || typeof FS.World !== 'function') return
  if (FS.World.__sglsWorld === true) return // 已安装：幂等
  const K = FS.Kit
  if (!K || typeof K.group !== 'function' || typeof K.box !== 'function') return
  if (!K.sglsFx || typeof K.sglsFx.powerLine !== 'function' || typeof K.sglsFx.pipeRack !== 'function') return

  const VERSION = '1.0.0'
  /* createSglsEnhancement 内部用 const root = K.group(world.root) 遮蔽了这里的 root，
   * 需要读 window.innerWidth / location / document / factory 时一律用 GLOBAL。 */
  const GLOBAL = root
  const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
  const clamp01 = (v) => (Number.isFinite(v) ? (v < 0 ? 0 : v > 1 ? 1 : v) : 0)
  const clampNum = (v, a, b) => Math.min(b, Math.max(a, Number.isFinite(v) ? v : a))

  /* look.md 的中性工业色体系：奶油机身 + 单一强调色 + 石墨线缆；不用纯白。 */
  const PAL = {
    grass: '#7d9660',
    gravel: '#9a9c96',
    gravelDark: '#868881',
    safety: '#e9b52f',
    hazard: '#d8a92e',
    concrete: '#c9c4b6',
    asphalt: '#737577',
    body: '#e6dfd0',
    body2: '#dad4c5',
    roof: '#5c626a',
    wall: '#cfc9ba',
    window: '#ffd99b',
    fence: '#c9cdd1',
    fencePost: '#8d949a',
    steel: '#a8aeb4',
    graphite: '#3a3d44',
    cable: '#3a3f44',
    tower: '#6b7178',
  }

  function warn(e) {
    try {
      if (root.console && typeof root.console.warn === 'function') root.console.warn('[world-sgls]', e && e.message ? e.message : e)
    } catch (err) { /* 忽略 */ }
  }

  /** 只对源网荷储规格激活；其它 spec 原样放行。 */
  function isSglsPlan(plan) {
    try {
      const spec = plan && plan.spec
      if (!spec) return false
      if (spec.id === 'green-h2-nh3-sgls-factory') return true
      return !!(spec.sglsConfig && typeof spec.sglsConfig === 'object')
    } catch (e) {
      return false
    }
  }

  /** 工位真实包围盒（世界坐标）；数据不完整时返回 null。 */
  function boxOf(world, id) {
    try {
      const S = world && world.st && world.st[id]
      if (!S || !S.I) return null
      const I = S.I
      if (![I.x, I.z, I.W, I.D].every((v) => typeof v === 'number' && Number.isFinite(v))) return null
      return {
        id,
        x0: I.x - I.W / 2, x1: I.x + I.W / 2,
        z0: I.z - I.D / 2, z1: I.z + I.D / 2,
        cx: I.x, cz: I.z, w: I.W, d: I.D,
      }
    } catch (e) {
      return null
    }
  }

  function stationBoxes(world) {
    const out = []
    try {
      for (const id of Object.keys(world.st || {})) {
        const b = boxOf(world, id)
        if (b) out.push(b)
      }
    } catch (e) { /* 忽略 */ }
    return out
  }

  /** 输送线路每段的包围盒（外扩 pad 米），用于室内色带避让。 */
  function edgeObstacles(world) {
    const out = []
    try {
      const edges = world.edges || {}
      for (const key of Object.keys(edges)) {
        const E = edges[key]
        const p = E && E.route && E.route.p
        if (!p) continue
        for (let i = 1; i < p.length; i++) {
          const a = p[i - 1], b = p[i]
          out.push({
            x0: Math.min(a.x, b.x) - 0.9, x1: Math.max(a.x, b.x) + 0.9,
            z0: Math.min(a.z, b.z) - 0.9, z1: Math.max(a.z, b.z) + 0.9,
          })
        }
      }
    } catch (e) { /* 忽略 */ }
    return out
  }

  function overlaps(a, b, pad) {
    const p = num(pad, 0)
    return a.x1 + p > b.x0 && a.x0 - p < b.x1 && a.z1 + p > b.z0 && a.z0 - p < b.z1
  }

  function clampRect(r, outer) {
    const c = {
      x0: Math.max(r.x0, outer.x0), x1: Math.min(r.x1, outer.x1),
      z0: Math.max(r.z0, outer.z0), z1: Math.min(r.z1, outer.z1),
    }
    if (c.x1 - c.x0 < 0.3 || c.z1 - c.z0 < 0.3) return null
    return c
  }

  /* ------------------------------------------------------------------
   * 全景相机取景（Issue #16）
   * ------------------------------------------------------------------ */

  /**
   * 左右 HUD 面板 + 顶部提示条 + 底部速度条在视口里占掉的像素。
   * 面板本身是固定像素宽（src/hud-sgls.css / runtime/hud.css），这里只在极窄视口下
   * 按比例收一点，保证中间至少还剩 36% 的宽度给沙盘。
   */
  function hudSafeInsets(viewW, viewH) {
    const w = Math.max(320, num(viewW, 1920))
    const h = Math.max(240, num(viewH, 1080))
    return {
      left: Math.min(344, w * 0.32),
      right: Math.min(372, w * 0.32),
      top: Math.min(96, h * 0.14),
      bottom: Math.min(84, h * 0.12),
    }
  }

  /**
   * 求「把给定世界坐标点全部框进 HUD 安全区」所需的最小相机距离（二分）。
   * 相机参数与 runtime/app.js 的 setView 完全一致：position = target + 方向(az, el) × dist，
   * 竖直视场角 fov，aspect = 视口宽高比。返回 NaN 表示无解（调用方回退旧公式）。
   */
  function fitDistance(points, target, az, el, fovDeg, aspect, safe, viewW, viewH) {
    if (!points || !points.length || !(aspect > 0) || !(fovDeg > 0) || !(fovDeg < 180)) return NaN
    const f = 1 / Math.tan((fovDeg * Math.PI) / 360)
    const sa = Math.sin(az), ca = Math.cos(az), se = Math.sin(el), ce = Math.cos(el)
    const fwd = { x: -sa * ce, y: -se, z: -ca * ce } // 相机 → 目标
    let rx = -fwd.z, rz = fwd.x // right = normalize(cross(fwd, worldUp))
    const rl = Math.hypot(rx, rz)
    if (!(rl > 0)) return NaN
    rx /= rl; rz /= rl
    const up = { x: -rz * fwd.y, y: rz * fwd.x - rx * fwd.z, z: rx * fwd.y } // cross(right, fwd)
    const nx0 = -1 + (2 * safe.left) / viewW
    const nx1 = 1 - (2 * safe.right) / viewW
    const ny0 = -1 + (2 * safe.bottom) / viewH
    const ny1 = 1 - (2 * safe.top) / viewH
    if (!(nx1 > nx0) || !(ny1 > ny0)) return NaN
    const fits = (dist) => {
      for (const p of points) {
        const vx = p.x - target.x, vy = p.y - target.y, vz = p.z - target.z
        const depth = dist + vx * fwd.x + vy * fwd.y + vz * fwd.z
        if (!(depth > 1)) return false
        const nx = ((vx * rx + vz * rz) * f) / (depth * aspect)
        const ny = ((vx * up.x + vy * up.y + vz * up.z) * f) / depth
        if (nx < nx0 || nx > nx1 || ny < ny0 || ny > ny1) return false
      }
      return true
    }
    let lo = 4, hi = 20000
    if (!fits(hi)) return NaN
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2
      if (fits(mid)) hi = mid; else lo = mid
    }
    return hi
  }

  function polylineLength(points) {
    let n = 0
    try {
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], b = points[i]
        const dx = (Array.isArray(b) ? b[0] : b.x) - (Array.isArray(a) ? a[0] : a.x)
        const dy = (Array.isArray(b) ? b[1] : b.y) - (Array.isArray(a) ? a[1] : a.y)
        const dz = (Array.isArray(b) ? b[2] : b.z) - (Array.isArray(a) ? a[2] : a.z)
        n += Math.sqrt(dx * dx + dy * dy + dz * dz)
      }
    } catch (e) { /* 忽略 */ }
    return n
  }

  /** 带噪声纹理的地面材质（没有 canvas 时退回纯色）。 */
  function groundMaterial(color, amp, w, d) {
    try {
      const tex = K.noiseTex(color, amp, 128, 1)
      tex.repeat.set(Math.max(1, Math.round(w / 9)), Math.max(1, Math.round(d / 9)))
      return new T.MeshStandardMaterial({ map: tex, roughness: 0.95, metalness: 0.02 })
    } catch (e) {
      return K.paint(color, 0.95)
    }
  }

  /** 简易围栏：立柱 + 两道横杆（不透明，可被 K.freeze 合并）。 */
  function fenceRun(g, x0, z0, x1, z1, h, y) {
    const dx = x1 - x0, dz = z1 - z0
    const L = Math.hypot(dx, dz)
    if (L < 0.4) return
    const baseY = num(y, 0)
    const postMat = K.paint(PAL.fencePost, 0.5, 0.2)
    const railMat = K.metal(PAL.fence, 0.45)
    const n = Math.max(1, Math.round(L / 1.5))
    for (let i = 0; i <= n; i++) {
      const k = i / n
      K.box(g, 0.06, h, 0.06, postMat, x0 + dx * k, baseY, z0 + dz * k, { r: 0.008 })
    }
    const ry = Math.atan2(-dz, dx)
    const mx = (x0 + x1) / 2, mz = (z0 + z1) / 2
    K.box(g, L, 0.05, 0.04, railMat, mx, baseY + h * 0.42, mz, { r: 0.008, ry })
    K.box(g, L, 0.05, 0.04, railMat, mx, baseY + h * 0.82, mz, { r: 0.008, ry })
  }

  /** 给一个矩形草坪区铺地坪 + 四周围栏。 */
  function padWithFence(parent, rect, material, opts) {
    const o = opts || {}
    const g = K.group(parent)
    const w = rect.x1 - rect.x0, d = rect.z1 - rect.z0
    const cx = (rect.x0 + rect.x1) / 2, cz = (rect.z0 + rect.z1) / 2
    K.box(g, w, 0.07, d, material, cx, 0, cz, { r: 0.02 }).receiveShadow = true
    if (o.inner) {
      const iw = Math.max(1, w - 2.4), id = Math.max(1, d - 2.4)
      K.box(g, iw, 0.075, id, o.inner, cx, 0, cz, { r: 0.02 }).receiveShadow = false
    }
    if (o.fence !== false) {
      const y = 0.07
      const inset = 0.35
      fenceRun(g, rect.x0 + inset, rect.z0 + inset, rect.x1 - inset, rect.z0 + inset, 1.05, y)
      fenceRun(g, rect.x1 - inset, rect.z0 + inset, rect.x1 - inset, rect.z1 - inset, 1.05, y)
      fenceRun(g, rect.x1 - inset, rect.z1 - inset, rect.x0 + inset, rect.z1 - inset, 1.05, y)
      fenceRun(g, rect.x0 + inset, rect.z1 - inset, rect.x0 + inset, rect.z0 + inset, 1.05, y)
    }
    try { K.freeze(g) } catch (e) { warn(e) }
    return g
  }

  /** 受端工业园区的一栋楼：厂房 / 办公楼轮廓 + 发光窗户材质（K.unique）。 */
  function addBuilding(parent, o) {
    const g = K.group(parent, o.x, 0, o.z)
    const w = o.w, d = o.d, h = o.h
    const body = K.paint(o.color || PAL.body, 0.62)
    const roof = K.paint(o.roof || PAL.roof, 0.6)
    const baseMat = K.paint(PAL.concrete, 0.8)
    K.box(g, w + 0.5, 0.2, d + 0.5, baseMat, 0, 0, 0, { r: 0.02 })
    K.box(g, w, h, d, body, 0, 0.2, 0, { r: 0.03 })
    K.box(g, w + 0.26, 0.18, d + 0.26, roof, 0, 0.2 + h, 0, { r: 0.02 })
    // 发光窗户：每栋楼一份 K.unique 材质，update 时统一调 emissiveIntensity
    const winMat = K.unique(K.emit(PAL.window, 0.22))
    const floors = Math.max(1, Math.floor((h - 0.6) / 2.2))
    const spanZ = Math.max(1.2, w - 1.6)
    const spanX = Math.max(1.2, d - 1.6)
    const colsZ = Math.max(2, Math.round(spanZ / 1.7))
    const colsX = Math.max(2, Math.round(spanX / 1.9))
    for (let f = 0; f < floors; f++) {
      const wy = 0.2 + 1.3 + f * 2.2
      if (wy > 0.2 + h - 0.7) break
      for (let c = 0; c < colsZ; c++) {
        const wz = -spanZ / 2 + (c + 0.5) * (spanZ / colsZ)
        K.box(g, spanZ / colsZ - 0.3, 0.64, 0.05, winMat, 0, wy, d / 2 + 0.03, { r: 0.008 })
      }
      for (let c = 0; c < colsX; c++) {
        const wx = -spanX / 2 + (c + 0.5) * (spanX / colsX)
        K.box(g, 0.05, 0.64, spanX / colsX - 0.26, winMat, w / 2 + 0.03, wy, wx, { r: 0.008 })
      }
    }
    // 屋顶空调机组
    K.box(g, w * 0.3, 0.7, d * 0.28, K.metal(PAL.steel, 0.4), -w * 0.24, 0.2 + h + 0.18, d * 0.12, { r: 0.03 })
    // 烟囱 + 航空障碍灯
    if (o.stack !== false) {
      const sx = w * 0.3, sz = -d * 0.26
      const sh = Math.max(2.6, h * 0.62)
      K.cyl(g, 0.3, sh, K.paint(PAL.wall, 0.7), sx, 0.2 + h, sz, { seg: 18 })
      K.cyl(g, 0.35, 0.16, K.paint('#c7473a', 0.5), sx, 0.2 + h + sh, sz, { seg: 18 })
      K.sph(g, 0.09, K.unique(K.emit('#ff4a3d', 1.4)), sx, 0.2 + h + sh + 0.28, sz)
    }
    // 入口门斗
    K.box(g, Math.min(3.4, w * 0.34), 1.5, 0.5, K.paint(PAL.body2, 0.6), 0, 0.2, d / 2 + 0.28, { r: 0.03 })
    try { K.freeze(g) } catch (e) { warn(e) }
    return { g, winMat, seed: num(o.seed, 0), w, d, h }
  }

  /** canvas 纹理标牌；没有 document 时返回 null（调用方退化为纯色板）。 */
  function makeSignTexture(title, sub) {
    try {
      if (typeof document === 'undefined' || !document || typeof document.createElement !== 'function') return null
      const c = document.createElement('canvas')
      if (!c) return null
      c.width = 1024
      c.height = 256
      const x = typeof c.getContext === 'function' ? c.getContext('2d') : null
      if (!x) return null
      x.fillStyle = '#22332a'
      x.fillRect(0, 0, 1024, 256)
      x.fillStyle = '#2f6f52'
      x.fillRect(0, 0, 1024, 18)
      x.fillStyle = '#e9b52f'
      x.fillRect(0, 238, 1024, 18)
      x.fillStyle = '#f4efe4'
      x.textAlign = 'center'
      x.textBaseline = 'middle'
      x.font = '700 84px "Microsoft YaHei", "PingFang SC", "Noto Sans SC", ui-sans-serif, sans-serif'
      x.fillText(title, 512, 106)
      x.font = '500 38px ui-monospace, Menlo, monospace'
      x.fillStyle = '#b9d8c4'
      x.fillText(sub, 512, 194)
      const tex = new T.CanvasTexture(c)
      tex.colorSpace = T.SRGBColorSpace
      tex.anisotropy = 8
      return tex
    } catch (e) {
      return null
    }
  }

  /** 读取 SGLS 快照；没有引擎 / 快照时返回 null。 */
  function readSnapshot() {
    try {
      const SG = root.FactorySkill && root.FactorySkill.SGLS
      const s = SG && SG.latestSnapshot
      if (!s || typeof s !== 'object') return null
      return s
    } catch (e) {
      return null
    }
  }

  /** 指定工位当前 busy 的机器占比（0..1），无快照时作为动画回退。 */
  function busyFraction(world, ids) {
    try {
      let busy = 0, total = 0
      for (const id of ids) {
        const s = world.sim && world.sim.st && world.sim.st[id]
        if (!s || !Array.isArray(s.servers)) continue
        for (const sv of s.servers) {
          if (!sv || sv.retire) continue
          total++
          if (sv.state === 'busy') busy++
        }
      }
      return total ? busy / total : 0
    } catch (e) {
      return 0
    }
  }

  /* =====================================================================
   * 场站增强主体：只有 World 构造完成后调用（world.st / bounds / base 已就绪）
   * ===================================================================*/
  function createSglsEnhancement(world, plan) {
    const overlay = {
      version: VERSION,
      group: null,
      zones: {},
      powerLines: [],
      pipeRacks: [],
      externalBuildings: [],
      counts: { powerLines: 0, pipeRacks: 0, externalBuildings: 0 },
      framing: null,
      windowLevel: 0.22,
      t: 0,
      last: null,
      update: null,
      applyFraming: null,
    }
    world.sglsOverlay = overlay
    if (!world || !world.root || !world.bounds || !world.base) return overlay

    const root = K.group(world.root)
    root.name = 'sgls-overlay'
    overlay.group = root

    const b = world.bounds
    const base = world.base
    const boxes = {}
    const IDS = ['wind_gen', 'solar_gen', 'bess_grid', 'electrolyzer', 'h2_storage', 'asu_n2', 'haber_bosch', 'nh3_storage', 'outbound_export']
    for (const id of IDS) {
      const bx = boxOf(world, id)
      if (bx) boxes[id] = bx
    }
    const W = boxes.wind_gen || null
    const S = boxes.solar_gen || null
    const BESS = boxes.bess_grid || null
    const EL = boxes.electrolyzer || null
    const H2 = boxes.h2_storage || null
    const ASU = boxes.asu_n2 || null
    const HAB = boxes.haber_bosch || null
    const NH3 = boxes.nh3_storage || null
    const EXP = boxes.outbound_export || null

    /* -------------------------------------------------------------- 1. 室内地坪功能分区色带 */
    try {
      const bands = []
      const bandG = K.group(root)
      const selfBoxes = stationBoxes(world)
      const obstacles = world.openAir ? [] : edgeObstacles(world)
      const hallRect = { x0: b.x0 + 0.3, x1: b.x1 - 0.3, z0: b.z0 + 0.3, z1: b.z1 - 0.3 }
      const mats = {
        wind: K.paint(PAL.grass, 0.75, 0.02),
        solar: K.paint(PAL.gravel, 0.9, 0.02),
        bess: K.paint(PAL.safety, 0.58, 0.03),
      }
      const bandAround = (bx, width, mat) => {
        const strips = [
          { x0: bx.x0 - width, x1: bx.x0, z0: bx.z0 - width, z1: bx.z1 + width },
          { x0: bx.x1, x1: bx.x1 + width, z0: bx.z0 - width, z1: bx.z1 + width },
          { x0: bx.x0, x1: bx.x1, z0: bx.z0 - width, z1: bx.z0 },
          { x0: bx.x0, x1: bx.x1, z0: bx.z1, z1: bx.z1 + width },
        ]
        for (const strip of strips) {
          const r = clampRect(strip, hallRect)
          if (!r) continue
          let blocked = false
          for (const o of selfBoxes) {
            if (o.id === bx.id) continue
            if (overlaps(r, o, 0.15)) { blocked = true; break }
          }
          if (!blocked) for (const o of obstacles) if (overlaps(r, o, 0.06)) { blocked = true; break }
          if (blocked) continue
          K.box(bandG, r.x1 - r.x0, 0.014, r.z1 - r.z0, mat, (r.x0 + r.x1) / 2, 0.012, (r.z0 + r.z1) / 2, { r: 0 })
          bands.push(r)
        }
      }
      if (W) bandAround(W, 1.0, mats.wind)
      if (S) bandAround(S, 1.0, mats.solar)
      if (BESS) bandAround(BESS, 0.9, mats.bess)
      try { K.freeze(bandG) } catch (e) { warn(e) }
      overlay.zones.bands = bands
    } catch (e) {
      warn(e)
    }

    /* -------------------------------------------------------------- 3. 对外送电走廊与受端工业园区 */
    let parkPad = null
    try {
      if (BESS && b.x1 + 20 < base.x1 - 4 && base.z1 - base.z0 > 20) {
        const parkZ0 = clampNum(BESS.cz - 8.5, base.z0 + 4, base.z1 - 32)
        parkPad = clampRect({
          x0: b.x1 + 18,
          x1: base.x1 - 2.4,
          z0: parkZ0,
          z1: clampNum(parkZ0 + 34, parkZ0 + 18, base.z1 - 2.4),
        }, { x0: b.x1 + 2, x1: base.x1 - 1, z0: base.z0 + 1, z1: base.z1 - 1 })
        if (parkPad && parkPad.x1 - parkPad.x0 > 8 && parkPad.z1 - parkPad.z0 > 18) {
          const mat = groundMaterial(PAL.asphalt, 12, parkPad.x1 - parkPad.x0, parkPad.z1 - parkPad.z0)
          padWithFence(root, parkPad, mat, { fence: false })
          // 园区内部道路标线
          const lane = K.paint('#e8e3d6', 0.55)
          const cx = (parkPad.x0 + parkPad.x1) / 2
          for (let i = 0; i < 5; i++) K.box(root, 0.1, 0.012, 1.8, lane, cx, 0.075, parkPad.z0 + 3 + i * 4.2, { r: 0 })
          // 三座受端建筑：厂房 / 办公楼 / 小车间
          const cxs = (parkPad.x0 + parkPad.x1) / 2
          const bw = Math.min(11, parkPad.x1 - parkPad.x0 - 2.4)
          const b1 = addBuilding(root, { x: cxs, z: parkPad.z0 + 8.5, w: bw, d: 7.5, h: 6.4, color: PAL.body, seed: 1 })
          const b2 = addBuilding(root, { x: cxs, z: parkPad.z0 + 20.5, w: Math.min(9.4, bw - 1.2), d: 6.5, h: 9.6, color: PAL.body2, seed: 2 })
          const b3 = addBuilding(root, { x: cxs, z: parkPad.z1 - 6.0, w: bw - 1.2, d: 5.4, h: 4.6, color: PAL.body, seed: 3, stack: false })
          overlay.externalBuildings.push(b1, b2, b3)
        }
      }
    } catch (e) {
      warn(e)
    }

    /* -------------------------------------------------------------- 4. 场区门头标牌 */
    try {
      const sx = b.x0 + (b.x1 - b.x0) * 0.8
      const sz = b.z1 + 3.0
      const sg = K.group(root, sx, 0, sz)
      const post = K.paint(PAL.graphite, 0.55, 0.2)
      K.box(sg, 0.2, 2.7, 0.2, post, -4.4, 0, 0, { r: 0.02 })
      K.box(sg, 0.2, 2.7, 0.2, post, 4.4, 0, 0, { r: 0.02 })
      const tex = makeSignTexture('源网荷储 · 风光制氢制氨基地', 'WIND · SOLAR · H2 · NH3  /  SOURCE-GRID-LOAD-STORAGE')
      const frame = K.paint('#26443a', 0.7)
      const face = tex
        ? new T.MeshStandardMaterial({ map: tex, roughness: 0.55, metalness: 0.05 })
        : K.paint('#26443a', 0.7)
      const board = new T.Mesh(new T.BoxGeometry(9.8, 2.45, 0.24), [frame, frame, frame, frame, face, frame])
      board.position.set(0, 3.7, 0)
      board.castShadow = true
      board.receiveShadow = true
      sg.add(board)
      // 标牌基座与门柱
      K.box(sg, 1.0, 0.12, 0.8, K.paint(PAL.concrete, 0.8), -4.4, 0, 0, { r: 0.02 })
      K.box(sg, 1.0, 0.12, 0.8, K.paint(PAL.concrete, 0.8), 4.4, 0, 0, { r: 0.02 })
    } catch (e) {
      warn(e)
    }

    /* -------------------------------------------------------------- 5. 架空输电潮流（powerLine） */
    const addPowerLine = (points, opts, kind) => {
      try {
        const fx = K.sglsFx.powerLine(root, points, Object.assign({
          color: '#7fe3c4', cableColor: PAL.cable, towerColor: PAL.tower,
          radius: 0.013, gap: 0.075, sag: 0.5, beads: 8, beadRadius: 0.055,
        }, opts || {}))
        const rec = { fx, kind, length: polylineLength(points) }
        overlay.powerLines.push(rec)
        return rec
      } catch (e) {
        warn(e)
        return null
      }
    }
    try {
      // 风电场汇集点 → 升压变电站 → 电解制氢区（全部走在厂房净空内，避开机台包围盒）
      if (W && BESS) {
        addPowerLine([[W.x1 + 0.4, 3.1, W.cz], [BESS.x0 - 0.4, 3.5, BESS.cz]], { beads: 7, sag: 0.34 }, 'wind')
      }
      if (S && BESS) {
        const aisleX = (S.x1 + BESS.x0) / 2
        addPowerLine([[S.x1 + 0.4, 3.1, S.cz], [aisleX, 3.4, S.cz],
          [aisleX, 3.4, BESS.cz + 1.4], [BESS.x0 - 0.4, 3.4, BESS.cz + 1.4]], { beads: 8, sag: 0.38 }, 'solar')
      }
      if (BESS && EL) {
        addPowerLine([[BESS.x1 + 0.3, 3.3, BESS.cz], [EL.x0 - 0.3, 3.5, EL.cz]], { beads: 5, sag: 0.26 }, 'chem')
      }
      if (BESS && parkPad) {
        const north = b.z0 + 1
        const tower = [b.x1 + 7, 5.4, north]
        const line = addPowerLine([
          [BESS.cx, 3.9, BESS.z0 - 0.6], [BESS.cx, 4.8, north], tower,
          [parkPad.x0 + 1, 5.2, parkPad.z0 + 8.5],
        ], { beads: 11, sag: 0.75, beadRadius: 0.075, radius: 0.016 }, 'export')
        if (line) {
          const steel = K.metal(PAL.tower, 0.42)
          for (const z of [-0.17, 0.17]) {
            for (let i = 0; i < 8; i++) {
              const brace = K.box(line.fx.group, 0.035, 0.72, 0.035, steel, tower[0], 0, tower[2] + z, { r: 0 })
              brace.rotation.z = (i % 2 ? -1 : 1) * Math.atan2(0.34, 0.64)
              brace.position.y = 0.4 + i * 0.64
            }
          }
        }
      }
    } catch (e) {
      warn(e)
    }

    /* -------------------------------------------------------------- 6. 化工双管高位管廊（pipeRack） */
    const addPipeRack = (points, opts) => {
      try {
        const length = polylineLength(points)
        const fx = K.sglsFx.pipeRack(root, points, Object.assign({
          height: 1.72, gap: 0.1, span: 5,
          rings: Math.max(4, Math.min(24, Math.round(length / 3.2))),
          colorA: '#9aa3aa', colorB: '#7f8992', flowColor: '#4fd6c0',
        }, opts || {}))
        const rec = { fx, length }
        overlay.pipeRacks.push(rec)
        return rec
      } catch (e) {
        warn(e)
        return null
      }
    }
    try {
      for (const [from, to] of [[EL, H2], [H2, HAB], [ASU, HAB], [HAB, NH3], [NH3, EXP]]) {
        if (!from || !to) continue
        const points = from.cx === to.cx
          ? [[from.cx, 0, from.z1 + 0.4], [to.cx, 0, to.z0 - 0.4]]
          : [[from.x1 + 0.4, 0, from.cz], [to.x0 - 0.4, 0, to.cz]]
        addPipeRack(points, { span: 5, rings: 4 })
      }
    } catch (e) {
      warn(e)
    }

    /* -------------------------------------------------------------- 7. 区域元数据 / 相机 Framing */
    overlay.zones.wind = W
    overlay.zones.solar = S
    overlay.zones.bess = BESS
    overlay.zones.external = parkPad
    overlay.zones.hall = { x0: b.x0, x1: b.x1, z0: b.z0, z1: b.z1 }
    overlay.zones.base = { x0: base.x0, x1: base.x1, z0: base.z0, z1: base.z1 }
    overlay.counts.powerLines = overlay.powerLines.length
    overlay.counts.pipeRacks = overlay.pipeRacks.length
    overlay.counts.externalBuildings = overlay.externalBuildings.length

    try {
      const lb = world.lineBounds || b
      // Fit the equipment, entrance, and receiving park within the HUD insets.
      const subjects = [...Object.values(world.st).map((station) => station.g), ...root.children]
      const cornerPts = []
      const envelope = new T.Box3()
      for (const subject of subjects) {
        const box = new T.Box3().setFromObject(subject)
        if (box.isEmpty()) continue
        envelope.union(box)
        for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) {
          for (const z of [box.min.z, box.max.z]) cornerPts.push({ x, y, z })
        }
      }
      const { x: x0, z: z0 } = envelope.min
      const { x: x1, z: z1 } = envelope.max
      const cam = world.look && world.look.camera
      const fov = cam && Number.isFinite(cam.fov) ? cam.fov : 22
      const az = 0.68
      const el = 0.72
      // Issue #16：全景默认相机必须把整座工厂框进「左右 HUD 面板之间」的中央可视区，
      // 否则对外传输枢纽与受端园区会被右侧产线面板挡住。app.js 的轨道目标固定为
      // world.lineBounds 的中心（ctr），所以这里用同一个 target 做投影求解，
      // 只调 dist（app.js 只从 spec.look.camera 读 az / el / dist）。
      const target = { x: (lb.x0 + lb.x1) / 2, y: 0, z: (lb.z0 + lb.z1) / 2 + 1.5 }
      const spanW = Math.max(x1 - x0, (z1 - z0) * 1.75) * 0.66
      const legacy = spanW / (2 * Math.tan((fov * Math.PI) / 360)) * 0.98 + 6

      /** 按「当前视口尺寸」重新求全景取景。视口变化（窗口缩放 / 设备模拟切换）时会被调用。 */
      function computeFraming() {
        const viewW = Math.max(320, num(GLOBAL.innerWidth, 1920))
        const viewH = Math.max(240, num(GLOBAL.innerHeight, 1080))
        const aspect = viewW / viewH
        const safe = hudSafeInsets(viewW, viewH)
        const fitted = fitDistance(cornerPts, target, az, el, fov, aspect, safe, viewW, viewH)
        const dist = Number.isFinite(fitted) && fitted > 0 ? fitted : legacy
        return { az, el, dist, target, safe, viewW, viewH, aspect, fov, legacyDist: legacy }
      }

      let userMoved = false
      /** 重新求取景；apply=true 时把相机摆回全景（仅在用户没动过视角时由 autoRefit 调用）。 */
      overlay.refit = function (apply) {
        const f = computeFraming()
        overlay.framing = f
        // Keep the far end visible when a tall or narrow viewport fits the
        // plant beyond the default camera range, including OrbitControls zoom.
        if (cam && typeof cam.updateProjectionMatrix === 'function') {
          const far = f.dist * 1.6 + Math.hypot(x1 - x0, envelope.max.y - envelope.min.y, z1 - z0)
          if (cam.far < far) {
            cam.far = far
            cam.updateProjectionMatrix()
          }
        }
        const spec = plan && plan.spec
        if (spec) {
          spec.look = Object.assign({}, spec.look || {})
          spec.look.camera = { az: f.az, el: f.el, dist: f.dist }
        }
        const app = GLOBAL.factory
        if (app && app.home && typeof app.home === 'object') app.home.dist = f.dist
        if (app && app.controls && typeof app.controls === 'object') {
          // OrbitControls.update() 每帧把距离夹回 maxDistance，重新取景后必须一起放开
          const want = f.dist * 1.6
          if (!(app.controls.maxDistance >= want)) app.controls.maxDistance = want
        }
        if (apply) overlay.applyFraming(world.look && world.look.camera)
        return f
      }
      overlay.applyFraming = function (camera) {
        try {
          if (!camera || !camera.position || typeof camera.lookAt !== 'function') return false
          const f = overlay.framing
          camera.position.set(
            f.target.x + Math.sin(f.az) * Math.cos(f.el) * f.dist,
            f.target.y + Math.sin(f.el) * f.dist,
            f.target.z + Math.cos(f.az) * Math.cos(f.el) * f.dist,
          )
          camera.lookAt(f.target.x, f.target.y, f.target.z)
          return true
        } catch (e) {
          return false
        }
      }
      overlay.refit(false) // app.js 紧接着读 spec.look.camera 建 OrbitControls

      // 用户一旦手动拖动 / 滚轮，就不再自动重新取景（只更新 spec.look.camera 供下次复位）
      try {
        const cv = GLOBAL.document && typeof GLOBAL.document.getElementById === 'function' ? GLOBAL.document.getElementById('fs-canvas') : null
        if (cv && typeof cv.addEventListener === 'function') {
          const mark = function () { userMoved = true }
          cv.addEventListener('pointerdown', mark)
          cv.addEventListener('wheel', mark, { passive: true })
        }
      } catch (e) { /* 忽略 */ }

      /** 每帧调用：视口尺寸变了且用户没动过视角 → 重新求取景并摆回全景。 */
      overlay.autoRefit = function () {
        try {
          if (userMoved) return false
          const w = Math.max(320, num(GLOBAL.innerWidth, 1920))
          const h = Math.max(240, num(GLOBAL.innerHeight, 1080))
          const f = overlay.framing
          if (f && f.viewW === w && f.viewH === h) return false
          overlay.refit(true)
          return true
        } catch (e) {
          return false
        }
      }
    } catch (e) {
      warn(e)
    }

    /* -------------------------------------------------------------- 8. 实时数据驱动动画 */
    const sc = (plan && plan.spec && plan.spec.sglsConfig) || {}
    const source = sc.source || {}
    const grid = sc.grid || {}
    const load = sc.load || {}
    const caps = {
      windMW: Math.max(1e-6, num(source.wind && source.wind.installedMW, 120)),
      solarMW: Math.max(1e-6, num(source.solar && source.solar.pvACMW, 66.7)),
      exportMW: Math.max(1e-6, num(grid.exportMaxMW, 60)),
      importMW: Math.max(1e-6, num(grid.importMaxMW, 50)),
      chemMW: Math.max(1e-6, num(load.chemMW, 57.99)),
    }
    const GRID = ['electrolyzer', 'haber_bosch', 'nh3_storage']

    /* Issue #16：雾随相机距离等比缩放。
     * runtime/look.js 把雾写死成 near=260 / far=900，那是按 dist≈475 的默认取景标定的；
     * 全景取景为了让开左右 HUD 面板被拉到 730 以上之后，整座沙盘会落进雾里发灰。
     * 这里按「相机到场站中心距离」等比缩放 near / far（保持 260:900 的原始观感比例），
     * 用户缩放时观感一致。?clean=1（影片录制）时 app.js 自己改过雾，不动它。 */
    const FOG_NEAR_RATIO = 260 / 475
    const FOG_FAR_RATIO = 900 / 475
    let keepFog = false
    try {
      const q = GLOBAL.location && typeof GLOBAL.location.search === 'string' ? GLOBAL.location.search : ''
      keepFog = /[?&]clean=1\b/.test(q)
    } catch (e) { keepFog = false }
    overlay.fog = { keepFog, nearRatio: FOG_NEAR_RATIO, farRatio: FOG_FAR_RATIO, lastDist: 0 }
    function syncFog() {
      try {
        const look = world.look
        const cam = look && look.camera
        const fog = look && look.scene && look.scene.fog
        const f = overlay.framing
        if (keepFog || !cam || !cam.position || !fog || !f || !f.target) return
        const d = Math.hypot(cam.position.x - f.target.x, cam.position.y - f.target.y, cam.position.z - f.target.z)
        if (!(d > 1) || Math.abs(d - overlay.fog.lastDist) < 0.5) return
        overlay.fog.lastDist = d
        fog.near = d * FOG_NEAR_RATIO
        fog.far = d * FOG_FAR_RATIO
      } catch (e) { /* 忽略：雾只是观感，失败不影响主循环 */ }
    }

    // Lighting follows the simulation clock, including scenario jumps and midnight.
    const lighting = (sun, sky, ground, background, intensity, ambient, night) => ({
      sun: new T.Color(sun), sky: new T.Color(sky), ground: new T.Color(ground),
      background: new T.Color(background), intensity, ambient, night,
    })
    const night = lighting('#9cb6ed', '#adc6ef', '#887f95', '#53637b', 0.65, 0.86, 1)
    const dawn = lighting('#ffcf8f', '#e0e4f4', '#a89179', '#d7c6b4', 2.1, 0.76, 0)
    const day = lighting('#fff3da', '#dfe9f5', '#a8957a', '#e8e1d4', 4, 0.68, 0)
    const dusk = lighting('#ff9f74', '#c0c8e5', '#9a7780', '#c7988b', 1.9, 0.8, 0)
    const moonDir = [-0.55, 0.68, -0.45]
    const keys = [
      [0, night, moonDir], [5.5, night, moonDir],
      [6, dawn, [-0.94, 0.27, -0.28]], [8.5, dawn, [-0.73, 0.61, -0.3]],
      [9, day, [-0.65, 0.72, -0.36]], [12.5, day, [0, 0.94, -0.34]],
      [16, day, [0.65, 0.7, -0.3]], [16.5, dusk, [0.74, 0.61, -0.28]],
      [19, dusk, [0.94, 0.24, -0.24]], [19.5, night, moonDir], [24, night, moonDir],
    ].map(([hour, light, direction]) => ({ hour, light, dir: new T.Vector3(...direction).normalize() }))
    const look = world.look
    const sun = look && look.sun
    const hemi = look && look.hemi
    const scene = look && look.scene
    const sunDistance = sun ? sun.position.distanceTo(sun.target.position) : 0
    const sunDirection = new T.Vector3()
    let lastHour
    let nightLevel = 0

    function syncLighting(hour) {
      if (!Number.isFinite(hour)) return nightLevel
      const h = ((hour % 24) + 24) % 24
      if (h === lastHour) return nightLevel
      lastHour = h
      const right = keys.findIndex((key) => h < key.hour)
      const a = keys[right - 1], b = keys[right]
      const u = (h - a.hour) / (b.hour - a.hour)
      const f = u * u * (3 - 2 * u)
      const mix = (x, y) => x + (y - x) * f
      if (sun) {
        sunDirection.copy(a.dir).lerp(b.dir, f).normalize()
        sun.position.copy(sun.target.position).addScaledVector(sunDirection, sunDistance)
        sun.color.copy(a.light.sun).lerp(b.light.sun, f)
        sun.intensity = mix(a.light.intensity, b.light.intensity)
      }
      if (hemi) {
        hemi.color.copy(a.light.sky).lerp(b.light.sky, f)
        hemi.groundColor.copy(a.light.ground).lerp(b.light.ground, f)
        hemi.intensity = mix(a.light.ambient, b.light.ambient)
      }
      // Clean recordings keep their studio background and fog settings.
      if (!keepFog && scene) {
        if (scene.background && scene.background.isColor) scene.background.copy(a.light.background).lerp(b.light.background, f)
        if (scene.fog) scene.fog.color.copy(a.light.background).lerp(b.light.background, f)
      }
      nightLevel = mix(a.light.night, b.light.night)
      return nightLevel
    }

    let windowLevel = num(overlay.windowLevel, 0.22)
    let t = 0

    overlay.update = function (dt) {
      const step = Math.min(0.12, Math.max(0, num(dt, 0)))
      t += step
      if (typeof overlay.autoRefit === 'function') overlay.autoRefit()
      syncFog()
      const snap = readSnapshot()
      const darkness = syncLighting(snap && snap.hourOfDay)
      const windMW = num(snap && snap.windMW, 0)
      const solarMW = num(snap && snap.solarMW, 0)
      const gridExportMW = num(snap && snap.gridExportMW, 0)
      const gridImportMW = num(snap && snap.gridImportMW, 0)
      const extServed = num(snap && snap.externalServedMW, 0)
      const extLoad = num(snap && snap.externalLoadMW, 0)
      const chemServed = num(snap && snap.chemicalLoadServedMW, 0)
      const chemLoadMW = num(snap && snap.chemicalLoadMW, caps.chemMW)
      const busy = busyFraction(world, GRID)
      const chemRatio = snap ? clamp01(chemServed / Math.max(1e-6, chemLoadMW)) : clamp01(busy)

      // 输电光珠：外送翠绿 / 下网琥珀橙，流速与亮度跟实时功率
      for (const rec of overlay.powerLines) {
        let ratio = 0
        let color = null
        if (rec.kind === 'wind') ratio = clamp01(windMW / caps.windMW)
        else if (rec.kind === 'solar') ratio = clamp01(solarMW / caps.solarMW)
        else if (rec.kind === 'chem') ratio = clamp01(0.25 * chemRatio + 0.75 * busy)
        else if (rec.kind === 'export') {
          if (gridExportMW > 0.01) {
            ratio = clamp01(gridExportMW / caps.exportMW)
            color = '#3ddc97'
          } else if (gridImportMW > 0.01) {
            ratio = clamp01(gridImportMW / caps.importMW)
            color = '#f0a33c'
          } else {
            ratio = 0.03
            color = '#7fe3c4'
          }
        }
        try {
          rec.fx.update(t, ratio, color || undefined)
          const bead = rec.fx.beads && rec.fx.beads[0] // All beads share one material.
          if (bead) bead.material.emissiveIntensity *= 1 + 0.55 * darkness
        } catch (e) { warn(e) }
        rec.ratio = ratio
      }

      // 化工管廊指示环：随制氢 / 合成氨繁忙度流动
      const flow = clamp01(0.1 + 0.7 * Math.max(busy, chemRatio) + 0.1 * Math.sin(t * 0.8))
      for (const rec of overlay.pipeRacks) {
        try {
          rec.fx.update(t, flow)
          const ring = rec.fx.rings && rec.fx.rings[0] // Both pipes share one flow material.
          if (ring) ring.material.emissiveIntensity *= 1 + 0.45 * darkness
        } catch (e) { warn(e) }
        rec.flow = flow
      }

      // 受端园区窗户灯光：externalServedMW / externalLoadMW
      const target = extLoad > 0.01 ? clamp01(extServed / extLoad) : 0.18
      windowLevel += (target - windowLevel) * Math.min(1, step * 2.4)
      for (const bld of overlay.externalBuildings) {
        try {
          const flicker = 0.88 + 0.12 * Math.sin(t * 1.1 + bld.seed * 1.7)
          bld.winMat.emissiveIntensity = 0.05 + (2.35 + 0.95 * darkness) * windowLevel * flicker
        } catch (e) { warn(e) }
      }

      overlay.windowLevel = windowLevel
      overlay.t = t
      overlay.last = {
        windMW, solarMW, gridExportMW, gridImportMW, externalServedMW: extServed, externalLoadMW: extLoad,
        chemRatio, busy, windowLevel, flow,
        powerLines: overlay.powerLines.length, pipeRacks: overlay.pipeRacks.length,
      }
    }

    try { overlay.update(0) } catch (e) { warn(e) }

    return overlay
  }

  /* =====================================================================
   * 安装：幂等包装 FS.World（app.js 直接 new FS.World），并补 FS.createWorld 门面
   * ===================================================================*/
  const BaseWorld = FS.World

  class SglsWorld extends BaseWorld {
    constructor(look, plan, sim) {
      super(look, plan, sim)
      if (isSglsPlan(plan)) {
        try {
          createSglsEnhancement(this, plan)
        } catch (e) {
          warn(e)
        }
      }
    }
    update(dt, speed) {
      super.update(dt, speed)
      const ov = this.sglsOverlay
      if (ov && typeof ov.update === 'function') {
        try {
          ov.update(dt)
        } catch (e) {
          if (!this._sglsUpdateWarned) {
            this._sglsUpdateWarned = true
            warn(e)
          }
        }
      }
    }
  }
  SglsWorld.__sglsWorld = true
  SglsWorld.baseWorld = BaseWorld
  FS.World = SglsWorld

  /** 无头门面：接受 THREE.Scene 或 look（{ scene, fitSun?, tableColor? }）。 */
  function createWorld(sceneOrLook, plan, sim) {
    let look
    if (sceneOrLook && sceneOrLook.isScene) {
      look = { scene: sceneOrLook, fitSun: function () {}, tableColor: '#d9d1c2' }
    } else if (sceneOrLook && sceneOrLook.scene) {
      look = Object.create(sceneOrLook)
      if (typeof sceneOrLook.fitSun !== 'function') look.fitSun = function () {}
      if (look.tableColor == null) look.tableColor = '#d9d1c2'
    } else {
      return null
    }
    return new FS.World(look, plan, sim)
  }
  createWorld.__sglsFactory = true

  if (typeof FS.createWorld === 'function' && FS.createWorld.__sglsFactory !== true) {
    // 已存在别人的门面：保留它为 baseCreateWorld，包一层确保增强只做一次
    const original = FS.createWorld
    const wrapped = function (sceneOrLook, plan, sim) {
      const w = original.apply(FS, arguments)
      try {
        if (w && !w.sglsOverlay && isSglsPlan(plan)) createSglsEnhancement(w, plan)
      } catch (e) {
        warn(e)
      }
      return w
    }
    wrapped.__sglsFactory = true
    wrapped.baseCreateWorld = original
    FS.createWorld = wrapped
  } else if (typeof FS.createWorld !== 'function') {
    FS.createWorld = createWorld
  }

  FS.worldSgls = {
    version: VERSION,
    isSglsPlan,
    enhance: createSglsEnhancement,
    baseWorld: BaseWorld,
  }
})(typeof globalThis !== 'undefined' ? globalThis : this)
