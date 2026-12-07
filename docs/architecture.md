# 源网荷储 × 风光制氢制氨 × 对外传输 —— 工程参数基线与拓扑架构

> 文档编号：Issue #2（对应仓库 `sunshu0/green-h2-nh3-sgls-factory`）
> 版本：v1.0 · 状态：基线冻结（后续 Issue 如需改动数值，必须先改本文并在提交信息里注明"基线变更"）
> 适用规范：`skills/factory-skill/SKILL.md` 与 `references/{des,kit,look,process}.md`
> 上游依赖：Issue #1（脚手架、`runtime/*` 运行时、`scripts/check.mjs`、`scripts/build.mjs`）
> 下游消费：Issue #3~#16（能量模型、DES 规格、3D 机台、场站布局、中文 HUD、交互、打包与验收）

本文是该仿真工厂**唯一的工程参数来源**。所有代码（`src/sgls-energy.js`、`src/spec.js`、`src/kit-sgls.js`）都必须从本文抄数，
不得在代码里另写一套裸数值；本文的每一张表和每一次折算都能被 `node scripts/check.mjs` 复算。

---

## 0. 阅读顺序与符号约定

| 符号 | 含义 | 取值/单位 |
|---|---|---|
| `daySec` | 一个生产日的生产秒数 = 班次 × 每班小时 × 3600 | 3 × 8 × 3600 = **86 400 s** |
| `perToken` | 1 个 token 代表的成品量 | **0.5 t NH₃** |
| `tokRate` | token 消耗速率 | 240 token/day = 2.778×10⁻³ token/s |
| `takt` | 每吨成品节拍 = `daySec / perDay` | 720 s |
| `taktToken` | 每 token 节拍 = `daySec / (perDay / perToken)` | **360 s** |
| `ct` | 单台机器处理 1 个 token（或 1 个 batch）的循环时间，秒 | 各工位不同 |
| `A` | 可用率 = MTBF / (MTBF + MTTR) | 0.98 ~ 0.998 |
| `targetUtil` | 规划利用率，用于 sizing 规则 | **0.85** |
| `rateIn` | 工位必须"开工"的 token 速率 = `tokRate / 下游 yield 连乘` | token/s |

**单位纪律**：功率用 MW，日电量用 MWh，单耗用 kWh/kg 或 MWh/t，质量用 t，时间用 s。
本文所有"日均"均按 365 天算术平均，不做季节性修正（季节性由 `src/sgls-energy.js` 的日系数表达）。

---

## 1. 一页摘要（设计基线）

| 维度 | 基线 | 依据/折算 |
|---|---|---|
| 产品与产能 | 绿氨 **120 t/day**（发运口径），3 班 × 8 h 连续运行 | 化工装置默认三班连续，`references/process.md` Calendar 一节 |
| DES token | **1 token = 0.5 t NH₃**，240 token/day，takt 360 s/token | 落在规范要求的"5 s ~ 2 h 一个 token"区间中段，见 §5.1 |
| 电负荷 | 化工线综合平均 **58.0 MW**（1391.9 MWh/day，11.60 MWh/t NH₃） | 见 §3.2 分解表，五项求和 |
| 源 | 风电 **120 MW**（20 × 6 MW）+ 光伏 **80 MWp**（AC 66.7 MW） | 见 §2 |
| 储 | BESS **40 MW / 80 MWh**；高压球罐 **800 m³ @22 MPa**；液氨罐 **2000 m³** | 见 §4 |
| 网 | 110 kV 升压站 2 × 90 MVA；外送 ≤ **60 MW**，下网 ≤ **50 MW** | 见 §4.4 |
| 受端 | 外部工业园区基线 **日间 30 MW / 夜间 18 MW**（系数 0.5~1.2） | 见 §4.5 |
| 年平均电量 | 风光合计 **1501.4 MWh/day**（62.56 MW）vs 化工 1392 MWh/day | 年利用小时折算，见 §2.3 |
| 绿电自给率 | 典型日 **99.8%**（下网 3.2 MWh）；大风日 100% 且外送 1224 MWh | 见 §4.6 典型日调度账 |
| DES 设备产能 | capacity 模式 **150 t/day（125%）**，takt 模式 **120 t/day（100%）** | `check.mjs` 5 个生产日实跑，见 §6.4 |
| 瓶颈 | **电解水制氢厂房**（capacity 模式 busy+down 100%） | 同上 |

---

## 2. 源（Source）

### 2.1 风电场

| 项目 | 取值 | 依据/折算 |
|---|---|---|
| 装机 | 120 MW = **20 台 × 6 MW** | 主流陆上 6 MW 级别机组；20 台便于在 DES 中一台一 server |
| 年利用小时 | **3500 h** | 三北/沿海优良风区 3200~3800 h 的中间取值 |
| 容量系数 | CF = 3500 / 8760 = **39.95% ≈ 40.0%** | — |
| 年发电量 | 120 MW × 3500 h = **420 GWh** | — |
| 日均发电 | 420 GWh / 365 = **1150.7 MWh/day**，折 47.95 MW 平均出力 | 1150.7 / 24 = 47.95 |
| 单机可用率 | MTBF 2000 h / MTTR 36 h → A = **0.982** | `references/process.md` 自动化设备档 |
| 昼夜特性 | 夜间（18:00–06:00）出力偏高约 1.10~1.16 倍日均，日间（09:00–15:00）低至 0.82~0.88 倍 | 陆上风"夜强日弱"，与光伏天然互补 |

**单机节拍折算**：一个风电脉冲 = 4.795 MWh（§5.2），一台 6 MW 机组在额定出力下产出 1 个脉冲需
`4.795 MWh ÷ 6 MW = 0.799 h = 2877 s`，即 `ct(wind_gen) = 2877 s`。
20 台满发时 20 × 86400 / 2877 = 600.6 token/day（295 t/day 等效）。在 `release: 'takt'`（线体严格按 240 token/day 走）
模式下实测 `busy` = **40%**，正好等于容量系数——这不是巧合，是把 CF 显式映射到设备利用率上的设计；
`release: 'capacity'` 模式下线体跑到约 300 token/day，`busy` 相应升到 **50%**。

> **DES 语义提示**：风电/光伏工位的 `blocked`（琥珀色）表示"资源侧没有脉冲可发"（无风/夜间），
> **不是弃风弃光**。真正的弃电由 `src/sgls-energy.js` 的 `curtailedMWh` 计量，HUD 分开显示。

### 2.2 光伏阵列

| 项目 | 取值 | 依据/折算 |
|---|---|---|
| 直流装机 | **80 MWp** | — |
| DC/AC 配比 | **1.2**，交流额定 80000 / 1.2 = **66.7 MWac** | 现代地面电站 1.1~1.3 |
| 年利用小时（按直流） | **1600 h** | 西北/华北优良资源区 1500~1750 h |
| 年发电量 | 80 MWp × 1600 h = **128 GWh** | — |
| 日均发电 | **350.7 MWh/day**，折 14.61 MW 平均出力 | 350.7 / 24 |
| 容量系数 | 1600 / 8760 = **18.3%** | — |
| 出力曲线 | 06:00–18:30 钟形（`sin^1.6` 型），正午 12:00–13:00 达峰，日均峰值 **42.3 MWac** | 年均日的晴空曲线，非极限晴日 |
| 可用率 | MTBF 8000 h / MTTR 48 h → A = **0.994** | 逆变器+组串 |

