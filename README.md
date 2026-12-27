# 银发助餐点规划师 · Silver Meal Planner

> **B 类（形式 B：使用高德 AI 能力的应用）参赛作品** · 街道级「15 分钟助餐圈」覆盖审计与补点选址
> 输入一个街道 → 出一份**可复算**的审计报告：覆盖率（估算）→ 缺口社区 → 候选点排序 → 改阈值/改权重重算。

- **高德能力**：高德 MCP · 高德 Web 服务 API · 高德 JS API（三通道，见 `src/tools/amap.js`、`public/app.js`）
- **Key 全部走环境变量**：`AMAP_WEB_KEY` / `AMAP_JS_KEY` / `AMAP_SECURITY_CODE`（+ 可选 `LLM_API_KEY` / `DEMO_ONLY` / `MCP_ENDPOINT`）
- **没填 Key 也能跑**：自动进入「演示模式」，页面顶部黄条标「预演数据」；**填上 Key 重启 → 自动切实时**
- **前端不出现 Web Key**：Web Key 只在服务端 `.env`；JS Key 走 `/jsapi-config.js`（只吐 JS Key + 安全密钥）
- **配色**：深墨绿 `#0E3B2E` + 暖白 `#F7F4EC` + 黄铜金 `#C99A3D` + 砖橙 `#D97706`（**无蓝紫**）
- **依赖只有 1 个**：`express`（Node ≥ 18，ESM，无构建）

---

## 1. 3 步跑起来（本地）

```bash
# ① 装依赖（只有 express）
npm install

# ② 配 Key（可选 —— 不配也能跑「演示模式」）
cp env.example .env       # Windows: copy env.example .env
#   → 打开 .env，填 AMAP_WEB_KEY / AMAP_JS_KEY / AMAP_SECURITY_CODE（从哪申请见 env.example 注释）

# ③ 启动
npm start                  # → http://localhost:3000
```

打开 http://localhost:3000 → 点「开始审计」→ 出报告。
不填 Key 时：页面顶部黄条显示「**预演数据（演示模式）**」，所有老人数带「估算」标签。
填了 Key 后：右上角变「**实时 · 高德 Web 服务 API**」，页面自动调高德接口（每次调用写 `logs/calls.log`）。

**其他命令**

| 命令 | 做什么 |
|---|---|
| `npm test` | 跑 29 条单测（`tests/scoring.test.js`：权重归一 / min-max / haversine / 估算口径 / 端到端 / 阈值单调 / 未匹配采样点 / 数据底座校验与分摊 / 望京公开底稿离线审计 / 精确步行并发缓存中断超时 / 场地核实校验与台账持久化 / 成本公式手算与参数合并 / 报告集成筛选与重算 / 按容量分配手算 / 预算内组合手算与并列规则） |
| `node scripts/resolve-pilot.mjs` | 用高德 `place_text`/`geocode`/`place_around` 解析试点底稿坐标与社区周边小区数（已跑过，结果已写回 `data/pilot-wangjing.json`） |
| `node src/demo-data.js` | 重新生成演示数据集 `data/demo-wangjing.json`（固定种子，结果可复现） |
| `curl -X POST localhost:3000/api/audit -H "content-type: application/json" -d '{}'` | 命令行验接口 |
| `curl "localhost:3000/api/calls?format=csv" -o calls.csv` | 导出调用日志 CSV |

---

## 2. 环境变量（用户要填的）

| 变量 | 必填 | 从哪申请 / 怎么填 | 用途 |
|---|---|---|---|
| `AMAP_WEB_KEY` | 想切实时要 | https://console.amap.com/dev/key/app → 新建 Key → 服务平台选 **Web 服务 API** | 周边搜索 / 关键词搜索 / 地理编码 / 逆地理编码 / 步行路径 / 天气 |
| `AMAP_JS_KEY` | 要地图时要 | 同上 → 服务平台选 **Web 端（JS API）** | 地图打点、覆盖包络、街道边界 |
| `AMAP_SECURITY_CODE` | 配 JS Key 时必填 | 与 JS Key 成对生成的安全密钥 | JS API 安全密钥（`window._AMAPSecurityConfig`，官方文档要求**在加载脚本之前**设置） |
| `LLM_API_KEY` | 可选 | 任意 OpenAI 兼容接口 | 只用来写「一句话结论」；**不参与算数、不得编数字**；留空用内置模板句 |
| `LLM_BASE_URL` / `LLM_MODEL` | 可选 | 默认 `https://api.openai.com/v1` / `gpt-4o-mini` | 同上 |
| `DEMO_ONLY` | 可选 | `1` = 强制演示模式（不调高德）；留空 = 有 Web Key 时自动实时 | 演示/录屏用 |
| `MCP_ENDPOINT` | 可选 | 高德 MCP Server 的 Streamable HTTP 端点 | **填了就先走 MCP，失败自动降级 Web 服务 API** |
| `PORT` | 可选 | 默认 3000 | 端口 |

