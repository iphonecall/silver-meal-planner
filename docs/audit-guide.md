# 《助餐点审计说明书》（可复用方法包）

> 交付物对应评审「方法设计与可复用性 15」：**任务输入 / 运行说明 / 高德与 AI 处理流程 / 更换数据或场景后的适用条件**。
> 一句话：别人拿着这一页，能在 2 小时内对**任意一个街道**复现同一套审计。

## 1. 输入字段表

| 字段 | 含义 | 示例 | 必填 |
|---|---|---|---|
| `street` | 街道名 | 望京街道 | ✅ |
| `city` | 城市 / 区 | 北京市朝阳区 | ✅（默认内置） |
| `center_hint` | 街道中心（地理编码取坐标） | 望京街道办事处 | ✅ |
| `search_radius_m` | 周边搜索半径 | 1500 | ✅ |
| `walk_threshold_min` | 步行阈值（可切 15 / 10） | 15 | ✅ |
| `gap_threshold_ratio` | 缺口阈值 | 0.60 | ✅ |
| `candidates[]` | 候选点 A/B/C（名 + 坐标） | 望京东园五区社区居委会… | ✅ |
| `weights` | 覆盖老人数 / 可达率 / 公平性 / 重叠惩罚 | 0.50 / 0.30 / 0.15 / 0.05 | ✅（可现场改） |
| `population` | 人口口径（三档降级链） | 七普2020 → 统计年鉴 → 代理指标 | ✅ |
| `walk_start_assumption` | 出发时刻假设 | 上午 10:30 出发、步行、不绕路 | ✅ |
| `walk_mode` | 步行精度 | `fast` 快速（抽样/近似）或 `exact` 精确（全部点对真实步行） | 可选（默认 fast） |
| `dataset_id` / `dataset` | 社区级数据底座（内置试点或导入 JSON，`community-dataset/v1`） | `pilot-wangjing`（望京街道公开底稿） | 可选；不传则用高德 POI 采样点 |

## 2. 权重默认值表

| 指标 | 默认权重 | 怎么算 | 可调范围 | 依据 |
|---|---|---|---|---|
| 覆盖老人数 | 0.50 | 候选点 15 分钟圈内估算老人数（min-max 归一化后） | 0.2–0.8 | 政策「老年人口规模」 |
| 15 分钟可达率 | 0.30 | 可达采样点老人 ÷ 全街道采样点老人 | 0.1–0.6 | 政策「服务半径 / 一刻钟」 |
| 公平性 | 0.15 | 可达的「特殊困难老年人」估算数 ÷ 全街道特殊困难老年人估算数 | 0.05–0.50 | 政策「特殊困难老年人」倾斜 |
| 重叠惩罚 | 0.05 | 候选点可达且已被现有助餐点覆盖的人 ÷ 候选点可达的人（**减分项**） | 0–0.20 | 去重（同一位老人不重复算） |

> 任何改动 → **自动归一化** `w' = w / Σw`（否则 0.50+0.30+0.50+0.05=1.35 会算错）。

## 3. 分析框架（5 步：输入 → 高德能力 → 输出）

| # | 输入 | 用哪个高德能力 | 输出 |
|---|---|---|---|
| 1 | 街道名 / 中心 | **地理编码**（`v3/geocode/geo`） | 中心坐标 `center` |
| 2 | 中心 + 半径 1500m | **周边搜索**（`v3/place/around`，3 关键词） | 现有助餐点清单；**周边搜索**（3 类代理点）→ 采样点（居委会 / 卫生服务站 / 居民小区） |
| 3 | 采样点坐标 | **逆地理编码**（`v3/geocode/regeo`） | 每个点所属社区名 |
| 4 | 候选点地址 | **关键词搜索**（`v3/place/text`）→ 坐标 | 候选点坐标 A/B/C |
| 5 | 采样点↔设施（快速 ≤10 对抽样 / 精确全部点对） | **步行路径规划**（`v3/direction/walking`） | `duration` 秒 → ≤ 阈值则可达 → 覆盖率 / 缺口 / 候选点打分 / Δ |
| 6 | 社区名单 / 社区中心 / 老年人口 / 现有助餐点 / 候选点（数据底座导入） | 可选：用高德 `geocode` / `place_text` 补全缺坐标的社区与设施；不联网时走演示或待补 | 逐社区覆盖率 / 缺口 / 优先级；缺人口或坐标的社区进待补清单；估算字段带来源与公式 |

