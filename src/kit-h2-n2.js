/*
 * 定制 3D 微缩设备：电解水制氢槽 / 高压储氢球罐 / 深冷空分制氮塔（Issue #09）
 *
 * 三台机台按 docs/architecture.md §8.5 的契约实现，尺寸为造型缩比（约 1:25），
 * 只服务镜头与布局，不参与 DES 计算：
 *
 *   electrolyzer_unit  side  5.0 × 2.6 × 3.0   entry (0, 0.9, -1.3)
 *     水平双极压滤式电解槽（多片极板叠层圆柱 + 拉杆螺栓）+ 直流整流电源柜
 *     + 气液分离双立罐 + 冷却/碱液循环管路 + 安全围栏。
 *     busy：电解视窗与产氢导流管青蓝色脉冲微光（亮度随产氢负荷 s.p 起伏），
 *           整流柜绿灯常亮；blocked：降载，微光转暗、黄灯闪烁；down：泄压熄光、红灯。
 *
 *   h2_sphere_tank     side  5.5 × 5.5 × 4.2   entry (0, 1.0, -2.8)
 *     高压球形储罐（赤道环箍 + 6 根斜撑支柱 + 顶部放散阀与环形平台 + 外爬梯）
 *     + 纯化干燥双筒 + 隔膜压缩机撬块。
 *     busy：压缩机飞轮旋转、活塞往复，压力指示随节奏脉动；blocked：满罐，压力灯常亮不升；
 *           down：放散阀口的火炬可见（K.live 组，静止部件已合并）。
 *
 *   asu_tower          side  4.0 × 4.0 × 12.0  entry (0, 0.9, -2.0)
 *     银灰矩形保温精馏冷箱（深蓝色工业色带 + 顶部排空管 + 侧爬梯 + 运行微光条）
 *     + 前置空压机（冷却风扇 K.live 连续旋转）+ 分子筛吸附器双罐 + 氮气管道。
 *
 * 运行环境
 *   浏览器：作为普通 <script> 逐字拼进单文件页面（scripts/build.mjs），因此本文件
 *   **没有**顶层 import / export，也没有会提前结束脚本标签的字符串；整体包在 IIFE 里，
 *   只通过 FactorySkill.Kit 注册三台机台。Kit 不存在时立刻返回，不抛错。
 *   Node：可被 vm.runInContext 直接执行（tests/kit-h2-n2.test.mjs 就是这么加载的）。
 *
 * 造型约定
 *   静态部件全部走 K.finish 合并（每种材质一个 draw call）；会动的部件挂在 K.live 组里，
 *   不被合并。材质避免纯白（银灰/奶油/深灰），防止 ACES 下过曝；所有管件两端都落在
 *   法兰、罐体或机座上，不留悬空件。
 */