**阵列分块**：80 MWp 分 **8 块 × 10 MWp**（每块 8.33 MWac），一台阵列 = 一个 `solar_array` 机台。
一个光伏脉冲 = 1.461 MWh（§5.2），`ct(solar_gen) = 1.461 MWh ÷ 8.33 MW = 0.1754 h = 631 s`。
8 块满发 8 × 86400 / 631 = 1095 token/day；`takt` 模式实测 `busy` = **22%**，
`capacity` 模式随线体产量上浮到 **27%~32%**。

### 2.3 风光互补与合成出力

| 时段 | 风电段均 MW | 光伏段均 MW | 合成段均 MW | 化工 MW | 净潮流 |
|---|---|---|---|---|---|
| 00–03 | 54.6 | 0 | 54.6 | 58 | 缺 3.5（BESS 放电） |
| 04–07 | 48.3 | 5.0 | 53.4 | 58 | 缺 4.6（BESS 放电） |
| 08–11 | 40.4 | 33.5 | 73.9 | 58 | 余 15.9（充电） |
| 12–15 | 41.5 | 38.1 | 79.6 | 58 | 余 21.6（满充后外送） |
| 16–19 | 49.4 | 11.0 | 60.4 | 58 | 余 2.4 转缺 |
| 20–23 | 53.5 | 0 | 53.5 | 58 | 缺 4.5（BESS 放电） |

**结论**：白天光伏补上风电的日间低谷，08:00–17:00 净余 1~24 MW（正午 h12 峰值 23.9 MW）；
夜间 00:00–06:00 缺 3~8 MW，正好落在 BESS 40 MW 功率、80 MWh 能量的能力包线内。
互补性由本文的 24 点曲线（`windShape[24]` + `solarShape(h)`）显式表达，`src/sgls-energy.js` 直接引用。

---

## 3. 荷（Load）：风光制氢制氨化工产线

### 3.1 化学计量自洽核算

Haber-Bosch：**N₂ + 3H₂ → 2NH₃**

摩尔质量（IUPAC 2021）：H = 1.008，N = 14.007，H₂ = 2.016，N₂ = 28.014，NH₃ = **17.031 g/mol**

```
1 t NH₃ = 1000 kg ÷ 17.031 g/mol = 58.72 kmol NH₃
H₂ 需求 = 58.72 × 1.5 = 88.08 kmol × 2.016 kg/kmol = 177.6 kg
N₂ 需求 = 58.72 × 0.5 = 29.36 kmol × 28.014 kg/kmol = 822.4 kg
质量闭合：177.6 + 822.4 = 1000.0 kg ✓
```

工程取值（含少量过量以保证转化率）：**1 t NH₃ ≈ 178 kg H₂ + 824 kg N₂ = 1002 kg**，
多出的 2 kg 为 N₂ 过量 0.2%（提高单程转化率），在弛放气中回收，不进入产品。
**与任务书口径一致（178 / 824）**；本文后续一律用 178 与 822.4 两个数，分别用于设计取值与精确核算。

| 指标 | 发运口径 120 t/day | 合成口径 121.2 t/day |
|---|---|---|
| NH₃ | 120.0 t/day | 121.2 t/day（见下方 yield 连乘） |
| H₂ 需求 | 21.36 t/day（890 kg/h） | **21.57 t/day（899 kg/h）** |
| N₂ 需求 | 98.69 t/day（4.11 t/h） | **99.68 t/day（4.15 t/h）** |
| 合成气总量 | — | 121.2 t NH₃ 对应 21.57 + 99.68 = 121.25 t 原料 |

**yield 连乘**：`h2_storage 0.998 × haber_bosch 0.995 × nh3_storage 0.997 = 0.99003`。
要发运 120 t/day，合成段必须产出 `120 / 0.99003 = 121.2 t/day`。DES 的 sizing 会自动把这段损失
摊到上游每一站的 `rateIn` 上（`runtime/des.js` 的 yield 链），本文的 sizing 验算也照此计算。

### 3.2 电负荷分解（五项求和 = 58.0 MW）

| 单元 | 单耗 | 基准量 | 日电量 | 平均功率 |
|---|---|---|---|---|
| 电解水制氢（ALK+PEM 混配） | **52 kWh/kg H₂** | 21.57 t H₂ | 1121.6 MWh | **46.73 MW** |
| H₂ 纯化 + 多级压缩（3→22 MPa） | 2.0 kWh/kg H₂ | 21.57 t H₂ | 43.1 MWh | 1.80 MW |
| 深冷空分制氮（含 2.0 MPa 压缩） | **0.45 kWh/kg N₂** | 99.68 t N₂ | 44.85 MWh | 1.87 MW |
| 合成回路压缩 + 冷冻液化（-33 ℃） | **1.05 MWh/t NH₃** | 121.2 t NH₃ | 127.3 MWh | 5.30 MW |
| 公用工程（循环水、空冷、除盐水、照明、仪控） | — | — | 55.0 MWh | 2.29 MW |
| **合计** | **11.60 MWh/t（发运口径）** | | **1391.9 MWh/day** | **57.99 ≈ 58.0 MW** |

验算：1121.6 + 43.1 + 44.9 + 127.3 + 55.0 = **1391.9 MWh/day**；除 24 = **57.99 MW**；
除 120 t = **11.60 MWh/t NH₃**（与任务书"综合化工平均电负荷 58~65 MW"的下沿一致，取 58 MW）。

**电解槽汇总**：**12 台 × 5 MW = 60 MW** 名义装机（单模组按 1000 Nm³/h H₂ ≈ 90 kg/h 计，
899 kg/h 需求约需 10 台；sizing 公式给出 11.12，取整 12 台），
为平均负荷 46.73 MW 的 **128%**（sizing 余量，用于风光大发时段超产与检修轮换）。

### 3.3 产能、节拍与 token 的对应

```
120 t/day ÷ 24 h           = 5.00 t NH₃/h
5.00 t/h  ÷ 0.5 t/token    = 10 token/h
3600 s/h  ÷ 10 token/h     = 360 s/token   ← taktToken
86400 s/day ÷ 240 token    = 360 s/token   ✓ 两算法一致
```

| 量 | 值 | 说明 |
|---|---|---|
| 每小时 token | 10 | — |
| 每小时 H₂ | 890 kg | 10 × 89 kg |
| 每小时 N₂ | 4.11 t | 10 × 411 kg |
| 每小时 NH₃ | 5.00 t | 10 × 0.5 t |
| 单个 token 电解电耗 | 4.625 MWh | 89 kg × 52 kWh/kg |
| 单个 token 化工总电耗 | **5.800 MWh** | 11.60 MWh/t × 0.5 t |

---

## 4. 储（Storage）、网（Grid）与对外传输

### 4.1 电化学储能电站（BESS）

| 项目 | 取值 | 依据/折算 |
|---|---|---|
| 额定功率 / 容量 | **40 MW / 80 MWh**（2 h 系统） | 风光装机 200 MW 的 20%，行业 10%~25% 配置区间 |
| 单程效率 | **94%**，往返 **88.4%** | 磷酸铁锂 PCS + 变压器综合 |
| SOC 安全区间 | **10% ~ 90%**（可用 64 MWh） | 防过充过放的工程惯例 |
| 初始 SOC | **50%**（40 MWh） | 便于首帧即有双向裕度 |
| 等效 token | 80 MWh ÷ 5.800 MWh/token = **13.8 token**（6.9 t NH₃ 的电量） | — |
| 调频响应 | < 200 ms；日循环 ≤ 2 次 | 兼顾调频与削峰填谷 |

