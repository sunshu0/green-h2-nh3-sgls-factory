#!/usr/bin/env node
/*
 * Issue #07 自定义 3D 微缩机台回归测试：wind_turbine / solar_array
 * （src/kit-wind-solar.js）
 *
 * 覆盖：
 *   1. 纯 <script> 语义：无顶层 import/export、无 </script、语法可编译、
 *      不调用 Math.random
 *   2. 无 FactorySkill.Kit 时安全跳过：空上下文与“有 FactorySkill 但没 Kit”
 *      两种情况下执行都不抛错、不注册任何机台
 *   3. 在 Node 的 vm 沙箱里按真实加载顺序执行
 *      vendor/three.bundle.js → runtime/kit.js → src/kit-wind-solar.js
 *      （提供最小 document.createElement('canvas') 桩），
 *      实例化两款机台并校验接口与尺寸（docs/architecture.md §8.5）
 *   4. 遍历 busy / idle / blocked / down / off 调用 anim(s) 与 work(0, 0.5)，
 *      不抛错、返回的坐标与所有材质数值均有限
 *   5. 联动 SGLS.latestSnapshot：有快照时仍稳定；无快照时按状态默认运行
 *   6. 动画语义：风机 busy 连续旋转、down 平滑停转并闪红；光伏灯带在
 *      down 时转为红色告警，颜色/亮度确实被动画改写
 *
 * 直接运行：node tests/kit-wind-solar.test.mjs
 * 不修改 tests/verify-all.mjs（由 Lead 统一接入）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const threePath = path.join(root, 'vendor', 'three.bundle.js');
const kitPath = path.join(root, 'runtime', 'kit.js');
const srcPath = path.join(root, 'src', 'kit-wind-solar.js');

const source = fs.readFileSync(srcPath, 'utf8');
const threeSrc = fs.readFileSync(threePath, 'utf8');
const kitSrc = fs.readFileSync(kitPath, 'utf8');

const SPEC = {
  wind_turbine: { w: 7.0, d: 7.0, h: 9.0, entry: [0, 0.9, -3.6] },
  solar_array: { w: 7.5, d: 4.5, h: 1.4, entry: [0, 0.5, -2.3] },
};
const STATES = ['busy', 'idle', 'blocked', 'down', 'off'];

/** kit.js 里 K.screenMat 需要的最小 2D context 桩，不渲染，只保证不抛错 */
function makeCanvas() {
  const ctx2d = {
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    font: '10px sans-serif',
    globalAlpha: 1,
    fillRect() {},
    clearRect() {},
    strokeRect() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    stroke() {},
    fill() {},
    fillText() {},
    strokeText() {},
    save() {},
    restore() {},
    translate() {},
    rotate() {},
    scale() {},
    measureText: () => ({ width: 0 }),
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(Math.max(1, w * h * 4)), width: w, height: h }),
    putImageData() {},
  };
  return { width: 1, height: 1, getContext: () => ctx2d, toDataURL: () => '' };
}

