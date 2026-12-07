/*
 * Issue #11：源网荷储 × 风光制氢制氨 × 对外传输 —— 自定义物料 / 能量 Token 造型
 *          与输电线 / 工业管廊流动特效（供 Issue #12 world-sgls.js 直接调用）
 *
 * 本文件是 runtime/kit.js 的“增量扩展”，不修改它：
 *   1. 以幂等包装方式扩展 FactorySkill.Kit.product(spec)：
 *        遇到 Kit.customShapes 里的 5 个自定义 shape 时，返回合并后的
 *        带顶点色 BufferGeometry（position / normal / color），可直接用于
 *        InstancedMesh；其余内置 shape 原样委托原 Kit.product。
 *   2. 提供 Kit.sglsFx.powerLine / Kit.sglsFx.pipeRack 两个特效构造器，
 *      返回 { group, update(t, ratio[, colorHex]) }，由渲染循环每帧调用。
 *
 * 自定义 shape（对应 src/spec.js 的 stages 与 docs/architecture.md §5.3）：
 *   energy_pulse  绿电能量包：绝缘底座 + 能量核心棱柱，color 区分风电青蓝 / 光伏金黄 / 母线翠绿
 *   h2_bundle     高压绿氢瓶组包：钢框托架 + 3 支并列高压储氢钢瓶 + 青色高压标识环
 *   n2_cylinder   高纯氮气钢瓶组：紧凑托盘 + 2×2 深蓝 / 灰黑工业氮气钢瓶 + 阀帽
 *   nh3_drum      低温液氨储运罐箱：ISO Tank 风格白色保温卧罐 + 金属框架 + 工业警示环带
 *   nh3_out       外输液氨集装罐箱：带绿色新能源徽标色带的外运罐箱
 *
 * 运行环境（与 src/sgls-energy.js 相同）
 *   浏览器：作为普通 <script> 内联执行（scripts/build.mjs 直接拼进单文件页面），
 *   因此文件内没有顶层 import / export，只通过 IIFE 挂到 globalThis.FactorySkill.Kit；
 *   前置条件不满足时直接 return，不抛错。Node 下可被 vm.runInContext 直接执行
 *   （tests/kit-tokens.test.mjs）。
 *
 * 几何体约定（与 runtime/kit.js 的产品几何体一致）
 *   - 1 单位 = 1 m；底部贴在 y = 0（min.y ≥ -0.02），可直接坐在传送带上；
 *   - 顶点色来自 spec.stages 的 color，材质用 vertexColors: true；
 *   - 缩放规则与内置 product 相同：几何尺寸 × (spec.scale || 1) × 1.2；
 *   - 全部非索引 BufferGeometry，属性只有 position / normal / color，可直接喂 InstancedMesh。
 *
 * 特效用法（Issue #12）
 *   const line = Kit.sglsFx.powerLine(root, [[x0, y0, z0], [x1, y1, z1]], { color: '#51d0e8' })
 *   line.update(t, powerRatio, '#51d0e8')      // t 秒；powerRatio 0~1 控制流速与亮度
 *   const rack = Kit.sglsFx.pipeRack(root, [[x0, 0, z0], [x1, 0, z1]], { height: 1.2 })
 *   rack.update(t, flowRatio)
 *   points 接受 THREE.Vector3 / {x,y,z} / [x,y,z] 三种写法；少于 2 个点时只返回空组，不抛错。
 */