> ⚠️ **红线**：`.env` 不要提交到仓库或压缩包；**不要把 Web Key 写进前端或文档**。
> JS API 安全密钥在官方文档里推荐「代理服务器转发」；本实现用 `window._AMAPSecurityConfig.securityJsCode`（官方「明文方式」，页面注明不推荐生产）。

---

## 3. 目录结构

```
silver-meal-planner/
├─ package.json               # 只有 express 一个依赖
├─ env.example                # 每个变量的申请入口 + 说明（照抄即可）
├─ Dockerfile                 # docker build -t silver-meal-planner .
├─ vercel.json                # 可部署到 Vercel（serverless 入口 = src/server.js）
├─ README.md                  # 本文件
├─ config/audit.config.json   # 唯一参数真相源（阈值/权重/缺口 60%/抽样 10/降级链/日志字段）
├─ data/demo-wangjing.json    # 演示数据集（望京街道；全部估算，有标注）
├─ data/pilot-wangjing.json   # 阶段 0 试点数据底稿（望京街道公开来源，schema community-dataset/v1）
├─ data/walk-cache.json       # 精确模式步行路径缓存（按坐标键，下次续算）
├─ data/venue-ledger.json     # 阶段 3/4 场地与成本台账（页面保存后生成；按街道+名称存，可不入库）
├─ docs/audit-guide.md        # 可复用方法包（输入字段/权重/框架/换城市/迁移/数据底座 schema/场地与成本）
├─ docs/proposal.md           # 作品方案文档（Word 版 docs/proposal.docx）
├─ docs/video-script.md       # 录屏口播文案（约 2 分 50 秒）
├─ logs/calls.log             # 调用日志（JSON Lines，运行后生成）
├─ public/
│  ├─ index.html              # 一页报告：P1 输入 / P2 概览 / P3 地图 / P4 覆盖率+缺口 / P5 候选点排序 / P6 日志 / P7 口径 / P8 导出
│  ├─ app.js                  # 原生 JS：渲染 + 地图（AMap JS API）+ 滑块重算 + 日志
│  ├─ styles.css              # 深墨绿 + 暖白 + 黄铜金；手机响应式；@media print 导出 A4
│  └─ favicon.svg
├─ scripts/tune-demo.mjs      # 演示数据候选点位置微调（可选）
├─ scripts/resolve-pilot.mjs  # 试点底稿坐标 / 周边小区 POI 解析
├─ src/
│  ├─ server.js               # Express：静态 + /api/audit /api/audit/job /api/datasets /api/venue-ledger /api/calls /api/meta /healthz /jsapi-config.js
│  ├─ cli.js                  # 命令行跑一次审计：`npm run audit:cli`
│  ├─ service/auditService.js # 编排：取数（demo/实时/数据底座）→ 快速或精确步行 → 计算 → 组装 audit-report/v1
│  ├─ service/communityDataset.js # 数据底座校验、定位、人口分摊、自动候选点、待补清单
│  ├─ service/walkBatch.js    # 精确步行批处理：并发池、坐标缓存、额度/超时/中断停止
│  ├─ service/venue.js        # 阶段 3：场地核实字段校验、可参评判定（已核实+无障碍+消防）、台账合并
│  ├─ service/ledger.js       # 阶段 3/4：场地与成本台账 data/venue-ledger.json 读写（原子写）
│  ├─ tools/amap.js           # 高德统一入口：MCP → Web 服务 API → 抛错（上层降级）
│  ├─ tools/logger.js         # calls.log（ts/tool/params_hash/returned/elapsed_ms/http_status/channel/cached）
│  ├─ calc/scoring.js         # 纯函数：覆盖率/可达率/公平性/重叠惩罚/score/Δ/缺口 + 归一化
│  ├─ calc/cost.js            # 阶段 4：成本/餐位/配送/补贴/单位成本纯函数（可复算；有容量分配时按分到的餐数算）
│  ├─ calc/allocation.js      # 阶段 5：按容量把采样点需求分到现有/候选助餐点（装满顺延、都装不下记未服务）
│  ├─ calc/planOptimizer.js   # 阶段 5：预算内枚举 1–3 点候选组合，挑容量内新增服务老人最多的组合（并列规则可复现）
│  ├─ llm/conclusion.js       # 一句话结论（LLM 只润色；无 Key 用模板）
│  ├─ llm/advice.js           # 上会建议与风险（3 条建议 + 2 条风险；大模型受数字白名单约束，失败退回模板）
│  ├─ llm/client.js           # 大模型调用统一入口（超时 / 熔断 / 缓存，不记密钥）
│  └─ demo-data.js            # 演示数据集生成（固定种子）
└─ tests/scoring.test.js      # 29 条单测（node --test）
```

