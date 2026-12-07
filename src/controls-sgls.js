/*
 * src/controls-sgls.js —— Issue #14 源网荷储交互参数调控面板与典型运行场景一键切换
 *
 * 职责（docs/architecture.md §4.5 / §4.6 / §8.6）
 *   1. 把 4 个典型运行场景做成一键切换胶囊（映射到 SGLS.SCENARIOS 的真实场景键）：
 *        典型风光互补日 → normal
 *        晴朗大风高外送 → clear_windy
 *        夜间无风低谷   → calm_night
 *        高外送电网受限 → grid_limited
 *      cloudy_gust（多云强阵风）也支持通过 setScenario('cloudy_gust') 切换。
 *   2. 5 个核心源网荷储调控滑块（另附储能功率微调）：风电装机 / 光伏装机 / 储能容量 /
 *      储能功率 / 绿电外送通道上限 / 外部受端负荷系数。拖动时实时调用
 *      engine.setParam(key, value)，再触发 FactorySkill.SglsHud.refresh()，让 HUD 的
 *      功率平衡条、KPI 与 3D 场景快照同帧响应。
 *   3. 把自动化句柄挂到 window.factory（Issue #16 的截图脚本会直接调用）：
 *        window.factory.setSglsParam(key, value) → 更新后的快照
 *        window.factory.setScenario(name)        → 更新后的快照
 *        window.factory.resetSglsParams()        → 更新后的快照（基线参数 + normal）
 *      并支持 ?scenario=clear_windy 这类 URL 参数在挂载时自动切到对应场景。
 *   4. 挂载到 Issue #13 预留的 #sgls-controls-slot：等待 FactorySkill.SglsHud.slot()
 *      与 SglsHud.engine() 就绪后自动挂载，幂等、可重入，不重复渲染；面板默认把
 *      参数抽屉收起，保持首屏 HUD 紧凑不滚动。
 *
 * 环境约束
 *   - 浏览器：普通 <script> 内联执行（scripts/build.mjs 拼接），因此**没有**顶层
 *     import / export，全文不出现脚本闭合标签，只挂到 FactorySkill.SglsControls。
 *   - Node / 无头：没有 document 时**只**导出纯配置元数据、参数校验/归一化函数、
 *     面板视图模型与 controller 工厂，完全不触碰 DOM、不启动定时器，
 *     tests/controls-sgls.test.mjs 可在 vm 里完整驱动真实调度引擎。
 *   - 只读边界：不写 spec / plan / sim；改的只有 engine 的运行时参数与 DOM 上的控件。
 */