function makeContext() {
  const ctx = {
    console,
    performance: { now: () => 0 },
    document: {
      createElement: (tag) => (tag === 'canvas' ? makeCanvas() : {}),
      createElementNS: () => makeCanvas(),
      addEventListener() {},
      removeEventListener() {},
    },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  return ctx;
}

let cached = null;
/** 按真实加载顺序建一次沙箱；后续用例复用（node:test 顶层用例顺序执行） */
function runtime() {
  if (cached) return cached;
  const ctx = makeContext();
  vm.runInContext(threeSrc, ctx, { filename: threePath });
  assert.ok(ctx.THREE, 'vendor/three.bundle.js 应挂载全局 THREE');
  vm.runInContext(kitSrc, ctx, { filename: kitPath });
  assert.ok(ctx.FactorySkill && ctx.FactorySkill.Kit, 'runtime/kit.js 应挂载 FactorySkill.Kit');
  vm.runInContext(source, ctx, { filename: srcPath });
  cached = ctx;
  return ctx;
}

function build(name) {
  const K = runtime().FactorySkill.Kit;
  return K.build(name, { color: '#ece6d8', accent: '#2e7d83', seed: 13, batch: 1 });
}

function liveGroups(g) {
  const out = [];
  g.traverse((o) => {
    if (o.userData && o.userData.live) out.push(o);
  });
  return out;
}

/** 旋转组里 |rotation.z| 最大的那个（风机轮毂） */
function maxSpin(g) {
  let best = 0;
  for (const o of liveGroups(g)) best = Math.max(best, Math.abs(o.rotation.z));
  return best;
}

function findMaterial(g, pred) {
  let found = null;
  g.traverse((o) => {
    if (found || !o.isMesh || !o.material) return;
    if (pred(o.material)) found = o.material;
  });
  return found;
}

function assertFiniteVec(v, where) {
  assert.ok(v && typeof v === 'object', `${where} 应返回 Vector3`);
  for (const k of ['x', 'y', 'z']) assert.ok(Number.isFinite(v[k]), `${where}.${k} 不是有限数：${v[k]}`);
}

test('源码可作为普通 <script> 执行：无顶层 import/export、无 </script、语法合法', () => {
  const moduleLines = source
    .split(/\r?\n/)
    .filter((line) => /^\s*(?:import|export)\b/.test(line));
  assert.deepEqual(moduleLines, [], `src/kit-wind-solar.js 含顶层 import/export：\n${moduleLines.join('\n')}`);
  assert.ok(!/<\/script/i.test(source), 'src/*.js 不得出现 </script 字样');
  assert.ok(!/Math\.random\s*\(/.test(source), '机台动画不得调用 Math.random()');
  assert.doesNotThrow(() => new vm.Script(source, { filename: srcPath }));
});

test('无 FactorySkill.Kit 时安全跳过（空上下文 / 仅有 FactorySkill）', () => {
  const empty = makeContext();
  assert.doesNotThrow(() => vm.runInContext(source, empty, { filename: srcPath }));
  assert.ok(!empty.FactorySkill || !empty.FactorySkill.Kit, '空上下文不应产生 Kit');

  const bare = makeContext();
  bare.FactorySkill = {};
  assert.doesNotThrow(() => vm.runInContext(source, bare, { filename: srcPath }));
  assert.ok(!bare.FactorySkill.Kit, '没有 Kit 时不应注册任何机台');
});

test('在 vm 中按真实顺序加载 three + kit + 自定义机台，并注册两款机台', () => {
  const ctx = runtime();
  const K = ctx.FactorySkill.Kit;
  assert.equal(typeof K.def, 'function');
  for (const name of Object.keys(SPEC)) {
    assert.ok(K.has(name), `应注册机台 ${name}`);
    assert.ok(K.machines[name], `K.machines.${name} 应存在`);
  }
});

test('实例化两款机台：尺寸、entry、work、anim 均符合 §8.5 契约', () => {
  for (const [name, dim] of Object.entries(SPEC)) {
    const m = build(name);
    assert.ok(m && m.g && m.g.isObject3D, `${name} 应返回 THREE.Group`);
    assert.equal(m.kind, 'side', `${name} 应为 side 机台`);
    assert.equal(m.w, dim.w, `${name} 宽度不符`);
    assert.equal(m.d, dim.d, `${name} 进深不符`);
    assert.equal(m.h, dim.h, `${name} 高度不符`);
    assertFiniteVec(m.entry, `${name}.entry`);
    assert.equal(m.entry.x, dim.entry[0]);
    assert.equal(m.entry.y, dim.entry[1]);
    assert.equal(m.entry.z, dim.entry[2]);
    assert.equal(typeof m.work, 'function');
    assert.equal(typeof m.anim, 'function');
    assertFiniteVec(m.work(0, 0.5), `${name}.work(0, 0.5)`);
    assert.ok(m.g.children.length > 0, `${name} 场景组不应为空`);
  }
});

test('anim 在五种状态与有/无 latestSnapshot 下都不抛错，材质数值有限', () => {
  const ctx = runtime();
  for (const name of Object.keys(SPEC)) {
    const m = build(name);

    // 无 snapshot：默认运行
    for (const state of STATES) {
      for (let f = 0; f < 12; f++) {
        assert.doesNotThrow(() => m.anim({ state, p: f / 12, t: f * 0.37, dt: 0.12, busy: state === 'busy', k: 0, n: 1 }));
      }
      assertFiniteVec(m.work(0, 0.5), `${name}.work(0, 0.5) @${state}`);
    }

    // 有 snapshot：联动容量因子
    ctx.FactorySkill.SGLS = { latestSnapshot: { windCapacityFactor: 0.9, solarCapacityFactor: 0.45 } };
    for (const state of STATES) {
      assert.doesNotThrow(() => {
        for (let f = 0; f < 10; f++) m.anim({ state, p: 0, t: 10 + f * 0.2, dt: 0.2, busy: state === 'busy', k: 1, n: 2 });
      });
    }
    m.g.traverse((o) => {
      if (!o.isMesh || !o.material) return;
      for (const mat of Array.isArray(o.material) ? o.material : [o.material]) {
        if (mat.emissiveIntensity != null) assert.ok(Number.isFinite(mat.emissiveIntensity), `${name} 材质发光强度非有限数`);
        if (mat.emissive) {
          for (const ch of ['r', 'g', 'b']) assert.ok(Number.isFinite(mat.emissive[ch]), `${name} 材质的 emissive.${ch} 非有限数`);
        }
      }
    });
    delete ctx.FactorySkill.SGLS;
  }
});

test('wind_turbine：busy 连续旋转，down 平滑停转，航空灯闪烁', () => {
  const m = build('wind_turbine');
  // 先取初始状态（强度 0.5）的航空灯材质，避免被后续 anim 改写
  const beacon = findMaterial(m.g, (mat) => mat.emissive && mat.emissive.r > 0.5 && mat.emissive.g < 0.4 && mat.emissiveIntensity === 0.5);
  assert.ok(beacon, '应存在红色航空障碍灯材质（初始强度 0.5）');

  // busy：连续帧转角单调增加（不跳变）
  const start = maxSpin(m.g);
  for (let f = 0; f < 20; f++) m.anim({ state: 'busy', p: 0, t: f * 0.25, dt: 0.25, busy: true, k: 0, n: 1 });
  const spun = maxSpin(m.g);
  assert.ok(spun > start + 0.2, `busy 时轮毂应旋转，实际 ${start} → ${spun}`);

  // down：减速后停转
  for (let f = 0; f < 80; f++) m.anim({ state: 'down', p: 0, t: 20 + f * 0.2, dt: 0.2, busy: false, k: 0, n: 1 });
  const a = maxSpin(m.g);
  m.anim({ state: 'down', p: 0, t: 40, dt: 0.2, busy: false, k: 0, n: 1 });
  const b = maxSpin(m.g);
  assert.ok(Math.abs(b - a) < 0.01, `down 后应基本停转，实际两帧差 ${Math.abs(b - a)}`);

  // 航空灯：down 时按 t 闪烁（亮 / 灭 两档）
  m.anim({ state: 'down', p: 0, t: 0.25, dt: 0.1, busy: false, k: 0, n: 1 }); // sin(1.8) > 0
  const on = beacon.emissiveIntensity;
  m.anim({ state: 'down', p: 0, t: 0.5, dt: 0.1, busy: false, k: 0, n: 1 }); // sin(3.6) < 0
  const off = beacon.emissiveIntensity;
  assert.ok(Number.isFinite(on) && Number.isFinite(off), '航空灯强度应为有限数');
  assert.ok(on > 1 && off < 1, `down 时红色航空灯应闪烁，实际 on=${on} off=${off}`);
});

test('solar_array：出力灯带随状态脉冲，down 时转红色告警', () => {
  const m = build('solar_array');
  const glow = findMaterial(m.g, (mat) => mat.emissive && mat.emissive.g > 0.5 && mat.emissiveIntensity === 1.2);
  assert.ok(glow, '应存在 K.unique 出力灯带材质（初始强度 1.2）');

  // busy + 快照：维持青绿/金黄脉冲，强度为正
  const ctx = runtime();
  ctx.FactorySkill.SGLS = { latestSnapshot: { windCapacityFactor: 0.4, solarCapacityFactor: 0.7 } };
  for (let f = 0; f < 15; f++) m.anim({ state: 'busy', p: 0, t: f * 0.3, dt: 0.3, busy: true, k: 0, n: 1 });
  assert.ok(glow.emissiveIntensity > 0, `busy 时灯带应亮，实际 ${glow.emissiveIntensity}`);

  // down：灯带变红
  for (let f = 0; f < 10; f++) m.anim({ state: 'down', p: 0, t: 5 + f * 0.2, dt: 0.2, busy: false, k: 0, n: 1 });
  assert.ok(glow.emissive.r > glow.emissive.g, `down 时灯带应转红，实际 rgb=(${glow.emissive.r},${glow.emissive.g},${glow.emissive.b})`);

  // 夜间（容量因子 0）：低亮休眠，不抛错
  ctx.FactorySkill.SGLS = { latestSnapshot: { windCapacityFactor: 0.1, solarCapacityFactor: 0 } };
  assert.doesNotThrow(() => {
    for (let f = 0; f < 12; f++) m.anim({ state: 'busy', p: 0, t: 8 + f * 0.25, dt: 0.25, busy: true, k: 0, n: 1 });
  });
  delete ctx.FactorySkill.SGLS;
});