**典型日实测循环**（§4.6）：充 68.1 MWh / 放 56.4 MWh / 损耗 7.7 MWh，SOC 在 10%~90% 之间往返一次，
日等效 0.85 次满循环——低于 2 次上限，寿命可预期。

### 4.2 高压球罐储氢缓冲

| 层级 | 容积/压力 | 储氢量 | 折算 |
|---|---|---|---|
| 高压球罐组 | **4 × 200 m³ @ 22 MPa**（合计 800 m³） | **≈ 10 t H₂** | 22 MPa/25 ℃ 下 H₂ 密度 ≈ 12.5 kg/m³；10 t ÷ 899 kg/h ≈ **11.1 h** 产量 |
| 中压缓冲球罐 | 2 × 200 m³ @ 2.5 MPa | ≈ 0.8 t | 吸收电解槽快变，削平压缩机启停 |
| DES 在线缓冲 | `buffer: 48` token | 48 × 89.9 kg = **4.3 t** | ≈ 4.8 h，是球罐组中"参与连续流"的那部分 |

**设计意图**：球罐组总容量（11 h）远大于 DES 在线缓冲（4.8 h），差额是跨日/跨天气调节能力，
在 `src/sgls-energy.js` 中以 `h2StockT` 单独记账，不进入 DES 的 token 流（DES 只模拟连续生产段）。

### 4.3 低温液氨储罐

| 项目 | 取值 | 依据/折算 |
|---|---|---|
| 罐型 | **2 × 1000 m³ 常压双壁罐，-33.3 ℃** | 常压储运缓冲，符合液氨常温压力储运惯例 |
| 密度 | 682 kg/m³（-33.3 ℃ 饱和液） | 2000 m³ × 0.682 = **1364 t** |
| 折算天数 | 1364 / 120 = **11.4 天** | 含 2 天安全库存 + 槽车/管道发运节奏 |
| DES 在线缓冲 | `buffer: 40` token = **20 t** ≈ 4 h | — |

### 4.4 电网（Grid）

| 项目 | 取值 | 说明 |
|---|---|---|
| 集电电压 | 35 kV（风/光集电线路） | — |
| 升压站 | **110 kV，2 × 90 MVA 主变**，2 回出线 | 2 台主变对应 DES 的 `bess_grid` 2 台汇集单元 |
| 预留 | 220 kV 升压至区域变（远期扩建） | 本期不建模，仅在文档登记 |
| 外送上限 | **60 MW** | 110 kV 线路 + 主变 N-1 约束 |
| 下网补电上限 | **50 MW** | 受端电网调度协议 |
| 功率因数 | 0.95（超前/滞后可调） | 由 BESS 提供无功支撑 |

**单台汇集单元节拍**：一个汇流脉冲 = 6.256 MWh（= 4.795 风 + 1.461 光，§5.2），
按单台 60 MW 通道计，`ct(bess_grid) = 6.256 MWh ÷ 60 MW = 0.1043 h = 375 s`；
2 台合计 120 MW 通道，覆盖风光同时出力峰值（120 MW 风电满发 + 66.7 MW 光伏 = 186.7 MW 的理论极值
需 BESS 与限发协同，见 §4.6 大风日）。

### 4.5 对外传输与受端

| 通道 | 参数 | 说明 |
|---|---|---|
| 绿氨槽车 | **25 t/车**，日 4.8 车（120 t ÷ 25 t） | 单鹤位，单车 3 h（含质检、计量、过磅） |
| 液氨管道 | 4 t/h（可调） | 备用于园区直供，DES 不计入 token 流 |
| 绿电外送 | ≤ 60 MW | 计量关口径 110 kV 出线 |
| 受端园区基线 | **日间（06–18）30 MW / 夜间 18 MW**，可调系数 **0.5 ~ 1.2** | 外送调度的目标曲线，不保证全额满足 |

### 4.6 典型日与大风日调度账（24 点，已闭合）

调度优先级（`src/sgls-energy.js` 必须按此实现，顺序不可调换）：

1. 化工负荷（刚性，最低可降至 60% 再报警）
2. BESS 充电（SOC < 90%）
3. 园区外送（目标 = 基线 × 系数，不超过 60 MW）
4. 电网外送（≤ 60 MW）
5. 弃风弃光（以上都消化不了的部分）

缺电时反向：BESS 放电（SOC > 10%）→ 下网（≤ 50 MW）→ 化工降负荷 → 报警。

**典型日（年均风电日）**

| 时段 | gen MWh | 充电 | 放电 | 外送 | 下网 | 弃电 | 段末 SOC |
|---|---|---|---|---|---|---|---|
| 00–03 | 218 | 0 | 14 | 0 | 0 | 0 | 32% |
| 04–07 | 213 | 1 | 16 | 0 | 3 | 0 | 11% |
| 08–11 | 296 | 64 | 0 | 0 | 0 | 0 | 86% |
| 12–15 | 319 | 4 | 0 | 83 | 0 | 0 | 90% |
| 16–19 | 242 | 0 | 8 | 18 | 0 | 0 | 79% |
| 20–23 | 214 | 0 | 18 | 0 | 0 | 0 | 55% |
| **日合计** | **1501.4** | **68.1** | **56.4** | **100.9** | **3.2** | **0** | — |

能量闭合校验：

```
发电 1501.4 + 下网 3.2 = 1504.6 MWh
化工 1392.0 + 外送 100.9 + 储能损耗 7.7 + 电池净存 4.0 = 1504.6 MWh  ✓
绿电自给率 = 1 - 3.2 / 1392 = 99.8%
```

**大风日（风电取年均 2.0 倍、光伏 1.1 倍，压力工况）**

| 指标 | 典型日 | 大风日 |
|---|---|---|
| 发电 | 1501.4 MWh | **2687.1 MWh**（风 2301.4 + 光 385.8） |
| 化工消纳 | 1392.0 | 1392.0 |
| 外送 | 100.9 | **1224.2**（10:00–16:00 触顶 60 MW） |
| 下网 | 3.2 | 0 |
| 弃风弃光 | 0 | **36.9** |
| 储能 | 充 68.1 / 放 56.4 | 充 34.0 / 放 0（SOC 50%→90%） |
| 损耗 | 7.7 | 2.0 |

闭合校验：2687.1 = 1392 + 1224.2 + 36.9 + 2.0 + 32.0（电池净存）✓

**结论**：外送 60 MW 上限与 BESS 80 MWh 容量在大风日同时触顶，此时必须弃电 36.9 MWh——
这是"源网荷储"设计里最有说服力的一帧 HUD 画面，也是 Issue #12 交互场景"大风日"的验收画面。

---

## 5. Token 体系与换算规则

### 5.1 为什么取 1 token = 0.5 t NH₃

`factory-skill` 硬约束：**一个 token 的产出间隔必须落在 5 s ~ 2 h**（`SKILL.md` "Pick the token"）。
取整吨做 token 时 takt = 720 s（12 min），取 0.1 t 时 takt = 72 s；两者都在区间内。

选 **0.5 t** 的理由：

| 候选 | takt/token | 120 t/day 时 token 数 | 评价 |
|---|---|---|---|
| 1 t | 720 s | 120 | 可用，但 3D 画面里氨流太稀，缓冲与堵料看不出来 |
| **0.5 t（选定）** | **360 s** | **240** | 画面密度足够，同时 batch=50 的槽车装车仍然显得"重" |
| 0.1 t | 72 s | 1200 | token 太多，InstancedMesh 数量上升且 takt 逼近下限 |

