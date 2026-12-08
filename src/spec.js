/*
 * 源网荷储一体化 × 风光制氢制氨 × 对外传输 —— DES 仿真规格（Issue #03）
 *
 * 唯一数值来源：docs/architecture.md（v1.0 基线冻结，2026-12-07）。
 * 本文件的每一张表都对应文档章节，注释里标了出处；后续任何改动若动了数值，
 * 必须先改 docs/architecture.md 并在提交信息里注明「基线变更」。
 *
 * 拓扑（文档 §7.2，单汇点双支路汇合树）：
 *
 *   wind_gen ─┐
 *             ├─> bess_grid ─> electrolyzer ─> h2_storage ─┐
 *   solar_gen ┘                                             ├─> haber_bosch ─> nh3_storage ─> outbound_export
 *   asu_n2 ────────────────────────────────────────────────┘
 *
 * 兼容性说明（Issue #03 阶段）：
 *   - Issue #7~#10 的自定义 3D 机台（wind_turbine / solar_array / grid_substation /
 *     electrolyzer_unit / h2_sphere_tank / asu_tower / haber_reactor / nh3_cryo_tank /
 *     export_terminal）与自定义 Token 尚未编写，这里先用内置 kit 的近似机台与合法
 *     shape，保证 scripts/build.mjs 现在就能渲染；每个工位的注释写明目标定制模型名。
 *   - 后续 Issue #4/#5 会把参数迁到 src/sgls-energy.js（SGLS.stations()/spec()），
 *     届时本文件只保留 FS.define(FS.SGLS.spec())；在迁移完成前，本文件就是唯一实现。
 */