---

## 4. 高德能力怎么用（三通道）

| 通道 | 用在哪 | 代码位置 | 失败兜底 |
|---|---|---|---|
| **高德 MCP**（`MCP_ENDPOINT` 填了才用） | 12 项里我们用 7 项：地理编码、逆地理编码、周边搜索、关键词搜索、步行路径规划、天气查询、详情搜索 | `src/tools/amap.js → callMcp()`；工具名映射 `MCP_TOOL_NAMES` | 失败 → 立刻转 Web 服务 API（日志 `channel: "mcp"` + 失败原因 → 再写 `channel: "webapi"`） |
| **高德 Web 服务 API** | `v3/place/around`、`v3/place/text`、`v3/geocode/geo`、`v3/geocode/regeo`、**`v3/direction/walking`**、`v3/weather/weatherInfo`、`v3/place/detail` | `src/tools/amap.js → callWeb()` | 失败 → 缓存 → 演示模式（页面黄条标注「预演数据」） |
| **高德 JS API 2.0** | `AMap.Map` / `AMap.Marker` / `AMap.CircleMarker` / `AMap.Polygon`（覆盖包络）/ `AMap.DistrictSearch`（街道边界）/ `AMap.InfoWindow` | `public/index.html`（加载脚本 + 安全密钥）→ `public/app.js → renderMap()` | 没配 JS Key → 自动改「**坐标散点 SVG 示意图**」（页面照样可看可点） |

**调用顺序**（实时模式）：① 地理编码街道中心 → ② 周边搜索现有助餐点（3 关键词）→ ③ 周边搜索代理点（居委会/社区卫生服务站/居民小区）→ ④ 关键词搜索 3 个候选点 → ⑤ **步行路径抽样 ≤10 对** → ⑥ 天气（可选）→ ⑦ 计算（确定性代码，不调高德）→ ⑧ 报告。

**端点溯源（官方文档，2026-12-26 实抓 200）**
- 搜索 POI：https://lbs.amap.com/api/webservice/guide/api/search
- 路径规划：https://lbs.amap.com/api/webservice/guide/api/direction —— **步行官方基础 URL 是 `/v3/direction/walking`**（v5 未在官方页核实；若你账号能用 v5，用调通的那个并在注释写实）
- 地理/逆地理：https://lbs.amap.com/api/webservice/guide/api/georegeo
- 天气：https://lbs.amap.com/api/webservice/guide/api/weatherinfo
- MCP 12 项：https://lbs.amap.com/api/mcp-server/summary
- JS API 安全密钥：https://lbs.amap.com/api/javascript-api-v2/guide/abc/jscode

**配额控制**（省钱）：只查 1 个街道；`radius=1500`、`offset≤25`；步行路径**只抽样 ≤10 对**（粗算，结论为估算）。

---

## 5. 页面（P1–P8，全部可点）

| 块 | 用户看到什么 | 能点什么 |
|---|---|---|
| P1 输入 | 地点 / 步行阈值(15·10) / 数据底座下拉 / 「开始审计」；步行精度、候选点勾选与「核查」、数据文件导入收进「更多设置」折叠 | 「开始审计」；切阈值、步行模式、数据底座即重算；精确模式显示进度条与「中断」 |
| 首屏概览 | 一句话结论 + 3 个 KPI（覆盖率 / 缺口 / 首选新增覆盖）；下方三张决策卡：**补在哪**（预算内推荐组合 + 「换方案」轮换前 3 套 + 预算输入）、**花多少钱**（4 个数字：「推荐组合改造投入 / 月总成本、首推点每餐成本 / 盈亏平衡补贴」+ 「调参数」展开 6 个假设）、**还缺什么核实**（核实摘要 + 「去核查」/「导出核查表」） | 改预算按新预算重算；「换方案」轮换前 3 套；「调参数」展开后改任一参数立即重算并保存台账 |
| P3 地图 | 现有助餐点 / 采样点（可达金·缺口红）/ 候选点 / 覆盖包络 | 右上角「图层」按钮展开 4 个图层开关；无 JS Key 时显示 SVG 散点示意 |
| 折叠 1 缺口明细 | 覆盖率公式逐项 + 缺口清单（只列缺口到社区名），默认收起 | 点开查看；点一行地图定位 |
| 折叠 2 候选排序明细 | 排序偏好（4 个权重滑块 + 「公平优先」一键切换 + 「恢复均衡」） + 排序表（含场地核实标签与成本效果列）+ 基准对比 + 「为什么排第一」+ 联合补点方案，默认收起 | 拖滑块即重算；★推荐高亮 |
| 折叠 3 上会建议全文 | 3 条建议 + 2 条风险与生成方式，默认收起 | — |
| 折叠 4 15 分钟 vs 10 分钟 | 并排对比表与说明，默认收起 | — |
| 折叠 5 数据来源与调用日志 | 可信度卡、数据底座摘要、「调用日志与口径」入口，默认收起 | 「调用日志与口径」打开 4 页签弹窗（日志 / 口径与局限 / 数据底座来源 / 报告规范） |
| 核查弹窗（合并） | 候选点场地、现有助餐点两个页签，各自一张场地表，点「核查」行内展开表单 | 保存并重算，写入 `data/venue-ledger.json`；「仅已核实…参与排序」筛选仍在「更多设置」 |
| P8 导出 | 顶栏「导出 ▾」菜单收拢 5 个入口 | 上会简报(.doc) / 现场核查表(.doc) / 复制上会摘要 / 下载报告(.json) / 打印 A4；「报告规范与导出」页签内也保留下载按钮 |

