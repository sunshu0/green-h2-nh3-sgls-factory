/*
 * 源网荷储一体化 × 风光制氢制氨 × 对外传输 —— 能量引擎（Issue #04）
 *
 * 本文件是 src/sgls-energy.js 的「第一部分：风光昼夜波动出力引擎」。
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
 *   §E 预留：Issue #5 BESS   状态机（createEnergy / stepEnergy）将读取本文件的
 *                            场景参数（bess*）与 sampleDayGeneration 的逐时曲线。
 *   §F 预留：Issue #6 电网/多负荷  调度优先级将读取 scenarios.gridExportLimitMW /
 *                            importLimitMW / receiverFactor（文档 §4.6 顺序不可调换）。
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
   * §E. 预留：Issue #5 电化学储能（BESS）
   *   计划 API（本次不实现，保持文件结构清晰）：
   *     SGLS.createEnergy(config)  → state { socMWh, importedMWh, exportedMWh, ... }
   *     SGLS.stepEnergy(state, dtSec, opts)  → 按文档 §4.6 优先级推进
   *   本文件提供的接入点：
   *     - sampleDayGeneration(...).points 的逐时风光功率曲线
   *     - SCENARIOS[*].gridExportLimitMW / importLimitMW（外送/下网边界）
   * ===================================================================*/

  /* =====================================================================
   * §F. 预留：Issue #6 电网 / 多负荷调度
   *   文档 §4.6 的优先级（不可调换）：
   *     chem → bessCharge → parkExport → gridExport → curtail
   *     缺电反向：bessDischarge → gridImport → chemDerate → alarm
   *   本文件提供的接入点：
   *     - 场景里的 receiverFactor 与文档 §4.5 受端基线（30 MW 日 / 18 MW 夜）
   *     - evaluateGeneration 的瞬时出力，作为调度状态机的输入
   * ===================================================================*/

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

  if (typeof module !== 'undefined' && module.exports) module.exports = SGLS
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this)
