/*
 * 源网荷储一体化 × 风光制氢制氨 —— 自定义 3D 微缩机台（Issue #07）
 *
 * 本文件只做一件事：向 FactorySkill.Kit 注册两款机台，供 runtime/world.js
 * 通过 K.build('wind_turbine') / K.build('solar_array') 构建。
 *
 *   wind_turbine  风力发电机组
 *                 混凝土基座 + 锥形塔筒 + 机舱（红色航空障碍灯）+ 三叶轮毂
 *                 （K.live 旋转组，叶片根部到叶尖平滑收窄）+ 底部箱式升压变与护栏
 *   solar_array   光伏阵列与汇流逆变单元
 *                 三排朝南倾斜的深蓝晶硅板（金属边框 + 支架立柱）
 *                 + 奶油灰集中式汇流逆变器箱 + 动态出力发光灯带（K.unique 发光材质）
 *
 * 运行环境
 *   - 浏览器：由 scripts/build.mjs 作为普通 <script> 内联。文件内没有顶层
 *     import / export，也不含 script 结束标签字样，避免破坏单文件页面的字符串语义。
 *   - Node：无头运行（tests/kit-wind-solar.test.mjs 的 vm 沙箱）里若没有
 *     FactorySkill.Kit 就直接 return，保证不抛错、不产生副作用。
 *
 * 尺寸与状态映射（docs/architecture.md v1.0 §8.5）
 *   wind_turbine : side，7.0 × 7.0 × 9.0 m，entry (0, 0.9, -3.6)
 *                  busy 叶轮旋转；idle / blocked 慢速微转（blocked 顺桨）；
 *                  down 停转并让红色航空灯闪烁告警；off 停转
 *   solar_array  : side，7.5 × 4.5 × 1.4 m，entry (0, 0.5, -2.3)
 *                  busy 灯带青绿/金黄脉冲；blocked / idle 低亮；
 *                  down 红色告警；off 熄灯
 *   转速与亮度优先联动 globalThis.FactorySkill.SGLS.latestSnapshot 的
 *   windCapacityFactor / solarCapacityFactor（0..1，表示当时资源出力水平）；
 *   没有快照时按状态使用默认值，夜间光伏出力为 0 时低亮休眠。
 *
 * 确定性：不调用 Math.random，动画只依赖传入的 s.t / s.dt 与已注册的瞬时快照。
 */