> 文件规范：`audit-report/v1`（字段清单见 `docs/audit-guide.md` 第 7–8 节）；文件名 `助餐点覆盖审计_<街道>_<YYYY-MM-DD>.doc / .json`。数字、排序、对比由确定性代码计算；大模型只在上会建议里组织语言并通过「不新增数字」校验，不可用时自动退回规则模板并在 `advice.by` 标注。

### 5.1 阶段 0–2：试点数据底座与精确步行

- **阶段 0 试点**：选北京市朝阳区望京街道，公开来源整理成 `data/pilot-wangjing.json`（`schema: community-dataset/v1`）：29 个社区名单、街道 65+ 老年人口 19639 人等公开口径、15 个现有助餐点地址/覆盖社区、3 个候选点（示例，场地待核实）、补贴标准（市级原文）。社区级老年人口与边界未公开 → 用 `estimate_missing_population:true` 按社区周边居民小区 POI 数（`proxy_weight`）最大余数分摊，全部标 `is_estimate:true`；`meta.missing_fields` 列出缺的字段，页面与报告均标「估算/待补」。
- **阶段 1 数据底座**：下拉选内置底稿或导入 JSON（上限 1MB、300 社区/200 设施）。后端校验字段、补齐缺坐标设施（实时模式在线解析）、按人口/户数/公开总量分摊计算社区覆盖率、缺口与候选优先级；无候选点时用社区中心点自动生成最多 3 个（名字带“自动生成”）。未导入真实社区时，缺口表按采样点逐行列出并标「未匹配到真实社区」（`gap_unit: 个采样点`），报告与导出表头为「社区 / 采样点」；数据底座质量、待补清单、字段来源在「数据底座与来源」页签和 `report.dataset` 中。页面可下载录入模板（保留社区名单与坐标，真实人口/边界待填）。
- **阶段 2 精确步行**：快速模式沿用抽样（实时不带底稿时 ≤10 对；带底稿时全部按直线×1.3 近似并在可信度警告）；精确模式对「全部采样点 × 现有/候选点」调用高德步行（默认上限 480 对、并发 3、单对超时 8s、总超时 240s），按坐标写 `data/walk-cache.json`，同一次/下次运行直接命中缓存续算；任务接口 `POST /api/audit/job` + `GET /api/audit/job/:id`（进度）+ `POST /api/audit/job/:id/abort`（中断，用已取到结果出报告）。触发额度受限（错误码 10003/10004/10021/10041/10044 等）、连续超时或总超时即停下，剩余点对标为近似；近似占比 >10% 自动警告，精确目标 ≤10%。单测覆盖并发池、缓存、中断、额度/超时停止与单对失败隔离。
- **接口**：`GET /api/datasets`、`POST /api/audit`（支持 `walk_mode: fast|exact`、`dataset_id` 或 `dataset` 对象、`only_verified_candidates`、`cost_assumptions`）、`POST /api/audit/job`、`GET /api/audit/job/:id`、`POST /api/audit/job/:id/abort`。
- **未做**：阶段 5–6（多场景与 MCP 实测、真实试用材料）尚未开工。

### 5.2 阶段 3–4：场地核实与成本测算

