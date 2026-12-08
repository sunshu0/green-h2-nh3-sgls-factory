;(function (root) {
  'use strict'
  const FS = (root.FactorySkill = root.FactorySkill || {})
  const scenes = [
    {
      title: '全景总览 · 为什么需要源网荷储？',
      body: '风速和日照不断变化，工厂却需要持续用电。电网调配电力，电池调节余缺，化工产线把绿电变成绿氢，再用绿氢制绿氨。',
      highlight: '风光发电 → 调度与储能 → 绿氢、绿氨',
      stations: [],
      seconds: 8,
    },
    {
      title: '源 · 风光昼夜互补',
      body: '白天有阳光时，光伏为厂区供电。日落后光伏停发，若还有风，风机就能继续供电。两者搭配能缓解波动。',
      highlight: '入夜光伏出力归零，风电仍随风速变化',
      stations: ['wind_gen', 'solar_gen'],
      seconds: 7,
    },
    {
      title: '网与电储 · 升压站和电池',
      body: '升压站把电压升至 110 kV，方便电力远距离输送。风光出力高时，电池吸收一部分富余电力。出力低时，电池把电放回厂区。',
      highlight: '40 MW / 80 MWh · 铭牌功率 / 铭牌容量',
      stations: ['bess_grid'],
      seconds: 7,
    },
    {
      title: '荷 · 电解水和高压储氢',
      body: '电解槽用绿电把水分解成氢气和氧气。氢气经纯化、压缩后进入储罐，缓冲制氢与合成氨之间的供需变化。',
      highlight: '约 52 kWh 绿电制取 1 kg 氢',
      stations: ['electrolyzer', 'h2_storage'],
      seconds: 7,
    },
    {
      title: '转氨 · 从空气里的氮到液氨外运',
      body: '空分装置从空气中分离氮气，合成装置让氮气与氢气反应。氨经冷却液化后可入罐或装车，常压下液化所需的低温比氢更容易达到。',
      highlight: '常压沸点 · 液氨 −33 ℃，液氢 −253 ℃',
      stations: ['asu_n2', 'haber_bosch', 'nh3_storage', 'outbound_export'],
      seconds: 8,
    },
    {
      title: '双向协同 · 大风日与无风夜',
      body: '大风日，绿电先供应厂区和储能。多余电力可以外送，送不出去的部分就会被弃用。',
      highlight: '大风日 · 富余电力外送，触顶后可能弃电',
      stations: [],
      seconds: 13,
    },
  ]
  const Tour = (FS.SglsTour = { scenes })
  if (typeof module === 'object' && module.exports) module.exports = Tour
  if (!root.document) return

  const doc = root.document
  const query = new URLSearchParams(root.location.search)
  const comparisonIndex = scenes.length - 1
  const daylightHoldSeconds = 5
  const secondsPerDay = 86400

  function mount(app) {
    const host = doc.createElement('div')
    host.className = 'sgls-tour'
    host.setAttribute('data-sgls-noi18n', '')
    host.innerHTML = `
      <div class="sgls-tour-energy" aria-label="实时能源数据" hidden></div>
      <div class="sgls-tour-bottom">
        <section class="sgls-tour-card" hidden>
          <h2 aria-live="polite"></h2><p></p><strong></strong>
        </section>
        <nav class="sgls-tour-controls" aria-label="能源科普导览">
          <button type="button" data-tour="start">开始科普</button>
          <button type="button" data-tour="prev">上一幕</button>
          <button type="button" data-tour="next">下一幕</button>
          <button type="button" data-tour="auto">自动播放</button>
          <button type="button" data-tour="video" aria-pressed="false">纯净视频模式</button>
        </nav>
      </div>`
    doc.body.appendChild(host)

    const energy = host.querySelector('.sgls-tour-energy')
    const card = host.querySelector('.sgls-tour-card')
    const [title, body, highlight] = card.children
    const buttons = Object.fromEntries([...host.querySelectorAll('button')].map((button) => [button.dataset.tour, button]))
    let index = -1
    let auto = false
    let videoMode = false
    let enteredAt = 0
    let advanceAt = 0
    let comparison = null

    function getState() {
      return { index, active: index >= 0, playing: auto, videoMode, phase: comparison && comparison.phase }
    }

    function paintControls() {
      buttons.start.textContent = index < 0 ? '开始科普' : '结束导览'
      buttons.prev.disabled = index <= 0
      buttons.next.disabled = index === comparisonIndex
      buttons.auto.textContent = auto ? '暂停自动播放' : '自动播放'
      buttons.video.setAttribute('aria-pressed', String(videoMode))
      buttons.video.textContent = videoMode ? '退出纯净视频模式' : '纯净视频模式'
    }

    function paintEnergy() {
      if (!videoMode) return
      const snap = FS.SGLS && FS.SGLS.latestSnapshot
      if (!snap) {
        energy.textContent = '正在读取能源数据…'
        return
      }
      const minutes = Math.floor(snap.hourOfDay * 60) % 1440
      const clock = [Math.floor(minutes / 60), minutes % 60].map((n) => String(n).padStart(2, '0')).join(':')
      const mw = (value) => value.toFixed(1) + ' MW'
      const values = [
        snap.scenarioName, clock, '风电 ' + mw(snap.windMW), '光伏 ' + mw(snap.solarMW),
        '化工负荷 ' + mw(snap.chemicalLoadMW), '外送 ' + mw(snap.gridExportMW),
        '储能 SOC ' + (snap.soc * 100).toFixed(0) + '%',
      ]
      const text = values.join('　·　')
      if (energy.textContent !== text) energy.textContent = text
    }

    function frameCamera(stations) {
      const aspect = root.innerWidth / Math.max(1, root.innerHeight)
      if (!stations.length) {
        // 普通全景为两侧工程面板留了空间，横屏视频模式可拉近沙盘。
        const view = { ...app.home }
        if (videoMode && aspect >= 1.3) {
          view.dist *= 0.64
          view.target = app.home.target.clone()
          view.target.y -= view.dist * 0.065
        }
        app.camTo(view, 2.2)
        return
      }
      const centers = stations.map((id) => app.stationCenter(id))
      const target = centers[0].clone().set(0, 0, 0)
      for (const point of centers) target.add(point)
      target.divideScalar(centers.length)
      const radius = Math.max(...centers.map((point) => point.distanceTo(target)))
      const field = Math.tan(app.look.camera.fov * Math.PI / 360) * Math.min(1, aspect)
      const dist = (radius + 9) / (field * 0.74)
      app.camTo({ ...app.home, target, dist }, 2.2)
    }

    function restoreSpeed() {
      if (app.speed === comparison.travelSpeed) app.speed = comparison.originalSpeed
    }

    function endComparison() {
      if (!comparison) return
      restoreSpeed()
      const originalScenario = comparison.originalScenario
      comparison = null
      if (originalScenario) app.setScenario(originalScenario)
    }

    function aimForHour(hour, seconds) {
      const now = app.sim.t
      let target = Math.floor(now / secondsPerDay) * secondsPerDay + hour * 3600
      if (target < now) target += secondsPerDay
      comparison.target = target
      comparison.originalSpeed = app.speed
      comparison.travelSpeed = Math.max(app.speed, (target - now) / seconds)
      app.speed = comparison.travelSpeed
    }

    function go(nextIndex) {
      if (!Number.isInteger(nextIndex) || nextIndex < 0 || nextIndex >= scenes.length) return getState()
      endComparison()
      index = nextIndex
      enteredAt = app.t
      const scene = scenes[index]
      advanceAt = enteredAt + scene.seconds
      title.textContent = scene.title
      body.textContent = scene.body
      highlight.textContent = scene.highlight
      card.hidden = false
      frameCamera(scene.stations)
      if (index === comparisonIndex) {
        comparison = { phase: 'day', originalScenario: app.sgls.getScenario() }
        app.setScenario('clear_windy')
        aimForHour(12.5, 2.8)
      }
      paintEnergy()
      paintControls()
      return getState()
    }

    function stop() {
      const wasActive = index >= 0
      endComparison()
      auto = false
      index = -1
      card.hidden = true
      if (wasActive) frameCamera([])
      paintEnergy()
      paintControls()
      return getState()
    }

    function setVideoMode(enabled) {
      const changed = videoMode !== Boolean(enabled)
      videoMode = Boolean(enabled)
      doc.body.classList.toggle('sgls-video-mode', videoMode)
      energy.hidden = !videoMode
      if (videoMode && index < 0) go(0)
      else if (changed) frameCamera(index >= 0 ? scenes[index].stations : [])
      paintEnergy()
      paintControls()
      return getState()
    }

    const start = () => go(0)
    const next = () => go(index + 1)
    const prev = () => go(index - 1)
    function toggleAuto() {
      if (index < 0) start()
      auto = !auto
      advanceAt = app.t + scenes[index].seconds
      paintControls()
    }

    function tick() {
      if (comparison) {
        if (app.sim.t >= comparison.target) restoreSpeed()
        if (comparison.phase === 'day' && app.t - enteredAt >= daylightHoldSeconds) {
          restoreSpeed()
          comparison.phase = 'dusk'
          // 大风场景持续到入夜，再切换到无风夜，让观众看到电池开始补缺口。
          aimForHour(20, 2)
        }
        if (comparison.phase === 'dusk' && app.sim.t >= comparison.target) {
          comparison.phase = 'night'
          app.setScenario('calm_night')
          body.textContent = '天黑又无风时，风光出力很低。电池先补缺口，电量或放电功率不够时，再从电网购电，维持化工用电。'
        }
        const snap = FS.SGLS.latestSnapshot
        const night = comparison.phase === 'night'
        if (snap && snap.scenario === (night ? 'calm_night' : 'clear_windy')) {
          const text = !night
            ? `外送 ${snap.gridExportMW.toFixed(1)} MW · ${snap.curtailmentMW > 0.05 ? '弃电预警 ' : '弃电 '}${snap.curtailmentMW.toFixed(1)} MW`
            : `储能放电 ${snap.bessDischargeMW.toFixed(1)} MW · 电网补电 ${snap.gridImportMW.toFixed(1)} MW`
          if (highlight.textContent !== text) highlight.textContent = text
        }
      }
      if (auto && app.t >= advanceAt) {
        if (index < comparisonIndex) next()
        else {
          auto = false
          paintControls()
        }
      }
      paintEnergy()
    }

    app.tour = { start, stop, go, next, prev, setVideoMode, getState }
    buttons.start.onclick = () => index < 0 ? start() : stop()
    buttons.prev.onclick = prev
    buttons.next.onclick = next
    buttons.auto.onclick = toggleAuto
    buttons.video.onclick = () => setVideoMode(!videoMode)
    doc.addEventListener('keydown', (event) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (event.target?.closest?.('input, textarea, select, [contenteditable], [role="slider"]')) return
      if (event.key === 'Escape' && (index >= 0 || videoMode)) {
        stop()
        setVideoMode(false)
      } else if (event.key === 'ArrowRight') next()
      else if (event.key === 'ArrowLeft' && index >= 0) prev()
      else if (event.code === 'Space' && !event.repeat && !event.target?.closest?.('button, a, summary')) toggleAuto()
      else return
      event.preventDefault()
    })

    if (root.__film) {
      // 录制器逐帧推进工厂时钟，字幕和能源数据使用同一时间轴。
      const step = root.__film.step
      root.__film.step = function (...args) {
        const result = step.apply(this, args)
        tick()
        return result
      }
    } else {
      const loop = () => { tick(); root.requestAnimationFrame(loop) }
      root.requestAnimationFrame(loop)
    }
    if (query.get('mode') === 'video') setVideoMode(true)
    if (query.get('tour') === '1') {
      if (index < 0) start()
      toggleAuto()
    }
    paintControls()
  }

  function ready() {
    const app = root.factory
    if (!app?.world?.st?.bess_grid || app.tour) return
    // 导览内联在 HUD 和情景控件之后，DOMContentLoaded 时可同步完成安装。
    FS.SglsControls?.tryMount()
    if (typeof app.setScenario === 'function') mount(app)
  }

  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', ready, { once: true })
  else ready()
})(typeof globalThis !== 'undefined' ? globalThis : window)