`perToken: 0.5` 与 `demand.perDay: 120`（吨）配合，`runtime/des.js` 会算出
`takt = 86400 / 120 = 720 s`（每吨）、`taktToken = 360 s`（每 token），HUD 用 `perToken` 把 token 乘回吨。

### 5.2 token 能量当量（能量账的唯一桥）

由 §4.6 典型日实测（已闭合）反算，每个**产品 token** 对应的能量：

| 分量 | MWh/token | 含义 |
|---|---|---|
| 风电脉冲 | **4.795** | 1150.7 MWh/day ÷ 240 |
| 光伏脉冲 | **1.461** | 350.7 MWh/day ÷ 240 |
| （小计）汇流脉冲 | **6.256** | 4.795 + 1.461，即 `bess_grid` 每周期汇聚的能量 |
| 下网补电 | 0.013 | 3.2 MWh/day ÷ 240 |
| 外送 | 0.420 | 100.9 MWh/day ÷ 240 |
| 储能损耗 | 0.032 | 7.7 MWh/day ÷ 240 |
| 电池净存 | 0.017 | 4.0 MWh/day ÷ 240 |
| **化工消纳** | **5.800** | 1392 MWh/day ÷ 240 ✓ |

闭合：4.795 + 1.461 + 0.013 = 6.269 = 5.800 + 0.420 + 0.032 + 0.017 ✓

> 这组常数是**唯一**把"DES 的 token 流"和"energy 状态机的功率流"对齐的口径。
> `src/sgls-energy.js` 导出为 `SGLS.energyPerToken`，HUD 与 `check.mjs` 都用它换算，不得另写。

### 5.3 `stages` 定义与调色板

| stage | 形状 `shape` | 颜色 | 出现位置 | 语义 |
|---|---|---|---|---|
| `energy_pulse` | `puck` | `#e8b64c` 琥珀黄 | wind_gen / solar_gen / bess_grid | 绿电脉冲 |
| `h2_bundle` | `can` | `#7fb2e5` 氢蓝 | electrolyzer / h2_storage | 氢束（89 kg） |
| `n2_cylinder` | `bottle` | `#9fb3c8` 氮灰蓝 | asu_n2 | 氮瓶（411 kg） |
| `nh3_drum` | `can` | `#a9d6e8` 液氨浅青 | haber_bosch / nh3_storage | 氨桶（0.5 t） |
| `nh3_out` | `crate` | `#c49a63` 木箱棕 | outbound_export | 发运件 |

配色遵循 `references/look.md`：产品色只从 `stages` 来，机台一律奶油白 + 每站一个 accent，
绿色人行道、黄色地坪线、石墨色输送带由 `runtime/world.js` 统一给出，不在 spec 里覆写。

---

## 6. 九大工位的 DES 参数表与 sizing 验算

### 6.1 参数总表

> `servers` 一栏：`公式值` 是 `CEIL(need / targetUtil)`；`实装` 是场景里真正建造的机台数。
> 只有 `wind_gen` 与 `solar_gen` 用"实装"，因为它们按**装机**而不是按需求定容（见 §6.3 说明）。

| # | id | 中文名 | 机台 `machine` | ct (s) | cv | batch | perMachine | buffer | MTBF (h) | MTTR (h) | A | yield | 公式值 → 实装 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `wind_gen` | 风电汇集发电单元 | `wind_turbine` | 2877 | 0.15 | 1 | 1 | 24 | 2000 | 36 | 0.982 | 1.000 | 9.67 → **20** |
| 2 | `solar_gen` | 光伏阵列发电单元 | `solar_array` | 631 | 0.04 | 1 | 1 | 24 | 8000 | 48 | 0.994 | 1.000 | 2.10 → **8** |
| 3 | `bess_grid` | 储能调频与电网升压汇流站 | `grid_substation` | 375 | 0.02 | 1 | 1 | 16 | 5000 | 12 | 0.998 | 1.000 | 1.24 → **2** |
| 4 | `electrolyzer` | 电解水制氢厂房（ALK/PEM） | `electrolyzer_unit` | 3330 | 0.03 | 1 | 1 | 8 | 2000 | 24 | 0.988 | 1.000 | 11.12 → **12** |
| 5 | `h2_storage` | 氢气纯化压缩与高压储氢球罐 | `h2_sphere_tank` | 320 | 0.05 | 1 | 1 | 48 | 2000 | 24 | 0.988 | 0.998 | 1.07 → **2** |
| 6 | `asu_n2` | 深冷空分制氮单元（N₂ 支路） | `asu_tower` | 480 | 0.02 | 1 | 1 | 24 | 6000 | 48 | 0.992 | 1.000 | 1.59 → **2** |
| 7 | `haber_bosch` | 哈伯-博施合成氨反应塔与冷凝 | `haber_reactor` | 240 | 0.03 | 1 | 1 | 24 | 6000 | 72 | 0.988 | 0.995 | 0.80 → **1** |
| 8 | `nh3_storage` | 低温液氨储罐与质检稳压 | `nh3_cryo_tank` | 220 | 0.03 | 1 | 1 | 40 | 4000 | 24 | 0.994 | 0.997 | 0.73 → **1** |
| 9 | `outbound_export` | 对外传输枢纽（**单汇点 sink**） | `export_terminal` | 10800 | 0.10 | **50** | 1 | 60 | 1500 | 24 | 0.984 | 1.000 | 0.72 → **1** |

**全部工位 `perMachine = 1`**：本项目没有连续穿行式设备（隧道窑、螺旋冷却、化成分容架这类），
每台机一次处理一个 token；`batch = 50` 只出现在装车工位（一车 25 t = 50 token）。
若后续引入连续式设备（如连续干燥带），再启用 `perMachine`，并必须回到本文更新。

### 6.2 `note` 字段（写进 spec，显示在检查器里）

| id | note（中文，直接抄进 spec） |
|---|---|
| `wind_gen` | 6 MW 机组额定出力下 1 个绿电脉冲（4.795 MWh）用时 0.80 h；3500 h/年，CF 40% |
| `solar_gen` | 10 MWp 阵列块（8.33 MWac）发 1 个脉冲（1.461 MWh）用时 10.5 min；1600 h/年 |
| `bess_grid` | 60 MW 汇集通道处理 1 个汇流脉冲（6.256 MWh）用 375 s；2 台对应 2 × 90 MVA 主变 |
| `electrolyzer` | 5 MW 模组产 89 kg H₂ 需 4.625 MWh → 0.925 h（≈96 kg/h 额定）；52 kWh/kg |
| `h2_storage` | 1000 kg/h 隔膜压缩机压 89 kg 用 320 s；纯化再生排放 0.2% |
| `asu_n2` | 3.1 t/h N₂ 冷箱产 411 kg 用 480 s；0.45 kWh/kg 含压缩 |
| `haber_bosch` | 7.5 t/h 合成塔产 0.5 t NH₃ 用 240 s；弛放气损失 0.5% |
| `nh3_storage` | 液氨泵 + 质检稳压 8.2 t/h，0.5 t 用 220 s；降级 0.3% |
| `outbound_export` | 25 t 槽车装车 3 h（含质检/计量/过磅）；1 鹤位 + 管道外输 |

### 6.3 sizing 逐站验算

公式（`runtime/des.js` 的 `FS.plan`）：

```
need   = rateIn × ct / (batch × A)          // 100% 利用率所需的机器数
servers = CEIL(need / targetUtil)            // targetUtil = 0.85
rateIn = tokRate / Π(本工位到汇点的 yield)    // tokRate = 240 / 86400 = 0.0027778 token/s
```

