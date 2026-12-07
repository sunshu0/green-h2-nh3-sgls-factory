/*
 * Issue #08：储能集装箱阵列（BESS）与汇集升压变电站的两台自定义机台。
 *
 * 注册：
 *   bess_container  —— 电化学储能预制舱 + PCS 变流舱，侧壁多段 SOC 电量灯带
 *   grid_substation —— 油浸主变 + GIS 开关柜 + 高压母线构架 + HMI 操作屏 + 调频储能舱，
 *                      外送 / 下网双向潮流发光指示条
 *
 * 动态数据只读 globalThis.FactorySkill.SGLS.latestSnapshot（由主循环 / HUD 每帧写入）：
 *   soc（0..1，或 socPct 0..100）、bessState（charging / discharging / full / empty / idle）、
 *   gridExportMW、gridImportMW。
 * 快照缺失、字段非法或读取过程抛错时，一律优雅回退到机台自身的 DES 状态，不抛异常。
 *
 * 约定（references/kit.md、docs/architecture.md §8.5）：
 *   { g, kind: 'side', w, d, h, entry, work(i, p), anim(s) }
 *   静态件由 K.finish 按材质合并；可动件（风扇、灯带）逐个 K.live，避免被合并。
 */
;(function (root) {
  'use strict'
  if (!root || !root.FactorySkill || !root.FactorySkill.Kit) return
  const FS = root.FactorySkill
  const K = FS.Kit
  const T = K.T

  const TAU = Math.PI * 2
  const V = (x, y, z) => new T.Vector3(x, y, z)
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v))

  /* ------------------------------------------------------------ 调色板 */
  // 发光色（灯带 / 潮流条）；全部是带色相的低饱和高亮色，不用纯白，避免 ACES 下过曝。
  const C = {
    charge: new T.Color('#2fe0b0'),   // 充电：青绿
    discharge: new T.Color('#f4a52a'), // 放电：琥珀橙
    idle: new T.Color('#7fd4ff'),      // 待机：淡蓝
    full: new T.Color('#a6e4ff'),      // 满电：更亮的淡蓝
    empty: new T.Color('#ff5a45'),     // 放空：警示红
    off: new T.Color('#33505c'),       // 停机：冷却暗蓝
    exportFlow: new T.Color('#35e08f'), // 外送：翠绿
    importFlow: new T.Color('#f5a524'), // 下网：琥珀橙
    flowOff: new T.Color('#2a3a42'),    // 无潮流：熄灭
    down: new T.Color('#e8412f'),       // 故障：红
  }

  /* ----------------------------------------------------------- 快照读取 */
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

  /** 读取 SGLS.latestSnapshot；允许是对象或返回对象的函数；任何异常都回退为 null。 */
  function readSnapshot() {
    try {
      const S = root.FactorySkill && root.FactorySkill.SGLS
      if (!S) return null
      let snap = S.latestSnapshot
      if (typeof snap === 'function') snap = snap()
      return snap && typeof snap === 'object' ? snap : null
    } catch (e) {
      return null
    }
  }

  /** SOC 归一化到 0..1：优先 soc，其次 socPct；非法值返回 null。 */
  function socOf(snap) {
    if (!snap) return null
    let v = num(snap.soc)
    if (v == null) {
      const pct = num(snap.socPct)
      if (pct != null) v = pct / 100
    }
    if (v == null) return null
    if (v > 1 && v <= 100) v = v / 100
    return clamp(v, 0, 1)
  }

  function bessStateOf(snap) {
    return snap && typeof snap.bessState === 'string' ? snap.bessState.toLowerCase() : ''
  }

  /* ------------------------------------------------------------- 小工具 */
  /** 两点之间的圆杆（母线引下线、构架斜撑）；a、b 为世界/父坐标下的 Vector3。 */
  function rod(parent, a, b, r, mat, seg) {
    const dir = new T.Vector3().subVectors(b, a)
    const len = dir.length()
    if (!(len > 1e-6)) return null
    const m = new T.Mesh(K.cylGeo(r, r, len, seg || 8), mat)
    m.position.copy(a).addScaledVector(dir, 0.5)
    m.quaternion.setFromUnitVectors(V(0, 1, 0), dir.normalize())
    m.castShadow = true
    m.receiveShadow = true
    if (parent) parent.add(m)
    return m
  }

  /** 一段发光灯条：独立克隆材质 + 标记 live，K.freeze 时不会被合并。 */
  function glowSeg(parent, w, h, d, x, yBottom, z, baseColor, role, index) {
    const m = K.box(parent, w, h, d, K.unique(K.emit(baseColor, 0)), x, yBottom, z, { r: Math.min(0.008, h / 3) })
    m.castShadow = false
    m.receiveShadow = false
    m.userData.role = role
    m.userData.index = index
    K.live(m)
    return m
  }

  /* =====================================================================
   * 1. bess_container —— 电化学储能预制舱 + PCS 变流舱
   * ===================================================================*/
  K.def('bess_container', (o) => {
    const w = 6.6, d = 2.9, h = 3.2
    const g = new T.Group()
    const M = K.M()
    const y0 = 0.16                    // 滑撬顶面
    const bodyMat = K.paint(o.color || '#e7e2d4', 0.5)      // 舱体奶油白
    const ribMat = K.paint('#d9d3c3', 0.55)                 // 竖向波纹肋（略深，吃光）
    const casing = K.metal('#c3c8cb', 0.4)                  // PCS 柜体
    const dark = M.dark, steel = M.steel, alu = M.alu

    /* --- 滑撬底座与角件 ------------------------------------------------ */
    K.box(g, 6.5, 0.16, 2.7, dark, 0, 0, 0, { r: 0.02 })
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      K.box(g, 0.2, 0.12, 0.2, steel, sx * 3.18, 0, sz * 1.28, { r: 0.01 })
    }

    /* --- 预制舱壳体 ---------------------------------------------------- */
    const CX = -0.72, CL = 4.9, CH = 2.5, CD = 2.4
    K.box(g, CL, CH, CD, bodyMat, CX, y0, 0, { r: 0.05 })
    // 四角柱
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      K.box(g, 0.12, CH, 0.12, dark, CX + sx * (CL / 2 - 0.05), y0, sz * (CD / 2 - 0.05), { r: 0.01 })
    }
    // 顶部滴檐
    K.box(g, CL + 0.06, 0.07, CD + 0.06, dark, CX, y0 + CH, 0, { r: 0.01 })

    // SOC 灯带与百叶的横向占用范围（竖肋让开，避免穿插）
    const SOC_N = 12
    const bx = -1.35, by = 1.34, bw = 3.3, bh = 0.36
    const segW = 0.245, segGap = 0.025
    const span = SOC_N * segW + (SOC_N - 1) * segGap
    const bandX0 = bx - span / 2 - 0.12, bandX1 = bx + span / 2 + 0.12

    // 竖向波纹肋（前后两面，让开灯带与百叶）
    for (let i = 0; i < 16; i++) {
      const x = CX - (CL - 0.36) / 2 + (i * (CL - 0.36)) / 15
      const frontFree = x < bandX0 || x > bandX1
      const frontLouverFree = x < 0.3 || x > 1.3
      const backFree = x < -2.65 || x > -1.25
      if (frontFree && frontLouverFree) K.box(g, 0.05, CH - 0.26, 0.03, ribMat, x, y0 + 0.13, -(CD / 2 + 0.015), { r: 0 })
      if (backFree) K.box(g, 0.05, CH - 0.26, 0.03, ribMat, x, y0 + 0.13, CD / 2 + 0.015, { r: 0 })
    }

    /* --- -x 端双开门 --------------------------------------------------- */
    const dx = CX - CL / 2 - 0.03
    K.box(g, 0.06, CH - 0.18, CD - 0.16, bodyMat, dx, y0 + 0.09, 0, { r: 0.01 })
    K.box(g, 0.02, CH - 0.3, 0.05, dark, dx - 0.04, y0 + 0.16, 0, { r: 0 })
    for (const sz of [-1, 1]) {
      K.box(g, 0.03, 0.34, 0.04, steel, dx - 0.07, y0 + 1.06, sz * 0.14, { r: 0.01 })
      K.box(g, 0.02, 0.1, 0.06, dark, dx - 0.045, y0 + 0.4, sz * 0.55, { r: 0 })
    }

    /* --- 散热百叶格栅 -------------------------------------------------- */
    const louver = (cx, yBottom, cw, chh, zFace, dir) => {
      K.box(g, cw + 0.1, chh + 0.1, 0.02, dark, cx, yBottom - 0.05, zFace + dir * 0.008, { r: 0.01 })
      for (let i = 0; i < 7; i++) {
        K.box(g, cw, 0.055, 0.05, steel, cx, yBottom + 0.08 + (i * (chh - 0.16)) / 6, zFace + dir * 0.035, { r: 0.005, rx: -dir * 0.55 })
      }
    }
    louver(0.8, 1.0, 0.9, 1.15, -CD / 2, -1)
    louver(-1.95, 1.0, 1.3, 1.15, CD / 2, 1)

    /* --- 侧壁多段 SOC 电量灯带 ----------------------------------------- */
    K.box(g, bw, bh, 0.05, dark, bx, by - bh / 2, -CD / 2 - 0.03, { r: 0.01 })
    K.box(g, bw + 0.05, 0.03, 0.06, steel, bx, by + bh / 2, -CD / 2 - 0.035, { r: 0.005 })
    K.box(g, bw + 0.05, 0.03, 0.06, steel, bx, by - bh / 2 - 0.03, -CD / 2 - 0.035, { r: 0.005 })
    const socSegs = []
    for (let i = 0; i < SOC_N; i++) {
      const x = bx - span / 2 + segW / 2 + i * (segW + segGap)
      const seg = glowSeg(g, segW, 0.22, 0.02, x, by - 0.11, -CD / 2 - 0.065, '#7fd4ff', 'socBar', i)
      socSegs.push(seg)
    }

    /* --- 顶部空调、泄压阀与通风 ---------------------------------------- */
    const fans = []
    const roofUnit = (cx, cz, cw, cd, chh) => {
      K.box(g, cw, chh, cd, bodyMat, cx, y0 + CH + 0.07, cz, { r: 0.03 })
      K.box(g, cw + 0.04, 0.05, cd + 0.04, steel, cx, y0 + CH + 0.07 + chh - 0.02, cz, { r: 0.01 })
      const ringY = y0 + CH + 0.07 + chh + 0.02
      const ring = K.tor(g, Math.min(cw, cd) * 0.3, 0.024, steel, cx, ringY, cz, { rx: Math.PI / 2 })
      ring.castShadow = false
      const fan = K.live(K.group(g, cx, ringY, cz))
      K.cyl(fan, 0.055, 0.05, dark, 0, 0, 0, { seg: 12 })
      for (let i = 0; i < 3; i++) {
        const blade = K.group(fan, 0, 0, 0)
        blade.rotation.y = (i * TAU) / 3
        K.box(blade, 0.28, 0.012, 0.085, alu, 0, 0, 0, { r: 0.004 })
      }
      fans.push(fan)
    }
    roofUnit(-2.3, 0.25, 1.0, 0.8, 0.4)
    roofUnit(-1.05, 0.1, 0.8, 0.7, 0.34)

    // 泄压阀
    K.cyl(g, 0.16, 0.05, steel, 0.85, y0 + CH + 0.07, 0.2, { seg: 18 })
    K.cyl(g, 0.09, 0.22, dark, 0.85, y0 + CH + 0.12, 0.2, { seg: 14 })
    K.cyl(g, 0.14, 0.04, steel, 0.85, y0 + CH + 0.34, 0.2, { seg: 18 })
    K.sph(g, 0.1, steel, 0.85, y0 + CH + 0.37, 0.2, { half: true })

    /* --- PCS 变流器柜 --------------------------------------------------- */
    const PX = 2.55, PW = 1.35, PH = 2.1, PD = 1.5
    K.box(g, PW, PH, PD, casing, PX, y0, 0, { r: 0.04 })
    K.box(g, PW + 0.06, 0.1, PD + 0.06, dark, PX, y0, 0, { r: 0.02 })
    K.box(g, PW + 0.06, 0.07, PD + 0.06, dark, PX, y0 + PH, 0, { r: 0.02 })
    // 前面板横向散热缝
    for (let i = 0; i < 6; i++) K.box(g, PW - 0.18, 0.045, 0.02, dark, PX, y0 + 0.55 + i * 0.075, -PD / 2 - 0.005, { r: 0 })
    // 右侧竖向散热齿
    for (let i = 0; i < 8; i++) K.box(g, 0.05, 1.3, 0.06, alu, PX + PW / 2 + 0.02, y0 + 0.45, -PD / 2 + 0.18 + i * 0.14, { r: 0.005 })
    // 运行状态灯（可动）
    const runLed = glowSeg(g, 0.07, 0.07, 0.02, PX - 0.42, y0 + PH - 0.3, -PD / 2 - 0.012, '#35e08f', 'pcsLed', 0)
    K.box(g, 0.07, 0.07, 0.02, K.paint('#7a3a32', 0.5), PX - 0.28, y0 + PH - 0.3, -PD / 2 - 0.012, { r: 0.01 })
    K.panel(g, PX - 0.55, 0, -PD / 2 - 0.23, Math.PI, 'bars')

    // 舱体到 PCS 的电缆桥架
    K.box(g, 1.15, 0.12, 0.34, steel, 1.55, 0.55, 0.55, { r: 0.01 })

    /* --- 防撞护栏 ------------------------------------------------------- */
    const bollard = (x, z) => {
      K.cyl(g, 0.075, 0.85, M.yellow, x, 0, z, { seg: 14 })
      K.cyl(g, 0.088, 0.05, dark, x, 0.85, z, { seg: 14 })
    }
    bollard(-3.15, -1.2)
    bollard(-3.15, 1.2)
    bollard(2.45, -1.35)
    bollard(3.15, -1.35)
    for (const y of [0.45, 0.72]) K.box(g, 0.78, 0.05, 0.05, M.yellow, 2.8, y, -1.35, { r: 0.01 })

    return K.finish({
      g, kind: 'side', w, d, h,
      entry: V(0, 1.0, -d / 2 - 0.1),
      work: () => V(-1.35, 0.95, -1.0),
      anim(s) {
        const snap = readSnapshot()
        const bstate = bessStateOf(snap)
        const soc = socOf(snap)

        // 顶部空调风机：运行转动，停机静止
        const running = s.state === 'busy' || bstate === 'charging' || bstate === 'discharging'
        const spin = s.state === 'off' ? 0 : running ? 9 : 2.2
        for (const f of fans) f.rotation.y += s.dt * spin

        // SOC 灯带：有快照听快照，没有快照按 DES 状态优雅回退
        let col = C.idle, fill = 0.5, dir = 0, blink = false
        if (snap) {
          fill = soc == null ? 0.5 : soc
          if (bstate === 'charging') { col = C.charge; dir = 1 }
          else if (bstate === 'discharging') { col = C.discharge; dir = -1 }
          else if (bstate === 'full') col = C.full
          else if (bstate === 'empty') { col = C.empty; blink = true }
          else col = C.idle
        } else if (s.state === 'busy') { col = C.charge; dir = 1; fill = 0.62 }
        else if (s.state === 'blocked') { col = C.discharge; dir = -1; fill = 0.86 }
        else if (s.state === 'down') { col = C.empty; fill = 0.28; blink = true }
        else if (s.state === 'off') { col = C.off; fill = 0 }
        else { col = C.idle; fill = 0.5 }

        const lit = Math.round(clamp(fill, 0, 1) * SOC_N)
        for (let i = 0; i < SOC_N; i++) {
          const mat = socSegs[i].material
          mat.emissive.copy(col)
          if (i < lit) {
            let k = 1.35 + 0.35 * Math.sin(s.t * 1.7 + i * 0.6)
            if (dir) k *= 0.72 + 0.28 * Math.max(0, Math.sin(s.t * 3.4 - dir * i * 0.7))
            if (blink) k *= 0.55 + 0.45 * Math.abs(Math.sin(s.t * 4.5))
            mat.emissiveIntensity = k
          } else {
            mat.emissiveIntensity = 0.035
          }
        }

        // PCS 运行灯
        const led = runLed.material
        if (s.state === 'down') {
          led.emissive.copy(C.down)
          led.emissiveIntensity = Math.floor(s.t * 2.5) % 2 ? 2.4 : 0.3
        } else if (running) {
          led.emissive.copy(C.charge)
          led.emissiveIntensity = 1.6 + 0.6 * Math.sin(s.t * 4)
        } else {
          led.emissive.copy(C.idle)
          led.emissiveIntensity = 0.5
        }
      },
    }, o, [3.0, y0 + PH + 0.07, -0.55])
  })

  /* =====================================================================
   * 2. grid_substation —— 汇集升压变电站 + 并网母线汇流 + 调频 BESS 预制舱
   * ===================================================================*/
  K.def('grid_substation', (o) => {
    const w = 6.0, d = 4.0, h = 3.8
    const g = new T.Group()
    const M = K.M()
    const y0 = 0.12                                  // 混凝土平台顶面
    const padMat = K.paint('#bdb9ad', 0.82)          // 干硬灰平台
    const tankMat = K.paint('#55655d', 0.5, 0.12)    // 主变油箱（灰绿）
    const porc = K.paint('#cbbaa3', 0.42)            // 瓷套
    const casing = K.metal('#b9bfc3', 0.38)          // GIS 壳体
    const acc = K.paint(o.accent || K.C.orange, 0.45) // 站 accent
    const cabinMat = K.paint(o.color || '#e7e2d4', 0.5)
    const dark = M.dark, steel = M.steel, alu = M.alu

    /* --- 混凝土平台 ----------------------------------------------------- */
    K.box(g, 5.9, 0.12, 3.9, padMat, 0, 0, 0, { r: 0.02 })

    /* --- 油浸式主变压器 ------------------------------------------------ */
    const TX = -1.3, TZ = 0.15, TW = 2.0, TH = 1.5, TD = 1.3
    const tankTop = y0 + 0.1 + TH
    K.box(g, TW + 0.1, 0.1, TD + 0.1, dark, TX, y0, TZ, { r: 0.01 })          // 基础
    K.box(g, TW, TH, TD, tankMat, TX, y0 + 0.1, TZ, { r: 0.04 })              // 油箱
    K.box(g, TW + 0.06, 0.1, TD + 0.06, alu, TX, tankTop, TZ, { r: 0.02 })    // 顶盖
    const coverTop = tankTop + 0.1
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      K.box(g, 0.14, 0.1, 0.1, steel, TX + sx * (TW / 2 - 0.1), coverTop, TZ + sz * (TD / 2 - 0.1), { r: 0.01 })
    }

    // 散热片阵：前后各一组，含上下集油管
    const radiator = (zFace, dir) => {
      const zc = zFace + dir * 0.19
      K.cyl(g, 0.045, TW - 0.2, steel, TX, y0 + 0.62, zc, { axis: 'x', seg: 10 })
      K.cyl(g, 0.045, TW - 0.2, steel, TX, y0 + 1.48, zc, { axis: 'x', seg: 10 })
      for (let i = 0; i < 9; i++) {
        const x = TX - (TW - 0.36) / 2 + (i * (TW - 0.36)) / 8
        K.box(g, 0.035, 0.86, 0.34, tankMat, x, y0 + 0.62, zc, { r: 0.004 })
      }
    }
    radiator(TZ - TD / 2, -1)
    radiator(TZ + TD / 2, 1)

    // 前侧散热风扇（可动）
    const fans = []
    const fanZ = TZ - TD / 2 - 0.19 - 0.19
    for (const fx of [TX - 0.55, TX + 0.55]) {
      const fan = K.live(K.group(g, fx, y0 + 0.95, fanZ))
      const ring = K.tor(fan, 0.21, 0.02, steel, 0, 0, 0.02, {})
      ring.castShadow = false
      K.cyl(fan, 0.055, 0.09, dark, 0, 0, 0, { axis: 'z', seg: 12 })
      for (let i = 0; i < 3; i++) {
        const blade = K.group(fan, 0, 0, 0)
        blade.rotation.z = (i * TAU) / 3
        K.box(blade, 0.09, 0.34, 0.014, alu, 0, 0, 0, { r: 0.004 })
        K.box(blade, 0.15, 0.06, 0.014, alu, 0.06, 0.27, 0, { r: 0.004 })
      }
      fans.push(fan)
    }

    // 油枕与支架
    K.cyl(g, 0.24, 1.4, steel, TX, coverTop + 0.2, TZ, { axis: 'x', seg: 20 })
    for (const dx of [-0.55, 0.55]) K.box(g, 0.08, 0.24, 0.08, dark, TX + dx, coverTop - 0.02, TZ, { r: 0.01 })
    K.box(g, 0.06, 0.22, 0.03, K.emit('#9fe0ff', 0.25), TX + 0.66, coverTop + 0.14, TZ - 0.24, { r: 0.005 })

    // 瓷瓶套管：高压 3 支（后排）+ 低压 4 支（前排）
    const bushing = (x, z, hb, rBase) => {
      K.cyl(g, rBase, 0.12, alu, x, coverTop, z, { seg: 14 })
      K.cyl(g, rBase * 0.42, hb, porc, x, coverTop + 0.12, z, { r2: rBase, seg: 18 })
      const n = Math.max(3, Math.round(hb / 0.14))
      for (let i = 1; i <= n; i++) {
        K.tor(g, rBase * 0.78, 0.018, porc, x, coverTop + 0.12 + (hb * i) / (n + 1), z, { rx: Math.PI / 2 })
      }
      K.cyl(g, 0.026, 0.12, M.chrome, x, coverTop + 0.12 + hb, z, { seg: 10 })
      return coverTop + 0.12 + hb + 0.12
    }
    const hvTop = []
    for (const dx of [-0.55, 0, 0.55]) hvTop.push(bushing(TX + dx, TZ + 0.4, 0.7, 0.1))
    for (const dx of [-0.6, -0.2, 0.2, 0.6]) bushing(TX + dx, TZ - 0.4, 0.42, 0.075)

    /* --- GIS 开关柜 ----------------------------------------------------- */
    const GX = 1.4, GZ = -0.4, GW = 2.0, GH = 1.5, GD = 1.0
    const gisTop = y0 + 0.1 + GH
    K.box(g, GW + 0.08, 0.1, GD + 0.08, dark, GX, y0, GZ, { r: 0.01 })
    K.box(g, GW, GH, GD, casing, GX, y0 + 0.1, GZ, { r: 0.03 })
    K.box(g, GW + 0.04, 0.06, GD + 0.04, alu, GX, gisTop, GZ, { r: 0.01 })
    for (let i = 1; i < 4; i++) {
      K.box(g, 0.02, GH - 0.16, 0.015, dark, GX - GW / 2 + (GW * i) / 4, y0 + 0.16, GZ - GD / 2 - 0.005, { r: 0 })
    }
    for (const dx of [-0.6, 0, 0.6]) {
      K.cyl(g, 0.06, 0.34, porc, GX + dx, gisTop + 0.04, GZ, { r2: 0.09, seg: 12 })
      K.cyl(g, 0.03, 0.08, M.chrome, GX + dx, gisTop + 0.38, GZ, { seg: 10 })
    }

    /* --- 双向潮流发光指示条（外送翠绿 / 下网琥珀橙） -------------------- */
    const flowBottom = y0 + 1.21
    K.box(g, 1.72, 0.34, 0.06, dark, GX, flowBottom, GZ - GD / 2 - 0.03, { r: 0.01 })
    K.box(g, 1.76, 0.025, 0.065, steel, GX, flowBottom + 0.34, GZ - GD / 2 - 0.03, { r: 0.005 })
    const flowRow = (role, yCenter) => {
      const n = 6, sw = 0.24, gap = 0.03
      const rowSpan = n * sw + (n - 1) * gap
      const arr = []
      for (let i = 0; i < n; i++) {
        const x = GX - rowSpan / 2 + sw / 2 + i * (sw + gap)
        arr.push(glowSeg(g, sw, 0.085, 0.015, x, yCenter - 0.0425, GZ - GD / 2 - 0.065, '#35e08f', role, i))
      }
      return arr
    }
    const exportSegs = flowRow('flowExport', flowBottom + 0.235)
    const importSegs = flowRow('flowImport', flowBottom + 0.1)

    /* --- 高压母线构架（门形，格构式塔架） ------------------------------ */
    const GZb = 1.7, gx1 = -2.6, gx2 = 2.6, gh = 3.5
    const beamBottom = y0 + 0.1 + gh - 0.16
    for (const x of [gx1, gx2]) {
      K.box(g, 0.42, 0.1, 0.42, dark, x, y0, GZb, { r: 0.01 })
      for (const lx of [-0.16, 0.16]) K.box(g, 0.09, gh, 0.09, steel, x + lx, y0 + 0.1, GZb, { r: 0.01 })
      for (let k = 0; k < 3; k++) {
        const yA = y0 + 0.3 + k * 1.1, yB = yA + 1.0
        rod(g, V(x - 0.16, yA, GZb), V(x + 0.16, yB, GZb), 0.022, steel, 6)
        rod(g, V(x + 0.16, yA, GZb), V(x - 0.16, yB, GZb), 0.022, steel, 6)
      }
      for (const y of [1.2, 2.3, 3.4]) K.box(g, 0.4, 0.05, 0.06, steel, x, y, GZb, { r: 0.005 })
    }
    K.box(g, gx2 - gx1 + 0.32, 0.16, 0.16, steel, 0, beamBottom + 0.08, GZb, { r: 0.01 })
    // 端部斜撑
    rod(g, V(gx1, y0 + 3.3, GZb), V(gx1 + 0.62, beamBottom, GZb), 0.025, steel, 6)
    rod(g, V(gx2, y0 + 3.3, GZb), V(gx2 - 0.62, beamBottom, GZb), 0.025, steel, 6)

    // 悬垂绝缘子串 + 引下线
    for (let k = 0; k < 3; k++) {
      const x = TX + (k - 1) * 0.55
      K.cyl(g, 0.02, 0.52, steel, x, beamBottom - 0.46, GZb, { seg: 8 })
      for (let i = 0; i < 5; i++) K.cyl(g, 0.09, 0.035, porc, x, beamBottom - 0.02 - i * 0.09, GZb, { seg: 12 })
      rod(g, V(x, beamBottom - 0.46, GZb), V(x, hvTop[k] - 0.02, TZ + 0.4), 0.022, steel, 8)
    }

    /* --- HMI 操作屏 ----------------------------------------------------- */
    K.panel(g, 0.45, 0, -1.25, Math.PI, 'graph')

    /* --- 旁置调频 BESS 预制舱 ------------------------------------------ */
    const BX = 2.1, BZ = -1.5, BW = 1.55, BH = 2.0, BD = 0.85
    K.box(g, BW + 0.1, 0.1, BD + 0.1, dark, BX, y0, BZ, { r: 0.01 })
    K.box(g, BW, BH, BD, cabinMat, BX, y0 + 0.1, BZ, { r: 0.03 })
    K.box(g, BW + 0.04, 0.07, BD + 0.04, acc, BX, y0 + 0.1 + BH, BZ, { r: 0.01 })
    K.box(g, 0.62, 1.7, 0.03, alu, BX - 0.35, y0 + 0.18, BZ - BD / 2 - 0.02, { r: 0.01 })
    K.box(g, 0.05, 0.2, 0.05, steel, BX - 0.08, y0 + 0.96, BZ - BD / 2 - 0.05, { r: 0 })
    for (let i = 0; i < 6; i++) K.box(g, 0.4, 0.05, 0.02, dark, BX + 0.45, y0 + 0.5 + i * 0.11, BZ - BD / 2 - 0.02, { r: 0 })
    K.box(g, 0.18, 0.1, 0.015, K.emit('#7fd4ff', 0.8), BX + 0.42, y0 + 1.62, BZ - BD / 2 - 0.03, { r: 0.005 })
    K.box(g, 0.6, 0.24, 0.5, alu, BX + 0.3, y0 + 0.1 + BH + 0.07, BZ, { r: 0.02 })
    K.cyl(g, 0.075, 0.8, M.yellow, 1.45, y0, -1.9, { seg: 12 })
    K.cyl(g, 0.075, 0.8, M.yellow, 2.75, y0, -1.9, { seg: 12 })

    /* --- 安全标线与警示桩 ---------------------------------------------- */
    const sx0 = TX - 1.25, sx1 = TX + 1.25, sz0 = TZ - 1.15, sz1 = TZ + 1.25
    for (const [cx, cz, cw, cd] of [
      [(sx0 + sx1) / 2, sz0, sx1 - sx0, 0.06],
      [(sx0 + sx1) / 2, sz1, sx1 - sx0, 0.06],
      [sx0, (sz0 + sz1) / 2, 0.06, sz1 - sz0],
      [sx1, (sz0 + sz1) / 2, 0.06, sz1 - sz0],
    ]) K.box(g, cw, 0.02, cd, M.yellow, cx, y0, cz, { r: 0.005 })
    for (const x of [-2.2, -0.4]) {
      K.cyl(g, 0.07, 0.8, M.yellow, x, y0, -1.1, { seg: 12 })
      K.cyl(g, 0.082, 0.05, dark, x, y0 + 0.8, -1.1, { seg: 12 })
    }

    return K.finish({
      g, kind: 'side', w, d, h,
      entry: V(0, 1.0, -d / 2 - 0.05),
      work: () => V(-1.3, 1.0, -1.1),
      anim(s) {
        const snap = readSnapshot()
        const expMW = snap ? num(snap.gridExportMW) : null
        const impMW = snap ? num(snap.gridImportMW) : null
        const chargeMW = snap ? num(snap.bessChargeMW) : null
        const dischargeMW = snap ? num(snap.bessDischargeMW) : null

        // 潮流方向：快照优先；无快照时按 DES 状态回退；都没有则熄灭
        let mode = 'idle'
        if (snap) {
          if (expMW != null && expMW > 1e-3) mode = 'export'
          else if (impMW != null && impMW > 1e-3) mode = 'import'
        } else if (s.state === 'busy') mode = 'export'
        else if (s.state === 'blocked') mode = 'import'
        else if (s.state === 'down') mode = 'down'

        const setRow = (segs, active, color, dirSign) => {
          for (let i = 0; i < segs.length; i++) {
            const mat = segs[i].material
            if (active) {
              mat.emissive.copy(color)
              const ph = s.t * 3.2 - dirSign * i * 0.85
              const p = Math.max(0, Math.sin(ph))
              mat.emissiveIntensity = 0.5 + 2.1 * p * p
            } else {
              mat.emissive.copy(C.flowOff)
              mat.emissiveIntensity = 0.05 + 0.03 * Math.sin(s.t * 1.3 + i * 0.4)
            }
          }
        }
        if (mode === 'down') {
          const on = Math.floor(s.t * 2.5) % 2 === 0
          for (const segs of [exportSegs, importSegs]) {
            for (const seg of segs) {
              seg.material.emissive.copy(C.down)
              seg.material.emissiveIntensity = on ? 1.5 : 0.05
            }
          }
        } else {
          setRow(exportSegs, mode === 'export', C.exportFlow, 1)
          setRow(importSegs, mode === 'import', C.importFlow, -1)
        }

        // 主变散热风扇：带电运行才转
        const running = s.state === 'busy' ||
          (chargeMW != null && chargeMW > 1e-3) ||
          (dischargeMW != null && dischargeMW > 1e-3)
        const spin = s.state === 'off' ? 0 : running ? 7 : 1.6
        for (const f of fans) f.rotation.z += s.dt * spin
      },
    }, o, [2.25, gisTop + 0.06, -0.2])
  })
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this)