## 4. 换城市 / 换数据的适用条件

**成立（可直接迁移，城市无关）**：POI 类别（`keywords` 表）、路网、步行路径接口、统计口径模板。
**必须本地化**：街道中心点、候选点、人口底表（三档口径的来源与年份）、行政区边界（`DistrictSearch`）。
**不成立的条件**：① 该城市步行路径接口不开放 → 只做「可达性审计」不做覆盖人数；② 人口口径拿不到 → 写「无公开口径，改用代理指标」并标估算；③ 没有高德 Key → 落演示模式（页面标注）。

## 5. 迁移到别的场景（只改哪几个字段）

| 场景 | 改 `keywords`（现有设施） | 改 `keywords`（采样点） | 改人口层 |
|---|---|---|---|
| 托育点 / 托育机构 | 托育机构 / 幼儿园 | 居民小区 / 居委会 | 0–3 岁人口占比 |
| 社区卫生服务站 | 社区卫生服务站 / 卫生院 | 居民小区 / 居委会 | 老年 + 儿童人口占比 |
| 社区充电桩 | 充电桩 / 充电站 | 居民小区 / 停车场 | 新能源车保有量代理 |
| 助餐点（本场景） | 老年助餐点 / 社区食堂 / 幸福食堂 | 社区居委会 / 社区卫生服务站 / 居民小区 | 60+ 人口（特殊困难老年人） |

> 只改 `config/audit.config.json` 的 `keywords` 与 `population` 两处；**框架、公式、页面、日志全部复用**。

## 6. 三行（路演可背）

- **口径**：只算高德 POI + 步行路径 + 公开人口口径 → 15 分钟可达 + 覆盖估算；不含真实到店行为、口味、营业时间与补贴细则。
- **局限**：老人数是公开口径估算（给公式与来源）；步行是模型路网、未考虑无障碍；是否在营业需人工核对；未接真实运营数据。
- **换城市是否成立**：成立但要换数据——POI / 路网 / 步行三层城市无关；不成立 = 步行路径不开放或人口口径拿不到（那时只做可达性）。

## 7. 谁会用来干什么、要点什么输出

- **目标用户**：街道 / 民政经办人员、社区规划者（要在会上说明「补哪个点、为什么、要花多少钱、风险在哪」的人）。
- **他们的痛点**：数字散落在多个系统、口径说不清、汇报材料要另做一遍、领导追问「按 10 分钟算呢 / 多补几个点呢」时现场答不上来。
- **他们期待的输出**：一份能直接上会、每个数字可追溯、改阈值/权重能当场复算的补点材料，而不是一张只能看的图。

| 输出形态 | 用途 | 生成方式 |
|---|---|---|
| 网页看板 | 现场演示、改阈值 / 权重 / 候选点实时重算 | 页面本身 |
| 上会简报 `.doc` | Word / WPS 直接打开，打印或贴进汇报材料 | 顶部「导出上会简报」或「报告规范与导出」页签 |
| A4 打印 / PDF | 一页纸版式，标题 → 结论 → 可信度 → 核心数字 → 建议 → 阈值对比 → 地图 → 缺口表 → 候选排序 | 浏览器打印（`@page A4 portrait margin 9mm`） |
| 上会摘要（文本） | 贴进会议通知 / 邮件 | 顶部「复制上会摘要」 |
| 结构化报告 `.json` | 系统对接、复核、归档 | 「下载报告（.json）」或「复制报告 JSON」 |

## 8. 报告文件规范（`audit-report/v1`）

