/*
 * 自定义 3D 微缩设备（Issue #10）
 *
 *   haber_reactor   哈伯-博施合成氨反应塔 + 合成气循环压缩机 + 卧式氨冷凝器
 *   nh3_cryo_tank   -33 ℃ 低温液氨立式拱顶双壁储罐（围堰 / 盘梯 / 外输泵撬）
 *   export_terminal 对外传输双通道枢纽：绿氨装车外输 + 绿电高压外送与受端负荷
 *
 * 契约见 docs/architecture.md §8.5（尺寸、entry、anim 状态映射）。
 * 尺寸是造型缩比（约 1:25），只服务镜头与布局，不参与 DES 计算。
 *
 * 运行环境
 *   - 浏览器：作为普通 <script> 内联执行（scripts/build.mjs 直接拼进单文件页面），
 *     因此本文件**没有**顶层 import / export；只通过 IIFE 取全局 FactorySkill.Kit。
 *   - Node：可在 vm 里跟 vendor/three.bundle.js + runtime/kit.js 一起加载做回归测试。
 *   - 没有 Kit（Node 无头校验、des.js 单独跑）时整段安全跳过。
 *
 * 造型约定
 *   - 静态件一律交给 K.finish 合并；只有会动的部件挂在 K.live 组下。
 *   - 不使用 K.panel / K.screenMat / K.conveyor / K.person：它们依赖 document 或
 *     FS.rng，在无头校验里不可用；HMI 屏改用自发光平板。
 *   - 所有构件都落在地面或与已落地的构件相连，不留悬空件；不用纯白材质防过曝。
 */