| # | 工位 | yield 连乘（本→汇点） | rateIn (t/day) | need | need/0.85 | CEIL | 实装 |
|---|---|---|---|---|---|---|---|
| 1 | `wind_gen` | 0.998×0.995×0.997 = 0.99003 | 121.2 | 8.217 | 9.67 | 10 | **20** |
| 2 | `solar_gen` | 0.99003 | 121.2 | 1.781 | 2.10 | 3 | **8** |
| 3 | `bess_grid` | 0.99003 | 121.2 | 1.055 | 1.24 | 2 | 2 |
| 4 | `electrolyzer` | 0.99003 | 121.2 | 9.455 | 11.12 | 12 | 12 |
| 5 | `h2_storage` | 0.998×0.995×0.997 = 0.99003 | 121.2 | 0.909 | 1.07 | 2 | 2 |
| 6 | `asu_n2` | 0.995×0.997 = 0.99202 | 121.0 | 1.355 | 1.59 | 2 | 2 |
| 7 | `haber_bosch` | 0.995×0.997 = 0.99202 | 121.0 | 0.680 | 0.80 | 1 | 1 |
| 8 | `nh3_storage` | 0.997 | 120.4 | 0.617 | 0.73 | 1 | 1 |
| 9 | `outbound_export` | 1.000 | 120.0 | 0.610 | 0.72 | 1 | 1 |

逐条手工验算（任选三例，其余同法）：

```
电解槽：0.0027778 × 3330 / (1 × 0.98814) = 9.4547  → /0.85 = 11.12 → 12 台 ✓
空分  ：0.0028016 × 480  / (1 × 0.99206) = 1.3549  → /0.85 = 1.59  → 2 台 ✓
装车  ：0.0027778 × 10800 / (50 × 0.98425) = 0.6096 → /0.85 = 0.72  → 1 台 ✓
```

**为什么风电/光伏用"实装"而不是公式值**

sizing 规则回答的是"满足 120 t/day 需要多少台设备"，而风电、光伏的台数由**资源和土地**决定，
不由产线需求决定：若风机能全年 100% 满发，60 MW（10 台）就够 120 t/day 线体；
但实际容量系数只有 40%，必须建 20 台才能凑够 3500 h 的年发电量。所以两站显式写 `servers: 20 / 8`，
并在 `note` 与本文里同时给出"公式值"与"实装值"，让检查器两边的数都对得上。
这一幕恰好也是这个工厂最有教育意义的点：**发电设备的台数由资源禀赋决定，不由产线需求决定**。

### 6.4 `check.mjs` 实跑结果（参数冻结前的验收证据）

命令与结果（`node scripts/check.mjs <spec> --days 5`）：

| 工位 | 机台 | 产能 t/day | busy | down | blocked | starved |
|---|---|---|---|---|---|---|
| 风电汇集发电单元 | 20 | 295 | 50% | 0% | 50% | 0% |
| 光伏阵列发电单元 | 8 | 544 | 27% | 0% | 73% | 0% |
| 储能调频与电网升压汇流站 | 2 | 230 | 64% | 0% | 36% | 0% |
| **电解水制氢厂房** | **12** | **154** | **94%** | **6%** | 0% | 0% |
| 氢气纯化压缩与高压储氢球罐 | 2 | 267 | 54% | 0% | 0% | 46% |
| 深冷空分制氮单元 | 2 | 179 | 82% | 0% | 18% | 0% |
| 哈伯-博施合成氨反应塔与冷凝 | 1 | 178 | 82% | 0% | 0% | 18% |
| 低温液氨储罐与质检稳压 | 1 | 195 | 75% | 0% | 0% | 25% |
| 对外传输枢纽 | 1 | 197 | 69% | 0% | 0% | 31% |

**两种 release 模式的结论**

| 模式 | 预测产量 | 对目标 | 瓶颈 | 解读 |
|---|---|---|---|---|
| `release: 'capacity'`（默认） | **150 t/day** | **125%** | 电解水制氢（active 100%） | 设备上限：原料管够时产线能跑多快。125% 就是 sizing 余量（1/(0.85×0.988) = 1.19）加上 12 台取整 |
| `release: 'takt'` | **120 t/day** | **100%** | 电解水制氢（active 78%） | 能量/需求约束：与本项目"风光定产"的物理事实一致 |

**确定性校验**：换 seed（11 → 3）、跑 10 个生产日，capacity 模式得 **153 t/day（127%）**，
`bottleneck` 仍为电解水制氢（active 100%）。结论对随机种子稳健。

**为什么产能模式是 125% 而不是 100%**：`targetUtil 0.85` 的本意就是"按 85% 负荷定容"，
再加上 12 台是 `CEIL(11.12)` 取整，得到 12/9.455 ≈ 1.27 的名义倍数。
这不是错误，是**设计余量**：它正好对应 §2.3 里"08:00–17:00 净余 1~24 MW"的光伏时段——
设备必须在风光大发时能超产，才能在夜间降负荷时补回来。HUD 显示 125% 时应如实标注"设备上限"，
而不是把它当成产能超标。

### 6.5 瓶颈与 what-if（供 Issue #12 交互剧本）

- **当前瓶颈**：电解水制氢厂房。`busy + down = 100%`，上游 `bess_grid` 有 36% blocked、下游 `h2_storage` 有 46% starved。
  符合"瓶颈在上游堵、下游饿"的典型图样。
- **what-if A（加机）**：`electrolyzer` 12 → 13 台，预测产量 **150 → 165 t/day（138%）**，瓶颈仍在电解槽（active 100%）；
  加到 **14 台** 时预测 **170 t/day（142%）**，`深冷空分制氮单元`与`哈伯-博施合成氨反应塔`同时到达
  `busy + down = 100%`（两站产能均约 178~179 t/day），瓶颈开始迁移。以上三组数已实跑，
  实施前仍需用 `check.mjs` 复算并更新本节。
- **what-if B（降产）**：`demand.perDay` 120 → 100，全部工位重新 sizing；按 §6.3 公式复算电解槽为 **10 台**
  （`0.0023148 × 3330 / 0.988 / 0.85 = 9.18 → 10`），可作为 HUD 上"需求侧调节"的对照实验。
- **what-if C（大风日）**：`release: 'takt'` + energy 系数 2.0，HUD 应出现外送触顶 60 MW 与弃电计数，
  这是 §4.6 大风日账本的可视化验证。

---

## 7. 拓扑架构图

### 7.1 图 1：源-网-荷-储双向能量潮流与对外传输耦合