- **文件名**：`助餐点覆盖审计_<街道>_<YYYY-MM-DD>.doc / .json`。
- **顶层字段**：`schema`（固定 `audit-report/v1`）、`meta`（对象 / 半径 / 阈值 / 模式 / `dataset_id` / `dataset_kind` / `walk_mode` / 生成时间 / 耗时）、`overview`（一句话结论 + KPI，KPI 含 `gap_unit` 与 `communities_computed/pending`）、`coverage`（公式、分子分母、来源、是否估算、年份、缺口阈值）、`gap_list`（每项含 `matched`、`data_source`、`point_count`、`population_is_estimate`）、`candidates`（排序、指标、Δ，并附 `verify_status/verify_label/verified/venue_ready/venue` 与 `cost`）、`joint`（联合补点）、`compare`（15 vs 10 分钟）、`advice`（3 条建议 + 2 条风险 + 生成方式 `by`）、`venue`（阶段 3：现有助餐点与候选点场地行、`summary`、`only_verified`、台账更新时间）、`cost`（阶段 4/5：假设值与来源、`by_candidate`、`formulas`、示例参数声明、补贴政策引用、`allocation` 按容量分配、`optimizer` 预算内组合优化）、`credibility`（可信度统计与警告，含 `walk_stop_reason`、`walk_approx_pairs`、`unmatched_points`、`venue_only_verified`、`candidates_verified`、`candidates_venue_ready`、`existing_verified`）、`sampling`、`walk`（精确/快速模式、计划/真实/近似对数、停止原因、上限、并发、耗时）、`dataset`（数据底座标签、质量摘要、待补字段、公开参照与补贴）、`layers`、`limitations`、`disclaimer`。
- **数字红线**：老人数、公平性占比等估算值必须带「估算」标注；每个比例同时给出公式与参数；没有来源不写数字；政策引用标「待核实原文」。
- **可复算**：报告内同时保存 `weights_normalized`、`threshold_min`、`gap_threshold`，改阈值 / 权重 / 候选点只走纯计算，不重新取数。
- **可审计**：每次高德调用写入 `logs/calls.log`；步行判定区分「真实步行」与「直线近似」，报告里给出真实对数与近似占比。
- **大模型边界**：数字、排序、对比、文件均由确定性代码计算；大模型只允许把已算事实组织成上会语言，并要通过 JSON 结构校验与「数字白名单」校验，出现报告外数字或不可用时自动退回规则模板，报告 `advice.by` 如实标注，不伪造 AI 输出。

## 9. 数据底座、精确步行、场地核实、成本测算与组合优化（阶段 0–5）

### 9.1 试点底稿（望京街道）

- 文件：`data/pilot-wangjing.json`，`schema: community-dataset/v1`；内置下拉名 `pilot-wangjing`。
- **有公开来源的数字**：29 个社区名单、《民生周刊》与街道官方发布的人口口径（街道 65+ 19639 人 / 占 20%、80+ 3738 人 / 3.8%、基本养老服务对象 1659 人）、15 个现有助餐点地址与覆盖社区（街道官方发布，营业状态待核实）、3 个候选点（示例，场地待核实）、补贴标准（京民养老发〔2022〕69 号市级原文，区级细则待核实）。
- **拿不到而用估算的**：社区级老年人口（用街道公开总量按社区周边居民小区 POI 数最大余数分摊，`estimate_missing_population:true`，全部 `is_estimate:true`）；`proxy_equity_ratio` 用街道 80+/65+ 统一代理（0.1903），报告会说明公平性项不区分社区。
- **待补字段**（`meta.missing_fields`）：社区级老年人口真实值、社区边界、候选场地权属/面积/租金、助餐点营业状态与日供餐量。页面「数据底座与来源」页签与「数据说明」可查看，也可下载录入模板（保留社区名单和坐标，关掉分摊估算，填好真实值再导入）。

### 9.2 JSON 结构（`community-dataset/v1`）