;(function (root) {
  'use strict'
  if (!root.FactorySkill || !root.FactorySkill.Kit) return

  const FS = root.FactorySkill
  const K = FS.Kit
  const T = K.T
  if (!T) return

  const TAU = Math.PI * 2
  const V = (x, y, z) => new T.Vector3(x, y, z)

  /* ------------------------------------------------------------------ 共用件 */

  /**
   * 任意两点之间的圆管。斜撑、立管、弯头、导流管都用它，
   * 保证管件两头一定落在线段端点上（不会凭空悬空）。
   */
  function beam(p, a, b, r, mat, seg) {
    const A = V(a[0], a[1], a[2])
    const B = V(b[0], b[1], b[2])
    const dir = new T.Vector3().subVectors(B, A)
    const len = dir.length()
    if (!(len > 1e-4)) return null
    const m = new T.Mesh(K.cylGeo(r, r, len, seg || 10), mat)
    m.position.set((A.x + B.x) / 2, (A.y + B.y) / 2, (A.z + B.z) / 2)
    m.quaternion.setFromUnitVectors(V(0, 1, 0), dir.normalize())
    m.castShadow = true
    m.receiveShadow = true
    p.add(m)
    return m
  }

  /** 立式圆筒的下封头（半球压扁） */
  function bottomCap(p, r, mat, x, y, z, flat) {
    const m = K.sph(p, r, mat, x, y, z, { half: true })
    m.rotation.z = Math.PI
    m.scale.y = flat
    return m
  }

  /** 手轮阀：阀杆 + 水平手轮 */
  function handwheel(p, x, y, z, wheelMat, stemMat, r) {
    K.cyl(p, 0.017, 0.14, stemMat, x, y, z, { seg: 8 })
    K.tor(p, r || 0.085, 0.013, wheelMat, x, y + 0.14, z, { rx: Math.PI / 2 })
  }

  /* ================================================================ 1. 电解槽 */
  /**
   * ALK/PEM 电解水制氢撬块。
   * 布局（本地坐标，x 右、z 前(-)/后(+)、y 上）：
   *   前 z≈-0.9 两根循环管；中 z≈0.26 电解槽本体；右侧 x≈1.3/2.0 气液分离双罐；
   *   后左 x≈-2.1 整流电源柜；槽体顶部两路出口管接到分离罐顶部。
   */
  K.def('electrolyzer_unit', (o) => {
    const w = 5.0, d = 2.6, h = 3.0
    const M = K.M()
    const g = new T.Group()
    const steel = K.metal(o.color || '#aab3b9', 0.36)
    const acc = K.paint(o.accent || K.C.teal, 0.45)
    const frame = K.paint('#464b51', 0.62)
    const cabMat = K.paint('#5d6770', 0.55)
    const lye = K.paint('#2f8f96', 0.42)
    const water = K.paint('#41618f', 0.42)
    const glow = K.unique(K.emit('#3fd8ff', 0.55)) // 视窗 + 产氢导流管共用一个材质
    const lampG = K.unique(K.emit('#5ee08a', 1.2))
    const lampA = K.unique(K.emit('#f6b93b', 1.2))

    /* --- 撬块底盘与管托 --- */
    K.box(g, 4.86, 0.26, 2.30, frame, 0, 0, 0.02, { r: 0.05 })
    K.box(g, 4.62, 0.02, 0.09, M.yellow, 0, 0.26, -1.04, { r: 0.008 })
    K.box(g, 4.62, 0.02, 0.09, M.yellow, 0, 0.26, 1.09, { r: 0.008 })
    for (const bx of [-1.85, -0.55, 0.75, 1.75]) K.box(g, 0.10, 0.10, 0.26, M.dark, bx, 0.26, -0.93, { r: 0.01 })

    /* --- 电解槽本体：水平双极压滤式叠层 --- */
    const sx = -0.62, sy = 1.04, sz = 0.26, R = 0.58, L = 1.68
    K.cyl(g, R, L, steel, sx, sy, sz, { axis: 'x', seg: 28 })
    // 叠层极板：一圈比筒体略大的薄圆盘，读作压滤式极板组
    for (let i = 0; i < 10; i++) {
      K.cyl(g, R + 0.035, 0.05, M.steel, sx - L / 2 + 0.09 + (i * (L - 0.18)) / 9, sy, sz, { axis: 'x', seg: 22 })
    }
    for (const s of [-1, 1]) {
      K.cyl(g, 0.74, 0.11, M.steel, sx + s * (L / 2 + 0.055), sy, sz, { axis: 'x', seg: 24 })
      K.cyl(g, 0.22, 0.07, M.dark, sx + s * (L / 2 + 0.13), sy, sz, { axis: 'x', seg: 18 })
    }
    // 8 根拉杆螺栓 + 两端螺母
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * TAU + 0.39
      const ry = sy + Math.sin(a) * 0.70
      const rz = sz + Math.cos(a) * 0.70
      K.cyl(g, 0.032, L + 0.30, M.alu, sx, ry, rz, { axis: 'x', seg: 8 })
      for (const s of [-1, 1]) K.cyl(g, 0.052, 0.08, M.steel, sx + s * (L / 2 + 0.17), ry, rz, { axis: 'x', seg: 8 })
    }

    /* --- 电解视窗（青蓝色脉冲）---
     * 视窗做成一个「抱」在筒体上的方形表座（深 0.60，后半段埋进筒体），
     * 这样四周不会在圆柱面上留下悬空的缝隙。 */
    const winZ = sz - R - 0.12
    K.box(g, 1.10, 0.62, 0.58, M.dark, sx, 0.73, winZ + 0.29, { r: 0.03 })
    K.box(g, 0.96, 0.46, 0.03, M.steel, sx, 0.81, winZ - 0.015, { r: 0.01 })
    K.box(g, 0.84, 0.38, 0.01, glow, sx, 0.85, winZ - 0.032, { r: 0 }).castShadow = false
    K.box(g, 0.90, 0.42, 0.01, K.glass('#123039', 0.30), sx, 0.83, winZ - 0.042, { r: 0 }).castShadow = false

    /* --- 气液分离双立罐（H₂ / O₂）--- */
    const sepZ = 0.42, sepR = 0.345, sepH = 1.34, sepY = 0.26
    for (const sxp of [1.28, 1.98]) {
      K.cyl(g, 0.30, 0.14, M.dark, sxp, sepY, sepZ, { seg: 16 })
      K.cyl(g, sepR, sepH, steel, sxp, sepY + 0.14, sepZ, { seg: 24 })
      K.cyl(g, sepR + 0.006, 0.10, acc, sxp, sepY + 0.04 + sepH, sepZ, { seg: 24 }) // 罐身色带
      const cap = K.sph(g, sepR, steel, sxp, sepY + 0.14 + sepH, sepZ, { half: true })
      cap.scale.y = 0.55
      K.tor(g, sepR + 0.012, 0.022, M.steel, sxp, sepY + 0.14 + sepH * 0.5, sepZ, { rx: Math.PI / 2 })
      // 液位视镜（发光条）
      const sf = sepZ - sepR
      K.box(g, 0.13, 0.36, 0.05, M.dark, sxp, 0.62, sf - 0.01, { r: 0.01 })
      K.box(g, 0.07, 0.28, 0.01, glow, sxp, 0.66, sf - 0.045, { r: 0.004 }).castShadow = false
      // 顶部接管（上方由导出管接入，不再另放手轮，避免与落管打架）
      const topY = sepY + 0.14 + sepH + sepR * 0.52
      K.cyl(g, 0.075, 0.16, M.steel, sxp, topY - 0.02, sepZ, { seg: 10 })
    }

    /* --- 气体导出管：两路平行高位管，直落分离罐顶 --- */
    const h2x = 0.10, o2x = -1.10, hdrZ = 0.30
    // H₂ 导流管：玻璃套管 + 内芯（青蓝脉冲）
    K.cyl(g, 0.105, 0.70, K.glass('#a8d8e4', 0.22), h2x, 1.58, hdrZ, { seg: 14 }).castShadow = false
    K.cyl(g, 0.034, 0.66, glow, h2x, 1.60, hdrZ, { seg: 10 }).castShadow = false
    K.cyl(g, 0.13, 0.06, M.steel, h2x, 1.60, hdrZ, { seg: 14 })
    K.cyl(g, 0.13, 0.06, M.steel, h2x, 2.22, hdrZ, { seg: 14 })
    beam(g, [h2x, 2.24, hdrZ], [1.98, 2.24, sepZ], 0.072, M.steel)
    beam(g, [1.98, 2.24, sepZ], [1.98, sepY + 0.14 + sepH + sepR * 0.52, sepZ], 0.072, M.steel)
    // O₂ 导出管（高位，走槽体左侧）
    K.cyl(g, 0.072, 0.52, M.steel, o2x, 1.58, hdrZ, { seg: 12 })
    beam(g, [o2x, 2.10, hdrZ], [1.28, 2.10, sepZ], 0.072, M.steel)
    beam(g, [1.28, 2.10, sepZ], [1.28, sepY + 0.14 + sepH + sepR * 0.52, sepZ], 0.072, M.steel)
    handwheel(g, 0.55, 2.24, hdrZ, M.yellow, M.steel, 0.07)

    /* --- 直流整流电源柜 --- */
    const cx = -2.10, cz = 0.86, cw = 0.64, cd = 0.58, ch = 2.15, cy = 0.26
    K.box(g, cw, ch, cd, cabMat, cx, cy, cz, { r: 0.03 })
    K.box(g, cw + 0.04, 0.10, cd + 0.04, M.dark, cx, cy + ch - 0.10, cz, { r: 0.02 })
    for (let i = 0; i < 6; i++) K.box(g, cw - 0.16, 0.05, 0.02, M.dark, cx, cy + 0.40 + i * 0.19, cz - cd / 2 - 0.008, { r: 0.005 })
    for (let i = 0; i < 4; i++) {
      K.cyl(g, 0.030, 0.02, i < 3 ? lampG : lampA, cx - 0.20 + i * 0.135, cy + 1.72, cz - cd / 2 - 0.012, { axis: 'z', seg: 10 })
    }
    K.box(g, 0.36, 0.22, 0.02, K.screenMat('bars', '#6fe0c0'), cx, cy + 1.42, cz - cd / 2 - 0.012, { r: 0.005 }).castShadow = false
    K.cyl(g, 0.06, 0.20, M.steel, cx + 0.18, cy + ch, cz - 0.10, { seg: 10 })
    // 直流母排：整流柜 → 槽体端板
    K.box(g, 0.10, 0.22, 0.35, M.copper, cx + 0.24, cy + ch + 0.02, cz - 0.14, { r: 0.01 })
    beam(g, [cx + 0.24, cy + ch + 0.18, cz - 0.24], [sx - L / 2 - 0.16, sy + 0.30, sz + 0.04], 0.042, M.copper, 8)

    /* --- 冷却水 / 碱液循环：泵 + 双管 + 阀门 --- */
    K.cyl(g, 0.070, 4.50, lye, 0.05, 0.42, -0.86, { axis: 'x', seg: 12 })
    K.cyl(g, 0.055, 3.10, water, 0.05, 0.42, -1.02, { axis: 'x', seg: 12 })
    for (const vx of [-1.10, 0.15, 1.32]) handwheel(g, vx, 0.49, -0.86, M.yellow, M.steel, 0.08)
    // 循环泵
    K.box(g, 0.42, 0.26, 0.38, M.dark, 2.05, 0.26, -0.86, { r: 0.03 })
    K.cyl(g, 0.17, 0.26, lye, 2.05, 0.46, -0.72, { axis: 'z', seg: 16 })
    K.cyl(g, 0.12, 0.26, M.dark, 2.05, 0.52, -0.99, { axis: 'z', seg: 14 })
    // 分离罐底部接管（沿 z 接到前排碱液管，端头落在罐裙上）
    for (const sxp of [1.28, 1.98]) K.cyl(g, 0.045, 0.98, lye, sxp, 0.34, -0.37, { axis: 'z', seg: 10 })

    /* --- 安全围栏（-z 面留出入口，对齐 entry）--- */
    K.fence(g, 4.90, 2.36, 1.12, 'nz', 1.90)

    return K.finish({
      g,
      kind: 'side',
      w,
      d,
      h,
      entry: V(0, 0.9, -1.3),
      work: K.workFixed(0, 0.9, -0.72),
      anim(s) {
        const t = s.t || 0
        const st = s.state
        const busy = st === 'busy'
        const p = typeof s.p === 'number' ? s.p : 1
        const ph = 0.5 + 0.5 * Math.sin(t * 3.4)
        // 产氢负荷：busy 时随 s.p 起伏，blocked 降载，down 熄光；基础亮度保证低脉冲时也看得见
        const load = 0.55 + 0.45 * Math.max(0, Math.min(1, p))
        glow.emissiveIntensity = st === 'down' || st === 'off' ? 0 : busy ? (0.75 + 1.05 * ph) * load : st === 'blocked' ? 0.28 + 0.12 * ph : 0.14
        lampG.emissiveIntensity = busy ? 1.5 : st === 'idle' ? 0.85 : 0.12
        const blink = Math.floor(t * 2.2) % 2 === 0
        lampA.emissiveIntensity = st === 'blocked' ? (blink ? 1.6 : 0.18) : st === 'down' ? 1.6 : 0.08
      },
    }, o, [2.36, 0.26, -0.98])
  })

  /* ============================================================ 2. 高压储氢球罐 */
  /**
   * 高压球形储罐 + 纯化干燥双筒 + 隔膜压缩机撬块。
   * 布局：球罐居中偏后（x 0.20 / z 0.15，R 1.45），前左干燥双筒，前右压缩机撬块。
   */
  K.def('h2_sphere_tank', (o) => {
    const w = 5.5, d = 5.5, h = 4.2
    const M = K.M()
    const g = new T.Group()
    const shell = K.metal(o.color || '#b9c1c7', 0.30)
    const acc = K.paint(o.accent || K.C.navy, 0.45)
    const frame = K.paint('#4a4f54', 0.62)
    const alum = K.metal('#c6ccd1', 0.36)
    const lampP = K.unique(K.emit('#4fd2ff', 1.2)) // 压力指示
    const lampR = K.unique(K.emit('#e8463a', 1.2))
    const flameMat = K.unique(K.emit('#ff8a3d', 2.0))

    const cx = 0.20, cy = 1.82, cz = 0.15, R = 1.45

    /* --- 基础平台 --- */
    K.box(g, 4.90, 0.20, 4.90, K.paint('#75797c', 0.85), 0.05, 0, 0.05, { r: 0.04 })
    K.box(g, 4.60, 0.02, 0.10, M.yellow, 0.05, 0.20, -2.30, { r: 0.008 })

    /* --- 球罐壳体与环箍 --- */
    K.sph(g, R, shell, cx, cy, cz)
    K.tor(g, R + 0.008, 0.055, M.steel, cx, cy, cz, { rx: Math.PI / 2 }) // 赤道环箍
    K.tor(g, R + 0.006, 0.026, alum, cx, cy, cz) // 经线 A
    K.tor(g, R + 0.006, 0.026, alum, cx, cy, cz, { ry: Math.PI / 2 }) // 经线 B
    for (const dy of [-0.82, 0.82]) {
      const rr = Math.sqrt(Math.max(R * R - dy * dy, 0.04))
      K.tor(g, rr, 0.022, alum, cx, cy + dy, cz, { rx: Math.PI / 2 })
    }

    /* --- 6 根斜撑支柱 --- */
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * TAU + Math.PI / 6
      const c = Math.cos(a), sn = Math.sin(a)
      const botR = 1.70, botY = 0.22, topR = 1.10, topY = 0.98
      beam(g, [cx + c * botR, botY, cz + sn * botR], [cx + c * topR, topY, cz + sn * topR], 0.095, M.steel)
      K.box(g, 0.34, 0.06, 0.34, frame, cx + c * botR, 0.20, cz + sn * botR, { r: 0.02 })
      K.box(g, 0.20, 0.34, 0.09, frame, cx + c * (botR - 0.16), 0.26, cz + sn * (botR - 0.16), { r: 0.02, ry: -a })
    }

    /* --- 顶部环形平台与栏杆 --- */
    const pY = 3.00, pR0 = 0.92, pR1 = 1.66
    K.mesh(g, new T.RingGeometry(pR0, pR1, 36), K.paint('#7c8288', 0.8), cx, pY, cz, -Math.PI / 2, 0, 0)
    K.tor(g, pR1, 0.030, alum, cx, pY, cz, { rx: Math.PI / 2 })
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * TAU
      K.cyl(g, 0.022, 0.90, M.yellow, cx + Math.cos(a) * (pR1 - 0.06), pY, cz + Math.sin(a) * (pR1 - 0.06), { seg: 8 })
      if (i % 2 === 0) beam(g, [cx + Math.cos(a) * 1.62, pY - 0.04, cz + Math.sin(a) * 1.62], [cx + Math.cos(a) * 1.24, pY - 0.52, cz + Math.sin(a) * 1.24], 0.028, M.steel, 6)
    }
    K.tor(g, pR1 - 0.06, 0.026, M.yellow, cx, pY + 0.90, cz, { rx: Math.PI / 2 })
    K.tor(g, pR1 - 0.06, 0.020, M.yellow, cx, pY + 0.48, cz, { rx: Math.PI / 2 })

    /* --- 顶部放散阀 --- */
    const topY = cy + R
    K.cyl(g, 0.19, 0.30, M.steel, cx, topY - 0.10, cz, { seg: 18 }) // 顶部接管
    K.cyl(g, 0.28, 0.06, alum, cx, topY + 0.18, cz, { seg: 18 }) // 法兰
    K.box(g, 0.30, 0.28, 0.30, acc, cx, topY + 0.24, cz, { r: 0.04 }) // 阀体
    handwheel(g, cx + 0.16, topY + 0.33, cz, M.yellow, M.steel, 0.075)
    K.cyl(g, 0.072, 0.18, M.steel, cx, topY + 0.52, cz, { seg: 12 }) // 放散管
    K.cyl(g, 0.14, 0.05, M.dark, cx, topY + 0.70, cz, { seg: 14 }) // 防雨帽
    // 火炬（down 时可见，放在 live 组里不参与合并）
    const flame = K.live(K.group(g, cx, topY + 0.75, cz))
    K.cyl(flame, 0.10, 0.18, flameMat, 0, 0, 0, { seg: 10, r2: 0.015 })
    flame.visible = false

    /* --- 纯化干燥双筒 --- */
    const dryZ = -1.50, dryR = 0.30, dryH = 1.35
    for (const dx of [-1.70, -1.02]) {
      K.cyl(g, 0.24, 0.16, M.dark, dx, 0.20, dryZ, { seg: 14 })
      K.cyl(g, dryR, dryH, alum, dx, 0.36, dryZ, { seg: 22 })
      const dc = K.sph(g, dryR, alum, dx, 0.36 + dryH, dryZ, { half: true })
      dc.scale.y = 0.6
      bottomCap(g, dryR, alum, dx, 0.36, dryZ, 0.45)
      K.tor(g, dryR + 0.012, 0.020, M.steel, dx, 0.36 + dryH * 0.55, dryZ, { rx: Math.PI / 2 })
      K.box(g, 0.16, 0.22, 0.02, M.dark, dx, 1.02, dryZ - dryR + 0.008, { r: 0.02 })
      K.cyl(g, 0.055, 0.14, M.steel, dx, 0.36 + dryH + dryR * 0.58, dryZ, { seg: 10 })
    }
    beam(g, [-1.70, 2.02, dryZ], [-1.02, 2.02, dryZ], 0.062, M.steel) // 筒顶连通管

    /* --- 隔膜压缩机撬块 --- */
    const kx = 1.85, kz = -1.44
    K.box(g, 1.30, 0.34, 1.08, frame, kx, 0.20, kz, { r: 0.04 })
    K.box(g, 1.06, 0.46, 0.64, M.dark, kx, 0.54, kz, { r: 0.04 }) // 曲轴箱
    for (const hx of [kx - 0.33, kx + 0.33]) {
      K.box(g, 0.40, 0.44, 0.50, K.metal('#8d959b', 0.4), hx, 1.00, kz, { r: 0.05 })
      K.cyl(g, 0.09, 0.10, M.steel, hx, 1.44, kz, { seg: 12 })
    }
    // 飞轮（live：旋转）
    const wheel = K.live(K.group(g, kx - 0.05, 0.82, kz - 0.34))
    K.tor(wheel, 0.30, 0.045, M.steel, 0, 0, 0)
    K.cyl(wheel, 0.075, 0.10, M.dark, 0, 0, 0, { axis: 'z', seg: 12 })
    for (let i = 0; i < 3; i++) {
      const b = K.mesh(wheel, K.boxGeo(0.26, 0.05, 0.03, 0.01), M.alu, Math.cos((i / 3) * TAU) * 0.13, Math.sin((i / 3) * TAU) * 0.13, 0)
      b.rotation.z = (i / 3) * TAU
    }
    // 往复活塞（live：平移，行程从曲轴箱顶面起算，不会悬空）
    const pist = K.live(K.group(g, kx, 1.02, kz - 0.10))
    K.cyl(pist, 0.055, 0.28, M.chrome, 0, 0, 0, { seg: 10 })
    // 压力指示盘：红灯（超压）+ 蓝灯（运行）
    const panelZ = kz - 0.50
    K.box(g, 0.10, 0.76, 0.10, M.dark, kx, 0.54, panelZ - 0.02, { r: 0.02 }) // 立柱
    K.box(g, 0.56, 0.42, 0.06, M.dark, kx, 1.30, panelZ, { r: 0.02 })
    for (let i = 0; i < 2; i++) {
      K.cyl(g, 0.045, 0.02, i ? lampR : lampP, kx - 0.13 + i * 0.26, 1.46, panelZ - 0.032, { axis: 'z', seg: 12 })
    }
    K.cyl(g, 0.10, 0.03, M.white, kx, 1.34, panelZ - 0.04, { axis: 'z', seg: 16 })

    /* --- 工艺管线：球罐底出口 → 干燥筒 → 压缩机 → 罐体上部 --- */
    K.cyl(g, 0.075, 0.28, M.steel, cx, 0.20, cz, { seg: 12 }) // 罐底出口
    K.cyl(g, 0.065, 4.20, M.steel, 0.25, 0.42, cz, { axis: 'x', seg: 12 })
    for (const vx of [-1.35, 0.60, 1.90]) {
      K.cyl(g, 0.09, 0.22, M.steel, vx, 0.20, cz, { seg: 10 })
    }
    // 到干燥筒（支管落在筒身下沿，不在罐前绕行）
    beam(g, [-1.02, 0.42, cz], [-1.02, 0.42, dryZ], 0.055, M.steel)
    beam(g, [-1.36, 0.42, cz], [-1.36, 0.42, dryZ + 0.34], 0.055, M.steel)
    beam(g, [-1.70, 0.42, dryZ + 0.34], [-1.36, 0.42, dryZ + 0.34], 0.055, M.steel)
    beam(g, [-1.70, 0.42, dryZ + 0.34], [-1.70, 0.42, dryZ], 0.055, M.steel)
    // 到压缩机
    beam(g, [kx, 0.42, cz], [kx, 0.42, kz + 0.40], 0.055, M.steel)
    // 压缩机排气回到罐体上部：沿球面法向做一段接管，保证端头落在球壳上
    beam(g, [kx + 0.33, 1.54, kz], [kx + 0.33, 1.78, kz], 0.055, M.steel)
    beam(g, [kx + 0.33, 1.80, kz], [1.06, 2.39, -0.99], 0.055, M.steel)
    beam(g, [0.96, 2.32, -0.86], [1.06, 2.39, -0.99], 0.088, M.steel)

    /* --- 平台爬梯（从地面右侧上到环形平台内缘）--- */
    for (const s of [-1, 1]) K.box(g, 0.04, 2.90, 0.04, M.yellow, 1.48 + s * 0.16, 0.20, -0.82, { r: 0.008 })
    for (let i = 0; i < 7; i++) K.box(g, 0.34, 0.03, 0.03, M.steel, 1.48, 0.55 + i * 0.36, -0.82, { r: 0.006 })

    return K.finish({
      g,
      kind: 'side',
      w,
      d,
      h,
      entry: V(0, 1.0, -2.8),
      work: K.workFixed(0, 1.0, -2.42),
      anim(s) {
        const t = s.t || 0
        const dt = s.dt || 0
        const st = s.state
        const run = st === 'busy'
        const phase = Math.sin(t * 7.4)
        wheel.rotation.z += dt * (run ? 8 : st === 'blocked' ? 0 : st === 'idle' ? 1.2 : 0)
        pist.position.y = 1.02 + (run ? (phase * 0.5 + 0.5) * 0.10 : 0)
        const blink = Math.floor(t * 3) % 2 === 0
        lampP.emissiveIntensity = run ? 1.35 : st === 'blocked' ? (blink ? 1.5 : 0.25) : st === 'idle' ? 0.55 : 0.10
        lampR.emissiveIntensity = st === 'down' ? (blink ? 1.9 : 0.35) : 0.06
        flame.visible = st === 'down'
      },
    }, o, [2.36, 0.20, -2.34])
  })

  /* ============================================================ 3. 空分制氮冷箱 */
  /**
   * 深冷空分制氮：高耸矩形保温精馏冷箱 + 前置空压机 + 分子筛吸附器双罐 + 氮气管道。
   * 布局：冷箱居中偏右（x 0.72 / z 0.52），左前空压机，左侧吸附器双罐，前侧产品氮气管。
   */
  K.def('asu_tower', (o) => {
    const w = 4.0, d = 4.0, h = 12.0
    const M = K.M()
    const g = new T.Group()
    const skin = K.metal(o.color || '#b6bdc2', 0.34)
    const band = K.paint(o.accent || K.C.navy, 0.5)
    const frame = K.paint('#4a4f54', 0.62)
    const alum = K.metal('#c6ccd1', 0.36)
    const glow = K.unique(K.emit('#bfe6ff', 0.35))
    const lampG = K.unique(K.emit('#5ee08a', 1.2))

    /* --- 基础框架 --- */
    K.box(g, 3.86, 0.30, 3.86, frame, 0, 0, 0, { r: 0.05 })
    K.box(g, 3.60, 0.02, 0.09, M.yellow, 0, 0.30, -1.80, { r: 0.008 })
    for (const s of [-1, 1]) K.box(g, 0.10, 0.02, 3.60, M.yellow, s * 1.72, 0.30, 0, { r: 0.008 })

    /* --- 冷箱箱体 --- */
    const bx = 0.72, bz = 0.52, bw = 1.86, bd = 1.90, by = 0.30, bh = 9.70
    const frontZ = bz - bd / 2
    K.box(g, bw, bh, bd, skin, bx, by, bz, { r: 0.05 })
    K.box(g, bw + 0.06, 0.26, bd + 0.06, band, bx, by + bh - 0.26, bz, { r: 0.03 }) // 顶部深蓝色带
    K.box(g, bw + 0.10, 0.14, bd + 0.10, alum, bx, by + bh, bz, { r: 0.02 }) // 压顶檐口
    K.box(g, 0.30, bh - 0.30, 0.04, band, bx - 0.60, by, frontZ - 0.015, { r: 0.01 }) // 正面竖色带
    K.box(g, 0.22, bh - 0.30, 0.04, band, bx + 0.74, by, frontZ - 0.015, { r: 0.01 })
    K.box(g, bw - 0.10, 0.30, 0.04, band, bx, by + 1.60, frontZ - 0.015, { r: 0.01 }) // 中部横色带
    // 保温板横向瓦楞
    for (let i = 1; i < 9; i++) {
      const y = by + i * 1.08
      if (y > by + bh - 0.40) break
      K.box(g, bw - 0.08, 0.05, 0.035, alum, bx, y, frontZ - 0.012, { r: 0.006 })
      K.box(g, 0.035, 0.05, bd - 0.08, alum, bx + bw / 2 + 0.012, y, bz, { r: 0.006 })
    }
    // 检修门 + 运行微光
    K.box(g, 0.66, 1.00, 0.05, M.dark, bx - 0.30, by + 0.18, frontZ - 0.03, { r: 0.02 })
    K.box(g, 0.50, 0.30, 0.01, K.glass('#1b3a44', 0.35), bx - 0.30, by + 0.66, frontZ - 0.058, { r: 0.004 }).castShadow = false
    K.box(g, 0.06, 6.20, 0.012, glow, bx + 0.52, by + 2.30, frontZ - 0.006, { r: 0.004 }).castShadow = false

    /* --- 顶部排空管 --- */
    for (const [vx, vr, vh] of [[bx - 0.52, 0.12, 1.45], [bx + 0.10, 0.09, 1.10], [bx + 0.62, 0.07, 0.85]]) {
      K.cyl(g, vr, vh, alum, vx, by + bh + 0.10, bz + 0.10, { seg: 12 })
      K.cyl(g, vr + 0.05, 0.05, M.dark, vx, by + bh + 0.10 + vh, bz + 0.10, { seg: 12 })
    }
    // 顶部检修平台栏杆
    for (let i = 0; i < 5; i++) K.cyl(g, 0.020, 0.90, M.yellow, bx - 0.80 + i * 0.40, by + bh + 0.14, frontZ + 0.10, { seg: 8 })
    K.box(g, 1.68, 0.04, 0.04, M.yellow, bx, by + bh + 1.02, frontZ + 0.10, { r: 0.008 })

    /* --- 冷箱前侧爬梯 --- */
    for (const s of [-1, 1]) K.box(g, 0.04, 9.15, 0.04, M.yellow, bx + 0.98 + s * 0.16, by, frontZ - 0.06, { r: 0.008 })
    for (let i = 0; i < 16; i++) K.box(g, 0.34, 0.03, 0.03, M.steel, bx + 0.98, by + 0.28 + i * 0.54, frontZ - 0.06, { r: 0.006 })

    /* --- 前置空压机（整机包在机座上的箱式机组，冷风扇朝镜头）--- */
    const kx = -1.30, kz = -0.70
    const kTop = by + 1.24
    K.box(g, 1.40, 0.24, 1.30, frame, kx, by, kz, { r: 0.04 }) // 机座
    K.box(g, 1.20, 1.00, 1.00, alum, kx, by + 0.24, kz, { r: 0.06 }) // 主机箱体
    K.box(g, 1.24, 0.10, 1.04, M.dark, kx, by + 1.14, kz, { r: 0.03 }) // 顶盖
    K.box(g, 0.44, 0.30, 0.42, M.dark, kx - 0.28, kTop, kz, { r: 0.03 }) // 进气滤筒
    K.cyl(g, 0.16, 0.34, M.steel, kx + 0.34, kTop, kz, { seg: 14 }) // 油气分离筒
    K.box(g, 0.18, 0.30, 0.04, M.dark, kx + 0.50, by + 0.42, kz - 0.52, { r: 0.02 }) // 操作面板
    K.box(g, 0.13, 0.10, 0.01, K.screenMat('bars', '#7fd4ff'), kx + 0.50, by + 0.50, kz - 0.545, { r: 0.003 }).castShadow = false
    // 冷却风扇（live：连续旋转）
    const fan = K.live(K.group(g, kx, by + 0.74, kz - 0.52))
    K.cyl(fan, 0.09, 0.10, M.dark, 0, 0, 0, { axis: 'z', seg: 12 })
    K.tor(fan, 0.36, 0.020, M.dark, 0, 0, 0)
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * TAU
      const bl = K.mesh(fan, K.boxGeo(0.28, 0.10, 0.018, 0.004), M.alu, Math.cos(a) * 0.20, Math.sin(a) * 0.20, 0)
      bl.rotation.z = a
    }

    /* --- 分子筛吸附器双罐（在冷箱左侧、空压机之后）--- */
    const adZ = 0.62, adR = 0.30, adH = 1.90
    for (const ax of [-1.45, -0.72]) {
      K.cyl(g, 0.26, 0.14, M.dark, ax, by, adZ, { seg: 14 })
      K.cyl(g, adR, adH, alum, ax, by + 0.14, adZ, { seg: 22 })
      const ac = K.sph(g, adR, alum, ax, by + 0.14 + adH, adZ, { half: true })
      ac.scale.y = 0.6
      K.tor(g, adR + 0.012, 0.020, M.steel, ax, by + 0.14 + adH * 0.5, adZ, { rx: Math.PI / 2 })
      K.box(g, 0.16, 0.30, 0.02, M.dark, ax, by + 0.70, adZ - adR - 0.02, { r: 0.02 })
      K.cyl(g, 0.05, 0.12, M.steel, ax, by + 0.14 + adH + adR * 0.58, adZ, { seg: 10 })
    }
    beam(g, [-1.45, 2.62, adZ], [-0.72, 2.62, adZ], 0.060, M.steel)
    handwheel(g, -1.08, 2.62, adZ, M.yellow, M.steel, 0.07)

    /* --- 氮气管道 --- */
    const ng = K.paint('#4a7fb5', 0.45)
    // 吸附器 → 冷箱（高位，两台罐顶接管并到同一根母管后进入冷箱）
    beam(g, [-0.72, 2.62, adZ], [-0.72, 2.62, -0.46], 0.060, M.steel)
    beam(g, [-0.72, 2.62, -0.46], [0.10, 2.62, -0.46], 0.060, M.steel)
    beam(g, [0.10, 2.62, -0.46], [0.10, 2.62, frontZ + 0.06], 0.060, M.steel)
    // 产品氮气管（低位，出机台 +x）；由冷箱下部引出，不从吸附器接
    K.cyl(g, 0.070, 3.60, ng, 0.12, 0.56, -1.62, { axis: 'x', seg: 12 })
    for (const px of [-1.55, -0.30, 1.10]) K.box(g, 0.12, 0.20, 0.28, M.dark, px, 0.30, -1.62, { r: 0.02 })
    handwheel(g, -0.90, 0.63, -1.62, M.yellow, M.steel, 0.08)
    handwheel(g, 1.45, 0.63, -1.62, M.yellow, M.steel, 0.08)
    beam(g, [0.95, 0.56, frontZ], [0.95, 0.56, -1.62], 0.070, ng)
    // 空压机出口 → 吸附器
    beam(g, [kx + 0.34, kTop + 0.34, kz], [kx + 0.34, 2.06, kz], 0.070, M.steel)
    beam(g, [kx + 0.34, 2.06, kz], [-0.72, 2.06, adZ - 0.30], 0.070, M.steel)

    return K.finish({
      g,
      kind: 'side',
      w,
      d,
      h,
      entry: V(0, 0.9, -2.0),
      work: K.workFixed(0, 0.9, -1.70),
      anim(s) {
        const t = s.t || 0
        const dt = s.dt || 0
        const st = s.state
        const run = st === 'busy'
        const sp = run ? 1 : st === 'idle' || st === 'blocked' ? 0.32 : 0
        fan.rotation.z += dt * 7.5 * sp
        const flick = 0.5 + 0.5 * Math.sin(t * 2.3)
        glow.emissiveIntensity = st === 'down' || st === 'off' ? 0 : run ? 0.55 + 0.45 * flick : 0.16
        lampG.emissiveIntensity = run ? 1.4 : st === 'blocked' ? 0.55 : 0.12
      },
    }, o, [1.78, 0.30, -1.72])
  })
})(typeof globalThis !== 'undefined' ? globalThis : this)
