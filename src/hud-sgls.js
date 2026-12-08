/*
 * src/hud-sgls.js —— Issue #13 源网荷储实时监控 HUD
 *
 * 职责（docs/architecture.md §8.1 / §8.6）
 *   1. 在页面加载后创建「源网荷储实时监控」浮动卡片：功率平衡堆叠条、BESS SOC 条、
 *      中文 KPI 栅格、24 h 实时功率趋势火花线；可折叠成一条紧凑摘要条。
 *   2. 把原生 HUD（runtime/app.js 渲染的英文标题与标签）平滑中文化：只改文本节点
 *      与 title 属性，不动 DOM 结构、不动数字、不接管任何原生事件（点击工位、
 *      拖动旋转、滑杆、速度按钮全部保持原样）。
 *   3. 与 FactorySkill.SGLS 能量引擎实时耦合：创建 createSglsEngine(spec) 实例，
 *      每个刷新周期从 window.factory.sim 取 simSec 与各工位运行快照
 *      （desSnapshot），调用 engine.step()，把最新快照写进
 *      FactorySkill.SGLS.latestSnapshot，供 #7~#12 的 3D 风机转速、储能 SOC 灯带、
 *      外送潮流特效直接读取。HUD 上没有任何硬编码假数据。
 *   4. 给 Issue #14 预留控制面板插槽（#sgls-controls-slot）与刷新回调
 *      FactorySkill.SglsHud.refresh()。
 *
 *   5. Issue #19 科普化：默认隐藏伪 AI 输入框 .fs-prompt（仅 ?intro=1 显示）、
 *      左上角 "Factory skill" 水印改为「能源科普沙盘」、右侧面板去离散制造业黑话，
 *      并用能量引擎实时数据覆盖侧栏 wind_gen / solar_gen / bess_grid 三行的利用率
 *      （夜间光伏显示 0 %，不再出现假的橙色阻塞）。
 *
 * 环境约束
 *   - 浏览器：作为普通 <script> 内联执行（scripts/build.mjs 拼接），因此**没有**顶层
 *     import / export，全文不出现脚本闭合标签，只挂到 FactorySkill.SglsHud。
 *   - Node：无 document 时**只**挂载纯函数（buildViewModel / buildTrendSeries /
 *     translateText），完全不触碰 DOM、不启动定时器，供 tests/hud-sgls.test.mjs 在
 *     vm 里完整验证。
 *   - 只读：不写 plan / sim / spec；除 app.sgls（引擎实例）与
 *     FS.SGLS.latestSnapshot / activeEngine（#7~#12 的约定接口）外不改动页面状态。
 */