| 字段 | 说明 |
|---|---|
| `meta` | `id`、`label`、`street`、`city`、`district`、`center`、`year`、`estimate_missing_population`、`population_total_65plus`、`proxy_equity_ratio`、`subsidy[]`（也可放顶层）等 |
| `communities[]` | `name`、`loc`（`[经度, 纬度]`）、`points[]`（社区内采样点）、`elderly`（65+ 真实值）、`households`（户数）、`equity_ratio`、`boundary`（可选多边形外环）、`proxy_weight`、`is_estimate`、`source`、`year`、`note` |
| `existing[]` | `id`、`name`、`address`、`loc`、`type`、`verified`、`source`、`year`、`note`；阶段 3 可加核查字段 `open_status`（`unknown/open/closed/suspended`）、`seats`、`operator`、`verify_status`（`unverified/phone/site`）、`verified_at`、`verify_note` |
| `candidates[]` | `id`、`name`、`address`、`community`、`loc`、`verified`、`source`、`year`；阶段 3/4 可加 `venue_type`、`area_sqm`、`monthly_rent`、`ownership`、`contact`、`available_from`、`accessible`、`fire_safe`、`operator`、`verify_status`、`verified_at`、`verify_note` 以及成本参数 `capex`、`labor_monthly`、`utilities_monthly`、`food_cost_per_meal`、`delivery_cost_per_meal`、`seats`、`daily_capacity`、`meal_price`
| `subsidy[]` | `item`、`standard`、`scope`、`year`、`source`、`note` |

校验规则：`schema` 必须为 `community-dataset/v1`；至少 1 个社区、街道名必填；上限 300 社区 / 200 设施 / 30 候选点；每字段长度截断。缺人口按降级链处理：`points[]` 逐点 `elderly`（缺则 `households` 按户均人口×老龄化率估算）→ 社区单点 `elderly`（缺则 `households`）→ 显式开启 `estimate_missing_population` 时按 `proxy_weight` 分摊街道公开总量 → 进待补清单。实时模式下缺坐标的设施/社区/候选点会在线解析（`place_text` → `geocode`），演示模式不联网；无候选点时从社区中心点自动生成最多 3 个。

### 9.3 快速 / 精确步行

| 模式 | 怎么走 | 什么时候用 |
|---|---|---|
| 快速 | 实时未带底稿：抽样 ≤10 对真实步行，其余直线×1.3；带底稿：不调用步行，全部直线×1.3 并警告「本轮没有真实步行路径参与达标判定」 | 改阈值/权重/候选点重算、快速看方向 |
| 精确 | 全部「采样点 × 现有/候选点」调用高德步行；默认上限 480 对、并发 3、单对超时 8s、总超时 240s；按坐标缓存 `data/walk-cache.json`（命中缓存直接复用）；可中断，已取到的结果保留，下次续算 | 上会前定稿、需要近似占比 ≤10% |

停止条件：额度受限（错误码 10003/10004/10021/10041/10044 等）、单对连续超时 3 次、总超时、人工中断、超过点对上限；停下后剩余点对按直线×1.3 近似，报告 `walk.stop_reason` 与 `credibility.warnings` 写明原因、真实对数与近似占比（>10% 自动警告）。
### 9.4 场地核实与台账（阶段 3）