;(function (root) {
  'use strict';

  const FS = root.FactorySkill;
  if (!FS || !FS.Kit) return; // Node / 无 Kit 环境：安全跳过
  const K = FS.Kit;
  if (typeof K.def !== 'function') return;
  const T = K.T || root.THREE;
  if (!T) return;

  const TAU = Math.PI * 2;
  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const finite = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  const stateOf = (s) => (s && typeof s.state === 'string' ? s.state : 'off');
  const frameOf = (s) => ({
    t: finite(s && s.t, 0),
    dt: Math.min(0.5, Math.max(0, finite(s && s.dt, 0))),
    k: finite(s && s.k, 0),
  });

  /** 读取 SGLS.latestSnapshot 的容量因子（0..1）；没有快照时返回 null */
  function capacityFactor(name) {
    const sg = FS.SGLS;
    const snap = sg && sg.latestSnapshot;
    const v = snap && snap[name];
    return typeof v === 'number' && Number.isFinite(v) ? clamp01(v) : null;
  }

  /** work() 用的定点点位（每帧返回新向量，避免调用方改动内部状态） */
  const workAt = (x, y, z) => () => K.V(x, y, z);

  /** 简易护栏：立柱 + 两道横杆；全部不透明，可被 K.freeze 合并 */
  function fenceRun(g, x0, z0, x1, z1, h, mat) {
    const dx = x1 - x0;
    const dz = z1 - z0;
    const L = Math.hypot(dx, dz);
    if (L < 0.05) return;
    const n = Math.max(1, Math.round(L / 0.8));
    for (let i = 0; i <= n; i++) {
      K.box(g, 0.05, h, 0.05, mat, x0 + (dx * i) / n, 0, z0 + (dz * i) / n, { r: 0.01 });
    }
    const ry = Math.atan2(-dz, dx);
    K.box(g, L, 0.04, 0.035, mat, (x0 + x1) / 2, h * 0.42, (z0 + z1) / 2, { r: 0.008, ry });
    K.box(g, L, 0.04, 0.035, mat, (x0 + x1) / 2, h * 0.82, (z0 + z1) / 2, { r: 0.008, ry });
  }

  /* =====================================================================
   * wind_turbine —— 风力发电机组（7.0 × 7.0 × 9.0 m）
   * ===================================================================*/
  K.def('wind_turbine', (o) => {
    const w = 7.0;
    const d = 7.0;
    const h = 9.0;
    const g = new T.Group();
    const body = K.paint(o.color || '#ece6d8', 0.5, 0.05); // 奶油塔筒与机舱，不用纯白
    const acc = K.paint(o.accent || K.C.teal, 0.45, 0.1);
    const concrete = K.paint('#c6c0b1', 0.85);
    const steel = K.metal(K.C.steel, 0.38);
    const dark = K.paint(K.C.graphite, 0.55);
    const bladeMat = K.paint('#ece8dc', 0.42, 0.06);
    const safety = K.paint(K.C.safety, 0.5);
    const beaconMat = K.unique(K.emit('#ff4a3d', 0.5)); // 每台独立，可单独闪红

    // 混凝土场坪 + 基座
    K.box(g, 6.2, 0.04, 6.2, concrete, 0, 0, 0.35, { r: 0.02 });
    K.box(g, 3.2, 0.28, 3.2, concrete, 0, 0.04, 0.65, { r: 0.06 });
    K.bolts(g, [[-1.35, -0.75], [1.35, -0.75], [-1.35, 2.05], [1.35, 2.05]], 0.32, steel);

    // 锥形塔筒（上细下粗）+ 基础法兰 + 检修门 + 爬梯（带 3 个固定支架）
    K.cyl(g, 0.8, 0.1, steel, 0, 0.32, 0.65, { seg: 28 });
    K.cyl(g, 0.24, 5.84, body, 0, 0.42, 0.65, { r2: 0.46, seg: 28 });
    K.tor(g, 0.39, 0.022, acc, 0, 2.45, 0.65, { rx: Math.PI / 2 });
    K.box(g, 0.4, 0.8, 0.06, dark, 0, 0.55, 0.22, { r: 0.01 });
    for (const sx of [-0.13, 0.13]) K.box(g, 0.03, 2.6, 0.03, steel, sx, 0.55, 0.2, { r: 0.006 });
    for (let i = 0; i < 9; i++) K.box(g, 0.24, 0.025, 0.03, steel, 0, 0.68 + i * 0.28, 0.2, { r: 0.006 });
    for (let i = 0; i < 3; i++) K.box(g, 0.05, 0.05, 0.12, steel, 0, 1.4 + i * 0.8, 0.24, { r: 0.006 });

    // 机舱：沿 z 轴布置，前端朝 -z（光伏/风机的“正面”都在 -z）
    const nac = K.group(g, 0, 6.26, 0.65);
    K.box(nac, 0.95, 0.6, 1.9, body, 0, 0.02, 0.1, { r: 0.14 });
    K.box(nac, 0.86, 0.08, 1.72, acc, 0, 0.62, 0.1, { r: 0.04 });
    K.cyl(nac, 0.26, 0.5, body, 0, 0.32, -1.05, { axis: 'z', seg: 18 });
    for (let i = 0; i < 4; i++) K.box(nac, 0.52, 0.025, 0.03, dark, 0, 0.18 + i * 0.11, 1.07, { r: 0.004 });
    for (const sx of [-1, 1]) K.box(nac, 0.03, 0.3, 0.9, dark, sx * 0.485, 0.12, 0.35, { r: 0.004 });
    K.tor(g, 0.3, 0.04, dark, 0, 6.27, 0.65, { rx: Math.PI / 2 }); // 偏航轴承

    // 红色航空障碍警示灯（机舱顶部后缘）
    const beacon = K.sph(g, 0.085, beaconMat, 0, 6.99, 1.52);
    beacon.castShadow = false;

    // 三叶轮毂：K.live 旋转组；叶片根部粗、叶尖细，平滑收窄
    const rotor = K.live(K.group(g, 0, 6.58, -0.66));
    K.sph(rotor, 0.3, body, 0, 0, 0);
    K.cyl(rotor, 0.12, 0.2, acc, 0, 0, -0.08, { axis: 'z', seg: 16 });
    const blades = [];
    for (let i = 0; i < 3; i++) {
      const b = K.group(rotor, 0, 0, 0);
      b.rotation.z = (i * TAU) / 3;
      const blade = K.cyl(b, 0.028, 2.2, bladeMat, 0, 0.22, 0, { r2: 0.17, seg: 10 });
      blade.scale.z = 0.42; // 压扁成叶片剖面
      blades.push(blade);
    }

    // 底部箱式升压变：混凝土台 + 箱体 + 套管 + 冷却片 + 护栏
    const tx = 2.35;
    const tz = -1.15;
    K.box(g, 1.2, 0.1, 0.9, concrete, tx, 0.04, tz, { r: 0.02 });
    K.box(g, 1.05, 0.82, 0.72, body, tx, 0.14, tz, { r: 0.06 });
    K.box(g, 1.07, 0.06, 0.74, dark, tx, 0.96, tz, { r: 0.02 });
    for (let i = -1; i <= 1; i++) K.cyl(g, 0.05, 0.16, K.paint('#d9d4c6'), tx + i * 0.28, 1.02, tz, { seg: 12 });
    for (let i = 0; i < 5; i++) {
      for (const sx of [-1, 1]) K.box(g, 0.035, 0.5, 0.46, K.paint('#b6b0a2'), tx + sx * 0.545, 0.22, tz - 0.36 + i * 0.18, { r: 0.006 });
    }
    fenceRun(g, 1.35, -2.0, 2.0, -2.0, 1.3, safety);
    fenceRun(g, 2.7, -2.0, 3.35, -2.0, 1.3, safety);
    fenceRun(g, 3.35, -2.0, 3.35, -0.3, 1.3, safety);
    fenceRun(g, 3.35, -0.3, 1.35, -0.3, 1.3, safety);
    fenceRun(g, 1.35, -0.3, 1.35, -2.0, 1.3, safety);

    let spin = 0; // 累积转角（2π 循环，三叶片视觉连续）
    let rate = 0; // 平滑后的角速度
    let feather = 0; // blocked 顺桨角

    return K.finish({
      g,
      kind: 'side',
      w,
      d,
      h,
      entry: K.V(0, 0.9, -3.6),
      work: workAt(0, 1.0, -2.6),
      anim(s) {
        const st = stateOf(s);
        const { t, dt } = frameOf(s);
        const cf = capacityFactor('windCapacityFactor');

        // 目标角速度：有快照时按容量因子调速；没有快照时 busy 用默认转速
        let target;
        if (st === 'down' || st === 'off') target = 0;
        else if (st === 'busy') target = cf == null ? 1.35 : 0.5 + 2.0 * cf;
        else target = st === 'blocked' ? 0.1 : 0.24; // idle / blocked 慢速微转

        // 平滑过渡，避免状态切换时转速突跳
        rate += (target - rate) * Math.min(1, dt * 1.6);
        spin += dt * rate;
        if (spin >= TAU) spin -= TAU;
        rotor.rotation.z = spin;

        // blocked 时叶片绕自身径向轴顺桨
        const featherTarget = st === 'blocked' ? Math.PI / 2 : 0;
        feather += (featherTarget - feather) * Math.min(1, dt * 1.2);
        for (const b of blades) b.rotation.y = feather;

        // 红色航空灯：down 时闪烁告警，其余状态保持可见的弱光
        const blink = Math.sin(t * 7.2) > 0;
        beaconMat.emissiveIntensity = st === 'down' ? (blink ? 5 : 0.35) : st === 'off' ? 0.15 : 0.55;
      },
    }, o, [2.7, 1.02, -1.15]);
  });

  /* =====================================================================
   * solar_array —— 光伏阵列与汇流逆变单元（7.5 × 4.5 × 1.4 m）
   * ===================================================================*/
  K.def('solar_array', (o) => {
    const w = 7.5;
    const d = 4.5;
    const h = 1.4;
    const g = new T.Group();
    const frameMat = K.metal(K.C.alu, 0.35);
    const cellMat = K.paint('#1e3c6e', 0.36, 0.18); // 深蓝晶硅
    const lineMat = K.paint('#16233f', 0.5, 0.1);
    const padMat = K.paint('#cfc9ba', 0.85);
    const cream = K.paint('#d9d5c7', 0.5, 0.05); // 奶油灰逆变器箱
    const dark = K.paint(K.C.graphite, 0.5);
    const steel = K.metal(K.C.steel, 0.4);
    const glowMat = K.unique(K.emit('#2fd8a8', 1.2)); // 每台独立，可单独脉冲 / 告警

    K.box(g, 7.2, 0.04, 4.2, padMat, 0, 0, 0, { r: 0.02 });

    // 三排朝南（-z）倾斜的晶硅组件：金属边框 + 电池片 + 汇流栅线 + 支架立柱
    const ROW_Z = [-1.25, 0, 1.25];
    const MOD_X = [-2.31, -0.77, 0.77, 2.31];
    const TILT = 0.42; // 约 24°
    const rowY = 0.62;
    for (const rz of ROW_Z) {
      const row = K.group(g, 0, rowY, rz);
      row.rotation.x = -TILT; // +z 边抬高，-z 边朝南压低
      for (const mx of MOD_X) {
        K.box(row, 1.5, 0.055, 1.02, frameMat, mx, 0, 0, { r: 0.02 });
        K.box(row, 1.42, 0.02, 0.94, cellMat, mx, 0.055, 0, { r: 0.005 });
        for (const lx of [-0.24, 0, 0.24]) K.box(row, 0.016, 0.006, 0.9, lineMat, mx + lx, 0.077, 0, { r: 0 });
        K.box(row, 1.38, 0.006, 0.016, lineMat, mx, 0.077, 0, { r: 0 });
      }
      K.box(row, 6.1, 0.05, 0.06, frameMat, 0, 0, -0.53, { r: 0.01 });
      K.box(row, 6.1, 0.05, 0.06, frameMat, 0, 0, 0.53, { r: 0.01 });
      // 立柱：前排约 0.40 m，后排约 0.84 m，正好顶住倾斜板背
      for (const px of [-2.3, 0, 2.3]) {
        K.cyl(g, 0.035, 0.4, steel, px, 0, rz - 0.48, { seg: 10 });
        K.cyl(g, 0.035, 0.84, steel, px, 0, rz + 0.48, { seg: 10 });
      }
      // 汇流线槽 + 出力灯带
      K.box(g, 5.9, 0.07, 0.14, dark, 0, 0, rz - 0.62, { r: 0.02 });
      K.box(g, 5.7, 0.025, 0.05, glowMat, 0, 0.07, rz - 0.62, { r: 0.005 });
    }

    // 集中式汇流逆变器箱（左前，避开中部进料口）
    const ix = -3.0;
    const iz = -1.99;
    K.box(g, 1.18, 0.08, 0.56, dark, ix, 0, iz, { r: 0.01 });
    K.box(g, 1.1, 0.92, 0.5, cream, ix, 0.08, iz, { r: 0.05 });
    K.box(g, 1.14, 0.05, 0.54, K.paint('#c9c4b6'), ix, 1.0, iz, { r: 0.02 });
    K.box(g, 0.86, 0.66, 0.02, K.paint('#e7e2d4'), ix, 0.2, iz - 0.26, { r: 0.01 });
    K.box(g, 0.09, 0.03, 0.03, dark, ix + 0.3, 0.55, iz - 0.275, { r: 0.006 });
    for (let i = 0; i < 5; i++) K.box(g, 0.46, 0.022, 0.02, dark, ix - 0.18, 0.24 + i * 0.05, iz - 0.272, { r: 0.002 });
    const scr = K.box(g, 0.26, 0.16, 0.015, K.screenMat('bars', '#7fe3c4'), ix + 0.2, 0.56, iz - 0.272, { r: 0.004 });
    scr.castShadow = false;
    K.box(g, 0.94, 0.055, 0.02, glowMat, ix, 0.9, iz - 0.262, { r: 0.004 }); // 出力灯带
    for (const dz of [-0.12, 0.12]) {
      K.cyl(g, 0.1, 0.02, K.paint('#a8a294'), ix + 0.56, 0.52, iz + dz, { axis: 'x', seg: 16 });
      K.cyl(g, 0.035, 0.03, dark, ix + 0.575, 0.52, iz + dz, { axis: 'x', seg: 10 });
    }

    // 灯带颜色与亮度：青绿 ↔ 金黄脉冲；夜间出力 0 时低亮休眠；down 闪红
    const cTeal = new T.Color('#2fd8a8');
    const cGold = new T.Color('#f4c94a');
    const cRed = new T.Color('#ff4a3d');
    const cOff = new T.Color('#173d37');
    const cTmp = new T.Color();
    let level = 1.2;

    return K.finish({
      g,
      kind: 'side',
      w,
      d,
      h,
      entry: K.V(0, 0.5, -2.3),
      work: workAt(0, 0.7, -2.1),
      anim(s) {
        const st = stateOf(s);
        const { t, dt, k } = frameOf(s);
        const cf = capacityFactor('solarCapacityFactor');
        const pulse = 0.5 + 0.5 * Math.sin(t * 2.6 + k * 0.7);

        let target;
        if (st === 'down') {
          target = Math.sin(t * 7) > 0 ? 4.2 : 0.25;
          cTmp.copy(cRed);
        } else if (st === 'off') {
          target = 0.05;
          cTmp.copy(cOff);
        } else {
          const f = cf == null ? (st === 'busy' ? 0.65 : 0.25) : cf;
          const night = f <= 0.02; // 夜间出力 0：低亮休眠
          if (night) {
            target = st === 'busy' ? 0.08 : 0.07;
            cTmp.copy(cOff);
          } else {
            target = st === 'busy' ? 0.45 + 2.7 * f : 0.16 + 0.5 * f;
            target *= 0.72 + 0.28 * pulse;
            const gold = Math.min(1, (0.35 + 0.65 * pulse) * (0.25 + 0.75 * f));
            cTmp.copy(cTeal).lerp(cGold, gold);
          }
        }

        const speed = st === 'down' ? 9 : 3.2;
        level += (target - level) * Math.min(1, dt * speed);
        glowMat.emissiveIntensity = level;
        glowMat.emissive.copy(cTmp);
      },
    }, o, [ix + 0.42, 1.05, iz]);
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