```mermaid
flowchart LR
  subgraph SRC["源 Source"]
    W["风电场<br/>120 MW = 20 × 6 MW<br/>3500 h/年 · CF 40%"]
    P["光伏阵列<br/>80 MWp (AC 66.7 MW)<br/>1600 h/年 · DC/AC 1.2"]
  end

  subgraph BUS["汇集 · 升压 · 储能"]
    B["110 kV 汇流母线<br/>2 × 90 MVA 主变"]
    BESS["BESS 40 MW / 80 MWh<br/>单程 94% · SOC 10~90%"]
    H2S["高压球罐 800 m³ @22 MPa<br/>≈ 10 t H₂ (11 h)"]
  end

  subgraph LOAD["荷 化工产线 58.0 MW"]
    EL["电解水制氢<br/>12 × 5 MW"]
    HC["H₂ 纯化压缩<br/>2 × 1000 kg/h"]
    AS["深冷空分 ASU<br/>2 × 3.1 t/h N₂"]
    HB["HB 合成塔<br/>7.5 t/h NH₃"]
    NT["液氨储罐<br/>2000 m³ ≈ 1364 t"]
  end

  subgraph EXP["对外传输"]
    PARK["受端园区 / 区域电网<br/>日 30 MW · 夜 18 MW<br/>系数 0.5~1.2"]
    TRK["液氨槽车 25 t/车<br/>日 4.8 车 · 管道 4 t/h"]
  end

  W -->|"47.95 MW 日均"| B
  P -->|"14.61 MW 日均"| B
  B -->|"充电 ≤ 40 MW"| BESS
  BESS -->|"放电 ≤ 40 MW"| B
  B -->|"外送 ≤ 60 MW"| PARK
  PARK -->|"下网 ≤ 50 MW"| B
  B -->|"58.0 MW"| EL
  EL -->|"89 kg H₂/token"| H2S
  H2S --> HC
  HC -->|"1 h₂_bundle"| HB
  AS -->|"1 n₂_cylinder"| HB
  HB -->|"0.5 t NH₃ (nh3_drum)"| NT
  NT --> TRK
```

**读图要点**

- 实线箭头方向即**默认潮流**（绿电 → 化工）；成对的箭头是**储能**与**电网交换**两处双向通道。
- 图中每个数字都能在 §2 ~ §4 找到出处；不标"约"的数字是精算值。
- 电解槽是唯一把"电"变成"物质"的接口，因此它同时是所有能量账的分母（5.800 MWh/token）。

### 7.2 图 2：`factory-skill` 单汇点双支路汇合 DES 工艺树

```mermaid
flowchart TD
  S1(["wind_gen<br/>20 台 · ct 2877 s"]) --> J1{{"bess_grid<br/>2 台 · ct 375 s<br/>1 风 + 1 光 → 1 汇流"}}
  S2(["solar_gen<br/>8 台 · ct 631 s"]) --> J1
  J1 -->|"1 energy_pulse"| EL["electrolyzer<br/>12 台 · ct 3330 s"]
  EL -->|"1 h2_bundle"| H2["h2_storage<br/>2 台 · ct 320 s · y 0.998"]
  AIR(["空气取氮<br/>（隐含原料）"]) --> AS["asu_n2<br/>2 台 · ct 480 s"]
  H2 -->|"1 h2_bundle"| J2{{"haber_bosch<br/>1 台 · ct 240 s · y 0.995<br/>1 氢 + 1 氮 → 1 氨"}}
  AS -->|"1 n2_cylinder"| J2
  J2 -->|"1 nh3_drum"| N["nh3_storage<br/>1 台 · ct 220 s · y 0.997"]
  N -->|"batch 50 token"| OUT["outbound_export<br/>1 台 · ct 10800 s<br/>单汇点 SINK"]
```

**树形约束**（`runtime/des.js` 硬性要求，务必遵守）

1. **有且只有一个汇点**（`outbound_export`），任何工位只能有一个后继。
2. 两个**汇合点**（`bess_grid`、`haber_bosch`）都是 `batch = 1` 的 1:1 汇合：
   每个周期必须同时拿到 2 条入边各 1 个 token，缺一条就饿着。
3. 两条**支路入口**：`wind_gen` 与 `solar_gen`（`after: []`）、`asu_n2`（`input: 'air'`，独立取料）。
4. `outbound_export` 的 `batch = 50`（25 t 一车），因此它的输入缓冲必须 ≥ 50，
   本文取 `buffer: 60`。**这是最容易踩的坑**：buffer < batch 会让整条线死锁
   （Issue #2 初版验算时踩过一次，现象是所有工位 100% blocked、产量 0）。

**1:1 汇合为什么能表达 3.2:1 的能流比例**

`bess_grid` 每周期吃 1 个风电脉冲（4.795 MWh）+ 1 个光伏脉冲（1.461 MWh），合成 1 个汇流脉冲（6.256 MWh）。
token 数 1:1，能量 3.28:1——**比例写在脉冲的能量当量里，不写在 token 计数里**（§5.2）。
这是本设计能同时满足"树形单汇点"与"真实能流比例"的关键，后续任何改动都不得破坏它。

---

## 8. 模块扩展与数据契约

### 8.1 文件职责与运行环境

| 文件 | 运行环境 | 是否内联进单文件 | 职责 | 硬约束 |
|---|---|---|---|---|
| `runtime/des.js` | Node + 浏览器 | 是 | DES 引擎、sizing、forecast | 纯函数，无 DOM/THREE |
| `runtime/look.js` | 浏览器 | 是 | 渲染、移轴、调色 | — |
| `runtime/kit.js` | 浏览器 | 是 | 机台/产品/人员 Kit | — |
| `runtime/world.js` | 浏览器 | 是 | 布局、输送带、token 摆放 | — |
| `runtime/app.js` | 浏览器 | 是 | 页面、HUD、主循环、`window.factory` | 只增加 `FS.hooks` 三行（§8.6） |
| **`src/sgls-energy.js`** | **Node + 浏览器** | 是 | 工程常数、token 能量账、出力曲线、调度状态机、`SGLS.stations()` | **禁止**引用 `window`/`document`/`THREE`/`performance` |
| **`src/kit-sgls.js`** | 仅浏览器 | 是 | 9 台自定义机台的 `K.def` | 首行判空：无 `FS.Kit` 直接 `return` |
| **`src/world-sgls.js`** | 仅浏览器 | 是 | 铁塔、输电走廊、罐区管廊、槽车场、风向标 | 通过继承 `FS.World` 扩展，**不得**改 `sim` 状态 |
| **`src/hud-sgls.js`** | 仅浏览器 | 是 | 能量潮流卡、SOC 卡、能量账卡、示范工况按钮 | 只读 `app.energy`，不写 `plan`/`sim` |
| `src/spec.js` | Node + 浏览器 | 是 | `FactorySkill.define(SGLS.spec())` | 不得写任何裸数值 |

### 8.2 加载顺序（单文件打包与无头运行）

**浏览器 / `dist/*.html`（`scripts/build.mjs` 内联顺序，不可调换）**

```
1  vendor/three.bundle.js      ← 全局 THREE
2  runtime/des.js              ← FactorySkill.plan / Sim / forecast / fmt
3  runtime/look.js             ← FS.Look
4  runtime/kit.js              ← FS.Kit（K.def 目标）
5  runtime/world.js            ← FS.World（world-sgls 的基类）
6  runtime/app.js              ← FS.define / FS.hooks / boot()
7  src/sgls-energy.js          ← FS.SGLS（纯数据 + 纯函数）
8  src/kit-sgls.js             ← 注册 9 台机台（必须早于 World.build）
9  src/world-sgls.js           ← 替换 FS.World 子类（必须早于 boot）
10 src/hud-sgls.js             ← 注册 FS.hooks.afterBoot / frame
11 src/spec.js                 ← 最后一步：define → boot → 建世界
```

**Node / `scripts/check.mjs`（`scripts/lib.mjs` 沙箱）**

```
1  runtime/des.js              ← 提供 FactorySkill.plan
2  src/sgls-energy.js          ← 提供 SGLS.stations()/stages/spec()
3  src/spec.js                 ← define
```

**规则**：只有 `sgls-energy.js` 允许跨环境；其余三个 `*-sgls.js` 一律"浏览器专用"，
在 Node 里**根本不加载**（而不是靠 try/catch 兜底）。`spec.js` 必须能在两种环境里分别只依赖
`des.js + sgls-energy.js` 就跑通 `FS.plan`。