- **台账文件**：`data/venue-ledger.json`（`schema: venue-ledger/v1`），按「街道 + 名称」保存，`streets[街道].candidates[名称]`、`streets[街道].existing[名称]`、`streets[街道].cost_assumptions`；保存时先写临时文件再改名（原子写）。可用环境变量 `VENUE_LEDGER_FILE` 指向其他文件（测试用）。
- **核实状态三档**：`unverified` 未核实 → `phone` 已电话核实 → `site` 已实地核实。自动抓取 POI、公开资料、数据集里的候选点与现有助餐点默认 `unverified`，不因能定位就当成已核实。
- **候选点可参评条件**：`verify_status !== 'unverified'` 且 `accessible === true` 且 `fire_safe === true`；否则进 `readiness_reasons`（如「场地未核实」「无障碍不满足」「消防待核实」）。页面勾选「仅已核实且无障碍/消防通过的候选点参与排序」后，只有可参评点参与排序与成本测算，其余仍在 `venue.candidates` 清单中并标注被排除原因；全被排除时警告「没有满足条件的」，不出伪造排序。
- **合并顺序**：配置示例参数 < 数据集/请求里的旧值 < 台账保存值；保存时缺省字段沿用旧值，显式 `null` 表示清空，字段长度截断、越界数字丢弃。
- **现有助餐点字段**：`open_status`（`unknown/open/closed/suspended`，页面显示待核实/营业/停业/暂停装修）、`seats`、`operator`、`verify_status`、`verified_at`、`verify_note`。
- **导出**：报告 `venue` 字段与页面「还缺什么核实」卡摘要；候选点场地表与现有助餐点表合并到「核查」弹窗的两个页签，行内点「核查」展开表单并保存。「导出核查表」（顶栏「导出 ▾」菜单或卡片按钮）生成 `.doc`，含现有助餐点待核实清单（当前记录状态、现场营业状态勾选、实际餐位数/运营方、核实方式、核实人/日期、备注）与候选点核查表（场地类型、面积、月租、产权、联系人、无障碍/消防勾选、可用时间、核实方式、核实人/日期、备注）及空白填写行。
- **接口**：`GET /api/venue-ledger?street=`；`POST /api/venue-ledger/candidate`、`POST /api/venue-ledger/existing`（`{street, name, patch}`）；`POST /api/venue-ledger/assumptions`（`{street, assumptions}`）。

### 9.5 成本测算（阶段 4）

- **配置**：`config/audit.config.json` 的 `cost`：`defaults`（示例参数）、`ranges`（合法区间）、`subsidy_policy`（京民养老发〔2022〕69 号市级原文作示例，标注待按当地政策核实）、`note`。
- **街道共用假设**（可页面改，存台账）：`dining_rate` 就餐率、`meals_per_person_per_day` 每人每天餐次、`days_per_month` 月运营天数、`delivery_share` 配送比例、`seat_turns_per_day` 餐位日翻台次数、`subsidy_per_meal` 补贴标准（元/餐）。合并顺序：配置示例 < 台账保存 < 本次请求 `cost_assumptions`（请求覆盖不写回台账）。
- **候选点运营方案**（在候选点「核查」弹窗填写）：`capex` 改造投入、`monthly_rent` 月租、`labor_monthly` 人工、`utilities_monthly` 水电、`food_cost_per_meal` 食材、`delivery_cost_per_meal` 配送费、`seats` 餐位数、`daily_capacity` 日供餐能力、`meal_price` 售价；留空用配置示例值。
- **公式**（阶段 5 起成本按容量分配后的餐数算，同时保留按距离理论需求）：
  - 按距离理论日需求 = `round(覆盖老人数 × 就餐率 × 每人每天餐次)`；容量分配后日需求 = 该候选点在步行阈值内按「步行时间从近到远、装满顺延、都装不下记未服务」分到的餐数；月需求 = 日需求 × 月运营天数
  - 配送日餐数 = `round(日需求 × 配送比例)`；堂食日需求 = 日需求 − 配送日餐数
  - 月固定成本 = 月租 + 人工 + 水电；月变动成本 = 食材单价 × 月需求餐数 + 配送单价 × 月配送餐数；月总成本 = 固定 + 变动
  - 每餐成本 = 月总成本 ÷ 月需求餐数；盈亏平衡补贴 = `max(0, (月总成本 − 售价 × 月需求餐数) ÷ 月需求餐数)`；补贴缺口 = 盈亏平衡补贴 − 当前补贴标准（正为缺、负为结余）
  - 每新增覆盖老人一次性成本 = 改造投入 ÷ 新增覆盖老人数；每新增覆盖老人月成本 = 月总成本 ÷ 新增覆盖老人数（新增为 0 时不适用，返回 `null`）；每覆盖老人月成本 = 月总成本 ÷ 覆盖老人数
  - 供餐缺口 = 容量分配后日需求 − 日供餐能力；餐位缺口 = 堂食日需求 − 餐位数 × 餐位日翻台次数；`fits_capacity` 仅在两者都不缺时为真；`capacity` 另存 `theoretical_gap_daily`、`theoretical_seat_gap_daily`、`fits_theoretical_capacity`
  - 覆盖老人数取本轮评分结果的 `metrics.covered_elderly`，新增覆盖取 `delta_vs_baseline.covered_elderly`（按距离口径，与容量内服务老人不是同一个数）