- **阶段 3 场地台账**：候选点增加场地类型、面积、月租、产权/出租方、联系人、可用时间、无障碍、消防、运营主体、核实状态（未核实 / 已电话核实 / 已实地核实）、核实时间、备注；现有助餐点增加营业状态、餐位数、运营方、核实状态与时间。自动抓取的 POI 与公开资料默认「未核实」，点候选点旁或场地表里的「核查」弹窗填写，保存到 `data/venue-ledger.json`（按街道 + 名称存，刷新后仍在）。勾选「仅已核实且无障碍/消防通过的候选点参与排序」后，只有核实状态为电话/实地且无障碍、消防都明确「满足」的候选点参与评分（未满足的仍列在场地清单并说明原因）；报告新增 `venue`（现有/候选场地行、摘要、只有已核实筛选标记），现有助餐点待核实清单与候选点现场核查项可点「导出场地核查表」下载可打印 .doc。Word 简报与摘要同步带场地核实状态。
- **阶段 4 成本测算**：候选点运营方案输入改造投入、月租、人工、水电、食材、配送费、餐位数、日供餐能力、售价（在「核查」弹窗内填写，留空用 `config/audit.config.json` 的 `cost.defaults` 示例参数）；街道共用假设为就餐率、每人每天餐次、月运营天数、配送比例、餐位日翻台次数、补贴标准（页面成本卡可改，保存台账，改任一参数立即重算）。按覆盖老人数与就餐率估算需求餐数，输出一次性投入、月固定/变动/总成本、每餐成本、盈亏平衡所需补贴与补贴缺口、每新增覆盖一位老人成本（新增为 0 标注不适用）、需求餐数 vs 日供餐能力/餐位日接待能力缺口、配送量与配送成本。排序表加「成本效果」列；报告新增 `cost`（假设与来源、公式、示例参数声明、逐候选结果）；Word 简报新增「六、成本测算（估算）」并写清假设与公式，补贴参数标注「示例参数，待按当地政策核实」。
- **接口**：`GET /api/venue-ledger?street=`、`POST /api/venue-ledger/candidate`（`{street,name,patch}`）、`POST /api/venue-ledger/existing`、`POST /api/venue-ledger/assumptions`；`POST /api/audit` 与精确任务透传 `only_verified_candidates`（布尔）、`cost_assumptions`（对象，仅在本次请求覆盖，不写回台账）与 `budget_capex`（非负数，元；缺省用 `cost.optimizer.default_budget_capex`）。

### 5.3 阶段 5（算法优化与界面简化，2026-12-27）

- **按容量分配需求**（`src/calc/allocation.js`）：每个采样点按「就餐率 × 每人每天餐次」折算日需求，在步行阈值内按步行时间从近到远分到现有助餐点与候选点；前一个点装满（日供餐能力用完），余量顺延到下一个可达点；所有可达点都装不下记为「未服务」。可达点少的采样点先分（同条件老人多先分、id 排序，结果可复现）。现有助餐点没填餐位数 → 容量按未知（不设上限）并标注；填了 → 容量 = 餐位数 × 日翻台次数；候选点容量 = 日供餐能力。报告新增 `cost.allocation`（逐点可达/分到餐数/服务老人/利用率、逐采样点分配明细、未服务合计与说明），同时保留「按距离覆盖」（评分与覆盖率）与「容量内能服务」两套数；成本改为按实际分到的餐数计算（`demand.mode:'allocated'`），并保留 `theoretical_*` 按距离理论需求。
- **预算内挑最优组合**（`src/calc/planOptimizer.js`）：候选点最多 12 个，枚举 1–3 点全部组合（12 点时 298 种）；只保留改造投入之和 ≤ 预算的组合，选容量内新增服务老人最多的；并列时依次比按距离新增覆盖、月总成本、改造投入、id 字典序；输出前 3 套与推荐 1 套，预算为 0 或没有可行组合时如实说明。报告新增 `cost.optimizer`（方案对比、逐点分到餐数、单位投入与缺口等），`cost.by_candidate[].capacity` 保留按分到的需求计算的供餐缺口与餐位缺口。
- **界面简化**：顶栏只留地点 / 数据底座 / 开始审计与「导出 ▾」菜单（简报、核查表、摘要、JSON、打印 5 个入口收进菜单）；首屏是一句话结论 + 3 个数字 + 三张决策卡（补在哪 / 花多少钱 / 还缺什么核实）；缺口表、候选排序明细（含「排序偏好」）、15 分钟 vs 10 分钟对比、上会建议全文、数据来源与调用日志默认折叠；候选点与现有助餐点两张场地表合并到「核查」弹窗的两个页签；地图图层开关收进地图右上角「图层 ▾」按钮。所有原有功能保留，打印前自动展开折叠区。

---

## 6. 部署（公网可开，评委无需 Key）

### 6.1 自建 / 云服务器（最简单）
```bash
npm install --omit=dev
PORT=3000 node src/server.js      # 用 pm2 / systemd 守护；nginx 反代 + HTTPS
```
在服务器上建 `.env` 填 Key（或环境变量注入），重启即可。

### 6.2 Docker
```bash
docker build -t silver-meal-planner .
docker run -d --name smp -p 3000:3000 --env-file .env silver-meal-planner
```