### 8.3 `src/sgls-energy.js` 契约

```js
// 使用 globalThis，确保 Node 的 vm 沙箱与浏览器都可用（与 runtime/des.js 同款封装）
;(function (root) {
  'use strict'
  const FS = (root.FactorySkill = root.FactorySkill || {})
  const SGLS = (FS.SGLS = FS.SGLS || {})

  SGLS.version = '1.0.0'

  // 1) 工程常数（本文 §1~§4 的唯一镜像，任何代码不得另写）
  SGLS.baseline = {
    windMW: 120, windUnits: 20, windUnitMW: 6, windHours: 3500,
    pvKWp: 80000, pvHours: 1600, dcac: 1.2, pvBlocks: 8,
    chemMW: 58.0, chemMWhPerDay: 1391.9, mwhPerTonne: 11.60,
    h2PerTonne: 178, n2PerTonne: 822.4,
  }

  // 2) token 与能量当量（本文 §5）
  SGLS.tokens = { perToken: 0.5, perDay: 120, tokensPerDay: 240, taktToken: 360, taktTonne: 720 }
  SGLS.energyPerToken = {
    wind: 4.795, solar: 1.461, gridPulse: 6.256,
    chem: 5.800, export: 0.420, bessLoss: 0.032,
  }

  // 3) 9 个工位（本文 §6.1 的逐行镜像，顺序即布局顺序）
  SGLS.stations = () => [ /* 9 个对象，字段与 §6.1 完全一致 */ ]

  // 4) 工艺阶段与调色板（本文 §5.3）
  SGLS.stages = { energy_pulse: {...}, h2_bundle: {...}, n2_cylinder: {...}, nh3_drum: {...}, nh3_out: {...} }

  // 5) 完整 spec（src/spec.js 只需 define(这个)）
  SGLS.spec = () => ({
    id: 'green-h2-nh3-sgls-factory',
    prompt: '源网荷储一体化、风光制氢制氨并对外传输的微缩工厂',
    title: '源网荷储一体化 · 风光制氢制氨微缩工厂',
    product: { name: '吨氨', unit: 't NH3', perToken: 0.5 },
    demand: { perDay: 120 },
    calendar: { shifts: 3, hoursPerShift: 8, startHour: 0 },
    sizing: { targetUtil: 0.85 },
    release: 'capacity',
    seed: 11,
    stations: SGLS.stations(),
    stages: SGLS.stages,
    look: { /* Issue #8 定稿 */ },
  })

  // 6) 出力曲线（本文 §2 的 24 点形状）
  SGLS.profile = {
    windMW (hour, dayFactor = 1, gust = 1) {},   // → 0..120
    solarMW (hour, cloud = 1) {},                // → 0..66.7
  }

  // 7) 能量状态机（本文 §4.6 的优先级实现）
  SGLS.createEnergy = function (plan) { /* → state */ }
  SGLS.stepEnergy = function (state, dtSec, opts) { /* 原地推进，返回 state */ }
})(typeof globalThis !== 'undefined' ? globalThis : window)
```

**必须保持的不变量**（Issue #3 的验收标准）

| 不变量 | 判据 |
|---|---|
| 能量守恒 | `gen + import + discharge - chem - export - charge - curt == 0`，误差 < 1e-9 MW |
| SOC 夹紧 | `0.10 × 80 ≤ socMWh ≤ 0.90 × 80`，任何 dt 下不得越界 |
| 单调累计 | `importedMWh/exportedMWh/curtailedMWh/chemMWh` 永不减少 |
| 纯函数性 | `stepEnergy` 只改传入的 `state`，不读全局、不产生副作用、不 `console.log` |
| 可确定性 | 给定 `(state, dtSec, opts)` 结果唯一（无 `Math.random`） |
| Node 安全 | 在 `vm.createContext({console})` 里能跑通，不抛 `window is not defined` |

### 8.4 `src/spec.js` 契约

```js
// 唯一职责：把 SGLS 组装成 factory-skill 的 spec 并注册。
// 不写任何数值——数值只有一个来源：src/sgls-energy.js。
;(function () {
  const FS = globalThis.FactorySkill
  if (!FS || !FS.SGLS) throw new Error('src/sgls-energy.js 必须先于 src/spec.js 加载')
  FS.define(FS.SGLS.spec())
})()
```

**为什么这样拆**：`check.mjs` 只加载 `des.js + sgls-energy.js + spec.js`，
如果参数散落在 `spec.js` 里，无头校验就会和页面里跑的成为两套数。
把参数全部压进 `sgls-energy.js`，一套数同时服务"无头校验""页面渲染""HUD 显示""3D 布局"。

### 8.5 `src/kit-sgls.js` 契约

机台必须满足 `references/kit.md` 的机器接口：

```js
{ g, kind: 'side'|'inline', w, d, h, entry, exit?, work(i, p), anim(s) }
```

`s = { state: 'busy'|'idle'|'blocked'|'down'|'off', p, t, dt, busy, k, n }`。

| machine | kind | w × d × h（场景米） | entry | 状态映射（anim） |
|---|---|---|---|---|
| `wind_turbine` | side | 7.0 × 7.0 × 9.0 | (0, 0.9, -3.6) | busy 叶轮转；blocked 停机顺桨；down 红灯 |
| `solar_array` | side | 7.5 × 4.5 × 1.4 | (0, 0.5, -2.3) | busy 逆变器屏闪；blocked 夜间暗场；down 红灯 |
| `grid_substation` | side | 6.0 × 4.0 × 3.2 | (0, 1.0, -2.0) | busy 母线指示流向；blocked 反向；down 断路器分闸 |
| `electrolyzer_unit` | side | 5.0 × 2.6 × 3.0 | (0, 0.9, -1.3) | busy 槽体气泡+整流柜灯；blocked 降载；down 泄压 |
| `h2_sphere_tank` | side | 5.5 × 5.5 × 4.2 | (0, 1.0, -2.8) | busy 压缩机往复；blocked 满罐；down 排放火炬 |
| `asu_tower` | side | 4.0 × 4.0 × 12.0 | (0, 0.9, -2.0) | busy 冷箱结霜流动；blocked 待机；down 空压机停 |
| `haber_reactor` | side | 4.5 × 3.0 × 7.5 | (0, 0.9, -1.6) | busy 塔体热辉光+冷凝器滴水；blocked 循环保压；down 停车 |
| `nh3_cryo_tank` | side | 6.0 × 6.0 × 4.0 | (0, 1.0, -3.0) | busy 液位计上升；blocked 满罐；down 压缩机跳车 |
| `export_terminal` | side | 7.0 × 5.0 × 4.0 | (0, 1.0, -2.5) | busy 鹤位对接槽车；blocked 排队；down 计量故障 |

> 尺寸是**造型缩比**（约 1:25），只服务镜头与布局，**不参与 DES 计算**。
> 最终数值由 Issue #8 统一在 `SGLS.look.machines` 里定稿，改动不需回改本文的产能表。

### 8.6 `src/world-sgls.js` 与 `src/hud-sgls.js` 契约

`world-sgls.js` 用**子类替换**，不改 `runtime/world.js`：

```js
;(function () {
  const FS = globalThis.FactorySkill
  if (!FS || !FS.World || !FS.Kit) return          // Node 下直接跳过
  const Base = FS.World
  FS.World = class SglsWorld extends Base {
    build () { super.build(); this.sglsScenery() }   // 铁塔、管廊、罐区、槽车场
    update (dt, speed) { super.update(dt, speed); this.sglsUpdate(dt, speed) }
    sglsScenery () {}
    sglsUpdate () {}
  }
})()
```