;(function (root) {
  'use strict'

  const FS = (root.FactorySkill = root.FactorySkill || {})
  const Hud = (FS.SglsHud = FS.SglsHud || {})

  Hud.version = '1.1.0'

  /* =====================================================================
   * §1. 中文文案与常量（HUD 文案的唯一来源，测试直接比对）
   * ===================================================================*/

  const LABELS = {
    title: '源网荷储实时监控',
    supply: '供给',
    demand: '负荷',
    wind: '风电',
    solar: '光伏',
    bessDischarge: '储能放电',
    gridImport: '下网补电',
    chem: '化工负荷',
    external: '外部工业负荷',
    bessCharge: '储能充电',
    gridExport: '绿电外送',
    curtail: '弃风弃光',
  }

  /** 图例用的两字短标签（堆叠条的完整名称走 LABELS / 悬浮提示） */
  const SHORT_LABELS = {
    wind: '风电',
    solar: '光伏',
    bessDischarge: '放电',
    gridImport: '下网',
    chem: '化工',
    external: '外荷',
    bessCharge: '充电',
    gridExport: '外送',
    curtail: '弃电',
  }

  /** 供给侧堆叠顺序：风 → 光 → 储能放电 → 下网补电 */
  const SUPPLY_KEYS = ['wind', 'solar', 'bessDischarge', 'gridImport']
  /** 负荷侧堆叠顺序：化工负荷 → 外部工业负荷 → 储能充电 → 绿电外送 → 弃风弃光 */
  const DEMAND_KEYS = ['chem', 'external', 'bessCharge', 'gridExport', 'curtail']

  /** 视图模型取值：全部来自能量引擎快照，缺字段按 0 / 兜底处理，绝不产生 NaN */
  const FIELDS = {
    wind: function (s) { return num(s.windMW, 0) },
    solar: function (s) { return num(s.solarMW, 0) },
    bessDischarge: function (s) { return num(s.bessDischargeMW, 0) },
    gridImport: function (s) { return num(s.gridImportMW, 0) },
    chem: function (s) { return num(s.chemicalLoadServedMW, num(s.chemicalLoadMW, 0)) },
    external: function (s) { return num(s.externalServedMW, 0) },
    bessCharge: function (s) { return num(s.bessChargeMW, 0) },
    gridExport: function (s) { return num(s.gridExportMW, 0) },
    curtail: function (s) { return num(s.curtailmentMW, 0) },
  }

  /** 场景中文名兜底（引擎快照自带 scenarioName 时以快照为准） */
  const SCENARIO_LABELS = {
    normal: '典型日',
    clear_windy: '大风日',
    calm_night: '夜间无风低谷',
    cloudy_gust: '多云强阵风',
    grid_limited: '电网受限',
  }

  /** BESS 五态徽章（与 src/sgls-energy.js 的 classifyBessState 一一对应） */
  const BESS_BADGES = {
    charging: { text: '充电中', tone: 'charging' },
    discharging: { text: '放电中', tone: 'discharging' },
    full: { text: '满充待机', tone: 'full' },
    empty: { text: '放空待机', tone: 'empty' },
    idle: { text: '待机', tone: 'idle' },
  }

  /** 供给/负荷两侧的平衡堆叠条按同一刻度归一，两侧各自加总 100 % */
  const BALANCE_TOL_MW = 1e-6
  const TREND_SAMPLE_SEC = 900 // 每 15 min 仿真时间取一个趋势点 → 96 点 = 24 h
  const TREND_KEEP = 24 * 3600 / TREND_SAMPLE_SEC + 8

  /** KPI 栅格（2 列 × 5 行）：每个数字都是实时仿真值 */
  const KPI_DEFS = [
    { key: 'wind', label: '风电出力', unit: 'MW', tone: 'wind', value: function (s) { return fmt1(s.windMW) } },
    { key: 'solar', label: '光伏出力', unit: 'MW', tone: 'solar', value: function (s) { return fmt1(s.solarMW) } },
    { key: 'chem', label: '化工负荷', unit: 'MW', tone: 'chem', value: function (s) { return fmt1(FIELDS.chem(s)) } },
    { key: 'gridImport', label: '下网补电', unit: 'MW', tone: 'gridImport', value: function (s) { return fmt1(s.gridImportMW) } },
    { key: 'gridExport', label: '绿电外送', unit: 'MW', tone: 'gridExport', value: function (s) { return fmt1(s.gridExportMW) } },
    { key: 'exported', label: '累计外送', unit: 'MWh', tone: 'export', value: function (s, sum) { return fmt1(sum.exportedMWh) } },
    { key: 'nh3', label: '液氨累计外输', unit: 't', tone: 'nh3', value: function (s, sum) { return fmt2(sum.estimatedNh3ExportTonnes) } },
    { key: 'soc', label: '储能 SOC', unit: '%', tone: 'soc', value: function (s, sum, socPct) { return fmt1(socPct) } },
    { key: 'selfSuff', label: '绿电自给率', unit: '%', tone: 'self', value: function (s, sum) { return fmt1(sum.greenSelfSufficiencyPct) } },
    {
      key: 'curtailPct',
      label: '弃风弃光率',
      unit: '%',
      tone: 'curtail',
      value: function (s, sum) { return fmt1(sum.curtailmentPct) },
      warn: function (s, sum) { return num(sum.curtailmentPct, 0) > 0.05 },
    },
  ]

  /* =====================================================================
   * §2. 数值与格式化工具（纯函数，两侧环境共用）
   * ===================================================================*/

  function num(v, fallback) {
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v
  }

  function round(v, digits) {
    const m = Math.pow(10, digits)
    const x = num(v, 0)
    return Math.round(x * m) / m
  }

  function fmt0(v) { return String(Math.round(num(v, 0))) }
  function fmt1(v) { return (Math.round(num(v, 0) * 10) / 10).toFixed(1) }
  function fmt2(v) { return (Math.round(num(v, 0) * 100) / 100).toFixed(2) }
  function pad2(n) { return n < 10 ? '0' + n : String(n) }

  /** 仿真钟点归一到 [0, 24) */
  function normalizeHour(v) {
    const h = num(v, 0) % 24
    return h < 0 ? h + 24 : h
  }

  /** 钟点 → "HH:MM" */
  function clockLabel(hourOfDay) {
    const h = normalizeHour(hourOfDay)
    const hh = Math.floor(h)
    const mm = Math.floor((h - hh) * 60 + 1e-9)
    return pad2(hh) + ':' + pad2(mm)
  }

  /** 储能状态归一（非法值按待机处理） */
  function normalizeBessState(state) {
    const key = typeof state === 'string' ? state.toLowerCase() : ''
    return Object.prototype.hasOwnProperty.call(BESS_BADGES, key) ? key : 'idle'
  }

  /* =====================================================================
   * §3. 视图模型（纯函数：快照 → HUD 全部可渲染字段）
   * ===================================================================*/

  function makeItem(key, snap) {
    const mw = round(Math.max(0, num(FIELDS[key](snap), 0)), 3)
    return {
      key: key,
      label: LABELS[key],
      tone: key,
      mw: mw,
      pct: 0,
      width: '0%',
      title: LABELS[key] + ' ' + fmt1(mw) + ' MW',
    }
  }

  function sumItems(items) {
    let total = 0
    for (let i = 0; i < items.length; i++) total += items[i].mw
    return total
  }

  /** 两侧共用同一刻度：每一侧的百分比加起来正好是 100 %（总量为 0 时全为 0） */
  function applyPct(items, scaleMW) {
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      const pct = scaleMW > 1e-9 ? clamp((it.mw / scaleMW) * 100, 0, 100) : 0
      it.pct = round(pct, 3)
      it.width = it.pct > 0 ? it.pct.toFixed(2) + '%' : '0%'
      it.title = it.label + ' ' + fmt1(it.mw) + ' MW · ' + fmt1(it.pct) + ' %'
    }
  }

  function byKey(items, key) {
    for (let i = 0; i < items.length; i++) if (items[i].key === key) return items[i]
    return null
  }

  /** 中文状态徽章：按调度优先级（降负荷 > 弃电 > 充放 > 外送 > 下网）判定 */
  function buildStatus(snap) {
    const dischargeMW = Math.max(0, num(snap.bessDischargeMW, 0))
    const chargeMW = Math.max(0, num(snap.bessChargeMW, 0))
    const importMW = Math.max(0, num(snap.gridImportMW, 0))
    const exportMW = Math.max(0, num(snap.gridExportMW, 0))
    const curtailMW = Math.max(0, num(snap.curtailmentMW, 0))
    const unservedMW = Math.max(0, num(snap.chemicalUnservedMW, 0))

    if (snap.loadSheddingAlert === true || unservedMW > 1e-6) {
      return { key: 'derate', text: '化工降负荷', tone: 'danger', detail: '缺电 ' + fmt1(unservedMW) + ' MW' }
    }
    if (curtailMW > 0.5) {
      return { key: 'curtail', text: '弃风弃光', tone: 'danger', detail: '弃电 ' + fmt1(curtailMW) + ' MW' }
    }
    if (chargeMW > 0.5 && dischargeMW <= 0.5) {
      return { key: 'charging', text: '储能充电', tone: 'ok', detail: '充电 ' + fmt1(chargeMW) + ' MW' }
    }
    if (dischargeMW > 0.5 && importMW > 0.5) {
      return { key: 'dischargeImport', text: '放电+下网', tone: 'warn', detail: '放电 ' + fmt1(dischargeMW) + ' MW · 下网 ' + fmt1(importMW) + ' MW' }
    }
    if (dischargeMW > 0.5) {
      return { key: 'discharge', text: '储能放电', tone: 'warn', detail: '放电 ' + fmt1(dischargeMW) + ' MW' }
    }
    if (exportMW > 0.5) {
      return { key: 'export', text: '绿电外送', tone: 'ok', detail: '外送 ' + fmt1(exportMW) + ' MW' }
    }
    if (importMW > 0.5) {
      return { key: 'import', text: '下网补电', tone: 'warn', detail: '下网 ' + fmt1(importMW) + ' MW' }
    }
    return { key: 'steady', text: '平稳运行', tone: 'ok', detail: '' }
  }

  /**
   * 生成 HUD 视图模型（纯函数：无 DOM、无副作用、不改入参）。
   *
   * @param {object} sglsSnapshot  engine.step() / getSnapshot() 的快照
   * @param {object} sglsSummary   engine.getSummary() 的累计账
   * @param {object} [desSnapshot] 工位运行快照（用于电解槽繁忙率耦合展示）
   * @param {object} [options]     { parameters: engine.getParameters() }
   * @returns {object} 全部为可序列化的数字/字符串/数组，任何字段都不含 NaN
   */
  function buildViewModel(sglsSnapshot, sglsSummary, desSnapshot, options) {
    const snap = sglsSnapshot && typeof sglsSnapshot === 'object' ? sglsSnapshot : {}
    const summary = sglsSummary && typeof sglsSummary === 'object' ? sglsSummary : {}
    const des = desSnapshot && typeof desSnapshot === 'object' ? desSnapshot : null
    const opts = options && typeof options === 'object' ? options : {}
    const params = opts.parameters && typeof opts.parameters === 'object' ? opts.parameters : null

    const supplyItems = []
    for (let i = 0; i < SUPPLY_KEYS.length; i++) supplyItems.push(makeItem(SUPPLY_KEYS[i], snap))
    const demandItems = []
    for (let i = 0; i < DEMAND_KEYS.length; i++) demandItems.push(makeItem(DEMAND_KEYS[i], snap))

    const supplyMW = sumItems(supplyItems)
    const demandMW = sumItems(demandItems)
    const scaleMW = Math.max(supplyMW, demandMW)
    applyPct(supplyItems, scaleMW)
    applyPct(demandItems, scaleMW)

    const hourOfDay = normalizeHour(snap.hourOfDay)
    const hourLabel = clockLabel(hourOfDay)
    const dayIndex = Math.max(0, Math.floor(num(snap.dayIndex, 0)))
    const dayLabel = '第 ' + (dayIndex + 1) + ' 天'

    const errorMW = Math.abs(num(snap.balanceErrorMW, 0))
    const balance = {
      errorMW: round(errorMW, 9),
      ok: errorMW <= BALANCE_TOL_MW,
      text: '功率平衡误差 ' + (errorMW < 0.0005 ? '0.000' : fmt2(errorMW)) + ' MW',
    }

    const socPct = clamp(num(snap.socPct, num(snap.soc, 0) * 100), 0, 100)
    const stateKey = normalizeBessState(snap.bessState)
    const badge = BESS_BADGES[stateKey]
    const capacityMWh = params ? Math.max(0, num(params.bessCapacityMWh, 0)) : 0
    const storedMWh = Math.max(0, num(snap.storedMWh, 0))
    const soc = {
      pct: round(socPct, 2),
      pctLabel: fmt1(socPct) + ' %',
      width: round(socPct, 2).toFixed(2) + '%',
      stateKey: stateKey,
      badgeText: badge.text,
      badgeTone: badge.tone,
      chargeMW: round(Math.max(0, num(snap.bessChargeMW, 0)), 3),
      dischargeMW: round(Math.max(0, num(snap.bessDischargeMW, 0)), 3),
      storedMWh: round(storedMWh, 3),
      capacityMWh: round(capacityMWh, 3),
      storedLabel: capacityMWh > 0 ? fmt1(storedMWh) + ' / ' + fmt0(capacityMWh) + ' MWh' : fmt1(storedMWh) + ' MWh',
      minTickPct: 10,
      maxTickPct: 90,
      inBand: socPct >= 9.99 && socPct <= 90.01,
    }

    const status = buildStatus(snap)

    const scenarioId = typeof snap.scenario === 'string' && snap.scenario ? snap.scenario : 'normal'
    const scenarioName = typeof snap.scenarioName === 'string' && snap.scenarioName
      ? snap.scenarioName
      : SCENARIO_LABELS[scenarioId] || SCENARIO_LABELS.normal

    const kpis = []
    for (let i = 0; i < KPI_DEFS.length; i++) {
      const def = KPI_DEFS[i]
      kpis.push({
        key: def.key,
        label: def.label,
        unit: def.unit,
        tone: def.tone,
        value: def.value(snap, summary, socPct),
        warn: typeof def.warn === 'function' ? !!def.warn(snap, summary) : false,
      })
    }

    let electrolyzerUtilPct = null
    if (des && des.stations && des.stations.electrolyzer) {
      const u = num(des.stations.electrolyzer.utilization, null)
      if (u != null) electrolyzerUtilPct = round(clamp(u, 0, 1) * 100, 1)
    }

    return {
      ok: true,
      simSec: round(Math.max(0, num(snap.simSec, 0)), 3),
      clock: { hour: round(hourOfDay, 4), hourLabel: hourLabel, day: dayIndex, dayLabel: dayLabel },
      scenario: { id: scenarioId, label: scenarioName },
      supply: {
        key: 'supply',
        label: LABELS.supply,
        totalMW: round(supplyMW, 3),
        totalLabel: fmt1(supplyMW),
        items: supplyItems,
        empty: supplyMW <= 1e-9,
      },
      demand: {
        key: 'demand',
        label: LABELS.demand,
        totalMW: round(demandMW, 3),
        totalLabel: fmt1(demandMW),
        items: demandItems,
        empty: demandMW <= 1e-9,
      },
      scaleMW: round(scaleMW, 3),
      balance: balance,
      soc: soc,
      status: status,
      kpis: kpis,
      coupling: { electrolyzerUtilPct: electrolyzerUtilPct },
      labels: { title: LABELS.title, supply: LABELS.supply, demand: LABELS.demand },
      footer: balance.text + ' · 自给 ' + fmt1(summary.greenSelfSufficiencyPct) + ' % · ' + hourLabel,
      updatedLabel: hourLabel + ' · ' + dayLabel,
      empty: supplyMW <= 1e-9 && demandMW <= 1e-9,
      slotId: 'sgls-controls-slot',
    }
  }

  /* =====================================================================
   * §4. 24 h 实时功率趋势（纯函数：历史点 → SVG polyline 的 points 串）
   * ===================================================================*/

  function niceMax(v) {
    const x = Math.max(0, num(v, 0))
    if (x <= 1) return 1
    if (x <= 10) return Math.ceil(x)
    if (x <= 50) return Math.ceil(x / 5) * 5
    if (x <= 200) return Math.ceil(x / 10) * 10
    return Math.ceil(x / 50) * 50
  }

  /**
   * @param {Array} points  [{ simSec, hourOfDay, windMW, solarMW, chemicalLoadMW, curtailmentMW }]
   * @param {object} [options] { width=300, height=52, hours=24, nowSec }
   * @returns {object} { count, width, height, maxMW（轴上限）, peakMW, lines{wind,solar,load,curtail}, ticks, empty }
   */
  function buildTrendSeries(points, options) {
    const o = options && typeof options === 'object' ? options : {}
    const width = Math.max(1, num(o.width, 300))
    const height = Math.max(1, num(o.height, 52))
    const hours = Math.max(1, num(o.hours, 24))
    const out = {
      width: width,
      height: height,
      count: 0,
      maxMW: 0,
      peakMW: 0,
      fromSec: 0,
      toSec: 0,
      lines: { wind: '', solar: '', load: '', curtail: '' },
      ticks: [],
      empty: true,
    }

    const list = []
    if (Array.isArray(points)) {
      for (let i = 0; i < points.length; i++) {
        const p = points[i]
        if (!p || typeof p !== 'object') continue
        if (num(p.simSec, null) == null) continue
        list.push(p)
      }
    }
    if (!list.length) return out
    list.sort(function (a, b) { return a.simSec - b.simSec })

    const nowSec = num(o.nowSec, list[list.length - 1].simSec)
    const spanSec = hours * 3600
    const fromSec = nowSec - spanSec
    const win = []
    for (let i = 0; i < list.length; i++) if (list[i].simSec >= fromSec - 1e-6) win.push(list[i])
    if (!win.length) return out

    const series = { wind: [], solar: [], load: [], curtail: [] }
    let peakMW = 0
    for (let i = 0; i < win.length; i++) {
      const p = win[i]
      const w = Math.max(0, num(p.windMW, 0))
      const s = Math.max(0, num(p.solarMW, 0))
      const l = Math.max(0, num(p.chemicalLoadServedMW, num(p.chemicalLoadMW, 0)))
      const c = Math.max(0, num(p.curtailmentMW, 0))
      series.wind.push(w)
      series.solar.push(s)
      series.load.push(l)
      series.curtail.push(c)
      if (w > peakMW) peakMW = w
      if (s > peakMW) peakMW = s
      if (l > peakMW) peakMW = l
      if (c > peakMW) peakMW = c
    }

    const maxMW = niceMax(peakMW)
    const pad = 2
    const px = function (t) { return clamp(((t - fromSec) / spanSec) * width, 0, width) }
    const py = function (v) { return height - pad - (clamp(v, 0, maxMW) / maxMW) * (height - pad * 2) }

    const keys = ['wind', 'solar', 'load', 'curtail']
    for (let k = 0; k < keys.length; k++) {
      const key = keys[k]
      const arr = series[key]
      const pts = []
      for (let i = 0; i < win.length; i++) {
        pts.push(round(px(win[i].simSec), 2) + ',' + round(py(arr[i]), 2))
      }
      if (pts.length === 1) {
        // 单点画不出折线：补一个 0.5 px 的短线段，保证火花线可见
        pts.push(round(clamp(px(win[0].simSec) + 0.5, 0, width), 2) + ',' + round(py(arr[0]), 2))
      }
      out.lines[key] = pts.join(' ')
    }

    const firstSec = win[0].simSec
    const baseHour = normalizeHour(num(win[0].hourOfDay, 0) - (firstSec - fromSec) / 3600)
    for (let i = 0; i <= 4; i++) {
      const f = i / 4
      out.ticks.push({
        x: round(f * width, 2),
        pct: f * 100,
        label: pad2(Math.floor(normalizeHour(baseHour + f * hours))) + ':00',
      })
    }

    out.count = win.length
    out.maxMW = maxMW
    out.peakMW = round(peakMW, 2)
    out.fromSec = round(fromSec, 3)
    out.toSec = round(nowSec, 3)
    out.empty = false
    return out
  }

  /* =====================================================================
   * §5. 原生 HUD 中文化（纯字符串映射，DOM 侧只负责搬运）
   * ===================================================================*/

  /**
   * 精确匹配（整段文本）。
   * Issue #19：右侧面板讲的是源网荷储科普沙盘，不再沿用离散制造业的产能黑话。
   */
  const EXACT_ZH = {
    Throughput: '绿氨日产',
    Takt: '单吨耗时',
    WIP: '系统存量',
    'Lead time': '转化周期',
    Bottleneck: '瓶颈工位',
    // 左上角水印：runtime/app.js 在 spec.fig 缺省时写死 "Factory skill"
    'Factory skill': '能源科普沙盘',
    'Factory Skill': '能源科普沙盘',
    'FACTORY SKILL': '能源科普沙盘',
    measuring: '评估中…',
    'Forecasting…': '预测中…',
    Forecasting: '预测中…',
    close: '关闭',
    Machines: '设备台数',
    'Cycle time': '节拍时间',
    Buffer: '缓冲区',
    busy: '运行',
    blocked: '阻塞',
    starved: '缺料',
    down: '故障',
    paused: '已暂停',
    min: '分钟',
    machine: '台',
    machines: '台',
    units: '件',
    'no more floor space': '没有更多场地了',
    'click a station to change it · drag to orbit': '点击工位调整参数 · 拖动旋转视角',
    'Forecast, 3 production days, same engine:': '预测（3 个生产日 · 同引擎）：',
    // 机台代号（src/kit-*.js 的专属 3D 模型 machine 字段）
    wind_turbine: '风机机组',
    solar_array: '光伏阵列',
    grid_substation: '储能升压站',
    electrolyzer_unit: '电解槽',
    h2_sphere_tank: '储氢球罐',
    asu_tower: '空分冷箱',
    haber_reactor: '合成反应塔',
    nh3_cryo_tank: '液氨低温罐',
    export_terminal: '外送装车枢纽',
    // 机台代号（runtime/kit.js 内置近似模型的 machine 字段）
    tank: '塔罐',
    cell: '光伏阵列',
    formation: '化成柜',
    chamber: '压力容器',
    bay: '装车月台',
  }

  /** 计量单位中文名 */
  const UNIT_ZH = {
    't NH3': '吨氨',
    't nh3': '吨氨',
    units: '件',
  }

  function unitZh(token) {
    const key = String(token == null ? '' : token).trim()
    return Object.prototype.hasOwnProperty.call(UNIT_ZH, key) ? UNIT_ZH[key] : key
  }

  /** 机台代号中文化（不在表里就原样返回） */
  function machineZh(token) {
    const key = String(token == null ? '' : token).trim()
    return Object.prototype.hasOwnProperty.call(EXACT_ZH, key) ? EXACT_ZH[key] : key
  }

  /** 时长单位中文化："57 min" → "57 分钟"、"4 h" → "4 小时" */
  function durationZh(token) {
    const t = String(token == null ? '' : token).trim()
    let m = /^([\d.]+)\s*min$/i.exec(t)
    if (m) return m[1] + ' 分钟'
    m = /^([\d.]+)\s*h$/i.exec(t)
    if (m) return m[1] + ' 小时'
    m = /^([\d.]+)\s*s$/i.exec(t)
    if (m) return m[1] + ' 秒'
    return t
  }

  /** 工位 sizing 公式（CEIL(...) 形态）的中文化，只动措辞不动算式 */
  function formulaZh(core) {
    return core
      .replace(/^CEIL\(/, '向上取整(')
      .replace(/t NH3\/day/g, '吨氨/天')
      .replace(/ x /g, ' × ')
      .replace(/ per batch × /g, '（每批）× ')
      .replace(/ per batch /g, '（每批） ')
      .replace(/ avail × /g, '（可用率）× ')
      .replace(/ avail /g, '（可用率） ')
      .replace(/ places = /g, ' 工位 = ')
      .replace(/ machines of /g, ' 台，每台 ')
      .replace(/ per token/g, ' 每 token')
  }

  /** 仿真小时 → 日间/夜间（06:00–18:59 日间，其余夜间；与光伏发电时段对齐） */
  function periodZh(hour) {
    const h = Number(hour)
    return h >= 6 && h < 19 ? '日间' : '夜间'
  }

  /** 动态文本（带数字/时间的模板） */
  const PHRASE_RULES = [
    [/^([\d.,]+) % of target$/, function (m) { return m[1] + ' % 目标达成' }],
    [/^target (.+) \/ day$/, function (m) { return '目标 ' + m[1] + ' / 天' }],
    [/^(.+) \/ day$/, function (m) { return unitZh(m[1]) + ' / 天' }],
    [/^(.+?)\s*\/day, bottleneck$/, function (m) { return unitZh(m[1]) + '/天 · 瓶颈' }],
    [/^last (.+)$/, function (m) { return '最近 ' + durationZh(m[1]) }],
    // Issue #19：班次换成能量场景的日间/夜间（06:00–18:59 日间）
    [/^day (\d+) · (\d{2}):(\d{2}) · shift (\w+)$/, function (m) {
      return '第 ' + m[1] + ' 天 · ' + m[2] + ':' + m[3] + ' · ' + periodZh(Number(m[2]))
    }],
    [/^(\d{2}:\d{2}) · paused$/, function (m) { return m[1] + ' · 已暂停' }],
    [/^(\d+) % busy · (\d+) % down · (\d+) (?:machine|machines)$/, function (m) {
      return '运行 ' + m[1] + ' % · 停机 ' + m[2] + ' % · ' + m[3] + ' 台'
    }],
    [/^([\d.]+) s$/, function (m) { return m[1] + ' 秒' }],
    [/^([\d.]+) min$/, function (m) { return m[1] + ' 分钟' }],
    [/^([\d.]+) h$/, function (m) { return m[1] + ' 小时' }],
    [/^MTBF (.+) h · MTTR (.+) min · failures so far (\d+)$/, function (m) {
      return '平均无故障 ' + m[1] + ' h · 平均修复 ' + m[2] + ' min · 累计故障 ' + m[3] + ' 次'
    }],
    // Issue #19：收率 / 工艺损耗（原「良率 / 报废 件」）
    [/^yield ([\d.]+) % · scrapped (\d+)$/, function (m) { return '收率 ' + m[1] + ' % · 工艺损耗 ' + m[2] + ' 单元' }],
    // 检查器首行的「机台型号 · batch N · 每台容量」组合
    [/^([a-z_]+) · batch (\d+) · (\d+) units inside each$/, function (m) {
      return machineZh(m[1]) + ' · 批量 ' + m[2] + ' · 每台容 ' + m[3] + ' 件'
    }],
    [/^([a-z_]+) · batch (\d+)$/, function (m) { return machineZh(m[1]) + ' · 批量 ' + m[2] }],
    [/^([a-z_]+) · (\d+) units inside each$/, function (m) { return machineZh(m[1]) + ' · 每台容 ' + m[2] + ' 件' }],
  ]

  const NBSP_RE = /\u00A0/g
  const WS_RE = /\s+/g

  function translateCore(core) {
    // 原生 HUD 里多用 &nbsp; 拼句子（如 "click a station to change it &nbsp;·&nbsp; drag to orbit"），
    // 先折成单空格再匹配；没命中就原样返回原串，避免把 nbsp 悄悄改成普通空格。
    const flat = core.indexOf('\u00A0') >= 0 ? core.replace(NBSP_RE, ' ').replace(WS_RE, ' ') : core
    if (Object.prototype.hasOwnProperty.call(EXACT_ZH, flat)) return EXACT_ZH[flat]
    if (flat.length > 6 && flat.slice(0, 5) === 'CEIL(') return formulaZh(flat)
    for (let i = 0; i < PHRASE_RULES.length; i++) {
      const rule = PHRASE_RULES[i]
      const m = rule[0].exec(flat)
      if (m) return rule[1](m)
    }
    return core
  }

  /**
   * 把一段原生英文文案翻译成中文；无匹配时原样返回（幂等，可反复调用）。
   * 首尾空白原样保留，避免破坏 "Forecast..." 这类前后拼接的句子。
   */
  function translateText(raw) {
    if (typeof raw !== 'string' || !raw) return raw
    let a = 0
    let b = raw.length
    while (a < b) {
      const c = raw.charCodeAt(a)
      if (c === 32 || c === 9 || c === 10 || c === 13) a += 1
      else break
    }
    while (b > a) {
      const c = raw.charCodeAt(b - 1)
      if (c === 32 || c === 9 || c === 10 || c === 13) b -= 1
      else break
    }
    if (a >= b) return raw
    const core = raw.slice(a, b)
    const out = translateCore(core)
    if (out === core) return raw
    return raw.slice(0, a) + out + raw.slice(b)
  }

  /* =====================================================================
   * §5b. 右侧工位列表的源/网真实利用率（Issue #19，纯函数）
   *
   * 原生 DES 侧栏按「离散装配利用率」着色：wind_gen / solar_gen / bess_grid 这三行
   * 在夜间无风时仍会显示「光伏阵列 28 % + 大片橙色阻塞」，和左侧实时功率自相矛盾。
   * 这里改由能量引擎快照驱动：
   *   绿条 busy   = 实际出力 / 装机（储能升压站取储能功率与并网潮流占比的较大者）
   *   橙条 blocked 只表示弃风弃光（限电），不再有假的阻塞
   * 输出是纯数据（0~1 占比 + 文案），DOM 搬运在 §6 的 paintStations 里。
   * ===================================================================*/

  const STATION_UTIL_IDS = ['wind_gen', 'solar_gen', 'bess_grid']

  function pctText(ratio) {
    return Math.round(clamp(num(ratio, 0), 0, 1) * 100) + '%'
  }

  /**
   * 三个源/网工位的真实活跃度。
   * @param {object} snapshot 能量引擎快照（windMW / solarMW / bessChargeMW / …）
   * @param {object} params   engine.getParameters()（装机、功率上限）
   * @returns {object} { wind_gen: {u,busy,blocked,starved,down,title}, … }
   */
  function buildStationUtilization(snapshot, params) {
    const s = snapshot && typeof snapshot === 'object' ? snapshot : {}
    const p = params && typeof params === 'object' ? params : {}
    const out = {}

    // 风电：绿条 = 实际出力 / 装机；橙条 = 限电占装机的比例
    const windMW = Math.max(0, num(s.windMW, 0))
    const windCap = Math.max(1e-9, num(p.windInstalledMW, 120))
    const windBusy = clamp(windMW / windCap, 0, 1)
    const curtailMW = Math.max(0, num(s.curtailmentMW, 0))
    const windBlocked = curtailMW > 0.5 ? clamp(curtailMW / windCap, 0, 1 - windBusy) : 0
    out.wind_gen = {
      u: pctText(windBusy),
      busy: round(windBusy, 4),
      blocked: round(windBlocked, 4),
      starved: 0,
      down: 0,
      title: '风机机组 ' + fmt1(windMW) + ' / ' + fmt1(windCap) + ' MW' +
        (windBlocked > 0 ? ' · 全站弃风弃光 ' + fmt1(curtailMW) + ' MW' : ''),
    }

    // 光伏：绿条 = 实际出力 / 交流装机。getParameters().solarInstalledMW 本身就是
    // 交流侧装机 pvACMW（缺省 66.7 MW，≈ 80 MWp ÷ 1.2），不能再除一次 1.2；
    // 夜间出力 < 0.05 MW 时明确显示 0 %（休眠），busy / blocked 全清零。
    const solarMW = Math.max(0, num(s.solarMW, 0))
    const solarCapRaw = num(p.solarInstalledMW, 0)
    const solarCap = solarCapRaw > 1 ? solarCapRaw : 66.7
    const solarSleep = solarMW < 0.05
    const solarBusy = solarSleep ? 0 : clamp(solarMW / solarCap, 0, 1)
    out.solar_gen = {
      u: pctText(solarBusy),
      busy: round(solarBusy, 4),
      blocked: 0,
      starved: 0,
      down: 0,
      title: solarSleep
        ? '光伏阵列 · 夜间休眠 · ' + fmt1(solarMW) + ' MW'
        : '光伏阵列 ' + fmt1(solarMW) + ' / ' + fmt1(solarCap) + ' MW',
    }

    // 储能升压站：储能充放电功率占比与并网（外送 / 下网）潮流占比取较大者
    const chargeMW = Math.max(0, num(s.bessChargeMW, 0))
    const dischargeMW = Math.max(0, num(s.bessDischargeMW, 0))
    const bessCapRaw = Math.max(num(p.bessChargeMaxMW, 0), num(p.bessDischargeMaxMW, 0))
    const bessCap = bessCapRaw > 1 ? bessCapRaw : 40
    const bessRatio = clamp(Math.max(chargeMW, dischargeMW) / bessCap, 0, 1)
    const exportMW = Math.max(0, num(s.gridExportMW, 0))
    const importMW = Math.max(0, num(s.gridImportMW, 0))
    const exportCap = num(p.maxGridExportMW, 60)
    const importCap = num(p.maxGridImportMW, 50)
    const exportRatio = exportCap > 1e-9 ? clamp(exportMW / exportCap, 0, 1) : 0
    const importRatio = importCap > 1e-9 ? clamp(importMW / importCap, 0, 1) : 0
    const bessBusy = clamp(Math.max(bessRatio, exportRatio, importRatio), 0, 1)
    const bessMode = chargeMW > dischargeMW
      ? '储能充电 ' + fmt1(chargeMW) + ' MW'
      : dischargeMW > 0 ? '储能放电 ' + fmt1(dischargeMW) + ' MW' : '待机 0.0 MW'
    out.bess_grid = {
      u: pctText(bessBusy),
      busy: round(bessBusy, 4),
      blocked: 0,
      starved: 0,
      down: 0,
      title: '储能升压站 · ' + bessMode + ' · 外送 ' + fmt1(exportMW) +
        ' / 下网 ' + fmt1(importMW) + ' MW',
    }

    return out
  }

  /* =====================================================================
   * §6. 浏览器运行态（无 document 时完全不执行）
   * ===================================================================*/

  const state = {
    started: false,
    mounted: false,
    app: null,
    engine: null,
    params: null,
    snapshot: null,
    summary: null,
    des: null,
    vm: null,
    trend: [],
    firstStep: true,
    lastSteppedSimSec: null,
    lastStepAt: 0,
    lastTickAt: 0,
    collapsed: false,
    hookedHooks: false,
    el: null,
    i18n: null,
  }

  const TEMPLATE = [
    '<div class="sgls-panel sgls-strip" id="sgls-strip">',
    '<span class="sgls-dot" id="sgls-strip-dot"></span>',
    '<span class="sgls-strip-text" id="sgls-strip-text">源网荷储 · 初始化</span>',
    '<button type="button" class="sgls-toggle" id="sgls-expand" aria-expanded="false" aria-label="展开源网荷储实时监控" title="展开">▸</button>',
    '</div>',
    '<div class="sgls-panel sgls-main">',
    '<div class="sgls-head">',
    '<span class="sgls-live"></span>',
    '<span class="sgls-title">源网荷储实时监控</span>',
    '<span class="sgls-scenario" id="sgls-scenario">典型日</span>',
    '<span class="sgls-status sgls-tone-ok" id="sgls-status">平稳运行</span>',
    '<button type="button" class="sgls-toggle" id="sgls-collapse" aria-expanded="true" aria-label="折叠源网荷储实时监控" title="折叠">▾</button>',
    '</div>',
    '<div class="sgls-bal">',
    '<div class="sgls-bal-row"><span class="sgls-bal-key">供给</span><span class="sgls-bal-amt" id="sgls-supply-amt">0.0</span><div class="sgls-bal-track" id="sgls-supply-track"></div></div>',
    '<div class="sgls-bal-row"><span class="sgls-bal-key">负荷</span><span class="sgls-bal-amt" id="sgls-demand-amt">0.0</span><div class="sgls-bal-track" id="sgls-demand-track"></div></div>',
    '</div>',
    '<div class="sgls-legend" id="sgls-legend"></div>',
    '<div class="sgls-soc">',
    '<div class="sgls-soc-head">',
    '<span class="sgls-lab">储能 SOC</span>',
    '<span class="sgls-soc-val" id="sgls-soc-val">50.0 %</span>',
    '<span class="sgls-badge is-idle" id="sgls-soc-badge">待机</span>',
    '</div>',
    '<div class="sgls-soc-track" id="sgls-soc-track">',
    '<i class="sgls-soc-fill" id="sgls-soc-fill"></i>',
    '<span class="sgls-soc-tick" style="left:10%"><b>10</b></span>',
    '<span class="sgls-soc-tick" style="left:90%"><b>90</b></span>',
    '</div>',
    '</div>',
    '</div>',
    '<div class="sgls-panel"><div class="sgls-kpis" id="sgls-kpis"></div></div>',
    '<div class="sgls-panel">',
    '<div class="sgls-trend-head"><span class="sgls-lab">24 h 实时功率趋势</span><span class="sgls-lab" id="sgls-trend-max">—</span></div>',
    '<svg class="sgls-spark" viewBox="0 0 300 52" preserveAspectRatio="none" aria-hidden="true" focusable="false">',
    '<line x1="0" y1="50" x2="300" y2="50"></line>',
    '<polyline class="ln-wind" id="sgls-ln-wind" points=""></polyline>',
    '<polyline class="ln-solar" id="sgls-ln-solar" points=""></polyline>',
    '<polyline class="ln-load" id="sgls-ln-load" points=""></polyline>',
    '<polyline class="ln-curtail" id="sgls-ln-curtail" points=""></polyline>',
    '</svg>',
    '<div class="sgls-legend sgls-legend-trend">',
    '<span class="sgls-tone-wind">风</span><span class="sgls-tone-solar">光</span>',
    '<span class="sgls-tone-chem">荷</span><span class="sgls-tone-curtail">弃</span>',
    '</div>',
    '<div class="sgls-axis" id="sgls-axis"></div>',
    '</div>',
    '<div class="sgls-slot" id="sgls-controls-slot"></div>',
    '<div class="sgls-foot" id="sgls-foot">功率平衡误差 0.000 MW</div>',
  ].join('')

  function warn(message, err) {
    if (root.console && typeof root.console.warn === 'function') {
      root.console.warn('[SglsHud] ' + message, err || '')
    }
  }

  /** 从 DES 仿真器提取工位运行快照（只读，供引擎耦合化工负荷） */
  function buildDesSnapshot(sim, simSec) {
    const stations = {}
    if (!sim || !sim.st) return { simSec: num(simSec, 0), stations: stations }
    let win = null
    if (typeof sim.window === 'function') {
      try { win = sim.window() } catch (err) { win = null }
    }
    const ids = Object.keys(sim.st)
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]
      const s = sim.st[id]
      if (!s || !Array.isArray(s.servers)) continue
      let live = 0
      let busy = 0
      for (let j = 0; j < s.servers.length; j++) {
        const sv = s.servers[j]
        if (!sv || sv.retire) continue
        live += 1
        if (sv.state === 'busy') busy += 1
      }
      const winBusy = win && win.st && win.st[id] ? num(win.st[id].busy, null) : null
      stations[id] = {
        running: busy,
        servers: live,
        utilization: winBusy != null ? clamp(winBusy, 0, 1) : live > 0 ? busy / live : null,
      }
    }
    return { simSec: num(simSec, 0), stations: stations }
  }

  /** 推进一步能量引擎；同一 simSec 默认不重复积分（dt=0 的重绘是安全的） */
  function stepEngine(force) {
    const app = state.app
    const engine = state.engine
    const sim = app && app.sim
    if (!engine || !sim) return null
    const simSec = num(sim.t, null)
    if (simSec == null) return null
    if (!force && state.lastSteppedSimSec === simSec) return state.snapshot
    const des = buildDesSnapshot(sim, simSec)
    let snap
    try {
      snap = state.firstStep ? engine.step(simSec, des, { dtHours: 0 }) : engine.step(simSec, des)
    } catch (err) {
      warn('能量引擎推进失败', err)
      return state.snapshot
    }
    state.firstStep = false
    state.lastSteppedSimSec = simSec
    state.snapshot = snap
    state.summary = engine.getSummary()
    state.des = des
    state.params = engine.getParameters()
    if (FS.SGLS) FS.SGLS.latestSnapshot = snap
    return snap
  }

  /** 趋势采样：每 15 min 仿真时间一个点，环形保留 24 h */
  function sampleTrend(snap) {
    if (!snap || typeof snap !== 'object') return
    const t = num(snap.simSec, null)
    if (t == null) return
    const list = state.trend
    const last = list.length ? list[list.length - 1] : null
    if (last && t < last.simSec - 1) list.length = 0
    else if (last && t - last.simSec < TREND_SAMPLE_SEC - 1e-6) return
    list.push({
      simSec: t,
      hourOfDay: normalizeHour(snap.hourOfDay),
      windMW: Math.max(0, num(snap.windMW, 0)),
      solarMW: Math.max(0, num(snap.solarMW, 0)),
      chemicalLoadMW: Math.max(0, num(snap.chemicalLoadMW, 0)),
      chemicalLoadServedMW: Math.max(0, num(snap.chemicalLoadServedMW, num(snap.chemicalLoadMW, 0))),
      curtailmentMW: Math.max(0, num(snap.curtailmentMW, 0)),
    })
    while (list.length > TREND_KEEP) list.shift()
  }

  /** 一次完整的刷新：引擎推进 → 视图模型 → 重绘 */
  function tick(force) {
    if (!state.app) return null
    hookFilm() // window.__film 由 boot 末尾创建，这里兜住创建顺序
    const now = Date.now()
    if (!force && now - state.lastStepAt < 60) return state.vm
    state.lastStepAt = now
    const snap = state.engine ? stepEngine(!!force) : null
    const source = snap || state.snapshot
    sampleTrend(source)
    const vm = buildViewModel(source, state.summary, state.des, { parameters: state.params })
    const nowSec = source && num(source.simSec, null) != null ? source.simSec : 0
    vm.trend = buildTrendSeries(state.trend, { width: 300, height: 52, hours: 24, nowSec: nowSec })
    state.vm = vm
    render(vm)
    paintStations()
    return vm
  }

  /* ------------------------------------------------ DOM 构建与增量重绘 */

  function buildSegments(track, keys) {
    const map = {}
    if (!track) return map
    track.textContent = ''
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]
      const seg = document.createElement('i')
      seg.className = 'sgls-seg sgls-tone-' + key
      seg.setAttribute('data-key', key)
      seg.title = LABELS[key]
      track.appendChild(seg)
      map[key] = seg
    }
    return map
  }

  function buildKpis(box) {
    const map = {}
    if (!box) return map
    box.textContent = ''
    for (let i = 0; i < KPI_DEFS.length; i++) {
      const def = KPI_DEFS[i]
      const cell = document.createElement('div')
      cell.className = 'sgls-kpi'
      cell.setAttribute('data-k', def.key)
      const lab = document.createElement('span')
      lab.className = 'k-lab'
      lab.textContent = def.label
      const val = document.createElement('span')
      val.className = 'k-val'
      const numEl = document.createElement('span')
      numEl.textContent = '0.0'
      const unitEl = document.createElement('small')
      unitEl.textContent = def.unit
      val.appendChild(numEl)
      val.appendChild(unitEl)
      cell.appendChild(lab)
      cell.appendChild(val)
      box.appendChild(cell)
      map[def.key] = { cell: cell, num: numEl, unit: unitEl }
    }
    return map
  }

  function buildDom() {
    const old = document.getElementById('sgls-monitor')
    if (old && old.parentNode) old.parentNode.removeChild(old)

    const host = document.createElement('section')
    host.id = 'sgls-monitor'
    host.className = 'sgls-card'
    host.setAttribute('data-sgls-noi18n', '')
    host.setAttribute('role', 'group')
    host.setAttribute('aria-label', LABELS.title)
    host.innerHTML = TEMPLATE
    const parent = document.body || document.documentElement
    if (parent) parent.appendChild(host)

    const q = function (sel) { return host.querySelector(sel) }
    const el = {
      host: host,
      stripText: q('#sgls-strip-text'),
      stripDot: q('#sgls-strip-dot'),
      expand: q('#sgls-expand'),
      collapse: q('#sgls-collapse'),
      scenario: q('#sgls-scenario'),
      status: q('#sgls-status'),
      supplyAmt: q('#sgls-supply-amt'),
      demandAmt: q('#sgls-demand-amt'),
      legend: q('#sgls-legend'),
      socVal: q('#sgls-soc-val'),
      socBadge: q('#sgls-soc-badge'),
      socFill: q('#sgls-soc-fill'),
      kpis: q('#sgls-kpis'),
      trendMax: q('#sgls-trend-max'),
      lnWind: q('#sgls-ln-wind'),
      lnSolar: q('#sgls-ln-solar'),
      lnLoad: q('#sgls-ln-load'),
      lnCurtail: q('#sgls-ln-curtail'),
      axis: q('#sgls-axis'),
      foot: q('#sgls-foot'),
      slot: q('#sgls-controls-slot'),
      supplySegs: buildSegments(q('#sgls-supply-track'), SUPPLY_KEYS),
      demandSegs: buildSegments(q('#sgls-demand-track'), DEMAND_KEYS),
      kpiEls: buildKpis(q('#sgls-kpis')),
      axisSpans: [],
    }

    if (el.legend) {
      const keys = SUPPLY_KEYS.concat(DEMAND_KEYS)
      el.legend.textContent = ''
      for (let i = 0; i < keys.length; i++) {
        const chip = document.createElement('span')
        chip.className = 'sgls-tone-' + keys[i]
        chip.title = LABELS[keys[i]]
        const dot = document.createElement('i')
        chip.appendChild(dot)
        chip.appendChild(document.createTextNode(SHORT_LABELS[keys[i]] || LABELS[keys[i]]))
        el.legend.appendChild(chip)
      }
    }

    if (el.axis) {
      el.axis.textContent = ''
      for (let i = 0; i <= 4; i++) {
        const span = document.createElement('span')
        el.axis.appendChild(span)
        el.axisSpans.push(span)
      }
    }

    state.el = el

    if (el.collapse) el.collapse.addEventListener('click', function () { setCollapsed(true) })
    if (el.expand) el.expand.addEventListener('click', function () { setCollapsed(false) })
    applyCollapsed()

    return el
  }

  function setCollapsed(value) {
    state.collapsed = !!value
    applyCollapsed()
  }

  function applyCollapsed() {
    const el = state.el
    if (!el || !el.host) return
    el.host.classList.toggle('is-collapsed', state.collapsed)
    if (el.collapse) el.collapse.setAttribute('aria-expanded', state.collapsed ? 'false' : 'true')
    if (el.expand) el.expand.setAttribute('aria-expanded', state.collapsed ? 'false' : 'true')
  }

  function paintItems(map, items) {
    if (!map || !items) return
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      const seg = map[it.key]
      if (!seg) continue
      const visible = it.pct > 0.0005
      seg.style.display = visible ? '' : 'none'
      if (visible) seg.style.width = it.width
      seg.title = it.title
    }
  }

  function paintKpis(map, kpis) {
    if (!map || !kpis) return
    for (let i = 0; i < kpis.length; i++) {
      const k = kpis[i]
      const cell = map[k.key]
      if (!cell) continue
      cell.num.textContent = k.value
      cell.unit.textContent = k.unit
      cell.cell.classList.toggle('is-warn', !!k.warn)
    }
  }

  function paintTrend(el, trend) {
    if (!el || !trend) return
    if (el.lnWind) el.lnWind.setAttribute('points', trend.lines.wind)
    if (el.lnSolar) el.lnSolar.setAttribute('points', trend.lines.solar)
    if (el.lnLoad) el.lnLoad.setAttribute('points', trend.lines.load)
    if (el.lnCurtail) el.lnCurtail.setAttribute('points', trend.lines.curtail)
    if (el.trendMax) el.trendMax.textContent = trend.empty ? '—' : '峰值 ' + fmt1(trend.peakMW) + ' MW'
    for (let i = 0; i < el.axisSpans.length; i++) {
      el.axisSpans[i].textContent = trend.ticks[i] ? trend.ticks[i].label : ''
    }
  }

  function stripText(vm) {
    const wind = byKey(vm.supply.items, 'wind')
    const solar = byKey(vm.supply.items, 'solar')
    const gridExport = byKey(vm.demand.items, 'gridExport')
    return '风 ' + fmt1(wind ? wind.mw : 0) + ' · 光 ' + fmt1(solar ? solar.mw : 0) +
      ' · SOC ' + fmt0(vm.soc.pct) + ' % · 外送 ' + fmt1(gridExport ? gridExport.mw : 0) + ' MW'
  }

  function render(vm) {
    const el = state.el
    if (!el || !vm) return

    if (el.scenario) el.scenario.textContent = vm.scenario.label
    if (el.status) {
      el.status.textContent = vm.status.text
      el.status.className = 'sgls-status sgls-tone-' + vm.status.tone
      el.status.title = vm.status.detail || vm.status.text
    }
    if (el.supplyAmt) el.supplyAmt.textContent = vm.supply.totalLabel
    if (el.demandAmt) el.demandAmt.textContent = vm.demand.totalLabel
    paintItems(el.supplySegs, vm.supply.items)
    paintItems(el.demandSegs, vm.demand.items)

    if (el.socVal) {
      el.socVal.textContent = vm.soc.pctLabel
      el.socVal.title = vm.soc.storedLabel
    }
    if (el.socBadge) {
      el.socBadge.textContent = vm.soc.badgeText
      el.socBadge.className = 'sgls-badge is-' + vm.soc.stateKey
    }
    if (el.socFill) {
      el.socFill.style.width = vm.soc.width
      el.socFill.className = 'sgls-soc-fill is-' + vm.soc.stateKey
    }

    paintKpis(el.kpiEls, vm.kpis)
    paintTrend(el, vm.trend)

    if (el.foot) el.foot.textContent = vm.footer
    if (el.stripText) el.stripText.textContent = stripText(vm)
    if (el.stripDot) el.stripDot.className = 'sgls-dot sgls-tone-' + vm.status.tone
  }

  /**
   * Issue #19：用 §5b 的实时活跃度覆盖原生侧栏 wind_gen / solar_gen / bess_grid 三行。
   * 只改 [data-u] 文本与 .bar > i 的宽度（再挂一个 title 说明），不动 DOM 结构、
   * 不加事件、不改其它工位；写入前先比较，值没变就不碰节点，避免和 MutationObserver 打转。
   */
  function paintStations() {
    if (typeof document === 'undefined' || !document.getElementById) return 0
    const snap = state.snapshot
    if (!snap || typeof snap !== 'object') return 0
    const list = document.getElementById('fs-list')
    if (!list) return 0
    const util = buildStationUtilization(snap, state.params)
    let changed = 0
    for (let i = 0; i < STATION_UTIL_IDS.length; i++) {
      const id = STATION_UTIL_IDS[i]
      const info = util[id]
      const row = list.querySelector('.fs-st[data-id="' + id + '"]')
      if (!row || !info) continue
      if (row.title !== info.title) {
        row.title = info.title
        changed += 1
      }
      const uEl = row.querySelector('[data-u]')
      if (uEl && uEl.textContent !== info.u) {
        uEl.textContent = info.u
        changed += 1
      }
      const bars = row.querySelectorAll('.bar i')
      for (let j = 0; j < bars.length; j++) {
        const bar = bars[j]
        const ratio = clamp(num(info[bar.getAttribute('data-k')], 0), 0, 1)
        if (Math.abs(parseFloat(bar.style.width || '0') - ratio * 100) > 0.05) {
          bar.style.width = (ratio * 100).toFixed(1) + '%'
          changed += 1
        }
      }
    }
    return changed
  }

  /** Issue #19：只有 URL 带 intro=1（播放开场打字）时才给 body 挂 .sgls-intro 显示伪输入框 */
  function applyIntroFlag() {
    if (typeof document === 'undefined' || !document.body) return false
    const loc = root.location
    const search = loc && typeof loc.search === 'string' ? loc.search : ''
    const hasIntro = /[?&]intro=1(?:&|$)/.test(search)
    document.body.classList.toggle('sgls-intro', hasIntro)
    return hasIntro
  }

  /* ------------------------------------------------------------ 中文化 */

  const EN_RE = /[A-Za-z]/

  function translateNodes(scope) {
    if (!scope || typeof document.createTreeWalker !== 'function') return 0
    const walker = document.createTreeWalker(scope, 4, {
      acceptNode: function (node) {
        const parent = node.parentNode
        if (!parent) return 2
        const tag = parent.nodeName
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'CANVAS' || tag === 'TEXTAREA') return 2
        const text = node.nodeValue
        if (!text || !EN_RE.test(text)) return 2
        if (typeof parent.closest === 'function' && parent.closest('[data-sgls-noi18n]')) return 2
        return 1
      },
    }, false)
    const hits = []
    let node
    while ((node = walker.nextNode())) hits.push(node)
    let changed = 0
    for (let i = 0; i < hits.length; i++) {
      const target = hits[i]
      const next = translateText(target.nodeValue)
      if (next !== target.nodeValue) {
        target.nodeValue = next
        changed += 1
      }
    }
    return changed
  }

  function translateTitles() {
    if (typeof document.querySelectorAll !== 'function') return 0
    const list = document.querySelectorAll('[title]')
    let changed = 0
    for (let i = 0; i < list.length; i++) {
      const el = list[i]
      if (typeof el.closest === 'function' && el.closest('[data-sgls-noi18n]')) continue
      const title = el.getAttribute('title')
      if (!title || !EN_RE.test(title)) continue
      const next = translateText(title)
      if (next !== title) {
        el.setAttribute('title', next)
        changed += 1
      }
    }
    return changed
  }

  function startI18n() {
    if (state.i18n) return
    if (!document.body) return
    const MO = root.MutationObserver
    const info = { scheduled: false, titles: true, observer: null }
    state.i18n = info

    const pass = function () {
      info.scheduled = false
      // Issue #19：原生 paintHud 每 0.25 s 会把工位行写回 DES 利用率；这里紧跟着
      // （MutationObserver 回调在下一帧绘制前）覆盖回能量引擎的实时活跃度，肉眼不闪。
      paintStations()
      translateNodes(document.body)
      if (info.titles) translateTitles()
    }

    if (typeof MO !== 'function') {
      pass()
      return
    }

    // Issue #16：这里原来用 setTimeout(pass, 16) 把翻译推迟一轮，结果原生 HUD 每 0.25 s
    // 刷新一次（app.js 的 paintHud 会重写 textContent）就会有一帧左右显示英文原文——
    // 肉眼是闪烁，截图则直接拍到英文。MutationObserver 回调本身就是微任务（在下一帧
    // 绘制之前执行），直接翻译即可：既不会闪，也不需要 rAF（后台标签页照样翻译）。
    const schedule = function () {
      if (info.scheduled) return
      info.scheduled = true
      pass()
      info.scheduled = false
    }

    const observer = new MO(function (records) {
      for (let i = 0; i < records.length; i++) {
        if (records[i].type === 'childList') {
          info.titles = true
          break
        }
      }
      schedule()
    })
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    info.observer = observer
    pass()
  }

  /* -------------------------------------------------------- 生命周期接线 */

  function hookFilm() {
    const film = root.__film
    if (!film || typeof film.step !== 'function' || film.__sglsHooked) return
    const original = film.step
    film.step = function () {
      const out = original.apply(this, arguments)
      tick(true)
      return out
    }
    film.__sglsHooked = true
  }

  /** runtime/app.js 若已提供 FS.hooks（Issue #03 的三行钩子）就搭上去，否则靠自己的定时循环 */
  function registerHooks() {
    const hooks = FS.hooks
    if (!hooks || !Array.isArray(hooks.frame) || state.hookedHooks) return
    hooks.frame.push(function (app) {
      if (app) state.app = app
      tick(false)
    })
    state.hookedHooks = true
  }

  function startLoop() {
    if (state.rafId || state.timerId) return
    const raf = root.requestAnimationFrame
    if (typeof raf === 'function') {
      const loop = function () {
        state.rafId = raf(loop)
        // Issue #19：原生 frameStep 每 0.25 s 会把工位行写回 DES 利用率；我们的回调
        // 排在它之后，逐帧把三个源/网工位改正回来，条不会有橙色假阻塞闪一下。
        paintStations()
        const now = Date.now()
        if (now - state.lastTickAt < 180) return
        state.lastTickAt = now
        tick(false)
      }
      state.rafId = raf(loop)
    } else if (typeof root.setInterval === 'function') {
      state.timerId = root.setInterval(function () { tick(false) }, 200)
    }
  }

  function attach(app) {
    if (!app || state.app === app) return
    applyIntroFlag()
    state.app = app
    state.engine = null
    state.params = null
    state.snapshot = null
    state.summary = null
    state.des = null
    state.vm = null
    state.trend.length = 0
    state.firstStep = true
    state.lastSteppedSimSec = null
    state.hookedHooks = false

    const SGLS = FS.SGLS
    if (SGLS && typeof SGLS.createSglsEngine === 'function') {
      try {
        state.engine = SGLS.createSglsEngine(app.spec || FS.spec, { historyLength: 96 })
        app.sgls = state.engine
        SGLS.activeEngine = state.engine
        // 先放一份零态快照：同帧里运行的 #7~#12 不会读到 undefined
        SGLS.latestSnapshot = state.engine.getSnapshot()
        state.params = state.engine.getParameters()
      } catch (err) {
        state.engine = null
        warn('能量引擎创建失败，卡片进入只读空态', err)
      }
    } else {
      warn('未找到 FactorySkill.SGLS，卡片进入只读空态')
    }

    buildDom()
    state.mounted = true
    hookFilm()
    registerHooks()
    startLoop()
    startI18n()
    tick(true)
  }

  let readyTries = 0

  function whenFactoryReady() {
    if (root.factory) {
      attach(root.factory)
      return
    }
    readyTries += 1
    if (readyTries > 300) {
      warn('30 s 内未出现 window.factory（工厂没启动？），源网荷储卡片不挂载')
      return
    }
    if (typeof root.setTimeout === 'function') root.setTimeout(whenFactoryReady, 100)
  }

  function start() {
    if (state.started) return
    state.started = true
    applyIntroFlag()
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () {
        applyIntroFlag()
        whenFactoryReady()
      }, { once: true })
      return
    }
    whenFactoryReady()
  }

  /* =====================================================================
   * §7. 导出（两侧环境都有的纯函数 + 浏览器侧的运行时句柄）
   * ===================================================================*/

  Hud.buildViewModel = buildViewModel
  Hud.buildTrendSeries = buildTrendSeries
  Hud.buildStationUtilization = buildStationUtilization
  Hud.translateText = translateText
  Hud.LABELS = LABELS
  Hud.SUPPLY_KEYS = SUPPLY_KEYS
  Hud.DEMAND_KEYS = DEMAND_KEYS
  Hud.SLOT_ID = 'sgls-controls-slot'

  /** Issue #14：调完 setParam / setScenario 后调用，立即按最新参数重算并重绘 */
  Hud.refresh = function refresh() {
    if (!state.app) return null
    return tick(true)
  }

  Hud.isMounted = function () { return !!state.mounted }
  Hud.isCollapsed = function () { return !!state.collapsed }
  Hud.setCollapsed = function (value) { setCollapsed(value) }
  Hud.engine = function () { return state.engine }
  Hud.snapshot = function () { return state.snapshot }
  Hud.viewModel = function () { return state.vm }
  Hud.trend = function () { return state.trend.slice() }
  Hud.slot = function () { return state.el ? state.el.slot : null }

  if (typeof document === 'undefined' || !document || typeof document.createElement !== 'function') {
    // Node / 无头：只挂纯函数，不碰 DOM、不启动任何定时器
    return
  }

  start()
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this)