### 6.3 Vercel
- 仓库已带 `vercel.json`（`src/server.js` 为入口，导出 `app`）。
- `vercel --prod` 或 GitHub 导入；环境变量在 Vercel 控制台填（`AMAP_WEB_KEY`、`AMAP_JS_KEY`、`AMAP_SECURITY_CODE`）。
- 注意：Vercel 文件系统只读/临时 → `logs/calls.log` 可能写不进；**日志以演示/本地为准**（或挂外部存储）。
- **兜底**：同时交 GitHub 仓库 + ZIP（含本 README）。

### 6.4 Netlify
- 用 `netlify.toml`（本仓库未内置；可加）或直接「Functions」包装 `src/server.js` 导出的 `app`。
- 或更简单：Netlify 静态托管前端 + 把 `/api/*` 指到自建后端（改 `public/app.js` 的 `fetch` 前缀）。

### 6.5 提交前自测（FAQ Q22 生死线）
- 无痕浏览器 + **另一台设备（手机 4G）** 打开 URL → 能看报告、能改阈值/权重重算；
- 前端 **不出现 Web Key**；**无需登录、无需装环境**。

---

## 7. 口径（写进页面 P7，答辩三问的答案）

| 口径 | 规则 |
|---|---|
| 人口三档 | 七普 2020 街道级公开汇总 → 区/市统计年鉴 → **代理指标**（小区户数 × 户均人口 2.4 × 老龄化率 0.25）；**都标「估算」** |
| 步行可达 | `duration`(秒) ≤ 阈值（15/10 分钟）；假设 **上午 10:30 出发、步行、不绕路**；**15 分钟 ≈ 800 m 是换算不是实测** |
| 抽样 | 快速模式：实时未带底稿最多抽样 10 对步行路径；带数据底稿快速模式不调用步行，全部按直线×1.3 近似并警告。精确模式：全部采样点 × 现有/候选点调用高德步行（默认上限 480 对、并发 3、坐标缓存、可中断续算），近似占比 >10% 自动警告 |
| 缺口 | 覆盖率 < 60% 或 15 分钟不可达（可调 `config.scope.gap_threshold_ratio`） |
| 公平性 | 该候选点 15 分钟圈内「特殊困难老年人（高龄/独居/低保等，民发〔2023〕58 号口径）」估算数 ÷ 全街道特殊困难老年人估算数 |
| 综合分 | `0.50·norm(覆盖老人数) + 0.30·可达率 + 0.15·公平性 − 0.05·重叠惩罚`（权重改了自动归一化 `w'=w/Σw`；四个指标先 min-max 到 0..1） |
| Δ | 加入候选点后新覆盖的估算老人数（可复算） |
| 降级链 | `MCP → Web 服务 API → 缓存 → 演示模式（黄条标注「预演数据」）` |

> 政策原文：《积极发展老年助餐服务行动方案》（民发〔2023〕58 号）「综合考虑辖区内老年人口规模、助餐服务需求、服务半径等因素」—— 我们算的正是这三件事（政策类引用**待核实原文**，以官方最新发布为准）。

---

## 8. 演示（复赛 60 秒）

1. 打开页面 → 点「开始审计」→ 报告出来（一句话结论 + 覆盖率 74.4% + 缺口 4 个 + 候选点排序）。
2. **阈值 15 → 10**：覆盖率 → 31.8%，缺口社区 → 9 个（「改一个数，结论全变」）。
3. **点「现场演示：公平性 0.15 → 0.50」**：B 从第 3 名升到第 2 名、A 降到第 3 名（「公平性——最需要的人是不是被漏掉」）。
4. 取消勾选候选点 A → 只剩 2 个参评（「换候选点重新出结论」）。
5. 滚到 P6 调用日志 → 翻表 → 「这是今天的调用日志：工具 / 参数 / 返回条数 / 耗时 / 通道」。
6. 右上角「实时 / 演示」箭头：演示模式读缓存，**页面黄条常驻「预演数据」**。

> 演示模式的所有老人数是估算演示值（`data/demo-wangjing.json`），**不得当作普查数据引用**。真实数据请填 Key 后跑实时模式，并按三档口径替换 `data/` 中的人口底表。

---

## 9. 已知限制

