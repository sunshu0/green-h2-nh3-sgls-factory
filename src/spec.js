// 脚手架占位规格（Issue #01）。
// 目的：让 `npm run check` 与 `npm run build` 在仓库初始阶段就能跑通，
// 同时保留「绿电 → 制氢 → 合成氨 → 外输」的四段主干结构。
// 这里所有数字都是为了让流程跑通的占位值（note 里标注"占位"），
// 真实的风光出力、电解槽组、储氢储氨、合成塔与装车参数由后续 Issue 逐项替换。
FactorySkill.define({
  id: 'green-h2-nh3-sgls-factory',
  prompt: '源网荷储一体化、风光制氢制氨并对外传输的微缩工厂',
  title: '源网荷储一体化 · 风光制氢制氨微缩工厂（脚手架）',
  // 1 token = 1 吨液氨；后续做整列槽车/储罐批量时再改 perToken。
  product: { name: '吨氨', unit: 't NH3', perToken: 1 },
  demand: { perDay: 240 },
  calendar: { shifts: 3, hoursPerShift: 8, startHour: 0 },
  sizing: { targetUtil: 0.85 },
  release: 'capacity',
  seed: 7,
  stations: [
    { id: 'electrolysis', name: '电解水制氢', machine: 'cell', ct: 290, cv: 0.04, buffer: 8,
      mtbf: 60 * 3600, mttr: 2 * 3600, input: 'power', stage: 'h2',
      note: '占位：按 240 t NH3/天 反推的电解槽组等效节拍' },
    { id: 'compression', name: '氢气压缩纯化', machine: 'cell', ct: 180, cv: 0.05, buffer: 8,
      mtbf: 24 * 3600, mttr: 1 * 3600, after: ['electrolysis'], stage: 'h2p',
      note: '占位：压缩纯化单元节拍（能力高于电解，留缓冲）' },
    { id: 'synthesis', name: '哈伯-博施合成塔', machine: 'tank', ct: 240, cv: 0.03, buffer: 6,
      mtbf: 90 * 3600, mttr: 4 * 3600, after: ['compression'], stage: 'nh3',
      note: '占位：合成回路等效停留时间' },
    { id: 'loadout', name: '液氨装车外输', machine: 'packer', ct: 120, cv: 0.08, buffer: 10,
      mtbf: 12 * 3600, mttr: 30 * 60, after: ['synthesis'], stage: 'out',
      note: '占位：装车鹤位节拍' },
  ],
  stages: {
    power: { shape: 'puck', color: '#e8b64c' },
    h2: { shape: 'can', color: '#7fb2e5' },
    h2p: { shape: 'puck', color: '#4f8fd0' },
    nh3: { shape: 'bottle', color: '#9ec8e8' },
    out: { shape: 'crate', color: '#c49a63' },
  },
})