;(function (root) {
  'use strict'

  const FS = (root.FactorySkill = root.FactorySkill || {})
  const Ctl = (FS.SglsControls = FS.SglsControls || {})

  Ctl.version = '1.0.0'
  Ctl.SLOT_ID = 'sgls-controls-slot'

  /* =====================================================================
   * §1. 场景预设与参数定义（面板的唯一数据来源，测试直接比对）
   * ===================================================================*/

  /** 4 个典型运行场景：id 就是 SGLS.SCENARIOS 的真实键。 */
  const SCENARIO_PRESETS = [
    {
      id: 'normal',
      scenario: 'normal',
      label: '典型风光互补日',
      short: '典型日',
      hint: '年均风光互补日：夜间风电偏高、白天光伏补峰，作为基线平衡工况',
    },
    {
      id: 'clear_windy',
      scenario: 'clear_windy',
      label: '晴朗大风高外送',
      short: '大风日',
      hint: '风 2.0 倍、光 1.1 倍：高风光出力、绿电外送触顶、制氢满载',
    },
    {
      id: 'calm_night',
      scenario: 'calm_night',
      label: '夜间无风低谷',
      short: '无风夜',
      hint: '夜间近乎无风、白天多云：考验储能放电与下网补电',
    },
    {
      id: 'grid_limited',
      scenario: 'grid_limited',
      label: '高外送电网受限',
      short: '电网受限',
      hint: '外送通道压到 30 MW：观察储能吸纳与弃风弃光变化',
    },
  ]

  /** 引擎里存在、但不在 4 个胶囊里的场景（仍可通过 API 切换）。 */
  const EXTRA_SCENARIOS = ['cloudy_gust']
  const KNOWN_SCENARIOS = ['normal', 'clear_windy', 'calm_night', 'cloudy_gust', 'grid_limited']

  /**
   * 滑块定义。
   *   min/max/step/default 是**引擎口径**的数值（externalLoadScale 是 0.5~1.5 的系数，
   *   滑杆按 50~150 % 显示，由 pct 标记做换算）。
   *   sub:true 的行挂在「储能容量」下面做二级微调，不算 5 大核心滑块。
   */
  const PARAM_DEFS = [
    {
      key: 'windInstalledMW',
      label: '风电装机',
      unit: 'MW',
      min: 40,
      max: 240,
      step: 10,
      default: 120,
      hint: '风电装机容量：40 ~ 240 MW，步进 10 MW',
    },
    {
      key: 'solarInstalledMW',
      label: '光伏装机',
      unit: 'MW',
      min: 20,
      max: 160,
      step: 10,
      default: 80,
      hint: '光伏交流装机：20 ~ 160 MW，步进 10 MW',
    },
    {
      key: 'bessCapacityMWh',
      label: '储能容量',
      unit: 'MWh',
      min: 20,
      max: 200,
      step: 10,
      default: 80,
      hint: '储能可用容量：20 ~ 200 MWh，步进 10 MWh',
    },
    {
      key: 'bessPowerMW',
      label: '储能功率',
      unit: 'MW',
      min: 10,
      max: 100,
      step: 5,
      default: 40,
      sub: true,
      hint: '储能充放电功率上限：10 ~ 100 MW，步进 5 MW',
    },
    {
      key: 'maxGridExportMW',
      label: '外送通道上限',
      unit: 'MW',
      min: 10,
      max: 120,
      step: 5,
      default: 60,
      hint: '绿电外送通道上限：10 ~ 120 MW，步进 5 MW',
      note: '实际生效取线路与场景较小值',
    },
    {
      key: 'externalLoadScale',
      label: '受端负荷系数',
      unit: '%',
      min: 0.5,
      max: 1.5,
      step: 0.05,
      default: 1,
      pct: true,
      slider: { min: 50, max: 150, step: 5 },
      hint: '外部受端负荷系数：50 % ~ 150 %，步进 5 %',
    },
  ]

  const DEFAULTS = {}
  for (let i = 0; i < PARAM_DEFS.length; i++) DEFAULTS[PARAM_DEFS[i].key] = PARAM_DEFS[i].default

  /** 5 大核心滑块（不含储能功率二级微调）。 */
  const CORE_PARAM_KEYS = []
  for (let i = 0; i < PARAM_DEFS.length; i++) if (!PARAM_DEFS[i].sub) CORE_PARAM_KEYS.push(PARAM_DEFS[i].key)

  const LABELS = {
    panel: '运行场景与参数调控',
    scenarios: '典型运行场景一键切换',
    drawer: '参数调控',
    reset: '恢复基线默认值',
    dragHint: '拖动即时生效',
  }

  /* =====================================================================
   * §2. 纯函数工具（两侧环境共用）
   * ===================================================================*/

  function num(v, fallback) {
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v
  }

  function decimalsOf(x) {
    const s = String(x)
    const i = s.indexOf('.')
    return i < 0 ? 0 : s.length - i - 1
  }

  function roundTo(v, digits) {
    const m = Math.pow(10, digits)
    return Math.round(v * m) / m
  }

  function warn(message, err) {
    if (root.console && typeof root.console.warn === 'function') {
      root.console.warn('[SglsControls] ' + message, err || '')
    }
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]
    })
  }

  /* =====================================================================
   * §3. 场景与参数的元数据查询
   * ===================================================================*/

  function findParamDef(key) {
    for (let i = 0; i < PARAM_DEFS.length; i++) if (PARAM_DEFS[i].key === key) return PARAM_DEFS[i]
    return null
  }

  function presetFor(scenarioId) {
    for (let i = 0; i < SCENARIO_PRESETS.length; i++) {
      if (SCENARIO_PRESETS[i].scenario === scenarioId) return SCENARIO_PRESETS[i]
    }
    return null
  }

  function isKnownScenario(id) {
    if (typeof id !== 'string' || !id) return false
    const S = FS.SGLS
    if (S && S.SCENARIOS && Object.prototype.hasOwnProperty.call(S.SCENARIOS, id)) return true
    return KNOWN_SCENARIOS.indexOf(id) >= 0
  }

  /** 场景完整中文名（优先用面板预设，其次引擎 SCENARIOS，最后原样返回）。 */
  function scenarioLabel(id) {
    const p = presetFor(id)
    if (p) return p.label
    const S = FS.SGLS
    if (S && S.SCENARIOS && S.SCENARIOS[id] && S.SCENARIOS[id].name) return S.SCENARIOS[id].name
    return typeof id === 'string' && id ? id : 'normal'
  }

  /** 场景短名（HUD 标头徽章用）。 */
  function scenarioShortLabel(id) {
    const p = presetFor(id)
    if (p) return p.short
    return scenarioLabel(id)
  }

  /** 解析 ?scenario=xxx；未知或缺失返回 ''。手写解析，不依赖 URLSearchParams。 */
  function decodeQueryPart(s) {
    const t = String(s).replace(/\+/g, ' ')
    if (typeof decodeURIComponent === 'function') {
      try { return decodeURIComponent(t) } catch (err) { return t }
    }
    return t
  }

  function parseScenarioQuery(search) {
    const raw = typeof search === 'string' ? search : ''
    const q = raw.charAt(0) === '?' ? raw.slice(1) : raw
    if (!q) return ''
    const parts = q.split('&')
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]
      if (!part) continue
      const eq = part.indexOf('=')
      const key = decodeQueryPart(eq < 0 ? part : part.slice(0, eq))
      if (key !== 'scenario') continue
      const value = decodeQueryPart(eq < 0 ? '' : part.slice(eq + 1)).trim()
      return isKnownScenario(value) ? value : ''
    }
    return ''
  }

  /* =====================================================================
   * §4. 参数校验 / 归一化 / 显示换算
   * ===================================================================*/

  /** 把滑杆刻度的值换算回引擎口径（只有受端负荷系数是百分比刻度）。 */
  function fromSlider(def, sliderValue) {
    return def && def.pct ? sliderValue / 100 : sliderValue
  }

  function toSlider(def, value) {
    return def && def.pct ? value * 100 : value
  }

  function sliderRange(def) {
    const s = def && def.slider ? def.slider : def
    return { min: s.min, max: s.max, step: s.step }
  }

  /**
   * 校验并归一化一个参数值：非数字返回 ok:false；越界钳到区间；按步进取整。
   * @returns {{ok:boolean, key:string, def?:object, requested?:number, value?:number,
   *            adjusted?:boolean, error?:string}}
   */
  function normalizeParam(key, raw) {
    const def = findParamDef(key)
    if (!def) return { ok: false, key: String(key == null ? '' : key), error: 'unknown-key' }

    let v = null
    if (typeof raw === 'number') v = raw
    else if (typeof raw === 'string' && raw.trim() !== '') v = Number(raw)
    if (v == null || !Number.isFinite(v)) {
      return { ok: false, key: def.key, def: def, error: 'invalid-value' }
    }

    const steps = Math.round((v - def.min) / def.step)
    const snapped = roundTo(def.min + steps * def.step, Math.max(decimalsOf(def.step), decimalsOf(def.min)))
    const value = roundTo(clamp(snapped, def.min, def.max), Math.max(decimalsOf(def.step), decimalsOf(def.min)))
    return {
      ok: true,
      key: def.key,
      def: def,
      requested: v,
      value: value,
      adjusted: Math.abs(value - v) > 1e-9,
    }
  }

  /** 显示用的数字文本（受端负荷系数按 % 显示；非整数保留一位小数）。 */
  function displayNumber(def, value) {
    const v = num(value, 0)
    if (def && def.pct) return String(Math.round(v * 100))
    const r = Math.round(v)
    if (Math.abs(v - r) < 0.05) return String(r)
    return String(Math.round(v * 10) / 10)
  }

  /** 例如 120 MW / 1.25 → 125 %；未知键原样返回。 */
  function formatValue(key, value) {
    const def = findParamDef(key)
    if (!def) return String(value)
    return displayNumber(def, value) + ' ' + def.unit
  }

  /** 从 engine.getParameters() 读一条滑杆的当前值（储能功率取充放电上限的较大者）。 */
  function readParamValue(def, params) {
    const p = params && typeof params === 'object' ? params : {}
    if (def.key === 'bessPowerMW') {
      const a = num(p.bessChargeMaxMW, null)
      const b = num(p.bessDischargeMaxMW, null)
      if (a == null && b == null) return def.default
      return Math.max(a == null ? 0 : a, b == null ? 0 : b)
    }
    const v = num(p[def.key], null)
    return v == null ? def.default : v
  }

  /* =====================================================================
   * §5. 面板视图模型（纯函数：参数快照 → 全部可渲染字段）
   * ===================================================================*/

  /**
   * @param {object} params   engine.getParameters()
   * @param {string} scenario 当前场景 id
   * @returns {{scenario:string, scenarioLabel:string, scenarioShort:string,
   *            values:object, rows:Array, chips:Array, defaults:object}}
   */
  function buildPanelModel(params, scenario) {
    const p = params && typeof params === 'object' ? params : {}
    const fallback = typeof p.scenario === 'string' && isKnownScenario(p.scenario) ? p.scenario : 'normal'
    const sc = isKnownScenario(scenario) ? scenario : fallback

    const values = {}
    const rows = []
    for (let i = 0; i < PARAM_DEFS.length; i++) {
      const def = PARAM_DEFS[i]
      const raw = readParamValue(def, p)
      // 保留引擎的真实值（例如初始光伏 66.7 MW），只做区间兜底，不按步进取整
      const value = clamp(raw, def.min, def.max)
      values[def.key] = value
      const r = sliderRange(def)
      const sv = toSlider(def, value)
      rows.push({
        key: def.key,
        label: def.label,
        unit: def.unit,
        min: def.min,
        max: def.max,
        step: def.step,
        default: def.default,
        value: value,
        display: displayNumber(def, value) + ' ' + def.unit,
        sliderValue: sv,
        sliderMin: r.min,
        sliderMax: r.max,
        sliderStep: r.step,
        fillPct: r.max > r.min ? clamp(((sv - r.min) / (r.max - r.min)) * 100, 0, 100) : 0,
        primary: !def.sub,
        sub: !!def.sub,
        hint: def.hint,
        note: def.note || '',
      })
    }

    const chips = []
    for (let i = 0; i < SCENARIO_PRESETS.length; i++) {
      const pz = SCENARIO_PRESETS[i]
      chips.push({
        id: pz.id,
        scenario: pz.scenario,
        label: pz.label,
        short: pz.short,
        hint: pz.hint,
        active: pz.scenario === sc,
      })
    }

    return {
      scenario: sc,
      scenarioLabel: scenarioLabel(sc),
      scenarioShort: scenarioShortLabel(sc),
      values: values,
      rows: rows,
      chips: chips,
      defaults: DEFAULTS,
    }
  }

  /* =====================================================================
   * §6. Controller（纯逻辑：不碰 DOM，浏览器与 Node 共用）
   * ===================================================================*/

  /**
   * @param {object} engine     SGLS.createSglsEngine() 的引擎
   * @param {Function} [onRefresh]  每次生效后调用（浏览器传 SglsHud.refresh）
   * @param {object} [options] { snapshot(): 最新快照（浏览器传 SGLS.latestSnapshot 读取器） }
   */
  function createController(engine, onRefresh, options) {
    if (
      !engine ||
      typeof engine.setParam !== 'function' ||
      typeof engine.getParameters !== 'function'
    ) {
      throw new TypeError('SglsControls.createController 需要 SGLS 调度引擎（getParameters / setParam / setScenario）')
    }
    const opts = options && typeof options === 'object' ? options : {}
    const refreshFn = typeof onRefresh === 'function' ? onRefresh : null
    const changeFn = typeof opts.onChange === 'function' ? opts.onChange : null

    function readParams() {
      try {
        const p = engine.getParameters()
        return p && typeof p === 'object' ? p : {}
      } catch (err) {
        return {}
      }
    }

    function readScenario() {
      try {
        const s = typeof engine.getScenario === 'function' ? engine.getScenario() : ''
        return typeof s === 'string' && s ? s : 'normal'
      } catch (err) {
        return 'normal'
      }
    }

    function readSnapshot() {
      try {
        const s = typeof engine.getSnapshot === 'function' ? engine.getSnapshot() : null
        return s && typeof s === 'object' ? s : null
      } catch (err) {
        return null
      }
    }

    /** 在**同一仿真时刻**重算一次快照（dt = 0：只刷新视图，不重复积分）。 */
    function recompute() {
      if (typeof engine.step !== 'function') return readSnapshot()
      const before = readSnapshot()
      const simSec = before && Number.isFinite(before.simSec) ? before.simSec : 0
      try {
        const snap = engine.step(simSec, null, { dtHours: 0 })
        return snap && typeof snap === 'object' ? snap : before
      } catch (err) {
        warn('引擎重算失败', err)
        return before
      }
    }

    /** 参数/场景变化后：先让 HUD 刷新（浏览器），再拿到最新快照（Node 无 HUD 时自己重算）。 */
    function afterChange() {
      if (refreshFn) {
        try { refreshFn() } catch (err) { warn('SglsHud.refresh 调用失败', err) }
      }
      let snap = null
      if (typeof opts.snapshot === 'function') {
        try { snap = opts.snapshot() } catch (err) { snap = null }
      }
      if (!snap || typeof snap !== 'object') snap = recompute()
      return snap
    }

    function panelModel() {
      return buildPanelModel(readParams(), readScenario())
    }

    /** 生效后通知界面同步（浏览器里把滑块/胶囊刷成引擎的最新值）。 */
    function notifyChange() {
      if (!changeFn) return
      try { changeFn() } catch (err) { warn('onChange 回调失败', err) }
    }

    function describe() {
      return {
        scenario: readScenario(),
        scenarioLabel: scenarioLabel(readScenario()),
        params: readParams(),
        snapshot: readSnapshot(),
        values: panelModel().values,
      }
    }

    function failure(error, key) {
      return {
        ok: false,
        error: error,
        key: key || null,
        scenario: readScenario(),
        scenarioLabel: scenarioLabel(readScenario()),
        params: readParams(),
        snapshot: readSnapshot(),
        values: panelModel().values,
      }
    }

    /** 把基线参数写回引擎，并把外送通道上限交回场景预设。 */
    function applyBaseline() {
      for (let i = 0; i < PARAM_DEFS.length; i++) {
        engine.setParam(PARAM_DEFS[i].key, PARAM_DEFS[i].default)
      }
      engine.setParam('maxGridExportMW', null)
    }

    function setParam(key, raw) {
      const norm = normalizeParam(key, raw)
      if (!norm.ok) return failure(norm.error, norm.key)
      try {
        engine.setParam(norm.key, norm.value)
      } catch (err) {
        warn('engine.setParam 失败：' + norm.key, err)
        return failure('engine-error', norm.key)
      }
      const snap = afterChange()
      notifyChange()
      const model = panelModel()
      return {
        ok: true,
        key: norm.key,
        requested: norm.requested,
        value: norm.value,
        adjusted: norm.adjusted,
        effective: model.values[norm.key],
        scenario: model.scenario,
        scenarioLabel: model.scenarioLabel,
        params: readParams(),
        values: model.values,
        snapshot: snap,
      }
    }

    function setScenario(name) {
      const id = typeof name === 'string' ? name.trim() : ''
      if (!isKnownScenario(id)) return failure('unknown-scenario')
      try {
        engine.setScenario(id)
        applyBaseline()
      } catch (err) {
        warn('engine.setScenario 失败：' + id, err)
        return failure('engine-error')
      }
      const snap = afterChange()
      notifyChange()
      const model = panelModel()
      return {
        ok: true,
        scenario: model.scenario,
        scenarioLabel: model.scenarioLabel,
        applied: 'preset',
        params: readParams(),
        values: model.values,
        snapshot: snap,
      }
    }

    function reset() {
      try {
        engine.setScenario('normal')
        applyBaseline()
      } catch (err) {
        warn('重置基线失败', err)
        return failure('engine-error')
      }
      const snap = afterChange()
      notifyChange()
      const model = panelModel()
      return {
        ok: true,
        reset: true,
        scenario: model.scenario,
        scenarioLabel: model.scenarioLabel,
        params: readParams(),
        values: model.values,
        snapshot: snap,
      }
    }

    function applyQuery(search) {
      const id = parseScenarioQuery(search)
      if (!id) return failure('no-scenario')
      const res = setScenario(id)
      res.fromQuery = true
      return res
    }

    return {
      engine: engine,
      setParam: setParam,
      setScenario: setScenario,
      reset: reset,
      applyQuery: applyQuery,
      view: panelModel,
      describe: describe,
      refresh: recompute,
    }
  }

  /* =====================================================================
   * §7. window.factory 自动化句柄（Issue #16 截图脚本直接调用）
   * ===================================================================*/

  /**
   * 安装 setSglsParam / setScenario / resetSglsParams；三个方法都返回更新后的快照
   * （非法参数返回当前快照，不抛错）。
   */
  function installFactoryApi(factory, controller) {
    if (!factory || typeof factory !== 'object' || !controller) return null
    factory.setSglsParam = function setSglsParam(key, value) {
      const res = controller.setParam(key, value)
      return res && res.snapshot ? res.snapshot : null
    }
    factory.setScenario = function setScenario(name) {
      const res = controller.setScenario(name)
      return res && res.snapshot ? res.snapshot : null
    }
    factory.resetSglsParams = function resetSglsParams() {
      const res = controller.reset()
      return res && res.snapshot ? res.snapshot : null
    }
    factory.sglsControls = controller
    return factory
  }

  /* =====================================================================
   * §8. 浏览器运行态（无 document 时完全不执行）
   * ===================================================================*/

  const state = {
    started: false,
    mounted: false,
    tries: 0,
    open: false,
    controller: null,
    root: null,
    slot: null,
    el: null,
  }

  const MAX_TRIES = 300
  const POLL_MS = 100

  function rowHtml(def) {
    const r = sliderRange(def)
    const sv = toSlider(def, def.default)
    const fill = r.max > r.min ? clamp(((sv - r.min) / (r.max - r.min)) * 100, 0, 100) : 0
    const unit = def.pct ? '%' : def.unit
    const rangeText = r.min + ' ~ ' + r.max + ' ' + unit + '，步进 ' + r.step + ' ' + unit
    return (
      '<div class="sgls-ctl-row' + (def.sub ? ' is-sub' : '') + '" data-key="' + esc(def.key) + '">' +
      '<div class="sgls-ctl-row-head">' +
      '<label class="sgls-ctl-row-lab" for="sgls-ctl-r-' + esc(def.key) + '">' + esc(def.label) + '</label>' +
      '<span class="sgls-ctl-row-val"><b>' + esc(displayNumber(def, def.default)) + '</b><small>' + esc(def.unit) + '</small></span>' +
      '</div>' +
      '<input class="sgls-ctl-range" type="range" id="sgls-ctl-r-' + esc(def.key) + '"' +
      ' data-key="' + esc(def.key) + '"' +
      ' min="' + r.min + '" max="' + r.max + '" step="' + r.step + '" value="' + sv + '"' +
      ' aria-label="' + esc(def.label + '，' + rangeText) + '"' +
      ' title="' + esc(def.hint || rangeText) + '"' +
      ' style="--fill:' + roundTo(fill, 2) + '%">' +
      '<span class="sgls-ctl-row-note">' + esc(def.note || '') + '</span>' +
      '</div>'
    )
  }

  function chipsHtml() {
    let out = ''
    for (let i = 0; i < SCENARIO_PRESETS.length; i++) {
      const pz = SCENARIO_PRESETS[i]
      out +=
        '<button type="button" class="sgls-ctl-chip"' +
        ' data-scenario="' + esc(pz.scenario) + '" aria-pressed="false"' +
        ' aria-label="' + esc(pz.label) + '"' +
        ' title="' + esc(pz.label + '：' + pz.hint) + '">' +
        esc(pz.short) + '</button>'
    }
    return out
  }

  function drawerRowsHtml() {
    let out = ''
    for (let i = 0; i < PARAM_DEFS.length; i++) out += rowHtml(PARAM_DEFS[i])
    return out
  }

  function templateHtml() {
    return (
      '<div class="sgls-ctl-bar">' +
      '<div class="sgls-ctl-chips" role="group" aria-label="' + esc(LABELS.scenarios) + '">' + chipsHtml() + '</div>' +
      '<button type="button" class="sgls-ctl-toggle" aria-expanded="false" aria-controls="sgls-ctl-drawer"' +
      ' aria-label="' + esc(LABELS.drawer) + '" title="' + esc(LABELS.drawer) + '">' +
      '<span>' + esc(LABELS.drawer) + '</span>' +
      '<span class="sgls-ctl-caret" aria-hidden="true">▾</span>' +
      '</button>' +
      '</div>' +
      '<div class="sgls-ctl-drawer" id="sgls-ctl-drawer" hidden>' +
      drawerRowsHtml() +
      '<div class="sgls-ctl-actions">' +
      '<button type="button" class="sgls-ctl-reset">' + esc(LABELS.reset) + '</button>' +
      '<span class="sgls-ctl-hint">' + esc(LABELS.dragHint) + '</span>' +
      '</div>' +
      '</div>'
    )
  }

  function setOpen(open) {
    const el = state.el
    if (!el || !state.root) return
    state.open = !!open
    state.root.setAttribute('data-open', open ? 'true' : 'false')
    if (el.toggle) el.toggle.setAttribute('aria-expanded', open ? 'true' : 'false')
    if (el.drawer) el.drawer.hidden = !open
    // 抽屉展开后把控制卡滚进可视区（HUD 左栏自身可滚动）
    if (open && state.slot && typeof state.slot.scrollIntoView === 'function') {
      try { state.slot.scrollIntoView({ block: 'nearest', inline: 'nearest' }) } catch (err) { /* 旧浏览器忽略 */ }
    }
  }

  /** 把 engine 的当前参数同步到所有滑块与场景胶囊。 */
  function sync() {
    const el = state.el
    const controller = state.controller
    if (!el || !controller) return
    const model = controller.view()

    for (let i = 0; i < el.chips.length; i++) {
      const chip = el.chips[i]
      const active = chip.getAttribute('data-scenario') === model.scenario
      chip.classList.toggle('is-active', active)
      chip.setAttribute('aria-pressed', active ? 'true' : 'false')
    }

    for (let i = 0; i < PARAM_DEFS.length; i++) {
      const def = PARAM_DEFS[i]
      const row = el.rows[def.key]
      if (!row) continue
      const rowModel = findRowModel(model.rows, def.key)
      if (!rowModel) continue
      row.input.value = String(rowModel.sliderValue)
      row.input.style.setProperty('--fill', roundTo(rowModel.fillPct, 2) + '%')
      row.num.textContent = displayNumber(def, rowModel.value)
      row.input.title = (def.hint || def.label) + '（当前 ' + rowModel.display + '）'
    }
  }

  function findRowModel(rows, key) {
    for (let i = 0; i < rows.length; i++) if (rows[i].key === key) return rows[i]
    return null
  }

  function wire(host, controller) {
    const q = function (sel) { return host.querySelector(sel) }
    const el = {
      toggle: q('.sgls-ctl-toggle'),
      drawer: q('.sgls-ctl-drawer'),
      reset: q('.sgls-ctl-reset'),
      chips: [],
      rows: {},
    }

    const chips = host.querySelectorAll('.sgls-ctl-chip')
    for (let i = 0; i < chips.length; i++) {
      const chip = chips[i]
      el.chips.push(chip)
      chip.addEventListener('click', function () {
        controller.setScenario(chip.getAttribute('data-scenario'))
      })
    }

    if (el.toggle && el.drawer) {
      el.toggle.addEventListener('click', function () { setOpen(!state.open) })
    }

    if (el.reset) {
      el.reset.addEventListener('click', function () {
        controller.reset()
      })
    }

    for (let i = 0; i < PARAM_DEFS.length; i++) {
      const def = PARAM_DEFS[i]
      const input = q('.sgls-ctl-range[data-key="' + def.key + '"]')
      if (!input) continue
      const head = input.parentNode.querySelector('.sgls-ctl-row-val b')
      el.rows[def.key] = { input: input, num: head }
      input.addEventListener('input', function () {
        controller.setParam(def.key, fromSlider(def, Number(input.value)))
      })
    }

    state.el = el
    return el
  }

  function removeRoot() {
    const old = state.root
    if (old && old.parentNode) old.parentNode.removeChild(old)
    state.root = null
    state.slot = null
    state.el = null
    state.controller = null
    state.mounted = false
  }

  function mountInto(slot, engine) {
    const H = FS.SglsHud
    if (!H || typeof H.refresh !== 'function') return false
    removeRoot()

    const host = document.createElement('div')
    host.className = 'sgls-ctl'
    host.setAttribute('data-open', 'false')
    host.setAttribute('data-sgls-noi18n', '')
    host.setAttribute('role', 'group')
    host.setAttribute('aria-label', LABELS.panel)
    host.innerHTML = templateHtml()
    slot.appendChild(host)

    let controller
    try {
      controller = createController(engine, function () { return H.refresh() }, {
        snapshot: function () {
          const S = FS.SGLS
          return S && S.latestSnapshot ? S.latestSnapshot : null
        },
        // 不论是滑杆拖动、胶囊点击还是 window.factory API 调用，生效后都同步界面
        onChange: function () { sync() },
      })
    } catch (err) {
      warn('控制面板初始化失败', err)
      if (host.parentNode) host.parentNode.removeChild(host)
      return false
    }

    state.root = host
    state.slot = slot
    state.controller = controller
    state.mounted = true
    state.tries = 0

    wire(host, controller)
    if (!root.factory) root.factory = {}
    installFactoryApi(root.factory, controller)
    setOpen(false)

    // ?scenario=clear_windy：挂载时直接切到对应场景（Issue #16 多场景截图用）
    const queryScenario = parseScenarioQuery(root.location ? root.location.search : '')
    if (queryScenario) {
      controller.setScenario(queryScenario)
    }
    sync()
    return true
  }

  function tryMount() {
    if (!state.started) return false
    const H = FS.SglsHud
    if (!H || typeof H.slot !== 'function' || typeof H.engine !== 'function') return false
    let slot = null
    let engine = null
    try {
      slot = H.slot()
      engine = H.engine()
    } catch (err) {
      return false
    }
    if (!slot || !engine) return false

    // 幂等：已经挂在同一个插槽、同一个引擎上就不再重复渲染
    if (state.root && state.root.parentNode === slot && state.controller && state.controller.engine === engine) {
      state.slot = slot
      state.mounted = true
      return true
    }
    return mountInto(slot, engine)
  }

  function pump() {
    if (tryMount()) return
    state.tries += 1
    if (state.tries > MAX_TRIES) {
      warn('30 s 内未等到 #' + Ctl.SLOT_ID + ' 或能量引擎，控制面板不挂载')
      return
    }
    if (typeof root.setTimeout === 'function') root.setTimeout(pump, POLL_MS)
  }

  function start() {
    if (state.started) return
    if (typeof document === 'undefined' || !document || typeof document.createElement !== 'function') return
    state.started = true
    pump()
  }

  /* =====================================================================
   * §9. 导出
   * ===================================================================*/

  Ctl.SCENARIO_PRESETS = SCENARIO_PRESETS
  Ctl.PARAM_DEFS = PARAM_DEFS
  Ctl.CORE_PARAM_KEYS = CORE_PARAM_KEYS
  Ctl.DEFAULTS = DEFAULTS
  Ctl.LABELS = LABELS
  Ctl.EXTRA_SCENARIOS = EXTRA_SCENARIOS

  Ctl.findParamDef = findParamDef
  Ctl.isKnownScenario = isKnownScenario
  Ctl.scenarioLabel = scenarioLabel
  Ctl.scenarioShortLabel = scenarioShortLabel
  Ctl.parseScenarioQuery = parseScenarioQuery
  Ctl.normalizeParam = normalizeParam
  Ctl.formatValue = formatValue
  Ctl.sliderRange = sliderRange
  Ctl.buildPanelModel = buildPanelModel
  Ctl.createController = createController
  Ctl.installFactoryApi = installFactoryApi

  Ctl.tryMount = function () { return tryMount() }
  Ctl.isStarted = function () { return !!state.started }
  Ctl.isMounted = function () { return !!state.mounted }
  Ctl.isOpen = function () { return !!state.open }
  Ctl.slot = function () { return state.slot }
  Ctl.root = function () { return state.root }
  Ctl.controller = function () { return state.controller }

  start()
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this)