- 演示模式的步行判定 = 直线距离 ÷ 72m/min × 1.3 绕行系数近似（**不是高德实测**）；实时模式用高德步行路径 `duration`。
- 数据底稿里的社区级老年人口是「街道公开总量按社区周边小区 POI 数分摊」的估算（`is_estimate:true`），不是普查数据；社区边界、候选场地权属/面积/租金、助餐点营业状态与日供餐量仍待街道或实地补充。
- 精确模式受高德步行配额与耗时限制：默认上限 480 对（约 2–3 分钟，按 3 对/秒），超出部分或额度受限/超时/中断时保留为直线近似，报告 `credibility.warnings` 与 `walk.stop_reason` 如实标注；缓存文件 `data/walk-cache.json` 在只读部署环境（如 Vercel）可能无法持久化。
- 实时模式需要 Key；无 Key 的评委环境自动落演示模式（页面标注，不冒充实时）。
- 街道边界（`AMap.DistrictSearch`）依赖 JS API，无 JS Key 时不显示（不影响报告）。
- 未接入真实运营数据（营业状态/价格需人工核对）。阶段 3/4 的场地与成本字段默认未核实/为示例参数，页面可手工填写保存，但保存的是人工核查结果与报价，不是自动抓取的真实运营数据；只读部署环境（如 Vercel）无法持久化 `data/venue-ledger.json`。
- 成本测算全部基于示例参数与用户填写的假设（就餐率、改造投入、租金、人工、食材、配送费、售价、补贴标准等），不是真实报价或预算；补贴标准引用京民养老发〔2022〕69 号市级原文作示例，需按当地现行政策核实。
- 按容量分配中，现有助餐点未填餐位数时容量按未知（不设上限）处理并在结果里标注，容量内服务人数会偏乐观；在「核查」填入实际餐位数并重新审计后才接近真实。预算内组合的月成本只含月租 + 人工 + 水电 + 食材 + 配送，未扣售价与补贴收入，也未计运营年限与折旧；预算默认 20 万元（`cost.optimizer.default_budget_capex`），可在页面「补在哪」卡中修改。
- 大模型只负责上会建议的语言组织；Key 缺失、鉴权失败、超时或输出含报告外数字时会自动退回规则模板，报告里 `advice.by` 如实标注（不会伪造 AI 输出）。
- Vercel 等只读文件系统上 `calls.log` 可能不持久（见 §6.3）。
- 所有分数预估/对比为【推断】，不是官方评分；**不编数字**。

---

## 10. 自检结果（本次 2026-12-26 16:40–16:55 实际跑过）

| 检查 | 结果 |
|---|---|
| `npm install` | ✅ 68 packages（仅 express 一棵依赖树） |
| `npm test` | ✅ 6/6 pass |
| `GET /healthz` | ✅ 200 `{"ok":true,"mode":"demo",...}` |
| `POST /api/audit {}` | ✅ 200；覆盖率 74.4% · 缺口 4 个 · C1 A2 B3 |
| `POST /api/audit {"threshold_min":10}` | ✅ 覆盖率 31.8% · 缺口 9 个 |
| `POST /api/audit {"weights":{…equity:0.5}}` | ✅ B 从 3→2 名，A 从 2→3 名 |
| `GET /api/calls?format=csv` | ✅ CSV 可导出 |
| 真浏览器（Playwright + Chrome） | ✅ 阈值下拉、公平性预设、候选点勾选/取消/再勾、日志页、地图降级 SVG、手机 390px 均正常；无 pageerror |
| 无 JS Key 的降级 | ✅ 显示 SVG 散点示意图（不空白） |

### 10.1 阶段 0–2 自检（2026-12-27 实际跑过）

| 检查 | 结果 |
|---|---|
| `npm test` | ✅ 21/21 pass（新增 9 条：未匹配采样点、分摊合计、底稿离线审计、精确步行批处理/缓存/中断/超时/额度/失败隔离等） |
| `GET /api/datasets` / `GET /api/datasets/pilot-wangjing` | ✅ 返回望京底稿：29 社区 / 15 助餐点 / 3 候选 / 3 条补贴；待补字段 4 项 |
| 演示模式 + 底稿（`POST /api/audit`） | ✅ 0.05–0.2s；29 社区全部估算、19639 人、15/15 已定位、0 缺口、候选 3 个；警告仅「演示模式直线×1.3」 |
| 实时模式（不导入） | ✅ 缺口表逐采样点（`matched:false`、`gap_unit:个采样点`），一句话结论为「缺口 13 个采样点（未匹配到真实社区）」 |
| 实时模式 + 底稿（小样本 3 社区 2 现有 1 候选，精确模式） | ✅ 9 对真实步行 3.3s 完成、并发 3、近似占比 0%；再次运行 8ms 全部命中缓存 |
| 精确模式中断与续算 | ✅ 24 对中止于 14 对 → 产出 17/24（含 3 个进行中完成），`stop_reason:aborted`，警告写明剩余 7 对近似；再次运行从缓存补齐 24/24、近似占比 0% |
| 页面验收（内置浏览器，830px 宽） | ✅ 数据底座下拉加载底稿 → 卡片摘要、质量标签、缺口标签切「缺口社区」、步行提示更新；「数据底座与来源」页签 6 张表（社区/现有/候选/补贴/人口参照/服务参照）；精确模式进度条与中断按钮实测（480 对任务跑到 139 对中断，页面输出真实对数/近似占比/警告）；控制台 0 error，横向溢出 0 |
| 录入模板重导入 | ✅ 关闭分摊估算的导出模板重新导入：29 社区全部进待补清单，警告提示无法计算；非法 schema 返回 400 与中文错误 |

