// Shared by the scripts: load a spec file and the DES engine in a sandbox.
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
const here = path.dirname(fileURLToPath(import.meta.url))
export function loadSpecFile(specPath) {
  const ctx = { console }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  vm.runInContext(fs.readFileSync(path.join(here, '../runtime/des.js'), 'utf8'), ctx)
  // 文档 §8.2：Node 无头运行的加载顺序是 des.js → sgls-energy.js → spec.js。
  // 文件不存在时跳过，保证 Issue #1 的旧 spec 仍可跑（文档 §8.7）。
  const energyPath = path.join(here, '../src/sgls-energy.js')
  if (fs.existsSync(energyPath)) {
    vm.runInContext(fs.readFileSync(energyPath, 'utf8'), ctx, { filename: energyPath })
  }
  let spec = null
  ctx.FactorySkill.define = (s) => { spec = s }
  vm.runInContext(fs.readFileSync(specPath, 'utf8'), ctx, { filename: specPath })
  if (!spec) throw new Error('the spec file must call FactorySkill.define({...})')
  const plan = ctx.FactorySkill.plan(spec)
  return { FS: ctx.FactorySkill, spec, plan }
}