;(function (root) {
  'use strict'
  if (!root.FactorySkill || !root.FactorySkill.Kit) return

  const K = root.FactorySkill.Kit
  const T = K.T || root.THREE
  if (!T || !T.BufferGeometryUtils || typeof K.group !== 'function') return

  /* ------------------------------------------------------------ 调色板 */
  // 只取 look.md 的“机器奶油白 + 单一 accent”体系里的中性工业色，产品色一律来自 spec.color。
  const PAL = {
    dark: '#2b2d31', // 石墨黑（绝缘底座、铭牌）
    frame: '#6b7178', // 工业框架灰
    deep: '#3a3d42', // 灰黑钢瓶
    steel: '#b9bfc4', // 不锈钢
    safety: '#e9b52f', // 安全警示黄
    white: '#eceff1', // 保温层白
    green: '#4f9a5b', // 新能源绿（外运徽标）
    cyan: '#2ec8c8', // 高压标识青
    copper: '#c27a3a', // 接线铜排
    cable: '#3a3f44', // 架空线 / 母线
  }

  const V3 = (x, y, z) => new T.Vector3(x, y, z)

  function clampNum(v, a, b) {
    return Number.isFinite(v) ? Math.max(a, Math.min(b, v)) : a
  }

  /** 尽最大努力得到一个合法 THREE.Color（坏字符串回落到兜底色，绝不抛错） */
  function asColor(v, fallback) {
    if (v && v.isColor) return v.clone()
    const c = new T.Color(fallback || '#c9cdd1')
    if (typeof v === 'string' && v) {
      try {
        const t = new T.Color()
        t.setStyle(v)
        if (Number.isFinite(t.r) && Number.isFinite(t.g) && Number.isFinite(t.b)) return t
      } catch (e) {
        /* 非法颜色串：用兜底色 */
      }
    }
    return c
  }

  /** 在 color（Color 或色串）与 hex 之间按 k 混合 */
  function mix(color, hex, k) {
    return asColor(color, '#ffffff').lerp(asColor(hex, '#ffffff'), clampNum(k, 0, 1))
  }

  /* -------------------------------------------------------- 造型构件 */
  const RBOX = (w, h, d, r) => {
    const rr = Math.min(r || 0, (w / 2) * 0.9, (h / 2) * 0.9, (d / 2) * 0.9)
    return rr > 0.004 ? new T.RoundedBoxGeometry(w, h, d, 2, rr) : new T.BoxGeometry(w, h, d)
  }
  const CYL = (r, h, seg) => new T.CylinderGeometry(r, r, h, seg || 16)
  const CONE = (r1, r2, h, seg) => new T.CylinderGeometry(r1, r2, h, seg || 16)
  const SPH = (r, w, h) => new T.SphereGeometry(r, w || 16, h || 10)

  /** 顶点色收集器：每个构件先转非索引、去多余属性、加 color，再合并 */
  function createBuilder() {
    const parts = []
    /**
     * @param {THREE.BufferGeometry} geo 构件几何体（会被转换，不会修改原对象）
     * @param {THREE.Color|string} color 顶点色
     * 位置 (x,y,z)、欧拉角 (rx,ry,rz)、缩放 (sx,sy,sz)，语义同 runtime/kit.js 的 product 内部 add
     */
    const add = (geo, color, x, y, z, rx, ry, rz, sx, sy, sz) => {
      const g = geo.index ? geo.toNonIndexed() : geo.clone()
      for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal') g.deleteAttribute(k)
      if (!g.attributes.normal) g.computeVertexNormals()
      const m = new T.Matrix4().compose(
        V3(x || 0, y || 0, z || 0),
        new T.Quaternion().setFromEuler(new T.Euler(rx || 0, ry || 0, rz || 0)),
        V3(sx == null ? 1 : sx, sy == null ? 1 : sy, sz == null ? 1 : sz),
      )
      g.applyMatrix4(m)
      const col = color && color.isColor ? color : new T.Color(color)
      const arr = new Float32Array(g.attributes.position.count * 3)
      for (let i = 0; i < arr.length; i += 3) {
        arr[i] = col.r
        arr[i + 1] = col.g
        arr[i + 2] = col.b
      }
      g.setAttribute('color', new T.BufferAttribute(arr, 3))
      parts.push(g)
      return g
    }
    return { add, parts }
  }

  /** 合并 + 缩放 + 包围盒；返回带 position / normal / color 的非索引几何体 */
  function finishGeometry(builder, def) {
    if (!builder.parts.length) throw new Error('kit-tokens: 几何体为空')
    const geo = T.BufferGeometryUtils.mergeGeometries(builder.parts, false)
    if (!geo) throw new Error('kit-tokens: BufferGeometryUtils.mergeGeometries 失败')
    const sc = (Number.isFinite(def && def.scale) ? def.scale : 1) * 1.2
    if (Math.abs(sc - 1) > 1e-9) geo.scale(sc, sc, sc)
    geo.computeBoundingBox()
    geo.computeBoundingSphere()
    return geo
  }

  /* --------------------------------------------------- 五个自定义造型 */
  // 每个造型都以 y = 0 为底面建模，最终统一乘 scale。

  /** 绿电能量包：绝缘底座 + 六棱能量核心 + 接线铜耳（color 区分风电 / 光伏 / 母线） */
  function buildEnergyPulse(def) {
    const c0 = asColor(def.color, '#e8b64c')
    const shell = mix(c0, '#1b1d20', 0.2) // 核心外壳：略压暗，保留色相
    const glow = mix(c0, '#ffffff', 0.55) // 高亮环带
    const b = createBuilder()
    const A = b.add
    // 绝缘底座与面板
    A(RBOX(0.46, 0.05, 0.46, 0.012), PAL.dark, 0, 0.025, 0)
    A(RBOX(0.4, 0.02, 0.4, 0.008), PAL.steel, 0, 0.06, 0)
    // 六棱能量核心
    A(CONE(0.15, 0.15, 0.24, 6), shell, 0, 0.18, 0, 0, Math.PI / 6, 0)
    // 核心高亮环带（能量满格即整圈点亮）
    A(CONE(0.157, 0.157, 0.045, 6), glow, 0, 0.205, 0, 0, Math.PI / 6, 0)
    // 顶盖与顶针
    A(CONE(0.1, 0.1, 0.03, 6), PAL.steel, 0, 0.315, 0, 0, Math.PI / 6, 0)
    A(CYL(0.022, 0.05, 10), PAL.copper, 0, 0.355, 0)
    // 四角螺栓座
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) A(RBOX(0.05, 0.03, 0.05, 0.006), PAL.frame, sx * 0.185, 0.075, sz * 0.185)
    // 两侧接线耳（贴到底座边缘，控制总宽 ≤ 0.6 m，能落在 0.7 m 输送带上）
    for (const sx of [-1, 1]) {
      A(RBOX(0.06, 0.05, 0.03, 0.006), PAL.copper, sx * 0.235, 0.1, 0)
      A(CYL(0.012, 0.05, 8), PAL.copper, sx * 0.26, 0.1, 0, 0, 0, Math.PI / 2)
    }
    return finishGeometry(b, def)
  }

  /** 高压绿氢瓶组包：钢框托架 + 3 支并列卧式高压钢瓶 + 青色高压标识环 */
  function buildH2Bundle(def) {
    const c0 = asColor(def.color, '#7fb2e5')
    const cap = mix(c0, '#1b1d20', 0.4)
    const b = createBuilder()
    const A = b.add
    // 托架：底板 + 两侧立板（0.04~0.21 m）+ 顶部横撑
    A(RBOX(0.5, 0.04, 0.38, 0.01), PAL.frame, 0, 0.02, 0)
    for (const sx of [-1, 1]) A(RBOX(0.03, 0.17, 0.32, 0.006), PAL.steel, sx * 0.235, 0.125, 0)
    A(RBOX(0.46, 0.03, 0.06, 0.008), PAL.safety, 0, 0.19, 0)
    // 3 支并列钢瓶（沿 x 轴卧放）
    for (let i = 0; i < 3; i++) {
      const z = -0.1 + i * 0.1
      A(CYL(0.068, 0.44, 18), c0, 0, 0.115, z, 0, 0, Math.PI / 2)
      // 青色高压标识环（两端各一道）
      A(CYL(0.073, 0.026, 18), PAL.cyan, 0.12, 0.115, z, 0, 0, Math.PI / 2)
      A(CYL(0.073, 0.026, 18), PAL.cyan, -0.12, 0.115, z, 0, 0, Math.PI / 2)
      // 端头封盖与阀件
      A(CYL(0.045, 0.03, 12), cap, 0.235, 0.115, z, 0, 0, Math.PI / 2)
      A(RBOX(0.05, 0.05, 0.05, 0.008), PAL.steel, -0.235, 0.115, z)
      A(CYL(0.014, 0.06, 8), PAL.copper, -0.235, 0.16, z)
    }
    return finishGeometry(b, def)
  }

  /** 高纯氮气钢瓶组：紧凑托盘 + 2×2 深蓝 / 灰黑钢瓶 + 护圈阀帽 */
  function buildN2Cylinder(def) {
    const c0 = asColor(def.color, '#9fb3c8')
    const deep = PAL.deep
    const b = createBuilder()
    const A = b.add
    // 托盘（木托 + 钢边）
    A(RBOX(0.46, 0.04, 0.46, 0.008), '#9a7b55', 0, 0.02, 0)
    A(RBOX(0.48, 0.02, 0.48, 0.004), PAL.frame, 0, 0.045, 0)
    // 2×2 钢瓶：前排（+z）深蓝、后排（-z）灰黑
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      const x = sx * 0.115
      const z = sz * 0.115
      const col = sz > 0 ? c0 : deep
      A(CYL(0.055, 0.26, 14), col, x, 0.17, z)
      // 瓶肩护圈
      A(CYL(0.058, 0.02, 14), PAL.steel, x, 0.3, z)
      // 阀杆与阀帽
      A(CYL(0.022, 0.05, 10), PAL.frame, x, 0.335, z)
      A(RBOX(0.042, 0.022, 0.042, 0.005), PAL.steel, x, 0.36, z)
      // 瓶身色带
      A(CYL(0.057, 0.018, 14), mix(col, '#ffffff', 0.35), x, 0.24, z)
    }
    return finishGeometry(b, def)
  }

  /** 低温液氨储运罐箱（ISO Tank）：白色保温卧罐 + 金属框架 + 警示环带 */
  function buildNh3Drum(def) {
    const c0 = asColor(def.color, '#a9d6e8')
    const shell = mix(c0, '#ffffff', 0.55)
    const b = createBuilder()
    const A = b.add
    const FR = PAL.frame
    // 底部纵梁 + 横梁
    for (const sz of [-1, 1]) A(RBOX(0.46, 0.04, 0.04, 0.006), FR, 0, 0.02, sz * 0.15)
    for (const sx of [-1, 1]) A(RBOX(0.04, 0.04, 0.34, 0.006), FR, sx * 0.21, 0.02, 0)
    // 四角立柱（0.04~0.28 m）与顶部纵梁
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) A(RBOX(0.03, 0.24, 0.03, 0.005), FR, sx * 0.205, 0.16, sz * 0.145)
    for (const sz of [-1, 1]) A(RBOX(0.42, 0.03, 0.03, 0.005), FR, 0, 0.25, sz * 0.145)
    // 鞍座（把卧罐架在底框上）
    for (const sx of [-1, 1]) A(RBOX(0.05, 0.07, 0.22, 0.006), FR, sx * 0.12, 0.075, 0)
    // 白色保温卧罐（筒身 + 两端封头）
    A(CYL(0.108, 0.36, 22), shell, 0, 0.16, 0, 0, 0, Math.PI / 2)
    for (const sx of [-1, 1]) A(SPH(0.108, 18, 12), shell, sx * 0.18, 0.16, 0, 0, 0, 0, 0.5, 1, 1)
    // 保温环与工业警示环带
    for (const x of [-0.1, 0.1]) A(CYL(0.112, 0.018, 22), mix(shell, '#b6c2c8', 0.35), x, 0.16, 0, 0, 0, Math.PI / 2)
    A(CYL(0.113, 0.05, 22), PAL.safety, 0, 0.16, 0, 0, 0, Math.PI / 2)
    // 侧面铭牌与顶部人孔
    A(RBOX(0.12, 0.05, 0.01, 0.003), PAL.dark, -0.04, 0.16, 0.112)
    A(CYL(0.032, 0.03, 12), PAL.steel, 0.05, 0.272, 0)
    return finishGeometry(b, def)
  }

  /** 外输液氨集装罐箱：绿色新能源徽标色带 + 箱式框架的外运罐箱 */
  function buildNh3Out(def) {
    const c0 = asColor(def.color, '#c49a63')
    const shell = mix(c0, '#f3f5f6', 0.62)
    const b = createBuilder()
    const A = b.add
    const FR = PAL.deep
    // 集装箱底框 / 顶框 / 四角立柱
    for (const sz of [-1, 1]) {
      A(RBOX(0.5, 0.035, 0.035, 0.005), FR, 0, 0.018, sz * 0.16)
      A(RBOX(0.5, 0.03, 0.03, 0.005), FR, 0, 0.33, sz * 0.16)
    }
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) A(RBOX(0.035, 0.31, 0.035, 0.005), FR, sx * 0.235, 0.19, sz * 0.16)
    // 卧罐筒身与封头
    A(CYL(0.1, 0.38, 22), shell, 0, 0.19, 0, 0, 0, Math.PI / 2)
    for (const sx of [-1, 1]) A(SPH(0.1, 18, 12), shell, sx * 0.19, 0.19, 0, 0, 0, 0, 0.5, 1, 1)
    // 鞍座（0.035~0.125 m）
    for (const sx of [-1, 1]) A(RBOX(0.06, 0.09, 0.24, 0.008), PAL.frame, sx * 0.12, 0.08, 0)
    // 绿色新能源徽标色带（两侧各一条）
    for (const sz of [-1, 1]) A(RBOX(0.07, 0.17, 0.012, 0.003), PAL.green, 0.13, 0.19, sz * 0.108)
    // 工业警示环带
    A(CYL(0.104, 0.045, 22), PAL.safety, -0.07, 0.19, 0, 0, 0, Math.PI / 2)
    // 端部阀箱
    A(RBOX(0.06, 0.08, 0.08, 0.008), PAL.steel, -0.245, 0.2, 0)
    return finishGeometry(b, def)
  }

  /* ------------------------------------------- 包装 Kit.product（幂等） */
  const BUILDERS = {
    energy_pulse: buildEnergyPulse,
    h2_bundle: buildH2Bundle,
    n2_cylinder: buildN2Cylinder,
    nh3_drum: buildNh3Drum,
    nh3_out: buildNh3Out,
  }
  const CUSTOM_SHAPES = ['energy_pulse', 'h2_bundle', 'n2_cylinder', 'nh3_drum', 'nh3_out']

  // 自定义几何体缓存：与 runtime/kit.js 的 prodGeo 一样按 def 的 JSON 键复用
  const customCache = new Map()

  if (typeof K.product === 'function' && !K.product.__sglsTokens) {
    const baseProduct = K.product
    const wrapped = function product(def) {
      const shape = def && def.shape
      if (shape && Object.prototype.hasOwnProperty.call(BUILDERS, shape)) {
        const key = JSON.stringify(def)
        let geo = customCache.get(key)
        if (!geo) {
          geo = BUILDERS[shape](def)
          customCache.set(key, geo)
        }
        return geo
      }
      return baseProduct(def)
    }
    wrapped.__sglsTokens = true // 重复加载时不再包裹第二层
    wrapped.baseProduct = baseProduct
    K.product = wrapped
  }

  K.customShapes = CUSTOM_SHAPES.slice()
  K.isCustomShape = (shape) => CUSTOM_SHAPES.indexOf(shape) >= 0

  /* --------------------------------------------------- 路径与流动特效 */
  /** 把三种写法归一到 THREE.Vector3 数组；非法点丢弃 */
  function cleanPoints(points) {
    const out = []
    if (!points || typeof points.length !== 'number') return out
    for (let i = 0; i < points.length; i++) {
      const p = points[i]
      let v = null
      if (p && p.isVector3) v = p.clone()
      else if (Array.isArray(p) && p.length >= 3) v = V3(Number(p[0]), Number(p[1]), Number(p[2]))
      else if (p && typeof p === 'object') v = V3(Number(p.x), Number(p.y), Number(p.z))
      if (!v || !Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) continue
      if (out.length && out[out.length - 1].distanceToSquared(v) < 1e-10) continue
      out.push(v)
    }
    return out
  }

  /** 带弧垂的折线：每跨按 sin 曲线下垂，最多下垂 span×0.12 或 opts.sag */
  function saggedPath(points, sagMax) {
    const out = []
    for (let i = 0; i < points.length - 1; i++) {
      const a = points[i]
      const b = points[i + 1]
      const len = a.distanceTo(b)
      const drop = Math.min(sagMax, len * 0.12)
      const steps = len > 0.05 ? 8 : 1
      for (let s = 0; s < steps; s++) {
        const u = s / steps
        const p = a.clone().lerp(b, u)
        p.y -= Math.sin(u * Math.PI) * drop
        out.push(p)
      }
    }
    out.push(points[points.length - 1].clone())
    return out
  }

  /** 沿折线等距参数化：at(u) 取点，dir(u) 取单位切线 */
  function makePath(points) {
    const cum = [0]
    for (let i = 1; i < points.length; i++) cum.push(cum[i - 1] + points[i].distanceTo(points[i - 1]))
    const total = cum[cum.length - 1]
    const segIndex = (u) => {
      const t = clampNum(u, 0, 1) * total
      let i = 1
      while (i < cum.length - 1 && cum[i] < t) i++
      return { i, t }
    }
    const at = (u) => {
      if (!(total > 1e-6)) return points[0].clone()
      const { i, t } = segIndex(u)
      const a = points[i - 1]
      const b = points[i]
      const seg = cum[i] - cum[i - 1]
      return a.clone().lerp(b, seg > 1e-9 ? (t - cum[i - 1]) / seg : 0)
    }
    const dir = (u) => {
      if (!(total > 1e-6)) return V3(1, 0, 0)
      const { i } = segIndex(u)
      const d = points[i].clone().sub(points[i - 1])
      const len = d.length()
      return len > 1e-9 ? d.multiplyScalar(1 / len) : V3(1, 0, 0)
    }
    return { points, cum, total, at, dir }
  }

  /** 水平面内的法向（用于并排双线 / 双管 / 支架横担） */
  function horizPerp(dir) {
    const p = V3(-dir.z, 0, dir.x)
    return p.lengthSq() > 1e-12 ? p.normalize() : V3(0, 0, 1)
  }

  /** 沿折线逐点做水平偏移（并行母线 / 第二根电缆用） */
  function offsetPolyline(points, k) {
    return points.map((p, i) => {
      const a = points[Math.max(0, i - 1)]
      const b = points[Math.min(points.length - 1, i + 1)]
      const d = V3(b.x - a.x, 0, b.z - a.z)
      const perp = d.lengthSq() > 1e-12 ? V3(-d.z, 0, d.x).normalize() : V3(0, 0, 1)
      return p.clone().addScaledVector(perp, k)
    })
  }

  /** 两点之间的一根圆柱（电缆段 / 管段 / 横担） */
  function tube(parent, a, b, radius, mat, seg) {
    const d = b.clone().sub(a)
    const len = d.length()
    if (!(len > 1e-6)) return null
    const m = new T.Mesh(new T.CylinderGeometry(radius, radius, len, seg || 6), mat)
    m.position.copy(a).add(b).multiplyScalar(0.5)
    m.quaternion.setFromUnitVectors(V3(0, 1, 0), d.multiplyScalar(1 / len))
    m.castShadow = true
    m.receiveShadow = true
    parent.add(m)
    return m
  }

  /* --------------------------------------------- 输电线 / 母线桥架特效 */
  /**
   * 架空电缆 / 母线桥架 + 沿路径流动的发光能量光珠。
   * @param {THREE.Object3D} parent
   * @param {Array} points 电线所在高度的折点（Vector3 / {x,y,z} / [x,y,z]）
   * @param {object} opts { color, cableColor, towerColor, radius, gap, sag, beads, beadRadius, height }
   * @returns {{ group: THREE.Group, update(t:number, powerRatio:number, colorHex?:string): object }}
   */
  function powerLine(parent, points, opts) {
    const o = opts || {}
    const g = K.group(parent)
    const pts = cleanPoints(points)
    const out = { group: g }
    out.update = () => out
    if (pts.length < 2) return out

    const glowColor = asColor(o.color, '#8fe3c8')
    // height：给“地面走向点”统一抬升到电缆高度（不填则视 points 已是电缆所在高度）
    if (Number.isFinite(o.height) && o.height) for (const p of pts) p.y += o.height
    const radius = Number.isFinite(o.radius) ? Math.max(0.004, o.radius) : 0.014
    const gap = Number.isFinite(o.gap) ? Math.max(0, o.gap) : 0.07
    const sagMax = Number.isFinite(o.sag) ? Math.max(0, o.sag) : 0.45
    const beadCount = Math.max(1, Math.min(32, Math.round(Number.isFinite(o.beads) ? o.beads : 8)))
    const beadRadius = Number.isFinite(o.beadRadius) ? Math.max(0.008, o.beadRadius) : 0.05

    // ---- 杆塔 / 母线桥架支柱：只在电线有高度（y ≥ 0.3）时立塔
    const towerMat = K.metal(o.towerColor || PAL.frame, 0.42)
    const insulatorMat = K.paint(PAL.white, 0.45)
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]
      if (p.y < 0.3) continue
      const prev = pts[Math.max(0, i - 1)]
      const next = pts[Math.min(pts.length - 1, i + 1)]
      const perp = horizPerp(next.clone().sub(prev))
      // 四腿塔身
      for (let sx = -1; sx <= 1; sx += 2) for (let sz = -1; sz <= 1; sz += 2) {
        K.box(g, 0.05, Math.max(0.2, p.y - 0.14), 0.05, towerMat, p.x + sx * 0.17, 0, p.z + sz * 0.17, { r: 0.01 })
      }
      // 横担（垂直路径方向）
      const armY = Math.max(0.1, p.y - 0.14)
      tube(g, V3(p.x, armY, p.z).addScaledVector(perp, 0.34), V3(p.x, armY, p.z).addScaledVector(perp, -0.34), 0.028, towerMat, 8)
      // 绝缘子串：横担到导线
      for (let s = -1; s <= 1; s += 2) {
        const at = V3(p.x, 0, p.z).addScaledVector(perp, s * (gap + 0.05))
        at.y = armY
        tube(g, at, V3(at.x, p.y, at.z), 0.026, insulatorMat, 8)
      }
    }

    // ---- 导线：主电缆（带弧垂）+ 并行第二根母线
    const pathPts = saggedPath(pts, sagMax)
    const cableMat = K.metal(o.cableColor || PAL.cable, 0.5)
    const drawCable = (arr) => {
      for (let i = 0; i < arr.length - 1; i++) tube(g, arr[i], arr[i + 1], radius, cableMat, 6)
    }
    drawCable(pathPts)
    if (gap > 0) drawCable(offsetPolyline(pathPts, gap))

    // ---- 流动光珠（live 组，不会被 K.freeze 合并）
    const path = makePath(pathPts)
    const live = K.live(K.group(g))
    const beadMat = new T.MeshStandardMaterial({
      color: '#0d0f10',
      emissive: glowColor.clone(),
      emissiveIntensity: 1.2,
      roughness: 0.4,
      metalness: 0,
    })
    const beadGeo = SPH(beadRadius, 10, 8)
    const beads = []
    for (let i = 0; i < beadCount; i++) {
      const m = new T.Mesh(beadGeo, beadMat)
      m.userData.keep = true // 即便被外部 freeze 也保留独立网格
      m.castShadow = false
      live.add(m)
      beads.push(m)
    }

    out.beads = beads
    out.path = path
    out.length = path.total
    out.update = function (t, powerRatio, colorHex) {
      const tt = Number.isFinite(t) ? t : 0
      const pr = clampNum(powerRatio == null ? 0.5 : powerRatio, 0, 1)
      if (typeof colorHex === 'string' && colorHex) beadMat.emissive.set(colorHex)
      else beadMat.emissive.copy(glowColor)
      beadMat.emissiveIntensity = 0.2 + 2.3 * pr
      const speed = 0.04 + 0.42 * pr // 路径宽度/秒
      const scale = 0.45 + 0.95 * pr
      const visible = pr > 0.002
      for (let i = 0; i < beads.length; i++) {
        const u = (((tt * speed + i / beads.length) % 1) + 1) % 1
        const p = path.at(u)
        beads[i].position.copy(p)
        beads[i].scale.setScalar(scale)
        beads[i].visible = visible
      }
      return out
    }
    out.update(0, 0.5)
    return out
  }

  /* ------------------------------------------- 工业化工管廊（双管）特效 */
  /**
   * 双管工业化工管廊：支架 + 管卡 + 沿管道流动的指示环。
   * @param {THREE.Object3D} parent
   * @param {Array} points 地面走向点（Vector3 / {x,y,z} / [x,y,z]）；y 接近 0 时按 opts.height 抬升
   * @param {object} opts { height, gap, colorA, colorB, flowColor, rings, span }
   * @returns {{ group: THREE.Group, update(t:number, flowRatio:number): object }}
   */
  function pipeRack(parent, points, opts) {
    const o = opts || {}
    const g = K.group(parent)
    const out = { group: g }
    out.update = () => out
    const raw = cleanPoints(points)
    if (raw.length < 2) return out

    // 输入点全在地面附近 → 统一抬到管廊高度；否则视为已给三维走向
    const lift = Number.isFinite(o.height) ? Math.max(0.2, o.height) : 1.2
    const elevated = raw.some((p) => Math.abs(p.y) > 0.05)
    const pts = elevated ? raw : raw.map((p) => V3(p.x, lift, p.z))

    const gap = Number.isFinite(o.gap) ? Math.max(0, o.gap) : 0.09
    const span = Number.isFinite(o.span) ? Math.max(0.5, o.span) : 4
    const rA = 0.055
    const rB = 0.045
    const flowColor = asColor(o.flowColor, '#4fd6c0')

    const steelA = K.metal(o.colorA || '#9aa3aa', 0.35)
    const steelB = K.metal(o.colorB || '#7f8992', 0.4)
    const supportMat = K.metal(PAL.frame, 0.45)
    const clampMat = K.metal('#d0d5d9', 0.32)

    // ---- 管段 + 支架
    const supportAt = (p, dir) => {
      const perp = horizPerp(dir)
      const y = p.y
      if (y < 0.25) return
      // 两根立柱 + 横担
      for (let s = -1; s <= 1; s += 2) {
        const base = V3(p.x, 0, p.z).addScaledVector(perp, s * (gap + 0.16))
        K.box(g, 0.06, y - 0.05, 0.06, supportMat, base.x, 0, base.z, { r: 0.01 })
      }
      tube(g, V3(p.x, y - 0.06, p.z).addScaledVector(perp, gap + 0.22), V3(p.x, y - 0.06, p.z).addScaledVector(perp, -(gap + 0.22)), 0.035, supportMat, 8)
      // 管卡
      for (let s = -1; s <= 1; s += 2) {
        const c = V3(p.x, y, p.z).addScaledVector(perp, s * gap)
        K.box(g, 0.06, 0.05, 0.06, clampMat, c.x, y - 0.1, c.z, { r: 0.008 })
      }
    }

    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i]
      const b = pts[i + 1]
      const d = b.clone().sub(a)
      const perp = horizPerp(d)
      for (let s = -1; s <= 1; s += 2) {
        const off = perp.clone().multiplyScalar(s * gap)
        tube(g, a.clone().add(off), b.clone().add(off), s < 0 ? rA : rB, s < 0 ? steelA : steelB, 12)
      }
      // 每跨至少一个中间支架
      const segLen = d.length()
      const n = Math.max(1, Math.ceil(segLen / span))
      for (let k = 0; k < n; k++) {
        const u = (k + 0.5) / n
        const p = a.clone().lerp(b, u)
        supportAt(p, d)
      }
    }
    // 两端也加支架
    supportAt(pts[0], pts[1].clone().sub(pts[0]))
    supportAt(pts[pts.length - 1], pts[pts.length - 1].clone().sub(pts[pts.length - 2]))

    // ---- 流动指示环（live 组）
    const path = makePath(pts)
    const live = K.live(K.group(g))
    const ringMat = new T.MeshStandardMaterial({
      color: '#0f1112',
      emissive: flowColor.clone(),
      emissiveIntensity: 1.2,
      roughness: 0.45,
      metalness: 0,
    })
    const ringCount = Math.max(1, Math.min(24, Math.round(Number.isFinite(o.rings) ? o.rings : 7)))
    const geoA = new T.TorusGeometry(rA + 0.014, 0.012, 8, 16)
    const geoB = new T.TorusGeometry(rB + 0.014, 0.011, 8, 16)
    const rings = []
    for (let i = 0; i < ringCount; i++) {
      for (let s = -1; s <= 1; s += 2) {
        const m = new T.Mesh(s < 0 ? geoA : geoB, ringMat)
        m.userData.keep = true
        m.castShadow = false
        m.userData.side = s
        live.add(m)
        rings.push(m)
      }
    }

    out.rings = rings
    out.path = path
    out.length = path.total
    out.update = function (t, flowRatio) {
      const tt = Number.isFinite(t) ? t : 0
      const fr = clampNum(flowRatio == null ? 0.5 : flowRatio, 0, 1)
      ringMat.emissiveIntensity = 0.18 + 2.2 * fr
      const speed = 0.03 + 0.3 * fr
      const visible = fr > 0.002
      const perRing = ringCount
      for (let i = 0; i < rings.length; i++) {
        const idx = i % perRing
        const u = (((tt * speed + idx / perRing) % 1) + 1) % 1
        const p = path.at(u)
        const d = path.dir(u)
        const perp = horizPerp(d)
        const off = perp.multiplyScalar(rings[i].userData.side * gap)
        rings[i].position.copy(p).add(off)
        rings[i].quaternion.setFromUnitVectors(V3(0, 0, 1), d)
        rings[i].visible = visible
      }
      return out
    }
    out.update(0, 0.5)
    return out
  }

  /* ---------------------------------------------------------- 对外挂载 */
  const FX = {
    powerLine,
    pipeRack,
    version: 1,
  }
  K.sglsFx = FX
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this)
