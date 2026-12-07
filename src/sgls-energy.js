/*
 * 源网荷储一体化 × 风光制氢制氨 × 对外传输 —— 能量引擎（Issue #04 / #05 / #06）
 *
 * 本文件分三部分：
 *   「风光昼夜波动出力引擎」（Issue #04，§A~§D）
 *   「电化学储能 BESS 充放电控制器与 SOC 状态机」（Issue #05，§E）
 *   「源-网-荷-储双向互动调度引擎」（Issue #06，§F）
 * 唯一数值来源：docs/architecture.md v1.0（2026-12-07 基线冻结）。
 * 配置契约：src/spec.js 的 sglsConfig（source / grid / tokens），调用时直接传入，
 * 本文件只保留一份「未传配置时」的兜底镜像 SGLS.defaultConfig（数值与 sglsConfig
 * 由 tests/energy-generation.test.mjs 逐项比对，防止两套数漂移）。
 *
 * 运行环境（文档 §8.2 / §8.3）
 *   - 浏览器：作为普通 <script> 内联执行（scripts/build.mjs 直接拼进单文件页面）。
 *     因此文件内**没有**顶层 import / export，只通过 IIFE 挂到
 *     globalThis.FactorySkill.SGLS；FactorySkill 不存在时先初始化 {}。
 *   - Node：可被 vm.runInContext 直接执行，也可被 createRequire 当 CJS 模块加载
 *     （末尾的 module.exports 兼容分支）。
 *
 * 确定性
 *   不调用任何全局随机数（Math.random）。所有波动来自 mulberry32(seed) 生成的固定噪声表，
 *   以仿真时间 simSec 为索引做平滑插值——结果只取决于 (simSec, config, options)，
 *   与调用顺序无关，可 100% 复现（文档 §8.3「可确定性」不变量）。
 *
 * 出力模型
 *   光伏：06:00–18:30 钟形辐照，12:15 前后达峰；夜间严格为 0；叠加确定性云层扰动。
 *   风电：夜间（18:00–06:00）偏高、午后（09:00–15:00）偏低，体现风光互补；
 *         风速经切入/额定/切出功率曲线折算，出力严格限制在装机容量内。
 *   典型日（normal）的日电量对齐文档 §2.3 / §4.6：风 ≈ 1150.7 MWh、光 ≈ 350.7 MWh。
 *
 * 模块结构（后续 Issue 的扩展点）
 *   §A 确定性随机与噪声      mulberry32 / 噪声表 / 平滑插值
 *   §B 出力曲线              windShape / solarShape / 风速-功率曲线
 *   §C 场景预设              SGLS.SCENARIOS（normal / clear_windy / calm_night /
 *                            cloudy_gust / grid_limited）
 *   §D 纯函数 API            evaluateGeneration / sampleDayGeneration / profile
 *   §E BESS 充放电（#05）    createBessState / stepBess / createBessController
 *   §F 电网 / 多负荷调度（#06）
 *                            createSglsEngine（别名 createEnergy）/
 *                            stepEnergy / simulateDays，按文档 §4.6 的优先级
 *                            （chem → bessCharge → parkExport → gridExport → curtail，
 *                            缺电反向 bessDischarge → gridImport → chemDerate → alarm）
 *                            逐步结算，每步严格满足全系统功率平衡 ≤ 1e-6 MW。
 */