`hud-sgls.js` 依赖 `runtime/app.js` 的两个钩子。Issue #3 需要给 `app.js` 增加**且仅增加**这三行：

```js
// runtime/app.js
FS.hooks = FS.hooks || { afterBoot: [], frame: [] }   // ① 文件顶部
// boot() 内，root.factory = app 之后、HUD 建好之后：
;(FS.hooks.afterBoot || []).forEach((fn) => fn(app))   // ② 一次性，注入卡片与按钮
// frame() 内，world.update(...) 之后：
for (const fn of FS.hooks.frame || []) fn(app, app.paused ? 0 : dt * app.speed)  // ③ 每帧推进能量状态机
```

`hud-sgls.js` 只做两件事：`afterBoot` 里建 DOM 卡片；`frame` 里读 `app.energy` 重绘。
**任何情况下不得**在 HUD 里改 `plan`、`sim`、`spec`——HUD 是只读视图。

### 8.7 `check.mjs` / `build.mjs` 的兼容要求

| 脚本 | 需要的改动 | 兼容性红线 |
|---|---|---|
| `scripts/lib.mjs` | 沙箱里按 `runtime/des.js → src/sgls-energy.js` 顺序 `vm.runInContext` | 新文件不存在时自动跳过，保证 Issue #1 的旧 spec 仍可跑 |
| `scripts/build.mjs` | 内联列表在 `runtime/app.js` 与 spec 之间插入 4 个 `src/*.js` | 顺序必须是 §8.2 的第 7~10 步；不得改变现有 6 个运行时文件的相对顺序 |
| `scripts/check.mjs` | 无需改动（沿用 `loadSpecFile`） | 输出格式（`forecast over N production days` / `bottleneck:`）**不得改**，`tests/verify-all.mjs` 靠它断言 |
| `tests/verify-all.mjs` | 追加断言：9 工位、`taktToken === 360`、`servers` 与 §6.1 一致 | 现有两条断言必须保留 |

**单文件打包红线**

1. 产物必须仍以 `<!doctype html>` 开头、含 `FactorySkill.define` / `THREE` / `Factory Skill (MIT)`。
2. 任何 `src/*.js` 里**不得**出现 `</script`（会被 `build.mjs` 转义，但会破坏字符串语义）。
3. 不得引入外链（CDN、字体、图片），页面必须能 `file://` 直接打开。
4. `src/*.js` 不得使用 ES module 语法（`import`/`export`）——运行时不走模块加载，全是全局脚本。

---

## 9. 参数来源、假设与已知偏离

| 类别 | 本文取值 | 业内常见范围 | 说明 |
|---|---|---|---|
| 风电利用小时 | 3500 h | 3200~3800 h（三北/沿海） | 取中间值；若换场址只需改 `windHours` 与 24 点形状 |
| 光伏利用小时 | 1600 h | 1500~1750 h（西北/华北） | 按直流侧计 |
| 电解电耗 | 52 kWh/kg H₂ | 50~56 kWh/kg（碱性，含辅机） | 取中位；PEM 略高、ALK 略低，混配后取 52 |
| 空分单耗 | 0.45 kWh/kg N₂ | 0.30~0.50 kWh/kg（含压缩） | — |
| 合成回路 + 冷冻 | 1.05 MWh/t NH₃ | 0.8~1.3 MWh/t（电驱） | 含 -33 ℃ 液化制冷 |
| 液氨密度 | 682 kg/m³ @ -33.3 ℃ | 681~683 | — |
| H₂ 密度 | 12.5 kg/m³ @ 22 MPa/25 ℃ | 12~13（含压缩因子） | 球罐选型依据 |
| 槽车装载 | 25 t/车，3 h/车 | 20~26 t，2~4 h | 含质检与计量 |
| BESS 效率 | 单程 94% | 92%~96% | 磷酸铁锂 + PCS |

**已知简化（必须在 HUD 的"假设"卡里如实标注）**

1. **不建模季节性**：全年按典型日与大风日两种工况表达，不做逐月资源分布。
2. **不建模电解槽启停损耗**：负荷跟随按连续可调处理（10%~100%），冷启动与热备不单独计。
3. **不建模 H₂ 跨日库存**：球罐组 11 h 容量中的跨日部分由 energy 状态机记账，不进 DES。
4. **不建模槽车运输时间与空车返回**：外输只计装车节拍。
5. **不建模电网电价与辅助服务收益**：外送/下网只计功率与电量，不计费用。

---

## 10. 与后续 Issue 的对接清单

| Issue | 消费本文的哪一节 | 必须产出的东西 |
|---|---|---|
| #3 运行时扩展 | §8.2 §8.6 | `FS.hooks` 三行、`lib.mjs` 预加载、`build.mjs` 内联列表 |
| #4 能量模型 | §2 §4.5 §4.6 §8.3 | `src/sgls-energy.js` 的 `profile`/`createEnergy`/`stepEnergy` |
| #5 DES 规格 | §5 §6 | `SGLS.stations()` / `SGLS.spec()`，`check.mjs` 复现 §6.4 的数 |
| #6 产品与阶段 | §5.3 | `SGLS.stages` 五个 stage 与调色板 |
| #7~#10 3D 机台 | §6.1 §8.5 | 9 台 `K.def`，尺寸与状态映射按表 |
| #8 场站布局 | §2.1 §4.2 §4.3 §8.5 | `at`/`reserve` 与镜头；`SGLS.look` 定稿 |
| #11 中文 HUD | §4.6 §8.6 | 能量潮流卡、SOC 卡、能量账卡、假设卡 |
| #12 交互调控 | §4.5 §6.5 | 系数滑杆、大风日/典型日场景按钮、what-if 复算 |
| #13 打包 | §8.7 | 单文件产物与红线自检 |
| #14~#16 验收 | 全篇 | 截图、复算、README 补图 |

---

## 11. 一致性自检（提交前必跑）

```bash
# 1) 无头仿真：9 工位、产能、瓶颈
node scripts/check.mjs src/spec.js --days 5

# 2) 需求约束下的产量（应为 120 t/day，100%）
node scripts/check.mjs src/spec.js --days 5 --release takt

# 3) 换种子确认稳健
node scripts/check.mjs src/spec.js --days 10 --seed 3

# 4) 打包与测试
node scripts/build.mjs src/spec.js dist/green-h2-nh3-sgls-factory.html
npm test
```

本文所有数字的核对口径：

| 核对项 | 期望 | 落在本文 |
|---|---|---|
| `taktToken` | 360 s | §5.1 |
| 电解槽公式值 | 11.12 → 12 台 | §6.3 |
| capacity 模式产量 | 150 t/day（125%） | §6.4 |
| takt 模式产量 | 120 t/day（100%） | §6.4 |
| 化工电负荷 | 57.99 MW | §3.2 |
| 典型日闭合 | `发电 + 下网 = 化工 + 外送 + 损耗 + 电池净存`，误差 0（电池净存 4 MWh 已单列） | §4.6 |
| 每 token 化工电量 | 5.800 MWh | §5.2 |

---

## 12. 变更记录

| 版本 | 日期 | 变更 | 影响 |
|---|---|---|---|
| v1.0 | 2026-12-07 | 首版：源网荷储 + 制氢制氨 + 对外传输全部基线、9 工位 DES 参数、两张拓扑图、模块契约 | 冻结基线，供 Issue #3~#16 消费 |