- **报告 `cost`**：`assumptions.values` 与 `assumptions.sources`（`config_default` / `ledger_saved` / `request_override`）、`by_candidate[]`（每候选分配后需求与 `theoretical_daily_meals`、成本、单位成本、容量、配送、测算提示）、`formulas`、`subsidy_policy`、`note`、`allocation`、`optimizer`。`limitations` 写明示例参数、非真实报价与政策待核实。

### 9.6 按容量分配与预算内组合（阶段 5）

- **配置**：`config/audit.config.json` 的 `cost.optimizer`：`max_points`（最多 3 个点）、`top_n`（输出前 3 套）、`default_budget_capex`（默认改造投入预算 200000 元）。
- **按容量分配（`src/calc/allocation.js`）**：
  - 每个采样点日需求 = `老人数 × 就餐率 × 每人每天餐次`；在步行阈值内按步行时间从近到远分到现有助餐点与候选点（同分钟现有优先、id 排序）；
  - 前一助餐点装满（剩余能力 = 0）后余量顺延到下一个可达点；所有可达点都装不下记为「未服务」；
  - 处理顺序：可达点少的采样点先分（避免被可选点多的采样点抢光），同条件老人多先分，再按 id 排序，结果可复现；
  - 设施容量：候选点 = 日供餐能力；现有助餐点填了餐位数 = `餐位数 × 餐位日翻台次数`，没填 → 容量未知（不设上限）并在 `notes` 与页面标注；
  - 服务老人按分到的餐数比例折算：`采样点老人 × 分给该点的餐数 ÷ 采样点日需求`。
  - 报告 `cost.allocation`：`totals`（总需求、容量内服务餐数/月餐数/服务老人、未服务餐数/老人、按需求覆盖率）、`facilities[]`（容量及来源、可达老人/餐数、实际分到餐数、服务老人、利用率）、`samples[]`（逐采样点分配与未服务）、`notes`。
- **预算内组合（`src/calc/planOptimizer.js`）**：
  - 候选点最多 12 个，枚举 1–`max_points` 点全部组合（12 点时 `C(12,1)+C(12,2)+C(12,3)=298` 种）；只保留改造投入之和 ≤ 预算的组合；
  - 每个可行组合用同一套按容量分配计算「现有助餐点 + 组合内候选点」的服务老人，容量内新增服务老人 = 加入后服务老人 − 基线服务老人；同时算按距离新增覆盖老人（不看容量）；
  - 组合月总成本 = 各成员（月租 + 人工 + 水电 + 食材单价 × 月分到餐数 + 配送单价 × 月配送餐数）；入选但没分到需求的候选点仍计月固定成本；不含售价与补贴收入；
  - 排序：容量内新增服务老人多 → 按距离新增覆盖多 → 月总成本低 → 改造投入低 → id 字典序；输出前 `top_n` 套与推荐 1 套；预算为 0 或没有可行组合时如实说明；
  - 报告 `cost.optimizer`：`budget_capex`、`budget_is_default`、`max_points`、`top_n`、`candidate_count`、`combos_total`、`feasible_count`、`baseline`、`schemes[]`、`recommended`、`notes`。接口 `POST /api/audit` 与 `POST /api/audit/job` 接受 `budget_capex`（非负数，元；缺省用配置默认预算），非法值返回 400。
- **页面入口**：首屏三张卡——「补在哪」显示推荐组合、单位投入与预算输入（「换方案」轮换前 3 套）；「花多少钱」显示推荐组合改造投入/月总成本与首推点每餐成本/盈亏平衡补贴，「调参数」展开 6 个假设；「还缺什么核实」显示场地核实摘要与「去核查」/「导出核查表」。缺口明细、候选排序（含排序偏好）、15 vs 10 对比、上会建议全文、数据来源与调用日志默认折叠；打印前自动展开。