;(function (root) {
  'use strict'

  const FS = (root.FactorySkill = root.FactorySkill || {})
  const SGLS = (FS.SGLS = FS.SGLS || {})

  /* =====================================================================
   * §0. 兜底配置（未传 spec.sglsConfig 时使用；数值全部摘自文档 §2）
   *     正式运行时一律以调用方传入的 sglsConfig 为准。
   * ===================================================================*/

  const DEFAULT_CONFIG = {
    version: '1.0.0',
    sourceOfTruth: 'docs/architecture.md v1.0 (2026-12-07)',
    seed: 11, // 与 spec.js 的 seed 一致（文档 §6.4 确定性校验用 11 → 3）
    tokens: { daySec: 86400 },
    source: {
      wind: {
        installedMW: 120,
        units: 20,
        unitMW: 6,
        annualHours: 3500,
        cf: 0.3995, // 3500 / 8760
        mwhPerDay: 1150.7,
      },
      solar: {
        pvKWp: 80000,
        pvACMW: 66.7, // 80000 / 1.2 / 1000
        dcac: 1.2,
        blocks: 8,
        annualHours: 1600,
        cf: 0.183,
        mwhPerDay: 350.7,
        dayStartHour: 6,
        dayEndHour: 18.5,
        peakHour: [12, 13],
        peakACMW: 42.3,
        curve: 'sin^1.6',
      },
      annualMWhPerDay: 1501.4,
    },
    grid: { exportMaxMW: 60, importMaxMW: 50 },
    receiver: { dayMW: 30, nightMW: 18, dayHours: [6, 18], factorMin: 0.5, factorMax: 1.2 },
    // §3 化工负荷分解（Issue #6 调度引擎读取；与 spec.sglsConfig.load 同值，
    // 由 tests/energy-dispatch.test.mjs 逐项比对，防止两套数漂移）
    load: {
      chemMW: 57.99,
      chemMWhPerDay: 1391.9,
      mwhPerTonne: 11.6,
      h2PerTonne: 178,
      n2PerTonne: 822.4,
      yieldChain: 0.99003,
      electrolyzerUnits: 12,
      electrolyzerUnitMW: 5,
      electrolyzerNameplateMW: 60,
      electrolyzerBaseMW: 46.73,
      kwhPerKgH2: 52, // 1 kWh/kg ≡ 1 MWh/t：电解 1121.6 MWh/day ÷ 21.57 t H2/day ≈ 52
      breakdown: [
        { id: 'electrolyzer', mw: 46.73 },
        { id: 'h2_storage', mw: 1.8 },
        { id: 'asu_n2', mw: 1.87 },
        { id: 'haber_bosch', mw: 5.3 },
        { id: 'utilities', mw: 2.29 },
      ],
    },
  }

  /* =====================================================================
   * §A. 确定性随机、噪声表与平滑插值
   * ===================================================================*/

  /** 标准 mulberry32：32 位种子 → [0,1) 均匀分布。与 runtime/des.js 同款。 */
  function mulberry32(seed) {
    let a = seed >>> 0
    return function () {
      a = (a + 0x6d2b79f5) >>> 0
      let t = a
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  // 噪声表：每个种子一张 512 点的 [-1,1] 随机表，按「天」循环，保证同一天可复现。
  // 表只由 seed 决定，构建后缓存；调用先后顺序不影响任何结果。
  const NOISE_SIZE = 512
  const NOISE_CACHE = Object.create(null)

  function noiseTable(seed) {
    const key = (seed >>> 0) || 1
    let table = NOISE_CACHE[key]
    if (!table) {
      const rnd = mulberry32(key)
      table = new Float64Array(NOISE_SIZE)
      for (let i = 0; i < NOISE_SIZE; i++) table[i] = rnd() * 2 - 1
      NOISE_CACHE[key] = table
    }
    return table
  }

  /** 一维 value noise：按 simSec 在噪声表上平滑插值，结果 ∈ [-1,1]。 */
  function valueNoise(table, simSec, cyclesPerDay, channel) {
    const x = ((simSec / 86400) * cyclesPerDay) * NOISE_SIZE + (channel | 0)
    const i = Math.floor(x)
    const f = x - i
    const n = NOISE_SIZE
    const a = table[((i % n) + n) % n]
    const b = table[(((i + 1) % n) + n) % n]
    const u = f * f * (3 - 2 * f) // smoothstep：一阶连续，避免逐帧跳变
    return a + (b - a) * u
  }

  /** 阵风：三个不同频率的平滑噪声叠加，权重和为 1，范围 [-1,1]。 */
  function gustNoise(seed, simSec) {
    const table = noiseTable(seed)
    return (
      0.55 * valueNoise(table, simSec, 7, 0) +
      0.3 * valueNoise(table, simSec, 19, 131) +
      0.15 * valueNoise(table, simSec, 53, 307)
    )
  }

  /** 云量脉冲：缓慢云团 + 较快碎云，归一化到 [0,1]，均值约 0.5。 */
  function cloudPulse(seed, simSec) {
    const table = noiseTable(seed)
    const slow = valueNoise(table, simSec, 3, 47)
    const fast = valueNoise(table, simSec, 11, 211)
    return clamp01(0.5 + 0.5 * (0.62 * slow + 0.38 * fast))
  }

  /* =====================================================================
   * §B. 出力曲线与物理折算
   * ===================================================================*/

  // 风的物理边界（文档 §2.1 的机型口径）
  const WIND_CUT_IN_MS = 3
  const WIND_RATED_MS = 11.5
  const WIND_CUT_OUT_MS = 25
  const WIND_CUBE_SPAN = Math.pow(WIND_RATED_MS, 3) - Math.pow(WIND_CUT_IN_MS, 3)

  /** 风速 → 出力系数（0..1）：切入以下与切出以上为 0，额定以上为 1，中间按 v³ 折算。 */
  function windPowerCurve(v) {
    if (!(v >= WIND_CUT_IN_MS) || !(v < WIND_CUT_OUT_MS)) return 0
    if (v >= WIND_RATED_MS) return 1
    return (v * v * v - Math.pow(WIND_CUT_IN_MS, 3)) / WIND_CUBE_SPAN
  }

  /** 出力系数 → 风速（用于由日形状反推基础风速，保证 v 与 MW 物理自洽）。 */
  function windSpeedForRatio(ratio) {
    const p = clamp01(ratio)
    if (p <= 0) return WIND_CUT_IN_MS * 0.9
    return Math.cbrt(Math.pow(WIND_CUT_IN_MS, 3) + p * WIND_CUBE_SPAN)
  }

  /**
   * 风电昼夜形状（相对日均出力的倍数，24 小时均值为 1）。
   * 系数由文档 §2.1「夜间 1.10~1.16、日间 0.82~0.88」与 §2.3 的 24 点风电段均
   * （54.6 / 48.3 / 40.4 / 41.5 / 49.4 / 53.5 MW）做谐波拟合得到：
   *   1 + 0.1511cosθ − 0.0073sinθ − 0.0157cos2θ + 0.0111sin2θ，θ = 2π h / 24
   * 拟合残差（段均）0.027，夜间 1.14、午后 0.84，符合「夜强日弱」。
   * profile = 'nightCalm' 用于 calm_night 极端场景：夜间低、白天相对高。
   */
  function windDiurnalShape(hour, profile) {
    const th = (Math.PI * 2 * hour) / 24
    if (profile === 'nightCalm') return 1 - 0.38 * Math.cos(th)
    return (
      1 +
      0.1511 * Math.cos(th) -
      0.0073 * Math.sin(th) -
      0.0157 * Math.cos(2 * th) +
      0.0111 * Math.sin(2 * th)
    )
  }

  // 光伏钟形曲线的指数。文档 §2.2 写的是「sin^1.6 型」；但 sin^1.6 在 06:00–18:30
  // 窗口的均值为峰值的 0.544，若峰值取 42.3 MWac 则日电量只有 287 MWh，与 §2.3/§4.6
  // 的 350.7 MWh/day 不能同时成立。这里在「sin^p 钟形族」内取 p = 0.875，使
  // 峰值 42.3 MWac × 12.5 h × 均值 0.663 ≈ 350.6 MWh，同时满足文档给出的
  // 峰值、日电量与 12:00–13:00 达峰三个口径（详见 tests 的典型日校验）。
  const SOLAR_SHAPE_EXP = 0.875

  /**
   * 光伏晴空形状：06:00–18:30 之间的钟形，峰在 12:15，夜间严格 0。
   * 返回相对装机（AC）的峰值比例形状（0..1），再乘以 peakACMW/pvACMW。
   */
  function solarShape(hour, startHour, endHour) {
    if (!(hour >= startHour) || !(hour <= endHour)) return 0
    const span = endHour - startHour
    if (span <= 0) return 0
    const x = (hour - startHour) / span
    // 日出/日落端点严格为 0（避免 sin(π) 的 1e-16 残留）
    if (!(x > 0) || !(x < 1)) return 0
    return Math.pow(Math.sin(Math.PI * x), SOLAR_SHAPE_EXP)
  }

  /* =====================================================================
   * §C. 天气 / 运行场景预设
   *   字段说明：
   *     windFactor   风电出力系数倍率（相对典型日，1.0 = 年均日）
   *     pvFactor     光伏出力倍率
   *     cloudiness   云层扰动幅度（0 = 晴空）
   *     gustAmp      阵风幅度（风速的相对标准差量级）
   *     windProfile  'default'（夜强日弱）| 'nightCalm'（夜间低谷）
   *     receiverFactor  受端园区负荷系数（文档 §4.5，0.5~1.2）
   *     gridExportLimitMW / importLimitMW  电网外送 / 下网上限（Issue #6/#14 联动）
   * ===================================================================*/

  const SCENARIOS = {
    normal: {
      id: 'normal',
      name: '典型日',
      description: '年均风光互补日：夜间风电偏高，白天光伏补峰',
      windFactor: 1.0,
      pvFactor: 1.0,
      cloudiness: 0.05,
      gustAmp: 0.05,
      windProfile: 'default',
      receiverFactor: 1.0,
      gridExportLimitMW: 60,
      importLimitMW: 50,
    },
    clear_windy: {
      id: 'clear_windy',
      name: '大风日',
      description: '晴朗大风、外送触顶；对齐文档 §4.6 大风日（风 2.0 倍、光 1.1 倍）',
      windFactor: 2.0,
      pvFactor: 1.1,
      cloudiness: 0.03,
      gustAmp: 0.1,
      windProfile: 'default',
      receiverFactor: 1.2,
      gridExportLimitMW: 60,
      importLimitMW: 50,
    },
    calm_night: {
      id: 'calm_night',
      name: '夜间无风低谷',
      description: '夜间近乎无风、白天多云，极端低风光工况，考验 BESS 与下网补电',
      windFactor: 0.2,
      pvFactor: 0.85,
      cloudiness: 0.15,
      gustAmp: 0.03,
      windProfile: 'nightCalm',
      receiverFactor: 0.6,
      gridExportLimitMW: 60,
      importLimitMW: 50,
    },
    cloudy_gust: {
      id: 'cloudy_gust',
      name: '多云强阵风',
      description: '高频云层遮挡与强阵风，功率快速波动工况',
      windFactor: 1.05,
      pvFactor: 0.75,
      cloudiness: 0.42,
      gustAmp: 0.18,
      windProfile: 'default',
      receiverFactor: 1.0,
      gridExportLimitMW: 60,
      importLimitMW: 50,
    },
    grid_limited: {
      id: 'grid_limited',
      name: '电网受限',
      description: '风光正常但外送通道受限，预置参数供 Issue #6/#14 的调度与弃电联动',
      windFactor: 1.0,
      pvFactor: 1.0,
      cloudiness: 0.08,
      gustAmp: 0.06,
      windProfile: 'default',
      receiverFactor: 0.5,
      gridExportLimitMW: 30,
      importLimitMW: 50,
    },
  }

  /* =====================================================================
   * §D. 纯函数 API
   * ===================================================================*/

  function num(v, fallback) {
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v
  }

  function clamp01(v) {
    return v < 0 ? 0 : v > 1 ? 1 : v
  }

  /** 把 spec.sglsConfig（或整个 spec）归一成出力模型需要的少量字段。 */
  function normalizeConfig(config) {
    let c = config
    let seed = null
    if (c && typeof c === 'object') {
      if (c.sglsConfig) {
        seed = num(c.seed, null)
        c = c.sglsConfig
      }
      if (typeof c.seed === 'number') seed = num(c.seed, seed)
    }
    if (!c || typeof c !== 'object' || !c.source) c = DEFAULT_CONFIG
    const w = (c.source && c.source.wind) || DEFAULT_CONFIG.source.wind
    const s = (c.source && c.source.solar) || DEFAULT_CONFIG.source.solar
    const g = c.grid || DEFAULT_CONFIG.grid
    const daySec = num(c.tokens && c.tokens.daySec, 86400)
    return {
      windCapMW: num(w.installedMW, DEFAULT_CONFIG.source.wind.installedMW),
      windCF: num(w.cf, DEFAULT_CONFIG.source.wind.cf),
      solarCapMW: num(s.pvACMW, DEFAULT_CONFIG.source.solar.pvACMW),
      solarPeakMW: num(s.peakACMW, DEFAULT_CONFIG.source.solar.peakACMW),
      solarStartHour: num(s.dayStartHour, DEFAULT_CONFIG.source.solar.dayStartHour),
      solarEndHour: num(s.dayEndHour, DEFAULT_CONFIG.source.solar.dayEndHour),
      gridExportMaxMW: num(g.exportMaxMW, 60),
      gridImportMaxMW: num(g.importMaxMW, 50),
      daySec: daySec > 0 ? daySec : 86400,
      seed: seed != null ? seed : DEFAULT_CONFIG.seed,
    }
  }

  /** 解析场景：字符串 id / 场景对象 / 逐项覆盖，返回合并后的完整参数。 */
  function resolveScenario(options) {
    const o = options || {}
    let base = SCENARIOS.normal
    if (typeof o.scenario === 'string' && SCENARIOS[o.scenario]) {
      base = SCENARIOS[o.scenario]
    } else if (o.scenario && typeof o.scenario === 'object') {
      base = Object.assign({}, SCENARIOS.normal, o.scenario)
    }
    const sc = Object.assign({}, base)
    sc.id = base.id || 'normal'
    sc.name = base.name || sc.id
    // 显式覆盖（HUD 滑杆 / Issue #12 交互）
    if (typeof o.windProfile === 'string') sc.windProfile = o.windProfile
    for (const key of [
      'windFactor', 'pvFactor', 'cloudiness', 'gustAmp',
      'receiverFactor', 'gridExportLimitMW', 'importLimitMW',
    ]) {
      if (typeof o[key] === 'number' && Number.isFinite(o[key])) sc[key] = o[key]
    }
    sc.windFactor = num(sc.windFactor, 1)
    sc.pvFactor = num(sc.pvFactor, 1)
    sc.cloudiness = clamp01(num(sc.cloudiness, 0))
    sc.gustAmp = Math.max(0, num(sc.gustAmp, 0))
    return sc
  }

  /**
   * 核心纯函数：给定仿真时刻，算出风电 / 光伏瞬时出力。
   *
   * @param {number} simSec  仿真秒（自生产日 0 起算，可跨多日）
   * @param {object} [config] spec.sglsConfig（或整个 spec；缺省用 SGLS.defaultConfig）
   * @param {object} [options] { scenario, seed, dayFactor, windFactor, pvFactor,
   *                             cloudiness, gustAmp, windProfile }
   * @returns {{
   *   simSec:number, hourOfDay:number, dayIndex:number, scenario:string,
   *   windMW:number, solarMW:number, totalRenewableMW:number,
   *   windCapacityFactor:number, solarCapacityFactor:number,
   *   irradianceRatio:number, windSpeedMs:number,
   *   windCapMW:number, solarCapMW:number, cloudFactor:number, gust:number
   * }}
   */
  function evaluateGeneration(simSec, config, options) {
    // 允许 (simSec, options) 的简写
    if (
      config && typeof config === 'object' && !config.source && !config.sglsConfig &&
      (config.scenario !== undefined || config.seed !== undefined || config.windFactor !== undefined)
    ) {
      options = config
      config = undefined
    }
    const o = options || {}
    const cfg = normalizeConfig(config)
    const sc = resolveScenario(o)
    const seed = (num(o.seed, cfg.seed) >>> 0) || 1

    const t = typeof simSec === 'number' && Number.isFinite(simSec) ? simSec : 0
    const hourOfDay = (((t / 3600) % 24) + 24) % 24
    const dayIndex = Math.floor(t / cfg.daySec)

    // ---- 风电 ----
    // 日形状 × 容量系数 → 目标出力比例；再反推基础风速，叠加阵风后用物理曲线折算。
    const dayFactor = num(o.dayFactor, 1)
    const baseRatio = clamp01(cfg.windCF * windDiurnalShape(hourOfDay, sc.windProfile) * sc.windFactor * dayFactor)
    const baseSpeed = windSpeedForRatio(baseRatio)
    const gust = gustNoise(seed, t)
    const windSpeedMs = clamp(baseSpeed * (1 + sc.gustAmp * gust), 0, WIND_CUT_OUT_MS + 15)
    const windRatio = clamp01(windPowerCurve(windSpeedMs))
    const windMW = cfg.windCapMW * windRatio

    // ---- 光伏 ----
    // 辐照比例 = 峰值比例 × 晴空形状 × 云层系数；夜间形状为 0 → 严格 0。
    const peakRatio = cfg.solarCapMW > 0 ? clamp01(cfg.solarPeakMW / cfg.solarCapMW) : 0
    const shape = solarShape(hourOfDay, cfg.solarStartHour, cfg.solarEndHour)
    const cloud = cloudPulse(seed, t)
    const cloudFactor = clamp01(1 - sc.cloudiness * cloud)
    const irradianceRatio = clamp01(peakRatio * shape * cloudFactor)
    const solarRatio = clamp01(irradianceRatio * sc.pvFactor)
    const solarMW = cfg.solarCapMW * solarRatio

    return {
      simSec: t,
      hourOfDay,
      dayIndex,
      scenario: sc.id,
      scenarioName: sc.name,
      windMW,
      solarMW,
      totalRenewableMW: windMW + solarMW,
      windCapacityFactor: windRatio,
      solarCapacityFactor: solarRatio,
      irradianceRatio,
      windSpeedMs,
      windCapMW: cfg.windCapMW,
      solarCapMW: cfg.solarCapMW,
      cloudFactor,
      gust,
    }
  }

  /**
   * 采样一个完整生产日（默认 96 点 = 15 min 中点采样），返回逐时曲线与日电量。
   * 供 HUD 火花线与测试校验使用；积分用中点矩形法，日电量与文档 §2.3 对齐。
   *
   * @param {object} [config]  spec.sglsConfig
   * @param {object} [options] { scenario, seed, steps (4~288, 默认 96), dayIndex }
   * @returns {{
   *   scenario:string, steps:number, stepSec:number, dayIndex:number,
   *   hours:number[], windMW:number[], solarMW:number[], totalMW:number[],
   *   points:Array<object>, windMWh:number, solarMWh:number, totalMWh:number,
   *   peakWindMW:number, peakSolarMW:number, peakTotalMW:number,
   *   windCapacityFactor:number, solarCapacityFactor:number
   * }}
   */
  function sampleDayGeneration(config, options) {
    const o = options || {}
    const cfg = normalizeConfig(config)
    const sc = resolveScenario(o)
    const steps = Math.round(clamp(num(o.steps, 96), 4, 288))
    const stepSec = cfg.daySec / steps
    const dayIndex = num(o.dayIndex, 0)
    const hours = []
    const windMW = []
    const solarMW = []
    const totalMW = []
    const points = []
    let windMWh = 0
    let solarMWh = 0
    let peakWindMW = 0
    let peakSolarMW = 0
    let peakTotalMW = 0
    let cfWind = 0
    let cfSolar = 0

    for (let i = 0; i < steps; i++) {
      const hour = ((i + 0.5) * 24) / steps
      const g = evaluateGeneration(dayIndex * cfg.daySec + hour * 3600, config, o)
      const h = stepSec / 3600 // 每点代表的小时数
      hours.push(hour)
      windMW.push(g.windMW)
      solarMW.push(g.solarMW)
      totalMW.push(g.totalRenewableMW)
      points.push({
        hour,
        windMW: g.windMW,
        solarMW: g.solarMW,
        totalRenewableMW: g.totalRenewableMW,
        windCapacityFactor: g.windCapacityFactor,
        solarCapacityFactor: g.solarCapacityFactor,
        irradianceRatio: g.irradianceRatio,
        windSpeedMs: g.windSpeedMs,
      })
      windMWh += g.windMW * h
      solarMWh += g.solarMW * h
      cfWind += g.windCapacityFactor * h
      cfSolar += g.solarCapacityFactor * h
      if (g.windMW > peakWindMW) peakWindMW = g.windMW
      if (g.solarMW > peakSolarMW) peakSolarMW = g.solarMW
      if (g.totalRenewableMW > peakTotalMW) peakTotalMW = g.totalRenewableMW
    }

    const spanHours = (steps * stepSec) / 3600 || 24
    return {
      scenario: sc.id,
      steps,
      stepSec,
      dayIndex,
      hours,
      windMW,
      solarMW,
      totalMW,
      points,
      windMWh,
      solarMWh,
      totalMWh: windMWh + solarMWh,
      peakWindMW,
      peakSolarMW,
      peakTotalMW,
      windCapacityFactor: cfWind / spanHours,
      solarCapacityFactor: cfSolar / spanHours,
    }
  }

  /**
   * 文档 §8.3 契约里的轻量曲线函数（供 HUD / 3D 快捷取样，不参与调度账）。
   * 与 evaluateGeneration 使用同一套形状，保证两处数字一致。
   */
  const profile = {
    /** 风电日形状（相对日均，24h 均值 1） */
    windShape(hour, scenario) {
      const s = typeof scenario === 'string' ? SCENARIOS[scenario] : scenario
      return windDiurnalShape(((hour % 24) + 24) % 24, (s && s.windProfile) || 'default')
    },
    /** 光伏晴空形状（0..1，夜间 0） */
    solarShape(hour, config) {
      const cfg = normalizeConfig(config)
      return solarShape(((hour % 24) + 24) % 24, cfg.solarStartHour, cfg.solarEndHour)
    },
    /** 风电出力 MW：dayFactor 缩放出力比例，gust 直接乘在风速上 */
    windMW(hour, dayFactor, gust, config) {
      const cfg = normalizeConfig(config)
      const h = ((hour % 24) + 24) % 24
      const ratio = clamp01(cfg.windCF * windDiurnalShape(h, 'default') * num(dayFactor, 1))
      const speed = windSpeedForRatio(ratio) * num(gust, 1)
      return cfg.windCapMW * clamp01(windPowerCurve(speed))
    },
    /** 光伏出力 MW：cloud 为 0..1 的辐照系数 */
    solarMW(hour, cloud, config) {
      const cfg = normalizeConfig(config)
      const h = ((hour % 24) + 24) % 24
      const peakRatio = cfg.solarCapMW > 0 ? clamp01(cfg.solarPeakMW / cfg.solarCapMW) : 0
      const ratio = clamp01(peakRatio * solarShape(h, cfg.solarStartHour, cfg.solarEndHour) * num(cloud, 1))
      return cfg.solarCapMW * ratio
    },
  }

  /* =====================================================================
   * §E. 电化学储能（BESS）充放电控制器与 SOC 状态机（Issue #05）
   *
   * 数值来源：文档 §4.1（40 MW / 80 MWh、单程 94%、SOC 10%~90%、初始 50%），
   * 参数优先级：调用方传入的配置 > 本节的 BESS_DEFAULTS（与 sglsConfig.bess 一致，
   * 由 tests/energy-bess.test.mjs 逐项比对，防止两套数漂移）。
   *
   * 配置入口兼容四种写法（resolveBessConfig 统一归一）：
   *   1) 整个 spec             { sglsConfig: { bess: {...} } }（src/spec.js 的产物）
   *   2) sglsConfig            { bess: {...}, source: {...}, ... }
   *   3) 裸 bess 配置          { capacityMWh: 80, ... }
   *   4) HUD 局部覆盖          { capacityMWh: 120 } —— 只覆盖给出的字段
   * 字段别名（两套命名都认，见 resolveBessConfig）：
   *   maxChargeMW / maxDischargeMW  ←→ powerMW
   *   chargeEfficiency / dischargeEfficiency ←→ oneWayEff（缺省时用 roundTripEff 开方兜底）
   *   initialSoc ←→ socInit
   *
   * 能量口径（每步 dtHours 小时）：
   *   充电：入库 ΔE = chargeMW · dt · η_c        损耗 lossMW = chargeMW · (1 − η_c)
   *   放电：出库 ΔE = −dischargeMW · dt / η_d     损耗 lossMW = dischargeMW · (1/η_d − 1)
   *   即：ΔE_stored = chargeMW·dt·η_c − dischargeMW·dt/η_d
   *   累计量 totalChargedMWh / totalDischargedMWh 记的是交流侧（PCS 外端口）电量，
   *   与文档 §4.6 调度账「充 68.1 / 放 56.4 MWh」同口径。
   *
   * 状态机字段 state（严格五态，括号内为进入条件）：
   *   charging     本步有充电功率（chargeMW > 0）
   *   discharging  本步有放电功率（dischargeMW > 0）
   *   full         无功率且 SOC 已顶到 socMax（想充也充不进）
   *   empty        无功率且 SOC 已压到 socMin（想放也放不出）
   *   idle         其余情况（静置；含容量为 0 的退化配置）
   *
   * 纯函数性（文档 §8.3）：stepBess 不改传入的 state，返回新对象；
   * 不读全局、不写 console、不出现 Math.random。dtHours <= 0 或输入非法时
   * 安全返回 0 功率（surplus / deficit 如实透出净功率），绝不产生 NaN。
   * ===================================================================*/

  /** 兜底 BESS 配置：与 src/spec.js 的 sglsConfig.bess 同值（文档 §4.1）。 */
  const BESS_DEFAULTS = {
    capacityMWh: 80,
    maxChargeMW: 40,
    maxDischargeMW: 40,
    chargeEfficiency: 0.94,
    dischargeEfficiency: 0.94,
    socMin: 0.1,
    socMax: 0.9,
    initialSoc: 0.5,
  }

  // 判定阈值：功率 < 1e-9 MW 视为 0（浮点残差不算「在充电」）
  const BESS_POWER_EPS = 1e-9

  /** SOC 归一化：允许 0~1 小数，也接受 10/50/90 这类百分数写法。 */
  function normSoc(v, fallback) {
    let x = num(v, fallback)
    if (x > 1 && x <= 100) x = x / 100
    return clamp(x, 0, 1)
  }

  /** 把 config 逐层剥到「bess 参数对象」；未给则返回空对象（由调用方补默认）。 */
  function bessSource(config) {
    let c = config
    if (c && typeof c === 'object' && c.sglsConfig && typeof c.sglsConfig === 'object') c = c.sglsConfig
    if (c && typeof c === 'object' && c.bess && typeof c.bess === 'object') c = c.bess
    return c && typeof c === 'object' ? c : {}
  }

  // HUD 热更新只认这些字段（别名一并列出，避免 updateConfig 把整份默认值写回去）
  const BESS_OVERRIDE_KEYS = [
    'capacityMWh', 'maxChargeMW', 'maxDischargeMW', 'powerMW',
    'chargeEfficiency', 'dischargeEfficiency', 'oneWayEff', 'roundTripEff',
    'chargeEff', 'dischargeEff', 'etaCharge', 'etaDischarge', 'efficiency',
    'socMin', 'socMax', 'initialSoc', 'socInit',
  ]

  /**
   * 归一化 BESS 配置。
   * @param {object} [config] spec / sglsConfig / 裸 bess 配置 / 局部覆盖（可省略）
   * @returns {{capacityMWh:number, maxChargeMW:number, maxDischargeMW:number,
   *            chargeEfficiency:number, dischargeEfficiency:number,
   *            socMin:number, socMax:number, initialSoc:number,
   *            usableMWh:number, roundTripEfficiency:number}}
   */
  function resolveBessConfig(config) {
    const c = bessSource(config)
    const D = BESS_DEFAULTS

    const capacityMWh = Math.max(0, num(c.capacityMWh, num(c.capacity, D.capacityMWh)))
    const powerMW = num(c.powerMW, null)
    const maxChargeMW = Math.max(0, num(c.maxChargeMW, num(c.chargeMaxMW, num(powerMW, D.maxChargeMW))))
    const maxDischargeMW = Math.max(0, num(c.maxDischargeMW, num(c.dischargeMaxMW, num(powerMW, D.maxDischargeMW))))

    // 效率：先单程字段 → oneWayEff → 往返效率开方（对称假设）
    const oneWay = num(c.oneWayEff, num(c.efficiency, null))
    const roundTrip = num(c.roundTripEff, num(c.roundTripEfficiency, null))
    const fromRoundTrip = roundTrip != null && roundTrip > 0 && roundTrip <= 1 ? Math.sqrt(roundTrip) : null
    let etaC = num(c.chargeEfficiency, num(c.chargeEff, num(c.etaCharge, num(c.etaC, num(oneWay, fromRoundTrip)))))
    let etaD = num(c.dischargeEfficiency, num(c.dischargeEff, num(c.etaDischarge, num(c.etaD, num(oneWay, fromRoundTrip)))))
    etaC = clamp(num(etaC, D.chargeEfficiency), 1e-6, 1)
    etaD = clamp(num(etaD, D.dischargeEfficiency), 1e-6, 1)

    let socMin = normSoc(c.socMin, D.socMin)
    let socMax = normSoc(c.socMax, D.socMax)
    if (socMax < socMin) {
      const t = socMin
      socMin = socMax
      socMax = t // 上下限写反时交换，保证包线始终有效
    }
    const initialSoc = clamp(normSoc(num(c.initialSoc, c.socInit), D.initialSoc), socMin, socMax)

    return {
      capacityMWh,
      maxChargeMW,
      maxDischargeMW,
      chargeEfficiency: etaC,
      dischargeEfficiency: etaD,
      socMin,
      socMax,
      initialSoc,
      usableMWh: (socMax - socMin) * capacityMWh,
      roundTripEfficiency: etaC * etaD,
    }
  }

  /** 只从局部对象里挑出 BESS 认识的字段（updateConfig 用，不补默认值）。 */
  function pickBessOverride(partial) {
    const c = bessSource(partial)
    const out = {}
    for (let i = 0; i < BESS_OVERRIDE_KEYS.length; i++) {
      const k = BESS_OVERRIDE_KEYS[i]
      if (c[k] !== undefined) out[k] = c[k]
    }
    return out
  }

  /** 状态容错：缺字段 / NaN 时补 0，并按当前配置把 storedMWh 夹回包线。 */
  function normalizeBessState(state, cfg) {
    const s = state && typeof state === 'object' ? state : {}
    const lo = cfg.socMin * cfg.capacityMWh
    const hi = cfg.socMax * cfg.capacityMWh
    let stored = num(s.storedMWh, null)
    if (stored == null) stored = num(s.soc, cfg.initialSoc) * cfg.capacityMWh
    stored = clamp(stored, lo, hi) // 配置热更新后旧状态可能越界，这里兜住
    return {
      soc: cfg.capacityMWh > 0 ? stored / cfg.capacityMWh : 0,
      storedMWh: stored,
      totalChargedMWh: Math.max(0, num(s.totalChargedMWh, 0)),
      totalDischargedMWh: Math.max(0, num(s.totalDischargedMWh, 0)),
      totalLossMWh: Math.max(0, num(s.totalLossMWh, 0)),
      equivalentFullCycles: Math.max(0, num(s.equivalentFullCycles, 0)),
      state: typeof s.state === 'string' ? s.state : 'idle',
      lastChargeMW: Math.max(0, num(s.lastChargeMW, 0)),
      lastDischargeMW: Math.max(0, num(s.lastDischargeMW, 0)),
    }
  }

  /** 五态判定：有功率优先，无功率时看是否顶在上下限。 */
  function classifyBessState(storedMWh, chargeMW, dischargeMW, loMWh, hiMWh) {
    if (chargeMW > BESS_POWER_EPS) return 'charging'
    if (dischargeMW > BESS_POWER_EPS) return 'discharging'
    const atTop = storedMWh >= hiMWh - 1e-9
    const atBottom = storedMWh <= loMWh + 1e-9
    if (atTop && !atBottom) return 'full'
    if (atBottom && !atTop) return 'empty'
    return 'idle'
  }

  /**
   * 创建 BESS 初始状态（文档 §4.1：初始 SOC 50%）。
   * @param {object} [config] 见 resolveBessConfig
   * @returns {{soc:number, storedMWh:number, totalChargedMWh:number,
   *            totalDischargedMWh:number, totalLossMWh:number,
   *            equivalentFullCycles:number, state:string,
   *            lastChargeMW:number, lastDischargeMW:number}}
   */
  function createBessState(config) {
    const cfg = resolveBessConfig(config)
    const storedMWh = cfg.initialSoc * cfg.capacityMWh
    return {
      soc: cfg.capacityMWh > 0 ? storedMWh / cfg.capacityMWh : 0,
      storedMWh,
      totalChargedMWh: 0,
      totalDischargedMWh: 0,
      totalLossMWh: 0,
      equivalentFullCycles: 0,
      state: classifyBessState(storedMWh, 0, 0, cfg.socMin * cfg.capacityMWh, cfg.socMax * cfg.capacityMWh),
      lastChargeMW: 0,
      lastDischargeMW: 0,
    }
  }

  /**
   * 核心纯函数：推进一步 BESS 充放电（不改传入 state）。
   *
   * @param {object} state          createBessState 的产物（或上一步的 .state）
   * @param {number} netPowerMW     风光净余电（>0 充电、<0 放电补缺口）
   * @param {number} dtHours        步长（小时）；<= 0 或非法时安全返回 0 功率
   * @param {object} [config]       见 resolveBessConfig
   * @returns {{
   *   state: object,          // 新的 BESS 状态（下面各字段都由它派生）
   *   chargeMW: number,       // 实际充电功率（交流侧，≥ 0）
   *   dischargeMW: number,    // 实际放电功率（交流侧，≥ 0）
   *   surplusMW: number,      // 充不完的净余电（→ 外送 / 弃风弃光）
   *   deficitMW: number,      // 放不完的缺口（→ 下网补电）
   *   lossMW: number,         // 本步变换损耗功率（MW，按上述口径）
   *   deltaStoredMWh: number, // 电池入库能量变化（充为正、放为负）
   *   bessState: string,      // charging / discharging / full / empty / idle
   *   soc: number, storedMWh: number, netPowerMW: number, dtHours: number,
   *   batteryMW: number       // 交流侧净功率，正 = 从电网侧吸收
   * }}
   */
  function stepBess(state, netPowerMW, dtHours, config) {
    const cfg = resolveBessConfig(config)
    const prev = normalizeBessState(state, cfg)
    const net = num(netPowerMW, 0)
    const dt = num(dtHours, 0)
    const loMWh = cfg.socMin * cfg.capacityMWh
    const hiMWh = cfg.socMax * cfg.capacityMWh
    const idlePower = Math.max(0, net)
    const idleNeed = Math.max(0, -net)

    // ---- 安全短路：步长非法 / 容量为 0 → 不动作，但仍如实透出供需缺口 ----
    if (!(dt > 0) || !(cfg.capacityMWh > 0)) {
      const frozen = Object.assign({}, prev, {
        state: classifyBessState(prev.storedMWh, 0, 0, loMWh, hiMWh),
        lastChargeMW: 0,
        lastDischargeMW: 0,
      })
      return {
        state: frozen,
        chargeMW: 0,
        dischargeMW: 0,
        surplusMW: idlePower,
        deficitMW: idleNeed,
        lossMW: 0,
        deltaStoredMWh: 0,
        bessState: frozen.state,
        soc: frozen.soc,
        storedMWh: frozen.storedMWh,
        netPowerMW: net,
        dtHours: dt,
        batteryMW: 0,
      }
    }

    let chargeMW = 0
    let dischargeMW = 0
    let surplusMW = 0
    let deficitMW = 0
    let lossMW = 0

    if (net > 0) {
      // 优先充电：功率受额定与「SOC 上沿剩余空间」双重限幅
      const headroomMWh = hiMWh - prev.storedMWh
      const headroomMW = headroomMWh > 0 ? headroomMWh / (dt * cfg.chargeEfficiency) : 0
      chargeMW = Math.min(net, cfg.maxChargeMW, Math.max(0, headroomMW))
      if (!(chargeMW > 0)) chargeMW = 0
      lossMW = chargeMW * (1 - cfg.chargeEfficiency)
      surplusMW = Math.max(0, net - chargeMW)
    } else if (net < 0) {
      // 供能缺口：优先放电补能，功率受额定与「SOC 下沿可用能量」双重限幅
      const needMW = -net
      const roomMWh = prev.storedMWh - loMWh
      const roomMW = roomMWh > 0 ? (roomMWh * cfg.dischargeEfficiency) / dt : 0
      dischargeMW = Math.min(needMW, cfg.maxDischargeMW, Math.max(0, roomMW))
      if (!(dischargeMW > 0)) dischargeMW = 0
      lossMW = dischargeMW * (1 / cfg.dischargeEfficiency - 1)
      deficitMW = Math.max(0, needMW - dischargeMW)
    }

    const deltaStoredMWh = chargeMW * dt * cfg.chargeEfficiency - (dischargeMW * dt) / cfg.dischargeEfficiency

    // SOC 严格钳位：正常路径不会触发，只吸收浮点残差（文档 §8.3 不变量）
    let storedMWh = prev.storedMWh + deltaStoredMWh
    if (storedMWh > hiMWh) storedMWh = hiMWh
    else if (storedMWh < loMWh) storedMWh = loMWh
    const actualDeltaMWh = storedMWh - prev.storedMWh

    const totalChargedMWh = prev.totalChargedMWh + chargeMW * dt
    const totalDischargedMWh = prev.totalDischargedMWh + dischargeMW * dt
    const totalLossMWh = prev.totalLossMWh + lossMW * dt
    // 等效满循环次数 = （交流侧累计充电量 + 累计放电量）/（2 × 额定容量）
    // 即「充放各走满 1 个容量」记 1 次；文档 §4.1 的日循环上限 2 次按此口径比较。
    const equivalentFullCycles = (totalChargedMWh + totalDischargedMWh) / (2 * cfg.capacityMWh)

    const next = {
      soc: clamp(storedMWh / cfg.capacityMWh, cfg.socMin, cfg.socMax),
      storedMWh,
      totalChargedMWh,
      totalDischargedMWh,
      totalLossMWh,
      equivalentFullCycles,
      state: classifyBessState(storedMWh, chargeMW, dischargeMW, loMWh, hiMWh),
      lastChargeMW: chargeMW,
      lastDischargeMW: dischargeMW,
    }

    return {
      state: next,
      chargeMW,
      dischargeMW,
      surplusMW,
      deficitMW,
      lossMW,
      deltaStoredMWh: actualDeltaMWh,
      bessState: next.state,
      soc: next.soc,
      storedMWh: next.storedMWh,
      netPowerMW: net,
      dtHours: dt,
      batteryMW: chargeMW - dischargeMW,
    }
  }

  /**
   * 面向对象的便捷封装（Issue #6 调度与 HUD 滑块实时调参直接用这个）。
   *
   * @param {object} [config] 见 resolveBessConfig
   * @returns {{
   *   step(netPowerMW:number, dtHours:number): object,   // 返回与 stepBess 相同的结算对象
   *   getState(): object,                                // 状态副本（改它不影响控制器）
   *   getConfig(): object,                               // 归一化后的配置副本
   *   getLastOutcome(): object|null,                     // 最近一步的结算对象
   *   reset(config?): object,                            // 回到初始 SOC，可顺带换配置
   *   updateConfig(partial): object                      // 热更新（HUD 滑块），返回新配置
   * }}
   */
  function createBessController(config) {
    let cfg = resolveBessConfig(config)
    let state = createBessState(cfg)
    let lastOutcome = null

    return {
      step(netPowerMW, dtHours) {
        lastOutcome = stepBess(state, netPowerMW, dtHours, cfg)
        state = lastOutcome.state
        return lastOutcome
      },
      getState() {
        return Object.assign({}, state)
      },
      getConfig() {
        return Object.assign({}, cfg)
      },
      getLastOutcome() {
        return lastOutcome
      },
      reset(nextConfig) {
        if (nextConfig !== undefined) cfg = resolveBessConfig(nextConfig)
        state = createBessState(cfg)
        lastOutcome = null
        return Object.assign({}, state)
      },
      /**
       * 热更新（HUD 滑块）：只覆盖传入字段，其余沿用当前值；
       * 容量/区间变化后把 storedMWh 夹回新包线，重算 soc 与等效循环，SOC 不越界。
       */
      updateConfig(partial) {
        const patch = pickBessOverride(partial)
        cfg = resolveBessConfig(Object.assign({}, cfg, patch))
        const lo = cfg.socMin * cfg.capacityMWh
        const hi = cfg.socMax * cfg.capacityMWh
        const storedMWh = clamp(state.storedMWh, lo, hi)
        state = Object.assign({}, state, {
          storedMWh,
          soc: cfg.capacityMWh > 0 ? storedMWh / cfg.capacityMWh : 0,
          equivalentFullCycles:
            cfg.capacityMWh > 0
              ? (state.totalChargedMWh + state.totalDischargedMWh) / (2 * cfg.capacityMWh)
              : 0,
          state: classifyBessState(storedMWh, 0, 0, lo, hi),
          lastChargeMW: 0,
          lastDischargeMW: 0,
        })
        lastOutcome = null
        return Object.assign({}, cfg)
      },
    }
  }


  /* =====================================================================
   * §F. 源-网-荷-储 双向互动调度引擎（Issue #06）
   *
   * 把 §D 的瞬时出力、§E 的 BESS 状态机与「化工负荷 / 受端园区负荷 / 主网」
   * 耦合起来，按文档 §4.6 的优先级逐步结算（顺序不可调换）：
   *
   *   富余时（风光 ≥ 化工）：chem → bessCharge → parkExport → gridExport → curtail
   *   缺电时（风光 <  化工）：bessDischarge → gridImport → chemDerate → alarm
   *
   * 每一步严格满足汇流母线的功率平衡（所有分项 ≥ 0）：
   *
   *   windMW + solarMW + bessDischargeMW + gridImportMW
   *     === chemicalLoadServedMW + externalServedMW
   *         + bessChargeMW + gridExportMW + curtailmentMW
   *
   * 口径说明（与文档 §4.6 调度账同口径）：
   *   - BESS 充/放电、下网/外送一律按「交流侧（PCS 外端口）功率」计；充放电
   *     损耗发生在电池内部、不占母线，经 stepBess 的 lossMW 进入能量账：
   *       gen + import = chem + outbound + curt + 电池净存 + 损耗
   *   - externalServedMW（园区受端直供）与 gridExportMW（110 kV 出线上网）
   *     共用同一条外送通道，合计受 maxGridExportMW 约束（Issue #6 验收口径）；
   *     对外传输总绿电 exportedMWh = 园区直供 + 上网。
   *   - 受端园区负荷是「目标曲线」（文档 §4.5 日 30 MW / 夜 18 MW 平滑过渡，
   *     再乘场景 receiverFactor 与 externalLoadScale），不保证全额满足；
   *     缺口记 externalUnservedMW，不用下网补（下网只补化工缺口）。
   *   - 下网补不上化工缺口时记 unservedLoadMW、置 loadSheddingAlert = true，
   *     化工供给按 chemicalLoadServedMW = chemicalLoadMW − unservedLoadMW 计账。
   *
   * 时间步：dtHours 由相邻两次 simSec 差值算出；首步（或 reset 后首步）取
   * options.defaultDtHours（默认 0.25 h = 15 min，与 HUD 采样一致）。dtHours <= 0
   * （同一时刻重绘、时间回退、非法值）只刷新瞬时视图，不累加任何积分量。
   *
   * 确定性：不调用 Math.random，输入只来自 (simSec, config, desSnapshot, 参数)，
   * 同一序列重复跑结果逐位一致（文档 §8.3 不变量）。
   * ===================================================================*/

  /** 调度兜底参数：与 src/spec.js 的 sglsConfig.load / receiver / grid 同值。 */
  const DISPATCH_DEFAULTS = {
    chemMW: 57.99,
    chemMWhPerDay: 1391.9,
    electrolyzerUnits: 12,
    electrolyzerUnitMW: 5,
    electrolyzerNameplateMW: 60,
    electrolyzerBaseMW: 46.73,
    kwhPerKgH2: 52, // MWh/t H2（1 kWh/kg ≡ 1 MWh/t）
    h2PerTonneKg: 178, // kg H2 / t NH3
    yieldChain: 0.99003, // H2 储存 × 合成 × 液氨储存
    aux: { h2_storage: 1.8, asu_n2: 1.87, haber_bosch: 5.3, utilities: 2.29 },
    dayMW: 30,
    nightMW: 18,
    dayHours: [6, 18],
    rampHours: 1.5, // 日夜切换的余弦/平滑过渡半宽（小时）
    historyLength: 96, // 环形历史缓冲（最近 96 点 = 24 h × 15 min）
    defaultDtHours: 0.25,
  }

  /**
   * 归一化：整份 spec（含 sglsConfig）→ sglsConfig；其余对象（sglsConfig / 局部配置）
   * 原样返回，缺的分支由 cloneDispatchConfig 用兜底值补齐（未传时用 defaultConfig）。
   */
  function dispatchSource(config) {
    let c = config
    if (c && typeof c === 'object' && c.sglsConfig && typeof c.sglsConfig === 'object') c = c.sglsConfig
    return c && typeof c === 'object' ? c : DEFAULT_CONFIG
  }

  /** 平滑阶跃：0..1，一阶连续，避免日夜切换处功率跳变。 */
  function smoothStep01(x) {
    if (!(x > 0)) return 0
    if (x >= 1) return 1
    return x * x * (3 - 2 * x)
  }

  /** 日间窗口权重：start 前后 ramp 小时平滑升、end 前后 ramp 小时平滑落。 */
  function dayWindowWeight(hour, start, end, ramp) {
    const r = Math.max(1e-6, num(ramp, 1))
    const rise = smoothStep01(clamp((hour - (start - r)) / (2 * r), 0, 1))
    const fall = 1 - smoothStep01(clamp((hour - (end - r)) / (2 * r), 0, 1))
    return clamp(rise * fall, 0, 1)
  }

  /**
   * 归一化调度侧配置（化工负荷分解、受端园区、H2/NH3 换算）。
   * 只读取，不补写回调用方对象；数值缺省时回落到 DISPATCH_DEFAULTS。
   */
  function resolveDispatchConfig(config) {
    const c = dispatchSource(config)
    const D = DISPATCH_DEFAULTS
    const load = c.load && typeof c.load === 'object' ? c.load : DEFAULT_CONFIG.load
    const dl = DEFAULT_CONFIG.load
    const breakdown = Array.isArray(load.breakdown) && load.breakdown.length ? load.breakdown : dl.breakdown
    const byId = Object.create(null)
    for (let i = 0; i < breakdown.length; i++) {
      const b = breakdown[i]
      if (b && typeof b.id === 'string') byId[b.id] = num(b.mw, 0)
    }
    const units = Math.max(1, num(load.electrolyzerUnits, D.electrolyzerUnits))
    const unitMW = Math.max(0, num(load.electrolyzerUnitMW, D.electrolyzerUnitMW))
    const nameplateMW = Math.max(
      0,
      num(load.electrolyzerNameplateMW, units * unitMW || D.electrolyzerNameplateMW),
    )
    const baseElecMW = Math.max(0, num(load.electrolyzerBaseMW, num(byId.electrolyzer, D.electrolyzerBaseMW)))
    const baseUtil = nameplateMW > 0 ? clamp01(baseElecMW / nameplateMW) : 0
    const aux = {
      h2_storage: Math.max(0, num(byId.h2_storage, D.aux.h2_storage)),
      asu_n2: Math.max(0, num(byId.asu_n2, D.aux.asu_n2)),
      haber_bosch: Math.max(0, num(byId.haber_bosch, D.aux.haber_bosch)),
      utilities: Math.max(0, num(byId.utilities, D.aux.utilities)),
    }
    const receiver = c.receiver && typeof c.receiver === 'object' ? c.receiver : DEFAULT_CONFIG.receiver
    const dayHours =
      Array.isArray(receiver.dayHours) && receiver.dayHours.length >= 2
        ? [num(receiver.dayHours[0], D.dayHours[0]), num(receiver.dayHours[1], D.dayHours[1])]
        : D.dayHours.slice()
    const auxSum = aux.h2_storage + aux.asu_n2 + aux.haber_bosch + aux.utilities
    const chemMW = Math.max(0, num(load.chemMW, baseElecMW + auxSum))
    return {
      chemMW,
      chemMWhPerDay: Math.max(0, num(load.chemMWhPerDay, chemMW * 24)),
      electrolyzer: { units, unitMW, nameplateMW, baseElecMW, baseUtil },
      aux,
      ratedMW: nameplateMW + auxSum,
      h2PerTonneKg: Math.max(1, num(load.h2PerTonne, D.h2PerTonneKg)),
      yieldChain: clamp01(num(load.yieldChain, D.yieldChain)),
      mwhPerTonneH2: Math.max(1e-6, num(load.kwhPerKgH2, D.kwhPerKgH2)),
      receiver: {
        dayMW: Math.max(0, num(receiver.dayMW, D.dayMW)),
        nightMW: Math.max(0, num(receiver.nightMW, D.nightMW)),
        dayHours,
        rampHours: Math.max(0.1, num(receiver.rampHours, D.rampHours)),
        factorMin: num(receiver.factorMin, 0.5),
        factorMax: num(receiver.factorMax, 1.2),
      },
    }
  }

  // DES 快照里可能出现的「繁忙率 / 利用率」字段名
  const STATION_UTIL_KEYS = [
    'utilization', 'util', 'busyRate', 'busyRatio', 'loadRate', 'loadFactor',
    'utilizationPct', 'busyPct', 'busyPercent', 'activeShare', 'runningRatio',
  ]

  /** 从 DES 快照里取出某个工位：支持 {stations:{id}} / {stations:[{id}]} / {byStation:{id}} / 扁平 {id}。 */
  function snapshotStation(snapshot, id) {
    if (!snapshot || typeof snapshot !== 'object') return null
    const stations = snapshot.stations
    if (stations && typeof stations === 'object') {
      if (Array.isArray(stations)) {
        for (let i = 0; i < stations.length; i++) {
          if (stations[i] && stations[i].id === id) return stations[i]
        }
      } else if (stations[id] !== undefined) {
        return stations[id]
      }
    }
    if (snapshot[id] !== undefined) return snapshot[id]
    if (snapshot.byStation && typeof snapshot.byStation === 'object' && snapshot.byStation[id] !== undefined) {
      return snapshot.byStation[id]
    }
    return null
  }

  /** 利用率归一：0~1 小数与 0~100 百分数都认；非法值返回 null（表示「没给」）。 */
  function normalizeUtilValue(v) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null
    if (v > 1 && v <= 100) return clamp01(v / 100)
    return clamp01(v)
  }

  /** 读取某工位的繁忙率；没给返回 null（调用方据此回落到额定/基线）。 */
  function readStationUtilization(snapshot, id) {
    const st = snapshotStation(snapshot, id)
    if (st == null) return null
    if (typeof st === 'number') return normalizeUtilValue(st)
    if (typeof st === 'string') return normalizeUtilValue(Number(st))
    if (typeof st !== 'object') return null
    for (let i = 0; i < STATION_UTIL_KEYS.length; i++) {
      const k = STATION_UTIL_KEYS[i]
      if (st[k] !== undefined) {
        const u = normalizeUtilValue(st[k])
        if (u != null) return u
      }
    }
    // 计数型：运行台数 ÷ 总台数（如 { running: 6, servers: 12 }）
    const servers = num(st.servers, num(st.units, num(st.machines, num(st.count, null))))
    const busy = num(st.running, num(st.active, num(st.busy, num(st.working, null))))
    if (servers && busy != null) return clamp01(busy / servers)
    return null
  }

  /**
   * 化工负荷（荷）：电解槽按 DES 快照的繁忙率调制，其余工位按刚性/半刚性叠加。
   * 未传 desSnapshot 时等于额定稳态 57.99 MW（文档 §3.2）。
   *
   * @param {object} [config]        spec / sglsConfig / defaultConfig
   * @param {object} [desSnapshot]   DES 快照（可省略）
   * @param {object} [options]       { chemLoadScale }
   * @returns {{chemicalLoadMW:number, electrolyzerLoadMW:number,
   *            baseChemicalLoadMW:number, electrolyzerUtilization:number,
   *            breakdown:object}}
   */
  function resolveChemicalLoad(config, desSnapshot, options) {
    const d = resolveDispatchConfig(config)
    const o = options || {}
    const scale = Math.max(0, num(o.chemLoadScale, 1))

    // 电解槽：电耗 ≈ 名义装机 60 MW × 繁忙率；基线繁忙率 = 46.73 / 60 = 0.7788
    const utilRaw = readStationUtilization(desSnapshot, 'electrolyzer')
    const util = utilRaw == null ? d.electrolyzer.baseUtil : clamp01(utilRaw)
    const electrolyzerLoadMW = d.electrolyzer.nameplateMW * util * scale

    // H2 纯化压缩：随电解氢流量走（半刚性），额定流量下 1.0，最多 120% 过载裕度
    const flowRatio =
      d.electrolyzer.baseUtil > 0
        ? clamp(util / d.electrolyzer.baseUtil, 0, 1.2)
        : clamp(util, 0, 1.2)
    const h2StorageMW = d.aux.h2_storage * flowRatio * scale

    // 合成回路 / 空分：给快照利用率就按比例，没给就保持额定（刚性）
    const hbUtil = readStationUtilization(desSnapshot, 'haber_bosch')
    const asuUtil = readStationUtilization(desSnapshot, 'asu_n2')
    const haberBoschMW = d.aux.haber_bosch * (hbUtil == null ? 1 : clamp(hbUtil, 0, 1.1)) * scale
    const asuMW = d.aux.asu_n2 * (asuUtil == null ? 1 : clamp(asuUtil, 0, 1.1)) * scale
    const utilitiesMW = d.aux.utilities * scale

    const baseChemicalLoadMW = h2StorageMW + haberBoschMW + asuMW + utilitiesMW
    return {
      chemicalLoadMW: electrolyzerLoadMW + baseChemicalLoadMW,
      electrolyzerLoadMW,
      baseChemicalLoadMW,
      electrolyzerUtilization: util,
      breakdown: {
        electrolyzer: electrolyzerLoadMW,
        h2_storage: h2StorageMW,
        asu_n2: asuMW,
        haber_bosch: haberBoschMW,
        utilities: utilitiesMW,
      },
    }
  }

  /**
   * 受端园区目标负荷（荷）：日间 30 MW / 夜间 18 MW，按 §4.5 平滑过渡，
   * 再乘场景 receiverFactor 与 externalLoadScale（默认 1.0）。
   *
   * @param {number} hourOfDay 0~24
   * @param {object} [config]
   * @param {object} [options] { externalLoadScale, receiverFactor, rampHours }
   * @returns {number} MW（目标值，不保证全额满足）
   */
  function receiverTargetMW(hourOfDay, config, options) {
    const d = resolveDispatchConfig(config)
    const o = options || {}
    const hour = (((num(hourOfDay, 0) % 24) + 24) % 24)
    const start = d.receiver.dayHours[0]
    const end = d.receiver.dayHours[1]
    const ramp = Math.max(0.1, num(o.rampHours, d.receiver.rampHours))
    const w = dayWindowWeight(hour, start, end, ramp)
    const base = d.receiver.nightMW + (d.receiver.dayMW - d.receiver.nightMW) * w
    const scale = Math.max(0, num(o.externalLoadScale, 1))
    const factor = Math.max(0, num(o.receiverFactor, 1))
    return Math.max(0, base * scale * factor)
  }

  /** 累计量账本（公开命名，与 Issue #6 的字段要求一致）。 */
  function zeroTotals() {
    return {
      totalWindMWh: 0,
      totalSolarMWh: 0,
      totalRenewableMWh: 0,
      totalChemicalMWh: 0,
      totalExternalServedMWh: 0,
      totalExternalDemandMWh: 0,
      exportedMWh: 0,
      gridExportMWh: 0,
      importedMWh: 0,
      curtailedMWh: 0,
      bessChargedMWh: 0,
      bessDischargedMWh: 0,
      bessLossMWh: 0,
      unservedMWh: 0,
      estimatedH2Tonnes: 0,
      estimatedNh3ExportTonnes: 0,
    }
  }

  /** 由累计量算实时比率指标（分母为 0 时给安全值，不出 NaN）。 */
  function dispatchRatios(totals) {
    const renewable = totals.totalRenewableMWh
    const chem = totals.totalChemicalMWh
    return {
      greenSelfSufficiencyPct:
        chem > 0 ? clamp((1 - totals.importedMWh / chem) * 100, 0, 100) : 100,
      renewableUtilizationPct:
        renewable > 0 ? clamp((1 - totals.curtailedMWh / renewable) * 100, 0, 100) : 100,
      curtailmentPct: renewable > 0 ? clamp((totals.curtailedMWh / renewable) * 100, 0, 100) : 0,
      externalSatisfactionPct:
        totals.totalExternalDemandMWh > 0
          ? clamp((totals.totalExternalServedMWh / totals.totalExternalDemandMWh) * 100, 0, 100)
          : 100,
    }
  }

  /**
   * 深拷贝出引擎自用的配置（不共享调用方对象，热调参不会改到 spec）。
   * 输入可为整份 spec（含 sglsConfig）、sglsConfig 或 defaultConfig。
   */
  function cloneDispatchConfig(config) {
    const c = dispatchSource(config)
    const root = config && typeof config === 'object' ? config : {}
    const seed = num(c.seed, num(root.seed, DEFAULT_CONFIG.seed))
    const daySec = num(c.tokens && c.tokens.daySec, 86400)
    const load = Object.assign({}, DEFAULT_CONFIG.load, c.load && typeof c.load === 'object' ? c.load : {})
    if (!Array.isArray(load.breakdown)) load.breakdown = DEFAULT_CONFIG.load.breakdown.slice()
    return {
      version: c.version || DEFAULT_CONFIG.version,
      seed,
      tokens: { daySec: daySec > 0 ? daySec : 86400 },
      source: {
        wind: Object.assign({}, DEFAULT_CONFIG.source.wind, c.source && c.source.wind),
        solar: Object.assign({}, DEFAULT_CONFIG.source.solar, c.source && c.source.solar),
      },
      grid: Object.assign({}, DEFAULT_CONFIG.grid, c.grid),
      bess: Object.assign(
        {
          capacityMWh: BESS_DEFAULTS.capacityMWh,
          powerMW: BESS_DEFAULTS.maxChargeMW,
          oneWayEff: BESS_DEFAULTS.chargeEfficiency,
          socMin: BESS_DEFAULTS.socMin,
          socMax: BESS_DEFAULTS.socMax,
          socInit: BESS_DEFAULTS.initialSoc,
        },
        c.bess,
      ),
      receiver: Object.assign({}, DEFAULT_CONFIG.receiver, c.receiver),
      load,
    }
  }

  /** 只挑有限数字合并进目标对象（防止把 undefined / 对象 / NaN 写进配置）。 */
  function mergeNumericBranch(target, src) {
    if (!src || typeof src !== 'object') return
    for (const k in src) {
      if (!Object.prototype.hasOwnProperty.call(src, k)) continue
      const v = src[k]
      if (typeof v === 'number' && Number.isFinite(v)) target[k] = v
    }
  }

  /**
   * 创建调度引擎。
   *
   * @param {object} [config]  spec / sglsConfig / defaultConfig
   * @param {object} [options] {
   *   scenario: 'normal'|'clear_windy'|'calm_night'|'cloudy_gust'|'grid_limited',
   *   defaultDtHours: 首步步长（默认 0.25 h）,
   *   historyLength: 环形历史长度（默认 96）,
   *   dtHours: defaultDtHours 的别名
   * }
   * @returns {{
   *   step(simSec:number, desSnapshot?:object, options?:object): object,
   *   getSnapshot(): object, getSummary(): object, getHistory(): object[],
   *   setScenario(name:string): string, setParam(key:string, val:number|null): object,
   *   updateConfig(partial:object): object, reset(config?:object): object,
   *   getConfig(): object, getParameters(): object, getScenario(): string
   * }}
   */
  function createSglsEngine(config, options) {
    const o = options || {}
    let cfg = cloneDispatchConfig(config)
    let scenarioId =
      typeof o.scenario === 'string' && SCENARIOS[o.scenario] ? o.scenario : 'normal'
    const historyLength = Math.round(clamp(num(o.historyLength, DISPATCH_DEFAULTS.historyLength), 8, 4096))
    const defaultDtHours = Math.max(
      0,
      num(o.defaultDtHours, num(o.dtHours, DISPATCH_DEFAULTS.defaultDtHours)),
    )

    // 热调参覆盖（null 表示「不额外限制」；与配置/cap 取 min，物理通道只降不升）
    const overrides = {
      maxGridExportMW: null,
      maxGridImportMW: null,
      externalLoadScale: 1,
      receiverFactor: null,
      chemLoadScale: 1,
    }

    let bessState = createBessState(cfg)
    let totals = zeroTotals()
    let lastSimSec = null
    let lastSnapshot = null
    let steps = 0
    let integratedHours = 0
    let history = []

    /** 当前场景的完整参数（receiverFactor 可被热调参覆盖）。 */
    function scenarioObject() {
      const sc = resolveScenario({ scenario: scenarioId })
      if (overrides.receiverFactor != null) sc.receiverFactor = Math.max(0, overrides.receiverFactor)
      return sc
    }

    /** 本步的通道上限：配置 ⊕ 场景预设 ⊕ 热调参（逐项取 min，物理线路只降不升）。 */
    function resolveCaps(sc) {
      const exportBase = Math.max(0, num(cfg.grid.exportMaxMW, DEFAULT_CONFIG.grid.exportMaxMW))
      const exportScenario = Math.max(0, num(sc.gridExportLimitMW, exportBase))
      const exportOverride =
        overrides.maxGridExportMW == null ? Infinity : Math.max(0, overrides.maxGridExportMW)
      const importBase = Math.max(0, num(cfg.grid.importMaxMW, DEFAULT_CONFIG.grid.importMaxMW))
      const importScenario = Math.max(0, num(sc.importLimitMW, importBase))
      const importOverride =
        overrides.maxGridImportMW == null ? Infinity : Math.max(0, overrides.maxGridImportMW)
      return {
        maxOutboundMW: Math.max(0, Math.min(exportBase, exportScenario, exportOverride)),
        maxImportMW: Math.max(0, Math.min(importBase, importScenario, importOverride)),
      }
    }

    function zeroSnapshot() {
      const ratios = dispatchRatios(totals)
      return Object.assign(
        {
          simSec: lastSimSec == null ? 0 : lastSimSec,
          step: steps,
          hourOfDay: 0,
          dayIndex: 0,
          dtHours: 0,
          scenario: scenarioId,
          scenarioName: (SCENARIOS[scenarioId] || SCENARIOS.normal).name,
          windMW: 0,
          solarMW: 0,
          totalRenewableMW: 0,
          windSpeedMs: 0,
          irradianceRatio: 0,
          cloudFactor: 1,
          chemicalLoadMW: 0,
          electrolyzerLoadMW: 0,
          baseChemicalLoadMW: 0,
          electrolyzerUtilization: 0,
          chemicalLoadServedMW: 0,
          chemicalUnservedMW: 0,
          externalLoadMW: 0,
          externalServedMW: 0,
          externalUnservedMW: 0,
          totalOutboundPowerMW: 0,
          gridExportMW: 0,
          maxGridExportMW: 0,
          bessChargeMW: 0,
          bessDischargeMW: 0,
          bessLossMW: 0,
          batteryMW: 0,
          soc: bessState.soc,
          socPct: bessState.soc * 100,
          storedMWh: bessState.storedMWh,
          bessState: bessState.state,
          gridImportMW: 0,
          maxGridImportMW: 0,
          curtailmentMW: 0,
          unservedLoadMW: 0,
          loadSheddingAlert: false,
          balanceErrorMW: 0,
        },
        totals,
        ratios,
      )
    }

    /**
     * 推进一步调度。返回本步的快照副本。
     * 同一 simSec 重复调用（或时间回退）时 dtHours = 0，只刷新视图不重复积分。
     */
    function step(simSecArg, desSnapshot, stepOptions) {
      const so = stepOptions && typeof stepOptions === 'object' ? stepOptions : {}
      const prevSimSec = lastSimSec
      const simSec = num(simSecArg, prevSimSec == null ? 0 : prevSimSec)
      const dtRaw =
        prevSimSec == null ? num(so.dtHours, defaultDtHours) : (simSec - prevSimSec) / 3600
      const dt = dtRaw > 0 && Number.isFinite(dtRaw) ? dtRaw : 0
      const integrating = dt > 0
      // 时间只能前进；回退的一次调用当重绘处理，且不把游标退回去
      if (prevSimSec == null || simSec >= prevSimSec) lastSimSec = simSec

      const sc = scenarioObject()
      const caps = resolveCaps(sc)

      // ---- 源 ----
      const gen = evaluateGeneration(simSec, cfg, { scenario: sc })
      const windMW = gen.windMW
      const solarMW = gen.solarMW
      const genMW = gen.totalRenewableMW

      // ---- 荷 ----
      const chem = resolveChemicalLoad(cfg, desSnapshot, { chemLoadScale: overrides.chemLoadScale })
      const externalTarget = receiverTargetMW(gen.hourOfDay, cfg, {
        externalLoadScale: overrides.externalLoadScale,
        receiverFactor: sc.receiverFactor,
        rampHours: cfg.receiver && cfg.receiver.rampHours,
      })

      // ---- 储 / 网 耦合结算（文档 §4.6 优先级）----
      let chargeMW = 0
      let dischargeMW = 0
      let importMW = 0
      let externalServedMW = 0
      let gridExportMW = 0
      let curtailmentMW = 0
      let chemicalLoadServedMW = chem.chemicalLoadMW
      let unservedLoadMW = 0
      let bessOut

      if (genMW >= chem.chemicalLoadMW) {
        // 富余：化工 → 充电 → 园区直供 → 上网 → 弃电
        const netAfterChem = genMW - chem.chemicalLoadMW
        bessOut = stepBess(bessState, netAfterChem, dt, cfg)
        chargeMW = bessOut.chargeMW

        let surplusMW = Math.max(0, bessOut.surplusMW)
        externalServedMW = Math.min(Math.max(0, externalTarget), surplusMW, caps.maxOutboundMW)
        surplusMW -= externalServedMW
        gridExportMW = Math.min(surplusMW, Math.max(0, caps.maxOutboundMW - externalServedMW))
        surplusMW -= gridExportMW
        curtailmentMW = Math.max(0, surplusMW)
      } else {
        // 缺电：放电 → 下网 → 化工降负荷（报警）
        const needMW = chem.chemicalLoadMW - genMW
        bessOut = stepBess(bessState, -needMW, dt, cfg)
        dischargeMW = bessOut.dischargeMW

        let restMW = Math.max(0, bessOut.deficitMW)
        importMW = Math.min(restMW, caps.maxImportMW)
        restMW -= importMW
        unservedLoadMW = Math.max(0, restMW)
        chemicalLoadServedMW = Math.max(0, chem.chemicalLoadMW - unservedLoadMW)
      }
      bessState = bessOut.state

      // 全系统功率平衡（母线口径；BESS 内部损耗不进母线）
      const lhsMW = windMW + solarMW + dischargeMW + importMW
      const rhsMW = chemicalLoadServedMW + externalServedMW + chargeMW + gridExportMW + curtailmentMW
      const balanceErrorMW = lhsMW - rhsMW

      // ---- 累计积分（dt = 0 时全部为 0，天然不产生副作用）----
      const dispatchCfg = resolveDispatchConfig(cfg)
      const servedRatio = chem.chemicalLoadMW > 0 ? chemicalLoadServedMW / chem.chemicalLoadMW : 0
      const elecServedMWh = chem.electrolyzerLoadMW * servedRatio * dt
      const h2IncTonnes = elecServedMWh / dispatchCfg.mwhPerTonneH2
      if (integrating) {
        totals.totalWindMWh += windMW * dt
        totals.totalSolarMWh += solarMW * dt
        totals.totalRenewableMWh += genMW * dt
        totals.totalChemicalMWh += chemicalLoadServedMW * dt
        totals.totalExternalDemandMWh += externalTarget * dt
        totals.totalExternalServedMWh += externalServedMW * dt
        totals.gridExportMWh += gridExportMW * dt
        totals.exportedMWh += (externalServedMW + gridExportMW) * dt
        totals.importedMWh += importMW * dt
        totals.curtailedMWh += curtailmentMW * dt
        totals.bessChargedMWh += chargeMW * dt
        totals.bessDischargedMWh += dischargeMW * dt
        totals.bessLossMWh += bessOut.lossMW * dt
        totals.unservedMWh += unservedLoadMW * dt
        totals.estimatedH2Tonnes += h2IncTonnes
        totals.estimatedNh3ExportTonnes +=
          (h2IncTonnes / (dispatchCfg.h2PerTonneKg / 1000)) * dispatchCfg.yieldChain
        steps += 1
        integratedHours += dt
      }

      const ratios = dispatchRatios(totals)
      const snap = Object.assign(
        {
          simSec,
          step: steps,
          hourOfDay: gen.hourOfDay,
          dayIndex: gen.dayIndex,
          dtHours: dt,
          scenario: sc.id,
          scenarioName: sc.name,
          windMW,
          solarMW,
          totalRenewableMW: genMW,
          windSpeedMs: gen.windSpeedMs,
          irradianceRatio: gen.irradianceRatio,
          cloudFactor: gen.cloudFactor,
          chemicalLoadMW: chem.chemicalLoadMW,
          electrolyzerLoadMW: chem.electrolyzerLoadMW,
          baseChemicalLoadMW: chem.baseChemicalLoadMW,
          electrolyzerUtilization: chem.electrolyzerUtilization,
          chemicalLoadServedMW,
          chemicalUnservedMW: unservedLoadMW,
          externalLoadMW: externalTarget,
          externalServedMW,
          externalUnservedMW: Math.max(0, externalTarget - externalServedMW),
          totalOutboundPowerMW: externalServedMW + gridExportMW,
          gridExportMW,
          maxGridExportMW: caps.maxOutboundMW,
          bessChargeMW: chargeMW,
          bessDischargeMW: dischargeMW,
          bessLossMW: bessOut.lossMW,
          batteryMW: chargeMW - dischargeMW,
          soc: bessState.soc,
          socPct: bessState.soc * 100,
          storedMWh: bessState.storedMWh,
          bessState: bessState.state,
          gridImportMW: importMW,
          maxGridImportMW: caps.maxImportMW,
          curtailmentMW,
          unservedLoadMW,
          loadSheddingAlert: unservedLoadMW > 1e-9,
          balanceErrorMW,
        },
        totals,
        ratios,
      )
      lastSnapshot = snap

      // 环形历史缓冲（供 HUD 实时曲线；只记积分步，重绘不产生重复点）
      if (integrating) {
        history.push({
          simSec,
          hourOfDay: snap.hourOfDay,
          dtHours: dt,
          windMW,
          solarMW,
          totalRenewableMW: genMW,
          chemicalLoadMW: snap.chemicalLoadMW,
          chemicalLoadServedMW,
          externalLoadMW: externalTarget,
          externalServedMW,
          gridExportMW,
          bessChargeMW: chargeMW,
          bessDischargeMW: dischargeMW,
          gridImportMW: importMW,
          curtailmentMW,
          soc: snap.soc,
          socPct: snap.socPct,
        })
        if (history.length > historyLength) history.splice(0, history.length - historyLength)
      }

      return Object.assign({}, snap)
    }

    function getSnapshot() {
      return lastSnapshot ? Object.assign({}, lastSnapshot) : zeroSnapshot()
    }

    function getSummary() {
      const ratios = dispatchRatios(totals)
      return Object.assign(
        {
          scenario: scenarioId,
          simSec: lastSimSec == null ? 0 : lastSimSec,
          steps,
          hoursSimulated: integratedHours,
          soc: bessState.soc,
          socPct: bessState.soc * 100,
          storedMWh: bessState.storedMWh,
          bessState: bessState.state,
          equivalentFullCycles: bessState.equivalentFullCycles,
          loadSheddingAlert: lastSnapshot ? lastSnapshot.loadSheddingAlert : false,
        },
        totals,
        ratios,
      )
    }

    function getHistory() {
      return history.map((p) => Object.assign({}, p))
    }

    function getParameters() {
      const sc = scenarioObject()
      const caps = resolveCaps(sc)
      const bessCfg = resolveBessConfig(cfg)
      return {
        scenario: scenarioId,
        windInstalledMW: num(cfg.source.wind.installedMW, 0),
        solarInstalledMW: num(cfg.source.solar.pvACMW, 0),
        solarPeakMW: num(cfg.source.solar.peakACMW, 0),
        bessCapacityMWh: bessCfg.capacityMWh,
        bessChargeMaxMW: bessCfg.maxChargeMW,
        bessDischargeMaxMW: bessCfg.maxDischargeMW,
        bessSocMin: bessCfg.socMin,
        bessSocMax: bessCfg.socMax,
        maxGridExportMW: caps.maxOutboundMW,
        maxGridImportMW: caps.maxImportMW,
        externalLoadScale: overrides.externalLoadScale,
        externalDayMW: num(cfg.receiver.dayMW, DISPATCH_DEFAULTS.dayMW),
        externalNightMW: num(cfg.receiver.nightMW, DISPATCH_DEFAULTS.nightMW),
        receiverFactor: sc.receiverFactor,
        chemLoadScale: overrides.chemLoadScale,
      }
    }

    /** 场景切换（不重置累计量；要清零请再调 reset）。返回当前场景 id。 */
    function setScenario(name) {
      if (typeof name === 'string' && SCENARIOS[name]) scenarioId = name
      return scenarioId
    }

    function getScenario() {
      return scenarioId
    }

    const FLAT_PARAM_KEYS = [
      'windInstalledMW', 'solarInstalledMW', 'solarPeakMW',
      'bessCapacityMWh', 'bessPowerMW', 'bessChargeMW', 'bessDischargeMW', 'bessSocMin', 'bessSocMax',
      'maxGridExportMW', 'maxGridImportMW',
      'externalLoadScale', 'externalDayMW', 'externalNightMW', 'receiverFactor', 'chemLoadScale',
    ]

    /**
     * 热调参（HUD 滑杆 / Issue #13/#14 直接调）。
     * 支持键：windInstalledMW、solarInstalledMW、solarPeakMW、bessCapacityMWh、
     * bessPowerMW（同时设充/放）、bessChargeMW、bessDischargeMW、bessSocMin、bessSocMax、
     * maxGridExportMW、maxGridImportMW、externalLoadScale、externalDayMW、externalNightMW、
     * receiverFactor、chemLoadScale。未知键或非法值忽略。
     * @returns {object} 生效后的参数副本（getParameters()）
     */
    function setParam(key, val) {
      const v = typeof val === 'number' && Number.isFinite(val) ? val : null
      const nullable = key === 'maxGridExportMW' || key === 'maxGridImportMW' || key === 'receiverFactor'
      if (v == null && !nullable) return getParameters()
      switch (key) {
        case 'windInstalledMW':
          cfg.source.wind.installedMW = Math.max(0, v)
          break
        case 'solarInstalledMW': {
          const s = cfg.source.solar
          const oldCap = num(s.pvACMW, 0)
          const ratio = oldCap > 0 ? num(s.peakACMW, 0) / oldCap : 42.3 / 66.7
          s.pvACMW = Math.max(0, v)
          s.peakACMW = s.pvACMW * (ratio > 0 ? ratio : 42.3 / 66.7)
          break
        }
        case 'solarPeakMW':
          cfg.source.solar.peakACMW = Math.max(0, v)
          break
        case 'bessCapacityMWh':
          cfg.bess.capacityMWh = Math.max(0, v)
          cfg.bess.capacity = Math.max(0, v)
          break
        case 'bessPowerMW': {
          const p = Math.max(0, v)
          cfg.bess.powerMW = p
          cfg.bess.maxChargeMW = p
          cfg.bess.maxDischargeMW = p
          break
        }
        case 'bessChargeMW':
          cfg.bess.maxChargeMW = Math.max(0, v)
          break
        case 'bessDischargeMW':
          cfg.bess.maxDischargeMW = Math.max(0, v)
          break
        case 'bessSocMin':
          cfg.bess.socMin = clamp(normSoc(v, BESS_DEFAULTS.socMin), 0, 1)
          break
        case 'bessSocMax':
          cfg.bess.socMax = clamp(normSoc(v, BESS_DEFAULTS.socMax), 0, 1)
          break
        case 'maxGridExportMW':
          overrides.maxGridExportMW = v == null ? null : Math.max(0, v)
          break
        case 'maxGridImportMW':
          overrides.maxGridImportMW = v == null ? null : Math.max(0, v)
          break
        case 'externalLoadScale':
          overrides.externalLoadScale = Math.max(0, v)
          break
        case 'externalDayMW':
          cfg.receiver.dayMW = Math.max(0, v)
          break
        case 'externalNightMW':
          cfg.receiver.nightMW = Math.max(0, v)
          break
        case 'receiverFactor':
          overrides.receiverFactor = v == null ? null : Math.max(0, v)
          break
        case 'chemLoadScale':
          overrides.chemLoadScale = Math.max(0, v)
          break
        default:
          return getParameters()
      }
      // 容量/区间调整后把 SOC 夹回新包线（SOC 不越界）
      bessState = normalizeBessState(bessState, resolveBessConfig(cfg))
      return getParameters()
    }

    /**
     * 整块热更新：接受 { scenario } 与 sglsConfig 形状的分支
     * （source.wind / source.solar / grid / bess / receiver / export / load / tokens / seed），
     * 另接受 setParam 的扁平键。只合并有限数字，其余原样保留。
     */
    function updateConfig(partial) {
      if (!partial || typeof partial !== 'object') return getParameters()
      if (typeof partial.scenario === 'string' && SCENARIOS[partial.scenario]) {
        scenarioId = partial.scenario
      }
      if (partial.source) {
        if (partial.source.wind) mergeNumericBranch(cfg.source.wind, partial.source.wind)
        if (partial.source.solar) mergeNumericBranch(cfg.source.solar, partial.source.solar)
      }
      if (partial.grid) mergeNumericBranch(cfg.grid, partial.grid)
      if (partial.receiver) mergeNumericBranch(cfg.receiver, partial.receiver)
      if (partial.export && typeof partial.export === 'object') {
        // 兼容 sglsConfig.export 的通道字段（gridExportMaxMW 直接约束外送通道）
        if (typeof partial.export.gridExportMaxMW === 'number' && Number.isFinite(partial.export.gridExportMaxMW)) {
          cfg.grid.exportMaxMW = Math.max(0, partial.export.gridExportMaxMW)
        }
      }
      if (partial.bess) mergeNumericBranch(cfg.bess, partial.bess)
      if (partial.load) mergeNumericBranch(cfg.load, partial.load)
      if (partial.tokens && typeof partial.tokens.daySec === 'number' && partial.tokens.daySec > 0) {
        cfg.tokens.daySec = partial.tokens.daySec
      }
      if (typeof partial.seed === 'number' && Number.isFinite(partial.seed)) cfg.seed = partial.seed
      for (let i = 0; i < FLAT_PARAM_KEYS.length; i++) {
        const k = FLAT_PARAM_KEYS[i]
        if (partial[k] !== undefined) setParam(k, partial[k])
      }
      bessState = normalizeBessState(bessState, resolveBessConfig(cfg))
      return getParameters()
    }

    /** 清空累计量与历史、BESS 回到初始 SOC、时间游标归零；场景与热调参保留。 */
    function reset(nextConfig) {
      if (nextConfig !== undefined) cfg = cloneDispatchConfig(nextConfig)
      bessState = createBessState(cfg)
      totals = zeroTotals()
      lastSimSec = null
      lastSnapshot = null
      steps = 0
      integratedHours = 0
      history = []
      return getSnapshot()
    }

    /** 引擎内部配置的深拷贝（调试 / HUD 展示用）。 */
    function getConfig() {
      return JSON.parse(JSON.stringify(cfg))
    }

    return {
      step,
      getSnapshot,
      getSummary,
      getHistory,
      getScenario,
      setScenario,
      setParam,
      updateConfig,
      reset,
      getConfig,
      getParameters,
    }
  }

  /** 文档 §8.3 契约别名：createEnergy(config) ≡ createSglsEngine(config)。 */
  const createEnergy = createSglsEngine

  /** 文档 §8.3 契约别名：stepEnergy(engine, simSec, desSnapshot) ≡ engine.step(...)。 */
  function stepEnergy(engine, simSec, desSnapshot) {
    if (!engine || typeof engine.step !== 'function') {
      throw new TypeError('stepEnergy 需要 createEnergy() / createSglsEngine() 返回的引擎对象')
    }
    return engine.step(simSec, desSnapshot)
  }

  /**
   * 纯函数多日仿真（测试 / 命令行报表 / HUD 预演都用它）：
   * 按 stepsPerDay（默认 96 = 15 min）中点采样逐步推进，返回逐日汇总与 24h 平均曲线。
   *
   * @param {number} days
   * @param {object} [config]
   * @param {object} [options] { scenario, stepsPerDay, desSnapshot(对象或函数),
   *                             historyLength }
   * @returns {{
   *   days:number, stepsPerDay:number, stepSec:number, steps:number, scenario:string,
   *   daily:object[], totals:object, summary:object, curve24h:object,
   *   history:object[], engine:object
   * }}
   */
  function simulateDays(days, config, options) {
    const o = options || {}
    const nDays = Math.max(0, Math.round(num(days, 1)))
    const stepsPerDay = Math.round(clamp(num(o.stepsPerDay, 96), 4, 288))
    const stepSec = 86400 / stepsPerDay
    const scenario = typeof o.scenario === 'string' && SCENARIOS[o.scenario] ? o.scenario : 'normal'
    const engine = createSglsEngine(config, {
      scenario,
      defaultDtHours: stepSec / 3600,
      historyLength: num(o.historyLength, Math.max(DISPATCH_DEFAULTS.historyLength, stepsPerDay)),
    })

    const snapshotFn = typeof o.desSnapshot === 'function' ? o.desSnapshot : null
    const staticSnapshot = o.desSnapshot && typeof o.desSnapshot === 'object' ? o.desSnapshot : null
    const snapshotFor = (simSec) => (snapshotFn ? snapshotFn(simSec) : staticSnapshot)

    const curveKeys = [
      'windMW', 'solarMW', 'renewableMW', 'chemicalLoadMW', 'externalLoadMW',
      'externalServedMW', 'gridExportMW', 'bessChargeMW', 'bessDischargeMW',
      'gridImportMW', 'curtailmentMW', 'soc',
    ]
    const curve = { hours: [] }
    for (let i = 0; i < curveKeys.length; i++) {
      curve[curveKeys[i]] = new Array(stepsPerDay).fill(0)
    }
    for (let i = 0; i < stepsPerDay; i++) curve.hours.push(((i + 0.5) * 24) / stepsPerDay)

    const daily = []
    for (let d = 0; d < nDays; d++) {
      const before = engine.getSummary()
      let peakRenewableMW = 0
      let peakGridExportMW = 0
      let peakImportMW = 0
      let peakCurtailmentMW = 0
      let minSoc = 1
      let maxSoc = 0
      let endSoc = before.soc
      for (let i = 0; i < stepsPerDay; i++) {
        const simSec = (d + (i + 0.5) / stepsPerDay) * 86400
        const s = engine.step(simSec, snapshotFor(simSec))
        endSoc = s.soc
        if (s.totalRenewableMW > peakRenewableMW) peakRenewableMW = s.totalRenewableMW
        if (s.gridExportMW > peakGridExportMW) peakGridExportMW = s.gridExportMW
        if (s.gridImportMW > peakImportMW) peakImportMW = s.gridImportMW
        if (s.curtailmentMW > peakCurtailmentMW) peakCurtailmentMW = s.curtailmentMW
        if (s.soc < minSoc) minSoc = s.soc
        if (s.soc > maxSoc) maxSoc = s.soc

        curve.windMW[i] += s.windMW
        curve.solarMW[i] += s.solarMW
        curve.renewableMW[i] += s.totalRenewableMW
        curve.chemicalLoadMW[i] += s.chemicalLoadMW
        curve.externalLoadMW[i] += s.externalLoadMW
        curve.externalServedMW[i] += s.externalServedMW
        curve.gridExportMW[i] += s.gridExportMW
        curve.bessChargeMW[i] += s.bessChargeMW
        curve.bessDischargeMW[i] += s.bessDischargeMW
        curve.gridImportMW[i] += s.gridImportMW
        curve.curtailmentMW[i] += s.curtailmentMW
        curve.soc[i] += s.soc
      }
      const after = engine.getSummary()
      const delta = (k) => after[k] - before[k]
      const windMWh = delta('totalWindMWh')
      const solarMWh = delta('totalSolarMWh')
      const renewableMWh = delta('totalRenewableMWh')
      const chemicalMWh = delta('totalChemicalMWh')
      const externalDemandMWh = delta('totalExternalDemandMWh')
      const externalServedMWh = delta('totalExternalServedMWh')
      const gridExportMWh = delta('gridExportMWh')
      const exportedMWh = delta('exportedMWh')
      const importedMWh = delta('importedMWh')
      const curtailedMWh = delta('curtailedMWh')
      const bessChargedMWh = delta('bessChargedMWh')
      const bessDischargedMWh = delta('bessDischargedMWh')
      const bessLossMWh = delta('bessLossMWh')
      const unservedMWh = delta('unservedMWh')
      const h2Tonnes = delta('estimatedH2Tonnes')
      const nh3Tonnes = delta('estimatedNh3ExportTonnes')
      daily.push({
        dayIndex: d,
        scenario,
        windMWh,
        solarMWh,
        renewableMWh,
        chemicalMWh,
        externalDemandMWh,
        externalServedMWh,
        gridExportMWh,
        exportedMWh,
        importedMWh,
        curtailedMWh,
        bessChargedMWh,
        bessDischargedMWh,
        bessLossMWh,
        unservedMWh,
        h2Tonnes,
        nh3Tonnes,
        peakRenewableMW,
        peakGridExportMW,
        peakImportMW,
        peakCurtailmentMW,
        minSocPct: minSoc * 100,
        maxSocPct: maxSoc * 100,
        endSoc,
        endSocPct: endSoc * 100,
        greenSelfSufficiencyPct:
          chemicalMWh > 0 ? clamp((1 - importedMWh / chemicalMWh) * 100, 0, 100) : 100,
        renewableUtilizationPct:
          renewableMWh > 0 ? clamp((1 - curtailedMWh / renewableMWh) * 100, 0, 100) : 100,
        curtailmentPct:
          renewableMWh > 0 ? clamp((curtailedMWh / renewableMWh) * 100, 0, 100) : 0,
        externalSatisfactionPct:
          externalDemandMWh > 0
            ? clamp((externalServedMWh / externalDemandMWh) * 100, 0, 100)
            : 100,
      })
    }

    // 24h 平均曲线
    if (nDays > 0) {
      for (let k = 0; k < curveKeys.length; k++) {
        const arr = curve[curveKeys[k]]
        for (let i = 0; i < arr.length; i++) arr[i] /= nDays
      }
    }

    const totals = engine.getSummary()
    return {
      days: nDays,
      stepsPerDay,
      stepSec,
      steps: nDays * stepsPerDay,
      scenario,
      daily,
      totals,
      summary: totals,
      curve24h: curve,
      history: engine.getHistory(),
      engine,
    }
  }

  /* =====================================================================
   * 导出（挂到 FactorySkill.SGLS；Node 下同时支持 CJS）
   * ===================================================================*/

  SGLS.version = '1.0.0'
  SGLS.defaultConfig = DEFAULT_CONFIG
  SGLS.SCENARIOS = SCENARIOS
  SGLS.mulberry32 = mulberry32
  SGLS.windPowerCurve = windPowerCurve
  SGLS.windSpeedForRatio = windSpeedForRatio
  SGLS.evaluateGeneration = evaluateGeneration
  SGLS.sampleDayGeneration = sampleDayGeneration
  SGLS.profile = profile

  // Issue #05：BESS 充放电控制器与 SOC 状态机（文档 §4.1 / §4.6）
  SGLS.bessDefaults = BESS_DEFAULTS
  SGLS.resolveBessConfig = resolveBessConfig
  SGLS.createBessState = createBessState
  SGLS.stepBess = stepBess
  SGLS.createBessController = createBessController
  /** 便捷：归一化后的容量（供 #5/#6 与 HUD 读取，不重复扫描 config） */
  SGLS.capacities = function (config) {
    const cfg = normalizeConfig(config)
    return {
      windMW: cfg.windCapMW,
      solarACMW: cfg.solarCapMW,
      solarPeakMW: cfg.solarPeakMW,
      gridExportMaxMW: cfg.gridExportMaxMW,
      gridImportMaxMW: cfg.gridImportMaxMW,
    }
  }

  // Issue #06：源-网-荷-储双向互动、多负荷分配与对外传输调度引擎（文档 §4.5 / §4.6）
  SGLS.dispatchDefaults = DISPATCH_DEFAULTS
  SGLS.resolveDispatchConfig = resolveDispatchConfig
  SGLS.resolveChemicalLoad = resolveChemicalLoad
  SGLS.receiverTargetMW = receiverTargetMW
  SGLS.readStationUtilization = readStationUtilization
  SGLS.createSglsEngine = createSglsEngine
  /** 文档 §8.3 契约别名：createEnergy(config) */
  SGLS.createEnergy = createEnergy
  /** 文档 §8.3 契约别名：stepEnergy(engine, simSec, desSnapshot) */
  SGLS.stepEnergy = stepEnergy
  SGLS.simulateDays = simulateDays

  if (typeof module !== 'undefined' && module.exports) module.exports = SGLS
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this)