;(function (root) {
  'use strict'

  const FS = root.FactorySkill
  if (!FS || typeof FS.define !== 'function') {
    throw new Error('src/spec.js 必须由 runtime/des.js（浏览器里还要 runtime/app.js）先提供 FactorySkill')
  }

  /* =====================================================================
   * 0. 工程常数（文档 §1~§4 的镜像；派生量在这里算，不在工位表里另写一套）
   * ===================================================================*/

  const daySec = 3 * 8 * 3600 // 86400 s（文档 §0、§5.1）
  const perToken = 0.5 // t NH3 / token（文档 §5.1）
  const perDay = 120 // t NH3/day 发运口径（文档 §1）
  const tokensPerDay = perDay / perToken // 240 token/day
  const taktToken = daySec / tokensPerDay // 360 s/token
  const taktTonne = daySec / perDay // 720 s/t

  // 化工线电负荷分解（文档 §3.2，五项求和 57.99 MW / 1391.9 MWh/day）
  const chemMW = 57.99
  const chemMWhPerDay = 1391.9
  const chemLoad = [
    { id: 'electrolyzer', name: '电解水制氢（ALK+PEM）', mw: 46.73, mwhPerDay: 1121.6, unit: '52 kWh/kg H2', basis: '21.57 t H2/day' },
    { id: 'h2_storage', name: 'H2 纯化 + 多级压缩（3→22 MPa）', mw: 1.8, mwhPerDay: 43.1, unit: '2.0 kWh/kg H2', basis: '21.57 t H2/day' },
    { id: 'asu_n2', name: '深冷空分制氮（含 2.0 MPa 压缩）', mw: 1.87, mwhPerDay: 44.85, unit: '0.45 kWh/kg N2', basis: '99.68 t N2/day' },
    { id: 'haber_bosch', name: '合成回路压缩 + 冷冻液化（-33 ℃）', mw: 5.3, mwhPerDay: 127.3, unit: '1.05 MWh/t NH3', basis: '121.2 t NH3/day 合成口径' },
    { id: 'utilities', name: '公用工程（循环水、空冷、除盐水、照明、仪控）', mw: 2.29, mwhPerDay: 55.0, unit: '—', basis: '—' },
  ]
  const loadByStation = {}
  for (const x of chemLoad) loadByStation[x.id] = { mw: x.mw, weight: +(x.mw / chemMW).toFixed(4) }

  /* =====================================================================
   * 1. sglsConfig：供 Issue #4~#6 能量模型、HUD、交互场景直接读取的配置对象
   *    （文档 §2 源、§4 储/网/对外传输、§5 token 能量当量、§4.6 调度优先级）
   * ===================================================================*/

  const sglsConfig = {
    version: '1.0.0',
    sourceOfTruth: 'docs/architecture.md v1.0 (2026-12-07)',

    // §0 §5：时间、token、产品
    tokens: {
      daySec,
      perToken,
      perDay,
      tokensPerDay,
      taktToken,
      taktTonne,
      shifts: 3,
      hoursPerShift: 8,
      startHour: 0,
    },

    // §2 源
    source: {
      wind: {
        installedMW: 120, units: 20, unitMW: 6, annualHours: 3500, cf: 0.3995,
        annualGWh: 420, mwhPerDay: 1150.7, avgMW: 47.95,
        mtbfH: 2000, mttrH: 36, availability: 0.982,
        // 24 点日形状由 Issue #4 的 SGLS.profile.windMW 实现；这里只登记夜间偏高/日间偏低的定性规律
        shape: { nightGain: [1.1, 1.16], dayDip: [0.82, 0.88], nightHours: [18, 6], dayDipHours: [9, 15] },
      },
      solar: {
        pvKWp: 80000, pvACMW: 66.7, dcac: 1.2, annualHours: 1600, cf: 0.183,
        annualGWh: 128, mwhPerDay: 350.7, avgMW: 14.61,
        blocks: 8, blockMWp: 10, blockACMW: 8.33,
        mtbfH: 8000, mttrH: 48, availability: 0.994,
        dayStartHour: 6, dayEndHour: 18.5, peakHour: [12, 13], peakACMW: 42.3, curve: 'sin^1.6',
      },
      annualMWhPerDay: 1501.4,
      avgCombinedMW: 62.56,
    },

    // §5.2：token 能量当量（唯一把 DES token 流与 energy 功率流对齐的口径）
    energyPerToken: {
      wind: 4.795,
      solar: 1.461,
      gridPulse: 6.256,
      import: 0.013,
      export: 0.42,
      bessLoss: 0.032,
      bessNetStore: 0.017,
      chem: 5.8,
    },

    // §3 荷：化工产线电负荷与各工位功率权重
    load: {
      chemMW,
      chemMWhPerDay,
      mwhPerTonne: 11.6,
      h2PerTonne: 178,
      n2PerTonne: 822.4,
      yieldChain: 0.99003, // h2_storage 0.998 × haber_bosch 0.995 × nh3_storage 0.997
      byStation: loadByStation,
      breakdown: chemLoad,
      electrolyzerUnits: 12,
      electrolyzerUnitMW: 5,
      electrolyzerNameplateMW: 60,
    },

    // §4.1 储电
    bess: {
      powerMW: 40,
      capacityMWh: 80,
      hours: 2,
      oneWayEff: 0.94,
      roundTripEff: 0.884,
      socMin: 0.1,
      socMax: 0.9,
      socInit: 0.5,
      usableMWh: 64,
      equivalentTokens: 13.8,
      responseMs: 200,
      cyclesPerDayMax: 2,
    },

    // §4.2 储氢
    h2Storage: {
      spheres: 4,
      sphereM3: 200,
      totalM3: 800,
      pressureMPa: 22,
      densityKgM3: 12.5,
      tonnesH2: 10,
      hoursOfProduction: 11.1,
      mediumSpheres: 2,
      mediumSphereM3: 200,
      mediumPressureMPa: 2.5,
      mediumTonnesH2: 0.8,
      desBufferTokens: 48,
      desBufferTonnes: 4.3, // 48 × 89.9 kg
      desBufferHours: 4.8,
    },

    // §4.3 储氨
    nh3Storage: {
      tanks: 2,
      tankM3: 1000,
      totalM3: 2000,
      temperatureC: -33.3,
      densityKgM3: 682,
      tonnes: 1364,
      daysOfProduction: 11.4,
      desBufferTokens: 40,
      desBufferTonnes: 20,
      desBufferHours: 4,
    },

    // §4.4 网
    grid: {
      collectionKV: 35,
      voltageKV: 110,
      transformers: 2,
      transformerMVA: 90,
      outgoingLines: 2,
      exportMaxMW: 60,
      importMaxMW: 50,
      powerFactor: 0.95,
      futureKV: 220,
    },

    // §4.5 对外传输与受端
    export: {
      truckTonnes: 25,
      trucksPerDay: 4.8,
      truckHours: 3,
      loadingBays: 1,
      pipelineTph: 4,
      gridExportMaxMW: 60,
    },
    receiver: {
      dayMW: 30,
      nightMW: 18,
      dayHours: [6, 18],
      factorMin: 0.5,
      factorMax: 1.2,
    },

    // §4.6 调度优先级（顺序不可调换）与典型日/大风日场景默认值
    dispatchPriority: ['chem', 'bessCharge', 'parkExport', 'gridExport', 'curtail'],
    dispatchFallback: ['bessDischarge', 'gridImport', 'chemDerate', 'alarm'],
    scenarios: {
      typical: { name: '典型日', windFactor: 1.0, pvFactor: 1.0, receiverFactor: 1.0, chemFactor: 1.0 },
      windy: { name: '大风日', windFactor: 2.0, pvFactor: 1.1, receiverFactor: 1.2, chemFactor: 1.0 },
    },
    defaultScenario: 'typical',

    // §4.6 典型日/大风日调度账（供 HUD 与回归核对）
    dispatchLedger: {
      typical: {
        genMWh: 1501.4, chargeMWh: 68.1, dischargeMWh: 56.4, exportMWh: 100.9,
        importMWh: 3.2, curtailMWh: 0, chemMWh: 1392.0, lossMWh: 7.7, netStoreMWh: 4.0,
        selfSufficiency: 0.998,
      },
      windy: {
        genMWh: 2687.1, windMWh: 2301.4, pvMWh: 385.8, chargeMWh: 34.0, dischargeMWh: 0,
        exportMWh: 1224.2, importMWh: 0, curtailMWh: 36.9, chemMWh: 1392.0, lossMWh: 2.0, netStoreMWh: 32.0,
      },
    },
  }

  /* =====================================================================
   * 2. 生产工艺阶段与调色板（文档 §5.3）
   *    shape 全部是 runtime/kit.js 受支持的合法形状
   * ===================================================================*/

  const stages = {
    energy_pulse: { shape: 'energy_pulse', color: '#e8b64c', scale: 0.9 }, // 绿电脉冲（琥珀黄）
    h2_bundle: { shape: 'h2_bundle', color: '#7fb2e5', scale: 1.0 }, // 氢束 89 kg（氢蓝）
    n2_cylinder: { shape: 'n2_cylinder', color: '#9fb3c8', scale: 1.0 }, // 氮瓶 411 kg（氮灰蓝）
    nh3_drum: { shape: 'nh3_drum', color: '#a9d6e8', scale: 1.05 }, // 氨罐箱 0.5 t（液氨浅青）
    nh3_out: { shape: 'nh3_out', color: '#c49a63', scale: 1.0 }, // 外输液氨罐箱（发运色）
  }

  /* =====================================================================
   * 3. 九大工位（文档 §6.1 参数总表 + §6.2 note + §6.3 实装台数）
   *    servers 全部显式给出：风电/光伏按装机定容，其余按 sizing 公式取整。
   *    全部 9 个工位均已绑定专属定制 3D 模型（Issue #7~#10）。
   * ===================================================================*/

  const stations = [
    // 1 —— 源：风电（branch 起点，20 台按 120 MW 装机定容，不由产线需求决定）
    {
      id: 'wind_gen',
      name: '风电汇集发电单元',
      machine: 'wind_turbine', // 专属 3D 模型（src/kit-wind-solar.js）
      input: 'energy_pulse',
      stage: 'energy_pulse',
      ct: 2877, // 6 MW 机组发 1 个 4.795 MWh 脉冲
      cv: 0.15,
      batch: 1,
      at: [0, 0],
      operators: 0,
      reserve: 1,
      perMachine: 10,
      servers: 20,
      buffer: 24,
      mtbf: 2000 * 3600,
      mttr: 36 * 3600,
      yield: 1.0,
      note: '6 MW 机组额定出力下 1 个绿电脉冲（4.795 MWh）用时 0.80 h；3500 h/年，CF 40%',
    },

    // 2 —— 源：光伏（branch 起点，8 块按 80 MWp 装机定容）
    {
      id: 'solar_gen',
      name: '光伏阵列发电单元',
      machine: 'solar_array', // 专属 3D 模型（src/kit-wind-solar.js）
      input: 'energy_pulse',
      stage: 'energy_pulse',
      ct: 631, // 8.33 MWac 阵列块发 1 个 1.461 MWh 脉冲
      cv: 0.04,
      batch: 1,
      at: [0, 1],
      operators: 0,
      reserve: 1,
      perMachine: 4,
      servers: 8,
      buffer: 24,
      mtbf: 8000 * 3600,
      mttr: 48 * 3600,
      yield: 1.0,
      note: '10 MWp 阵列块（8.33 MWac）发 1 个脉冲（1.461 MWh）用时 10.5 min；1600 h/年',
    },

    // 3 —— 网/储：汇流升压 + BESS（1 风 + 1 光 → 1 汇流脉冲）
    {
      id: 'bess_grid',
      name: '储能调频与电网升压汇流站',
      machine: 'grid_substation', // 专属 3D 模型（src/kit-bess-grid.js）
      after: ['wind_gen', 'solar_gen'],
      stage: 'energy_pulse',
      ct: 375, // 60 MW 汇集通道处理 1 个 6.256 MWh 汇流脉冲
      cv: 0.02,
      batch: 1,
      at: [1, 0],
      reserve: 1,
      perMachine: 2,
      servers: 2, // 对应 2 × 90 MVA 主变
      buffer: 16,
      mtbf: 5000 * 3600,
      mttr: 12 * 3600,
      yield: 1.0,
      note: '60 MW 汇集通道处理 1 个汇流脉冲（6.256 MWh）用 375 s；2 台对应 2 × 90 MVA 主变',
    },

    // 4 —— 荷：电解水制氢（全厂瓶颈，12 台 × 5 MW = 60 MW 名义装机）
    {
      id: 'electrolyzer',
      name: '电解水制氢厂房（ALK/PEM）',
      machine: 'electrolyzer_unit', // 专属 3D 模型（src/kit-h2-n2.js）
      after: ['bess_grid'],
      stage: 'h2_bundle',
      ct: 3330, // 5 MW 模组产 89 kg H2 需 4.625 MWh
      cv: 0.03,
      batch: 1,
      at: [2, 0],
      reserve: 1,
      perMachine: 6,
      servers: 12,
      buffer: 8,
      mtbf: 2000 * 3600,
      mttr: 24 * 3600,
      yield: 1.0,
      note: '5 MW 模组产 89 kg H₂ 需 4.625 MWh → 0.925 h（≈96 kg/h 额定）；52 kWh/kg',
    },

    // 5 —— 荷/储：氢气纯化压缩 + 高压球罐
    {
      id: 'h2_storage',
      name: '氢气纯化压缩与高压储氢球罐',
      machine: 'h2_sphere_tank', // 专属 3D 模型（src/kit-h2-n2.js）
      after: ['electrolyzer'],
      stage: 'h2_bundle',
      ct: 320, // 1000 kg/h 隔膜压缩机压 89 kg
      cv: 0.05,
      batch: 1,
      at: [3, 0],
      operators: 0,
      reserve: 1,
      perMachine: 2,
      servers: 2,
      buffer: 48,
      mtbf: 2000 * 3600,
      mttr: 24 * 3600,
      yield: 0.998,
      note: '1000 kg/h 隔膜压缩机压 89 kg 用 320 s；纯化再生排放 0.2%',
    },

    // 6 —— 源（独立取料）：深冷空分制氮
    {
      id: 'asu_n2',
      name: '深冷空分制氮单元（N₂ 支路）',
      machine: 'asu_tower', // 专属 3D 模型（src/kit-h2-n2.js）
      input: 'n2_cylinder',
      stage: 'n2_cylinder',
      ct: 480, // 3.1 t/h N2 冷箱产 411 kg
      cv: 0.02,
      batch: 1,
      at: [2, 1],
      reserve: 1,
      perMachine: 2,
      servers: 2,
      buffer: 24,
      mtbf: 6000 * 3600,
      mttr: 48 * 3600,
      yield: 1.0,
      note: '3.1 t/h N₂ 冷箱产 411 kg 用 480 s；0.45 kWh/kg 含压缩',
    },

    // 7 —— 汇合：H2 + N2 → NH3（1:1 汇合，能流比例写在脉冲能量当量里）
    {
      id: 'haber_bosch',
      name: '哈伯-博施合成氨反应塔与冷凝',
      machine: 'haber_reactor', // 专属 3D 模型（src/kit-nh3-export.js）
      after: ['h2_storage', 'asu_n2'],
      stage: 'nh3_drum',
      ct: 240, // 7.5 t/h 合成塔产 0.5 t NH3
      cv: 0.03,
      batch: 1,
      at: [3, 1],
      reserve: 1,
      perMachine: 1,
      servers: 1,
      buffer: 24,
      mtbf: 6000 * 3600,
      mttr: 72 * 3600,
      yield: 0.995,
      note: '7.5 t/h 合成塔产 0.5 t NH₃ 用 240 s；弛放气损失 0.5%',
    },

    // 8 —— 储：低温液氨罐 + 质检稳压
    {
      id: 'nh3_storage',
      name: '低温液氨储罐与质检稳压',
      machine: 'nh3_cryo_tank', // 专属 3D 模型（src/kit-nh3-export.js）
      after: ['haber_bosch'],
      stage: 'nh3_drum',
      ct: 220, // 8.2 t/h 液氨泵 + 质检稳压
      cv: 0.03,
      batch: 1,
      at: [4, 1],
      operators: 0,
      reserve: 1,
      perMachine: 1,
      servers: 1,
      buffer: 40,
      mtbf: 4000 * 3600,
      mttr: 24 * 3600,
      yield: 0.997,
      note: '液氨泵 + 质检稳压 8.2 t/h，0.5 t 用 220 s；降级 0.3%',
    },

    // 9 —— 汇点（sink）：对外传输枢纽（槽车 batch 50 token，buffer 60 防死锁）
    {
      id: 'outbound_export',
      name: '对外传输枢纽',
      machine: 'export_terminal', // 专属 3D 模型（src/kit-nh3-export.js）
      after: ['nh3_storage'],
      stage: 'nh3_out',
      ct: 10800, // 25 t 槽车装车 3 h（含质检/计量/过磅）
      cv: 0.1,
      batch: 50, // 25 t = 50 token
      at: [4, 2],
      reserve: 1,
      perMachine: 1,
      servers: 1,
      buffer: 60, // 必须 ≥ batch(50)，否则整线死锁（文档 §7.2）
      mtbf: 1500 * 3600,
      mttr: 24 * 3600,
      yield: 1.0,
      note: '25 t 槽车装车 3 h（含质检/计量/过磅）；1 鹤位 + 管道外输',
    },
  ]

  /* =====================================================================
   * 4. 交给 factory-skill 的完整规格
   * ===================================================================*/

  FS.define({
    id: 'green-h2-nh3-sgls-factory',
    prompt: '源网荷储一体化、风光制氢制氨并对外传输的微缩工厂',
    title: '源网荷储一体化 · 风光制氢制氨微缩工厂',
    kicker: '源网荷储 × 风光制氢制氨 × 对外传输 · 实时离散事件仿真',

    product: { name: '绿氨', unit: 't NH3', perToken },
    demand: { perDay },
    calendar: { shifts: 3, hoursPerShift: 8, startHour: 0 },
    sizing: { targetUtil: 0.85 },
    release: 'takt',
    openAir: true,
    seed: 11,

    stations,
    stages,

    // 能量模型 / HUD / 场景的配置契约（Issue #4~#6 直接读，不另写裸数值）
    sglsConfig,
  })
})(typeof globalThis !== 'undefined' ? globalThis : window)