;(function (root) {
  'use strict'

  if (!root.FactorySkill || !root.FactorySkill.Kit) return // Node 无头校验：没有 Kit 直接跳过

  const FS = root.FactorySkill
  const K = FS.Kit
  const T = K.T
  const V = K.V
  const TAU = Math.PI * 2
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v))

  /**
   * 读取 SGLS.latestSnapshot 的一个字段（由 HUD 每帧写入）。
   * 允许快照是对象或返回对象的函数；缺字段、非数值、取用抛错一律回退为 null。
   */
  function snapshotValue(field) {
    try {
      const S = root.FactorySkill && root.FactorySkill.SGLS
      if (!S) return null
      let snap = S.latestSnapshot
      if (typeof snap === 'function') snap = snap()
      if (!snap || typeof snap !== 'object') return null
      const v = snap[field]
      return Number.isFinite(v) ? v : null
    } catch (e) {
      return null
    }
  }
  /** 110 kV 出线外送功率（MW）；没有快照时按 0 处理 */
  function gridExportMW() {
    const v = snapshotValue('gridExportMW')
    return v == null ? 0 : Math.max(0, v)
  }

  /* ------------------------------------------------------------ 通用构件 */

  const _axisZ = new T.Vector3(0, 0, 1)

  /** 任意两点之间的杆件：桁架、扶手、管道、导线都用它（a/b 为 [x, y, z]） */
  function strut(g, a, b, t, mat) {
    const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2]
    const L = Math.hypot(dx, dy, dz)
    if (L < 1e-4) return null
    const m = K.mesh(g, K.boxGeo(t, t, L, 0.002), mat, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2)
    m.quaternion.setFromUnitVectors(_axisZ, new T.Vector3(dx / L, dy / L, dz / L))
    return m
  }

  /** 水平圆环操作平台：格栅盘面 + 内外圈梁 + 立柱扶手 + 塔体斜撑 */
  function ringDeck(g, cx, cz, y, rIn, rOut, deckMat, railMat, seg = 16) {
    const rm = (rIn + rOut) / 2
    const bw = rOut - rIn
    for (let i = 0; i < seg; i++) {
      const a = (i / seg) * TAU
      const wS = (TAU * rm) / seg - 0.02
      K.box(g, wS, 0.08, bw, deckMat, cx + Math.cos(a) * rm, y, cz + Math.sin(a) * rm, { r: 0.01, ry: Math.PI / 2 - a })
    }
    K.tor(g, rOut - 0.04, 0.035, deckMat, cx, y + 0.04, cz, { rx: Math.PI / 2 })
    K.tor(g, rIn + 0.04, 0.035, deckMat, cx, y + 0.04, cz, { rx: Math.PI / 2 })
    const nPost = Math.max(8, Math.round(seg * 0.85))
    for (let i = 0; i < nPost; i++) {
      const a = (i / nPost) * TAU
      K.cyl(g, 0.022, 1.0, railMat, cx + Math.cos(a) * (rOut - 0.07), y + 0.08, cz + Math.sin(a) * (rOut - 0.07), { seg: 6 })
    }
    K.tor(g, rOut - 0.07, 0.02, railMat, cx, y + 1.06, cz, { rx: Math.PI / 2 })
    K.tor(g, rOut - 0.07, 0.016, railMat, cx, y + 0.6, cz, { rx: Math.PI / 2 })
    // 斜撑：外缘落到塔体上，平台不靠空气托着
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * TAU + 0.26
      strut(g, [cx + Math.cos(a) * (rIn - 0.06), y - 0.5, cz + Math.sin(a) * (rIn - 0.06)],
        [cx + Math.cos(a) * (rOut - 0.09), y - 0.02, cz + Math.sin(a) * (rOut - 0.09)], 0.045, deckMat)
    }
  }

  /** 直爬梯：默认贴在 -z 面（ry 可转向），从 y0 到 y1 */
  function ladder(g, cx, cz, y0, y1, wd, mat, railMat, ry = 0) {
    const grp = K.group(g, cx, y0, cz)
    grp.rotation.y = ry
    const H = y1 - y0
    for (const s of [-1, 1]) K.cyl(grp, 0.022, H, railMat, (s * wd) / 2, 0, 0, { seg: 6 })
    const n = Math.max(2, Math.round(H / 0.3))
    for (let i = 1; i < n; i++) K.box(grp, wd, 0.028, 0.028, mat, 0, (i * H) / n, 0)
  }

  /** 悬垂导线：按抛物线挠度分段，返回采样点（能量脉冲沿同一曲线走） */
  function sagPoint(a, b, sag, u) {
    return [
      a[0] + (b[0] - a[0]) * u,
      a[1] + (b[1] - a[1]) * u - sag * 4 * u * (1 - u),
      a[2] + (b[2] - a[2]) * u,
    ]
  }
  function wire(g, a, b, sag, t, mat, seg = 10) {
    for (let i = 0; i < seg; i++) strut(g, sagPoint(a, b, sag, i / seg), sagPoint(a, b, sag, (i + 1) / seg), t, mat)
  }

  /* ===================================================================
   * 1. haber_reactor —— 哈伯-博施合成氨反应塔 + 合成气压缩机 + 氨冷凝器
   *    4.5 × 3.0 × 7.5，entry (0, 0.9, -1.6)
   * =================================================================*/
  K.def('haber_reactor', (o) => {
    const w = 4.5, d = 3.0, h = 7.5
    const g = new T.Group()
    const M = K.M()
    const body = K.paint(o.color || K.C.cream, 0.62) // 保温层外护
    const acc = K.paint(o.accent || '#d9772f', 0.45)
    const steel = K.metal('#b6bdc3', 0.3) // 高压厚壁壳体
    const frame = K.paint('#454b52', 0.6) // 钢结构
    const railM = K.paint(K.C.safety, 0.5)
    const concrete = K.paint('#c7c1b3', 0.9)

    const tx = -0.75 // 合成塔轴心 x
    const tz = 0
    const R = 0.86 // 塔体外半径
    const yBase = 0.56 // 筒体起点
    const yTop = 6.2 // 拱顶起点

    /* ---- 基础与塔体 ---- */
    K.cyl(g, 1.02, 0.14, concrete, tx, 0, tz, { seg: 30 })
    K.cyl(g, 0.78, 0.42, frame, tx, 0.14, tz, { seg: 28 }) // 裙座
    K.bolts(g, [[-0.62, -0.62], [0.62, -0.62], [-0.62, 0.62], [0.62, 0.62], [0, -0.86], [0, 0.86]], 0.14)
    K.cyl(g, R, yTop - yBase, steel, tx, yBase, tz, { seg: 34 })
    // 保温层：上下两段夹住催化反应区，中段裸露厚壁便于看热辉光
    K.cyl(g, 0.9, 1.7, body, tx, 0.62, tz, { seg: 30 })
    K.cyl(g, 0.9, 1.75, body, tx, 4.35, tz, { seg: 30 })
    for (const y of [0.78, 1.5, 2.22, 4.5, 5.2, 5.95]) K.tor(g, 0.92, 0.028, steel, tx, y, tz, { rx: Math.PI / 2 })
    for (const y of [2.32, 4.35]) K.tor(g, 0.94, 0.055, steel, tx, y, tz, { rx: Math.PI / 2 }) // 高压法兰
    // 保温层竖向接缝
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * TAU
      strut(g, [tx + Math.cos(a) * 0.905, 0.64, tz + Math.sin(a) * 0.905], [tx + Math.cos(a) * 0.905, 2.3, tz + Math.sin(a) * 0.905], 0.03, steel)
      strut(g, [tx + Math.cos(a) * 0.905, 4.37, tz + Math.sin(a) * 0.905], [tx + Math.cos(a) * 0.905, 6.08, tz + Math.sin(a) * 0.905], 0.03, steel)
    }

    /* ---- 催化反应区视窗（暖橙/琥珀发光，沿塔周均布） ---- */
    const glow = K.unique(K.emit('#ff7a12', 1.2))
    for (let i = 0; i < 6; i++) {
      const a = -Math.PI / 2 + (i / 6) * TAU
      const ca = Math.cos(a), sa = Math.sin(a)
      K.box(g, 0.52, 1.92, 0.07, frame, tx + ca * 0.88, 2.4, tz + sa * 0.88, { r: 0.012, ry: Math.PI / 2 - a })
      const win = K.box(g, 0.42, 1.62, 0.03, glow, tx + ca * 0.92, 2.55, tz + sa * 0.92, { r: 0.006, ry: Math.PI / 2 - a })
      win.castShadow = false
      strut(g, [tx + ca * 0.94, 2.56, tz + sa * 0.94], [tx + ca * 0.94, 4.16, tz + sa * 0.94], 0.03, frame)
    }

    /* ---- 多层钢结构操作平台 ---- */
    for (const y of [2.2, 4.25, 6.05]) ringDeck(g, tx, tz, y, 0.9, 1.4, frame, railM, 18)
    // 层间直爬梯（贴平台外缘，不悬空）
    ladder(g, tx, tz + 1.34, 0.0, 2.2, 0.4, steel, railM)
    ladder(g, tx, tz + 1.34, 2.28, 4.25, 0.4, steel, railM)
    ladder(g, tx, tz + 1.34, 4.33, 6.05, 0.4, steel, railM)

    /* ---- 拱顶、安全阀与放空 ---- */
    K.sph(g, R, steel, tx, yTop, tz).scale.y = 0.55
    K.tor(g, 0.88, 0.06, steel, tx, yTop, tz, { rx: Math.PI / 2 })
    K.cyl(g, 0.3, 0.28, steel, tx, 6.62, tz, { seg: 20 })
    K.box(g, 1.0, 0.14, 0.34, frame, tx, 6.9, tz, { r: 0.02 })
    for (const s of [-1, 1]) {
      K.cyl(g, 0.1, 0.26, acc, tx + s * 0.33, 7.04, tz, { seg: 14 })
      K.cyl(g, 0.12, 0.04, steel, tx + s * 0.33, 7.3, tz, { seg: 14 })
      strut(g, [tx + s * 0.33, 7.3, tz], [tx + s * 0.33, 7.34, tz + s * 0.26], 0.06, steel) // 放空短管
    }

    /* ---- 卧式氨冷凝器（右侧，轴线沿 z） ---- */
    const cx = 1.45, cy = 1.5, cz = 0.35, CR = 0.46, CL = 1.85
    K.cyl(g, CR, CL, steel, cx, cy, cz, { axis: 'z', seg: 26 })
    K.cyl(g, CR * 0.72, 0.16, steel, cx, cy, cz + CL / 2, { axis: 'z', seg: 20 })
    K.cyl(g, CR * 0.72, 0.16, steel, cx, cy, cz - CL / 2, { axis: 'z', seg: 20 })
    for (const z of [cz - CL / 2 + 0.2, cz + CL / 2 - 0.2]) {
      K.cyl(g, CR + 0.02, 0.07, steel, cx, cy, z, { axis: 'z', seg: 26 })
      K.box(g, 0.34, 1.05, 0.16, frame, cx, 0, z, { r: 0.02 }) // 鞍座落地
      K.box(g, 0.24, 0.14, 0.2, frame, cx, 1.04, z, { r: 0.02 })
    }
    // 风冷冷凝风机（K.live）
    const fan = K.live(K.group(g, cx, cy + CR + 0.04, cz))
    K.cyl(fan, 0.42, 0.1, frame, 0, 0, 0, { seg: 24 })
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * TAU
      const blade = K.box(fan, 0.34, 0.02, 0.13, steel, Math.cos(a) * 0.18, 0.07, Math.sin(a) * 0.18, { r: 0.005, ry: -a })
      blade.rotation.z = 0.22
    }
    K.cyl(fan, 0.07, 0.12, steel, 0, 0.06, 0, { seg: 12 })

    /* ---- 合成气循环压缩机（右前，落地撬块） ---- */
    K.box(g, 1.6, 0.2, 0.9, frame, 1.3, 0, -1.05, { r: 0.03 })
    K.cyl(g, 0.185, 0.6, K.paint(K.C.blue, 0.5), 0.82, 0.6, -1.05, { axis: 'x', seg: 18 }) // 驱动电机
    K.box(g, 0.72, 0.56, 0.66, body, 1.5, 0.2, -1.05, { r: 0.04 }) // 曲轴箱
    for (const x of [1.34, 1.66]) {
      K.cyl(g, 0.15, 0.5, steel, x, 0.76, -1.05, { seg: 16 })
      K.cyl(g, 0.17, 0.06, steel, x, 1.26, -1.05, { seg: 16 })
    }
    K.cyl(g, 0.03, 0.55, steel, 0.52, 0.6, -1.05, { axis: 'x', seg: 8 }) // 联轴器
    const fly = K.live(K.group(g, 1.92, 0.62, -1.05))
    K.cyl(fly, 0.3, 0.1, steel, 0, 0, 0, { axis: 'z', seg: 22 })
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * TAU
      K.box(fly, 0.05, 0.24, 0.04, frame, Math.cos(a) * 0.16, Math.sin(a) * 0.16, 0.06, { r: 0.004, rz: a })
    }

    /* ---- 工艺管线：塔顶 → 冷凝器 → 循环机 → 塔下部 ---- */
    const pipeM = K.metal('#aeb4ba', 0.32)
    strut(g, [tx + 0.45, 5.6, tz + 0.62], [0.95, 5.6, 0.62], 0.09, pipeM) // 塔顶出气
    strut(g, [0.95, 5.6, 0.62], [0.95, 1.72, 0.62], 0.09, pipeM) // 立管
    strut(g, [0.95, 0, 0.62], [0.95, 1.9, 0.62], 0.07, frame) // 立管支架
    strut(g, [0.95, 1.72, 0.62], [cx, cy, cz + CL / 2 - 0.05], 0.09, pipeM) // 进冷凝器
    strut(g, [cx, cy, cz - CL / 2 + 0.05], [cx, 0.92, -1.05], 0.09, pipeM) // 冷凝器出液
    strut(g, [0.6, 0.7, -1.05], [0.6, 0.7, -0.45], 0.08, pipeM)
    strut(g, [0.6, 0.7, -0.45], [0.0, 0.7, -0.45], 0.08, pipeM) // 回塔
    for (const p of [[0.95, 5.6, 0.62], [0.95, 3.4, 0.62]]) {
      K.tor(g, 0.115, 0.03, steel, p[0], p[1], p[2], { ry: Math.PI / 2 }) // 立管法兰
    }

    /* ---- 现场控制柜（替代 K.panel，无 document 依赖） ---- */
    K.box(g, 0.56, 1.1, 0.42, body, -1.95, 0, 1.22, { r: 0.04 })
    K.box(g, 0.6, 0.08, 0.46, frame, -1.95, 1.1, 1.22, { r: 0.02 })
    const hmi = K.unique(K.emit('#6fe3c0', 1.1))
    const scr = K.box(g, 0.34, 0.24, 0.02, hmi, -1.95, 0.72, 1.0, { r: 0.005 })
    scr.castShadow = false
    for (let i = 0; i < 3; i++) K.cyl(g, 0.018, 0.016, i === 0 ? M.red : M.yellow, -2.05 + i * 0.08, 0.55, 1.0, { axis: 'z', seg: 8 })

    /* ---- 进料接收平台（entry 处落地） ---- */
    K.box(g, 1.0, 0.09, 0.5, frame, 0, 0.81, -1.22, { r: 0.02 })
    for (const s of [-1, 1]) K.cyl(g, 0.04, 0.81, frame, s * 0.4, 0, -1.22, { seg: 8 })
    K.box(g, 0.86, 0.06, 0.16, steel, 0, 0.9, -1.42, { r: 0.02 })

    return K.finish({
      g,
      kind: 'side',
      w,
      d,
      h,
      entry: V(0, 0.9, -1.6),
      work: (i, p) => V(0, 0.95, -1.35 + 0.12 * Math.sin(p * Math.PI)),
      anim(s) {
        const down = s.state === 'down' || s.state === 'off'
        const busy = s.state === 'busy'
        // 催化区热辉光：busy 脉动，blocked 循环保压时恒亮偏暗，down 熄
        const hot = busy ? 1.1 + 0.6 * Math.sin(s.t * 2.1 + s.k) : s.state === 'blocked' ? 0.85 : s.state === 'idle' ? 0.35 : 0.05
        glow.emissiveIntensity = Math.max(0.04, hot)
        hmi.emissiveIntensity = busy ? 1.1 + 0.5 * Math.sin(s.t * 1.7) : 0.35
        if (!down) {
          fan.rotation.y += s.dt * (busy ? 8.5 : 1.6)
          fly.rotation.z += s.dt * (busy ? 10 : 1.4)
        }
      },
    }, o, [tx, 6.09, tz - 1.32])
  })

  /* ===================================================================
   * 2. nh3_cryo_tank —— 低温液氨立式拱顶双壁储罐
   *    6.0 × 6.0 × 4.0，entry (0, 1.0, -3.0)
   * =================================================================*/
  K.def('nh3_cryo_tank', (o) => {
    const w = 6.0, d = 6.0, h = 4.0
    const g = new T.Group()
    const body = K.paint(o.color || K.C.cream, 0.82) // 保冷外护（哑光）
    const acc = K.paint(o.accent || '#3f9a8f', 0.45)
    const steel = K.metal('#b6bdc3', 0.32)
    const frame = K.paint('#4a5057', 0.6)
    const railM = K.paint(K.C.safety, 0.5)
    const concrete = K.paint('#c2bcae', 0.9)

    const R = 1.78 // 外罐半径
    const yF = 0.22 // 基础环顶
    const yS = 2.55 // 筒体顶 / 拱顶起点

    /* ---- 防溢围堰 ---- */
    const BW = 2.6 // 围堰中线半宽
    const WT = 0.16 // 墙厚
    const BH = 0.55 // 墙高
    K.box(g, BW * 2, BH, WT, concrete, 0, 0, BW, { r: 0.02 })
    K.box(g, WT, BH, BW * 2, concrete, -BW, 0, 0, { r: 0.02 })
    K.box(g, WT, BH, BW * 2, concrete, BW, 0, 0, { r: 0.02 })
    K.box(g, BW - 0.56, BH, WT, concrete, -(0.56 + (BW - 0.56) / 2), 0, -BW, { r: 0.02 })
    K.box(g, BW - 0.56, BH, WT, concrete, 0.56 + (BW - 0.56) / 2, 0, -BW, { r: 0.02 })
    for (const [x, z, ww, dd] of [[0, BW, BW * 2, WT], [-BW, 0, WT, BW * 2], [BW, 0, WT, BW * 2]]) {
      K.box(g, ww + 0.02, 0.05, dd + 0.02, railM, x, BH, z, { r: 0.01 }) // 顶部警示条
    }
    for (const sx of [-1, 1]) {
      K.box(g, BW - 0.56 + 0.02, 0.05, WT + 0.02, railM, sx * (0.56 + (BW - 0.56) / 2), BH, -BW, { r: 0.01 })
    }
    K.box(g, 0.7, 0.12, 0.7, concrete, -1.6, 0, -1.9, { r: 0.02 }) // 集液坑

    /* ---- 罐本体（双壁 / 平底 / 拱顶） ---- */
    K.cyl(g, 2.02, yF, concrete, 0, 0, 0, { seg: 38 }) // 基础环梁
    K.cyl(g, R, yS - yF, body, 0, yF, 0, { seg: 40 })
    for (const y of [0.92, 1.62, 2.32]) K.tor(g, R + 0.02, 0.03, steel, 0, y, 0, { rx: Math.PI / 2 })
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * TAU
      K.box(g, 0.12, yS - yF - 0.1, 0.05, steel, Math.cos(a) * (R + 0.01), yF + 0.05, Math.sin(a) * (R + 0.01), { r: 0.01, ry: Math.PI / 2 - a })
    }
    K.tor(g, R + 0.01, 0.075, steel, 0, yS, 0, { rx: Math.PI / 2 }) // 外罐顶圈梁
    K.cyl(g, 1.71, 0.1, frame, 0, yS - 0.1, 0, { seg: 40 }) // 双层壁夹层（珍珠岩保冷）
    K.tor(g, 1.62, 0.045, steel, 0, yS, 0, { rx: Math.PI / 2 }) // 内罐顶口
    K.sph(g, 1.62, steel, 0, yS - 0.02, 0).scale.y = 0.38 // 拱顶
    K.cyl(g, 0.22, 0.18, steel, 0.35, yS + 0.46, 0, { seg: 16 }) // 顶部人孔
    K.box(g, 0.5, 0.08, 0.5, frame, 0.35, yS + 0.62, 0, { r: 0.02, ry: 0.4 })
    K.cyl(g, 0.09, 0.3, acc, -0.72, yS + 0.5, -0.5, { seg: 12 }) // 呼吸/放空阀

    /* ---- 外壁盘梯（螺旋，连续梯梁 + 扶手，落地） ---- */
    const nStep = 26
    const turns = 0.55
    const rStep = 2.11
    const y0S = 0.3
    const y1S = 2.58
    const stepY = (y1S - y0S) / nStep
    const stepA = (turns * TAU) / nStep
    let prevRail = null
    let prevEdge = null
    for (let i = 0; i <= nStep; i++) {
      const a = -Math.PI / 2 + i * stepA
      const y = y0S + i * stepY
      const ca = Math.cos(a), sa = Math.sin(a)
      K.box(g, 0.62, 0.045, 0.3, steel, ca * rStep, y, sa * rStep, { r: 0.008, ry: Math.PI / 2 - a })
      const rc = rStep + 0.29
      const post = [ca * rc, y, sa * rc]
      K.cyl(g, 0.019, 0.95, railM, post[0], y, post[2], { seg: 6 })
      const railTop = [post[0], y + 0.95, post[2]]
      if (prevRail) strut(g, prevRail, railTop, 0.022, railM)
      prevRail = railTop
      // 外侧连续梯梁：把踏步串成一跑，避免“悬空踏板”
      const edge = [ca * rc, y - 0.05, sa * rc]
      if (prevEdge) strut(g, prevEdge, edge, 0.05, frame)
      prevEdge = edge
    }
    // 起踏立柱落地 + 顶部平台（落在罐壁上，不悬空）
    K.cyl(g, 0.032, y0S, frame, Math.cos(-Math.PI / 2) * (rStep + 0.29), 0, Math.sin(-Math.PI / 2) * (rStep + 0.29), { seg: 8 })
    const aEnd = -Math.PI / 2 + turns * TAU
    const ex = Math.cos(aEnd) * 1.95
    const ez = Math.sin(aEnd) * 1.95
    K.box(g, 0.86, 0.06, 0.66, steel, ex, y1S, ez, { r: 0.01, ry: Math.PI / 2 - aEnd })
    for (const s of [-1, 1]) K.cyl(g, 0.03, y1S, frame, ex + Math.cos(aEnd) * 0.32 * s, 0, ez + Math.sin(aEnd) * 0.32 * s, { seg: 8 })
    // 顶部平台栏杆：沿平台外缘一圈，不铺满
    const tg = [-Math.sin(aEnd), 0, Math.cos(aEnd)]
    const rd = [Math.cos(aEnd), 0, Math.sin(aEnd)]
    let prevPost = null
    for (const [u, v] of [[-0.38, 0.24], [-0.13, 0.28], [0.13, 0.28], [0.38, 0.24]]) {
      const px = ex + tg[0] * u + rd[0] * v
      const pz = ez + tg[2] * u + rd[2] * v
      K.cyl(g, 0.018, 0.95, railM, px, y1S + 0.06, pz, { seg: 6 })
      const top = [px, y1S + 1.01, pz]
      if (prevPost) strut(g, prevPost, top, 0.02, railM)
      prevPost = top
    }

    /* ---- 后侧管架与接管 ---- */
    for (const x of [-1.45, 1.45]) K.cyl(g, 0.045, 2.1, frame, x, 0, 2.36, { seg: 8 })
    for (const y of [1.45, 1.95]) K.box(g, 3.0, 0.07, 0.09, frame, 0, y, 2.36, { r: 0.01 })
    const pipeM = K.metal('#aeb4ba', 0.32)
    for (const [y, r] of [[1.5, 0.075], [1.72, 0.06], [2.02, 0.05]]) {
      K.cyl(g, r, 3.1, pipeM, 0, y, 2.36, { axis: 'x', seg: 14 })
      for (const s of [-1, 1]) K.tor(g, r + 0.035, 0.02, steel, s * 1.52, y, 2.36, { ry: Math.PI / 2 })
    }
    strut(g, [0.9, 1.5, 2.36], [0.9, 1.5, 1.5], 0.075, pipeM) // 罐体接管
    strut(g, [0.9, 1.5, 1.5], [0.9, 1.3, 1.42], 0.075, pipeM)

    /* ---- 保冷液氨外输泵撬（前侧围堰内） ---- */
    K.box(g, 1.5, 0.18, 0.75, frame, 0.95, 0, -2.05, { r: 0.02 })
    const pumps = []
    for (const px of [0.55, 1.35]) {
      K.cyl(g, 0.2, 0.55, body, px, 0.18, -2.05, { seg: 18 }) // 保冷箱
      K.tor(g, 0.21, 0.02, steel, px, 0.73, -2.05, { rx: Math.PI / 2 })
      const pg = K.live(K.group(g, px, 0.73, -2.05))
      K.cyl(pg, 0.15, 0.28, acc, 0, 0, 0, { seg: 16 }) // 泵电机
      K.cyl(pg, 0.05, 0.1, steel, 0, 0.28, 0, { seg: 10 })
      pumps.push(pg)
    }
    strut(g, [0.55, 0.5, -2.05], [1.35, 0.5, -2.05], 0.07, pipeM)
    strut(g, [0.95, 0.36, -1.9], [0.95, 0.36, -1.6], 0.07, pipeM) // 吸入管进罐
    strut(g, [0.55, 0.9, -2.05], [0.55, 1.5, -2.05], 0.06, pipeM) // 出口至计量
    K.box(g, 0.4, 0.5, 0.35, frame, 1.95, 0, -2.1, { r: 0.03 })
    const hp = K.unique(K.emit('#7fd8ff', 1.0))
    K.box(g, 0.24, 0.16, 0.02, hp, 1.95, 0.22, -1.92, { r: 0.005 }).castShadow = false

    /* ---- 液位发光状态指示条 ---- */
    const lvlMat = K.unique(K.emit('#1fb6ff', 1.8))
    K.box(g, 0.26, 1.66, 0.05, frame, -0.62, 0.5, -1.7, { r: 0.01 })
    for (let i = 0; i < 7; i++) K.box(g, 0.09, 0.02, 0.03, steel, -0.75, 0.62 + i * 0.22, -1.74, { r: 0.004 })
    const lvl = K.live(K.group(g, -0.62, 0.56, -1.74))
    K.box(lvl, 0.14, 1.5, 0.03, lvlMat, 0, 0, 0, { r: 0 })
    K.box(g, 0.3, 0.08, 0.06, steel, -0.62, 2.16, -1.7, { r: 0.01 })

    /* ---- 进料接管（entry 处，跨围堰进泵撬） ---- */
    strut(g, [0, 1.0, -3.0], [0, 1.0, -2.58], 0.09, pipeM)
    strut(g, [0, 1.0, -2.58], [0.5, 1.0, -2.2], 0.09, pipeM)
    strut(g, [0, 0, -2.88], [0, 1.0, -2.88], 0.06, frame) // 落地支架
    K.tor(g, 0.13, 0.03, steel, 0, 1.0, -2.9)

    return K.finish({
      g,
      kind: 'side',
      w,
      d,
      h,
      entry: V(0, 1.0, -3.0),
      work: (i, p) => V(0, 1.02, -2.86 + 0.14 * p),
      anim(s) {
        const down = s.state === 'down' || s.state === 'off'
        const busy = s.state === 'busy'
        // 液位：busy 随进度上升，blocked 满罐，down 掉到低位
        const p = clamp(typeof s.p === 'number' ? s.p : 0.5, 0, 1)
        const lv = down ? 0.08 : s.state === 'blocked' ? 1 : busy ? 0.3 + p * 0.62 : 0.42
        lvl.scale.y = lv
        lvlMat.emissiveIntensity = down ? 0.05 : busy ? 1.5 + Math.sin(s.t * 3.2) * 0.4 : s.state === 'blocked' ? 2.1 : 0.7
        hp.emissiveIntensity = busy ? 1.0 + Math.sin(s.t * 2.4) * 0.3 : 0.25
        // 外输泵：busy 时轻微振动（保冷泵的典型读感）
        for (const pg of pumps) pg.position.y = 0.73 + (busy ? Math.sin(s.t * 21 + pg.position.x * 9) * 0.006 : 0)
      },
    }, o, [ex, y1S + 0.06, ez])
  })

  /* ===================================================================
   * 3. export_terminal —— 对外传输双通道枢纽
   *    绿氨装车外输（左） + 绿电高压外送与受端负荷（右）
   *    7.0 × 5.0 × 4.0，entry (0, 1.0, -2.5)
   * =================================================================*/
  K.def('export_terminal', (o) => {
    const w = 7.0, d = 5.0, h = 4.0
    const g = new T.Group()
    const M = K.M()
    const body = K.paint(o.color || K.C.cream, 0.58)
    const acc = K.paint(o.accent || '#2e7d83', 0.45)
    const steel = K.metal('#b3bac0', 0.3)
    const lattice = K.paint('#7c848c', 0.5)
    const frame = K.paint('#454b52', 0.6)
    const railM = K.paint(K.C.safety, 0.5)
    const concrete = K.paint('#c5bfb1', 0.9)
    const pipeM = K.metal('#aeb4ba', 0.32)

    /* ================= 绿氨外输侧 ================= */

    /* ---- 装车栈台（落地框架 + 雨棚 + 双侧踏步） ---- */
    const zx0 = -3.2, zx1 = -0.6, zz0 = -1.15, zz1 = 0.05, zy = 1.5
    K.box(g, zx1 - zx0, 0.12, zz1 - zz0, steel, (zx0 + zx1) / 2, zy, (zz0 + zz1) / 2, { r: 0.02 })
    // 前缘栏杆（立柱 + 上下两道横杆）
    for (let i = 0; i <= 4; i++) K.cyl(g, 0.02, 1.0, railM, zx0 + 0.08 + i * ((zx1 - zx0 - 0.16) / 4), zy + 0.12, zz0 + 0.05, { seg: 6 })
    for (const dy of [0.98, 0.5]) K.box(g, zx1 - zx0, 0.05, 0.05, railM, (zx0 + zx1) / 2, zy + 0.12 + dy, zz0 + 0.05, { r: 0.01 })
    for (const x of [zx0 + 0.1, zx1 - 0.1]) for (const z of [zz0 + 0.08, zz1 - 0.08]) K.cyl(g, 0.055, zy, frame, x, 0, z, { seg: 8 })
    // 雨棚：浅色屋面 + 站台色收边
    for (const x of [zx0 + 0.12, zx1 - 0.12]) for (const z of [zz0 + 0.1, zz1 - 0.1]) K.cyl(g, 0.04, 1.25, frame, x, zy + 0.12, z, { seg: 8 })
    K.box(g, zx1 - zx0 + 0.2, 0.06, zz1 - zz0 + 0.3, body, (zx0 + zx1) / 2, zy + 1.37, (zz0 + zz1) / 2 - 0.06, { r: 0.02 })
    K.box(g, zx1 - zx0 + 0.24, 0.16, zz1 - zz0 + 0.34, acc, (zx0 + zx1) / 2, zy + 1.31, (zz0 + zz1) / 2 - 0.06, { r: 0.02 })
    // 前侧上下踏步（带斜梁落地）
    for (let i = 0; i <= 8; i++) {
      K.box(g, 0.95, 0.055, 0.24, steel, -1.15, zy - 0.16 - i * 0.16, zz0 - 0.16 - i * 0.13, { r: 0.01 })
    }
    for (const s of [-1, 1]) strut(g, [-1.15 + s * 0.475, 0.08, zz0 - 1.26], [-1.15 + s * 0.475, zy - 0.14, zz0 + 0.02], 0.07, frame)
    for (const s of [-1, 1]) {
      K.cyl(g, 0.02, 0.86, railM, -1.15 + s * 0.475, 0, zz0 - 1.29, { seg: 6 })
      strut(g, [-1.15 + s * 0.475, 0.86, zz0 - 1.29], [-1.15 + s * 0.475, zy + 0.9, zz0 + 0.02], 0.03, railM)
    }

    /* ---- 活动装车鹤管（K.live：工作时微幅对接） ---- */
    const arm = K.live(K.group(g, -1.35, zy + 0.12, -0.28))
    K.cyl(arm, 0.075, 0.62, acc, 0, 0, 0, { seg: 14 })
    K.tor(arm, 0.1, 0.04, steel, 0, 0.62, 0, { rx: Math.PI / 2 })
    K.cyl(arm, 0.06, 0.95, steel, 0, 0.62, 0.47, { axis: 'z', seg: 12 })
    K.tor(arm, 0.09, 0.035, steel, 0, 0.58, 0.95, { rx: Math.PI / 2, ry: Math.PI / 2 })
    strut(arm, [0, 0.58, 0.95], [0, 0.12, 1.18], 0.055, frame) // 垂落软管
    K.cyl(arm, 0.08, 0.1, steel, 0, 0.06, 1.2, { axis: 'z', seg: 12 }) // 快速接头

    /* ---- 液氨低温槽罐车（停放轮廓） ---- */
    const tz0 = 0.95
    K.box(g, 3.1, 0.2, 1.14, frame, -1.55, 0.62, tz0, { r: 0.03 }) // 车架
    K.cyl(g, 0.6, 2.5, K.paint('#e8e4d9', 0.7), -1.42, 1.42, tz0, { axis: 'x', seg: 26 }) // 低温罐体
    K.cyl(g, 0.44, 0.14, K.paint('#dcd7ca', 0.6), -2.68, 1.42, tz0, { axis: 'x', seg: 20 })
    K.cyl(g, 0.44, 0.14, K.paint('#dcd7ca', 0.6), -0.16, 1.42, tz0, { axis: 'x', seg: 20 })
    for (const x of [-2.3, -1.42, -0.55]) K.tor(g, 0.615, 0.03, steel, x, 1.42, tz0, { ry: Math.PI / 2 })
    K.box(g, 1.0, 1.35, 1.16, acc, -2.96, 0.62, tz0, { r: 0.1 }) // 驾驶室
    K.box(g, 0.06, 0.62, 1.0, K.glass('#223', 0.72), -3.44, 1.16, tz0, { r: 0 })
    for (const x of [-2.96, -1.85, -1.25, -0.6]) {
      for (const s of [-1, 1]) K.cyl(g, 0.34, 0.22, M.rubber, x, 0.34, tz0 + s * 0.58, { axis: 'z', seg: 14 })
    }
    K.box(g, 0.3, 0.4, 0.4, frame, -0.05, 0.9, tz0, { r: 0.03 }) // 阀箱

    /* ---- 计量撬与外输管廊 ---- */
    K.box(g, 1.15, 0.2, 0.7, frame, -2.78, 0, -1.78, { r: 0.03 })
    K.cyl(g, 0.13, 0.34, steel, -3.0, 0.62, -1.78, { axis: 'x', seg: 14 }) // 流量计
    for (const x of [-3.15, -2.85]) K.tor(g, 0.16, 0.025, steel, x, 0.62, -1.78, { ry: Math.PI / 2 })
    K.box(g, 0.42, 0.52, 0.36, body, -2.35, 0.2, -1.78, { r: 0.03 }) // 计量柜
    const meterGlow = K.unique(K.emit('#8fe3ff', 1.2))
    K.box(g, 0.24, 0.16, 0.02, meterGlow, -2.35, 0.4, -1.59, { r: 0.005 }).castShadow = false
    strut(g, [-3.0, 0.62, -1.78], [-3.0, 1.95, -1.78], 0.08, pipeM)
    strut(g, [-3.0, 1.95, -1.78], [-3.0, 1.95, -0.6], 0.08, pipeM)
    strut(g, [-3.0, 1.95, -0.6], [-1.35, 1.95, -0.6], 0.08, pipeM)
    strut(g, [-1.35, 1.95, -0.6], [-1.35, zy + 0.7, -0.3], 0.08, pipeM)
    for (const x of [-2.5, -1.9]) strut(g, [x, 0, -1.78], [x, 1.9, -1.78], 0.06, frame) // 管架立柱

    /* ================= 绿电外送与受端负荷侧 ================= */

    /* ---- 格构式高压输电铁塔（终端塔，落地） ---- */
    const mx = 1.15, mz = 0.55, mH = 3.9
    const hw = (f) => 0.74 + (0.3 - 0.74) * f
    for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      strut(g, [mx + sx * 0.74, 0.02, mz + sz * 0.74], [mx + sx * 0.3, mH, mz + sz * 0.3], 0.075, lattice)
      K.box(g, 0.26, 0.12, 0.26, concrete, mx + sx * 0.74, 0, mz + sz * 0.74, { r: 0.02 }) // 基础
    }
    const lv = [0.02, 0.78, 1.56, 2.34, 3.12, mH]
    for (let k = 0; k < lv.length; k++) {
      const h1 = hw(lv[k] / mH)
      for (let s = 0; s < 4; s++) {
        const ax = [1, 0, -1, 0][s], az = [0, 1, 0, -1][s]
        const bx = [0, 1, 0, -1][s], bz = [1, 0, -1, 0][s]
        strut(g, [mx + ax * h1, lv[k], mz + az * h1], [mx + bx * h1, lv[k], mz + bz * h1], 0.04, lattice)
        if (k < lv.length - 1) {
          const h2 = hw(lv[k + 1] / mH)
          strut(g, [mx + ax * h1, lv[k], mz + az * h1], [mx + bx * h2, lv[k + 1], mz + bz * h2], 0.032, lattice)
        }
      }
    }
    // 横担 + 绝缘子串（+z 侧出线，-z 侧为终端挂点）
    const arms = [2.55, 3.15, 3.72]
    const insul = K.paint('#d9d4c6', 0.35)
    for (const ay of arms) {
      const ah = hw(ay / mH)
      K.box(g, 0.14, 0.14, 2.0, lattice, mx, ay, mz, { r: 0.01 })
      for (const s of [-1, 1]) {
        strut(g, [mx + s * ah * 0.15, ay - 0.55, mz], [mx + s * ah * 0.15, ay, mz + s * 0.95], 0.03, lattice)
        const ez = mz + s * 0.9
        K.cyl(g, 0.045, 0.22, lattice, mx, ay - 0.22, ez, { seg: 8 })
        for (let i = 0; i < 4; i++) K.cyl(g, 0.085, 0.03, insul, mx, ay - 0.24 - i * 0.055, ez, { seg: 12 })
      }
    }

    /* ---- 出线终端杆 + 受端变电接入箱 ---- */
    const sxMast = 3.05, szMast = 1.4
    K.box(g, 0.3, 0.14, 0.3, concrete, sxMast, 0, szMast, { r: 0.02 })
    K.cyl(g, 0.075, 3.88, lattice, sxMast, 0.1, szMast, { seg: 12 })
    for (const ay of arms) {
      const wy = ay - 0.32
      K.box(g, 0.34, 0.1, 0.1, lattice, sxMast, wy, szMast, { r: 0.01 })
      K.cyl(g, 0.045, 0.2, lattice, sxMast, wy - 0.2, szMast, { seg: 8 })
      for (let i = 0; i < 3; i++) K.cyl(g, 0.075, 0.028, insul, sxMast, wy - 0.22 - i * 0.05, szMast, { seg: 12 })
    }
    K.box(g, 0.85, 1.2, 0.7, body, 2.72, 0, 0.9, { r: 0.05 }) // 受端变电接入箱
    K.box(g, 0.9, 0.08, 0.75, frame, 2.72, 1.2, 0.9, { r: 0.02 })
    for (let i = 0; i < 3; i++) K.cyl(g, 0.06, 0.22, insul, 2.55 + i * 0.17, 1.28, 0.9, { seg: 10 })
    K.box(g, 0.56, 0.05, 0.05, steel, 2.72, 1.5, 0.9, { r: 0.01 }) // 箱顶母线

    /* ---- 架空导线（塔横担 → 终端杆 → 受端箱） ---- */
    const wires = []
    for (const ay of arms) {
      const wy = ay - 0.32
      const a = [mx + 0.06, wy, mz + 0.9]
      const b = [sxMast, wy, szMast]
      wire(g, a, b, 0.13, 0.035, steel, 10)
      wires.push({ a, b, sag: 0.13 })
      // 终端杆到受端箱的引下线
      const c = [2.72, 1.5, 0.9]
      strut(g, [sxMast, wy - 0.36, szMast], c, 0.03, steel)
    }

    /* ---- 绿电外送能量脉冲（K.live，沿出线方向流动） ---- */
    const pulseMat = K.unique(K.emit('#2bff8f', 2.4))
    const pulses = []
    for (let i = 0; i < wires.length; i++) {
      for (let k = 0; k < 2; k++) {
        const pg = K.live(K.group(g, wires[i].a[0], wires[i].a[1], wires[i].a[2]))
        K.sph(pg, 0.07, pulseMat, 0, 0, 0).castShadow = false
        pulses.push({ g: pg, w: wires[i], phase: k * 0.5 + i * 0.17 })
      }
    }
    // 受端负荷指示
    const loadMat = K.unique(K.emit('#7fe3c4', 1.2))
    K.box(g, 0.5, 0.22, 0.02, loadMat, 2.72, 0.58, 0.54, { r: 0.005 }).castShadow = false

    return K.finish({
      g,
      kind: 'side',
      w,
      d,
      h,
      entry: V(0, 1.0, -2.5),
      work: (i, p) => {
        const j = i % 24
        return V(-2.9 + (j % 8) * 0.28, zy + 0.14, -1.0 + Math.floor(j / 8) * 0.26)
      },
      anim(s) {
        const busy = s.state === 'busy'
        const down = s.state === 'down' || s.state === 'off'
        // 鹤管：busy 时上抬/回落的微幅对接，blocked 停在待接位
        const swing = busy ? Math.sin(s.t * 1.15 + s.k) * 0.05 : s.state === 'blocked' ? -0.03 : 0.008
        arm.rotation.x = down ? 0 : swing
        // 绿电外送：脉冲亮度与流速跟 SGLS.latestSnapshot.gridExportMW（待机时仍缓慢流动）
        const mw = gridExportMW()
        const lvl = clamp(mw / 25, 0, 1)
        pulseMat.emissiveIntensity = down ? 0.05 : 0.25 + lvl * 2.5
        loadMat.emissiveIntensity = down ? 0.05 : 0.35 + lvl * 1.9
        meterGlow.emissiveIntensity = busy ? 1.2 + Math.sin(s.t * 2.2) * 0.35 : 0.3
        const speed = down ? 0 : 0.05 + lvl * 0.4
        for (const p of pulses) {
          const u = ((s.t * speed + p.phase) % 1 + 1) % 1
          const q = sagPoint(p.w.a, p.w.b, p.w.sag, u)
          p.g.position.set(q[0], q[1], q[2])
          p.g.scale.setScalar(0.55 + lvl * 0.75)
        }
      },
    }, o, [-3.05, zy + 0.12, -1.05])
  })
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this)