### 10.2 阶段 3–4 自检（2026-12-27 实际跑过）

| 检查 | 结果 |
|---|---|
| `npm test` | ✅ 26/26 pass（新增 5 条：场地字段与可参评判定、成本公式手算与容量缺口、成本参数校验与合并顺序、台账保存/合并/清空/重读、报告集成筛选与请求覆盖） |
| 接口 | ✅ `GET /api/venue-ledger` 返回配置示例参数与政策引用；`POST candidate`/`existing`/`assumptions` 保存后重读仍在；`POST /api/audit` 带 `only_verified_candidates:true` 只评分可参评点并返回 `venue.summary.excluded_by_filter`；带 `cost_assumptions` 覆盖就餐率后日需求与变动成本随之变化且不写回台账；非法 `cost_assumptions` 返回 400 |
| 页面验收（内置浏览器） | ✅ 望京底稿下保存候选场地（面积/租金/无障碍/消防/已实地核实）与现有助餐点营业状态 → 重算并刷新页面后仍在；开启「仅已核实…」后 3 个候选剩 1 个参评、其余 chips 标「未满足核实条件」；成本卡改就餐率 0.25→0.5 立即重算（日需求 1769→3538 份）并写入台账；恢复示例参数回到 0.3 等默认值；弹窗改运营方案（日供餐能力 300→2500、人工 12000→15000）后月固定成本 18000→21000、容量由不足变够用；控制台 0 error、横向溢出 0 |
| 导出 | ✅ 排序表含成本效果列；上会简报（.doc）含成本测算与场地核实等章节且无 undefined/NaN（当前章节编号见 §10.3）；上会摘要含场地核实、成本测算行；现场核查表 HTML 含现有助餐点待核实表与候选点核查表（15 + 3 行 + 空白填写行） |
| 清理 | ✅ 验收写入的测试台账已删除，未把测试核实结果留在 `data/venue-ledger.json` |

### 10.3 阶段 5 自检（2026-12-27 实际跑过）

| 检查 | 结果 |
|---|---|
| `npm test` | ✅ 29/29 pass（新增 3 条：按容量分配 2 采样点/2 不同容量助餐点手算顺延与未服务、现有未填餐位数按不设上限并标注、预算内组合手算可行/并列/预算边界/预算为 0/12 点 298 种组合） |
| 接口 | ✅ `POST /api/audit` 缺省预算 200000（`budget_is_default:true`）、指定 150000/200000、预算 0 返回 `recommended:null` 并说明、负数/非数字返回 400；`POST /api/audit/job` 透传预算并完成 |
| 页面验收（内置浏览器） | ✅ 顶栏「导出 ▾」5 个入口；首屏推荐组合 A+B（容量内新增服务 +800 位、按距离新增覆盖 +2,880 位、改造投入 160,000、月成本 101,920）；「换方案」在 3 套间轮换；预算 150000 → 推荐 A 单点（可行 3 种），预算 0 → 无可行组合，清空恢复默认 200000；「调参数」展开 6 个假设，就餐率 0.3→0.5 后全街道日需求 2217.6→3696、未服务 2094 份/天并写台账，恢复示例参数回到 0.3；「去核查」弹窗两个页签，保存现有助餐点营业状态/餐位数后重算并刷新仍在；地图「图层 ▾」开关正常；5 个折叠区展开后缺口表 13 行、候选 3 行、对比 5 行、建议 3 条 + 风险 2 条、4 个滑块均在；桌面 1280px 与 846px 宽度横向溢出均为 0，控制台 0 error |
| 导出 | ✅ 上会简报含「六、预算内推荐组合与按容量分配」「七、成本测算」「八、场地核实状态」「九、联合补点方案」「十、数据可信度与局限」，上会摘要含推荐组合、按容量分配与组合提示，核查表正常；三份导出均无 undefined/NaN/[object Object] |
| 清理 | ✅ 验收写入的测试台账 `data/venue-ledger.json` 已删除，`data/` 仅保留 demo-wangjing.json、pilot-wangjing.json、walk-cache.json |

---

*本仓库为参赛作品（B 类 / 形式 B：使用高德 AI 能力的应用）。方案文档见 `docs/proposal.md`（Word 版 `docs/proposal.docx`），可复用方法包见 `docs/audit-guide.md`，录屏口播稿见 `docs/video-script.md`。*