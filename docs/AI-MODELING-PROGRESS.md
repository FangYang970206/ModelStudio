# ModelStudio AI 建模助手实施与交接记录

## 2026-12-21 验收补记

初次交付的测试数量、浏览器结果和待测清单保留在下文。下表更新了其中的范围隔离、技能预算、故障注入和协议故障验收状态。

| 验收 | 复测结果 |
|---|---|
| T04 会话、范围和服务隔离 | 同会话缩小范围或换服务后，外发历史从新的授权边界开始。重新扩大范围或切回服务不会恢复跨边界的旧历史。分支复制的历史仍可在本机查看，发送时按原轮次验证服务配置、模型、版本修订、对象范围和附件。旧历史缺少授权来源时留在本机。使用本地假服务收到的请求断言了实际外发内容。 |
| T08 技能预算和去重 | 50 项候选中，假服务只收到手选和相关自动技能的正文。已加载技能再次请求只返回已加载状态。必选技能超过预算时返回明确错误，并在网关收到请求之前停止。覆盖工具和无工具路径。 |
| T14 应用事务 | 模拟写入变更记录失败时，原位修改和另存新版本均完整回滚，版本内容、修订、提案状态及幂等记录保持原状。撤掉故障后同请求可成功重试，再重发复用已提交结果。 |
| T20 待审草稿授权 | 工具与严格 JSON 共用确定性校验，拒绝修改未选现有对象、越权引用、越权级联和跨范围的投影变化。空选允许创建新内容。父草稿须是用户指定的同会话最新待审草稿，复核通过后只追加增量。修订轮中断时子草稿废弃、父草稿保留，残缺历史不外发。 |
| T03 协议故障 | 本地假服务实测鉴权失败、限流、超时、上游流中断和客户端断开。上游断流返回安全的流错误事件并写入终态。客户端断开记录为中断。半截 JSON 只尝试纠正一次，非法工具输入和残缺结果均无可应用草稿。 |
| T16 导出和离线安全 | 浏览器回归用 10 个合成哨兵检查 JSON、Excel、SQL 和离线 HTML，导出文件未泄露哨兵值。对话中的恶意 Markdown 未触发脚本执行或远程图片请求。断网打开导出的 HTML 时没有外部请求。 |
| T19 应用后导出往返 | 浏览器从实际应用后的 V2 导出版本，再导入 JSON、单页 Excel，离线打开 HTML 后也能导出并重新导入。往返数据和 SQL 与 V2 对应的模型、字段引用、显式关系及数据库投影一致。 |

- `npm test` 已通过 49 项，使用临时 SQLite 和本地假服务。重点回归可执行 `node --test test/ai/scope-review.test.mjs test/ai/protocol-faults.test.mjs`。
- `npm run test:e2e` 的 T16 与 T19 扩展用例已通过两次。浏览器场景使用临时 SQLite 和本地假服务。
- 已另用合成资料分次验证一套获授权的真实 OpenAI 兼容服务。同一配置的基本对话、流式响应、工具调用、工具结果回传和严格 JSON schema 输出五项均通过，其中流式收到两个正文分片，工具流程完成两步。该结果取代初次记录里的“真实服务未验证”。验证仅覆盖该次配置及协议行为。
- 初次交付中“50 技能、预算阻断、超时边界、DB 写入故障注入未验收”的条目由本补记取代。超大目录、长历史及引用分页、工具执行途中进程崩溃和完整设备矩阵仍缺专项覆盖。

`node scripts/e2e-ai-interactions.mjs` 已在 Chromium、临时 SQLite 和本地假服务上通过。结果摘要和截图生成到系统临时目录。

| 验收 | 浏览器结果 |
|---|---|
| T04 | 缩小范围和切换服务时保留当前输入，旧轮次不进入新服务请求。 |
| T09 只读模式与转入 Agent | Plan 转 Agent 只预填输入，需要用户再次发送。引擎回归同时验证 Ask 和 Plan 的工具清单不含提案和应用工具。 |
| T10 | 普通续聊自动绑定最新待审草稿。修订后旧草稿被替代，有序联合索引按请求反转。模型图、逻辑关系图、物理表图支持只读预览及预览内定位新增对象，原版本和编辑器选择均经断言。 |
| T15 | 应用后手工编辑会禁用原位撤销，可恢复为新版本。模拟服务端时间超过到期窗口后，恢复动作不可用并显示到期状态。 |
| T17 交互专项 | IME 合成事件期间 Enter 保留输入，停止运行后迟到文字不显示，在 390px 和 360px 视口验证触控目标的可见范围。真实输入法及触屏设备仍需另行验证。 |

## 初次交付记录

日期 / 基线提交 / 工作树已有变更：
- 2026-12-21；基线 `main@18d2cef`。开工时只有 `docs/` 未跟踪；本次全部改动留在工作树，未提交、未推送。
- 没有读取或改写正式 `data/studio.sqlite`；全部自动化使用临时 SQLite、临时 `aiDir`、随机回环端口和本地假 OpenAI 服务。没有调用真实公司网关，没有使用真实 Key。

本次阶段与已通过验收编号：
- 方案 M0–M6 功能实现完成；核心路径有可重复自动化，残余/未自动化部分见下表，不把“已实现”写成“真实环境已验证”。
- `npm test`：36 / 36 通过（原有 3 项回归 + AI 33 项）；`npm run test:ai`：33 / 33 通过。
- `node scripts/e2e-ai.mjs`：通过（退出码 0），真实浏览器 + 真实本机服务 + 临时 SQLite + 假服务。证据见 `docs/ai-evidence/`。

## 里程碑

| 阶段 | 实际完成 | 可复核证据 / 边界 |
|---|---|---|
| M0 基线与选型 | React 19.2.1、assistant-ui 0.15.44（AI SDK 适配 1.4.28）、AI SDK 7.1.15、OpenAI Compatible 3.0.109、Zod 4.6.7、esbuild 0.28.2；esbuild 独立打包 `output/ai/assistant.js + assistant.css`；已有 3 个 node:test 保持通过 | `npm ls --depth=0` 无缺失；顶层依赖许可证均宽松（MIT/ISC/Apache-2.0/BSD-3-Clause；busboy 为 `licenses: MIT`）。未做实机真实网关选型验证。 |
| M1 面板、服务、历史 | 右侧栏/抽屉、只读桥接、列表/对话/运行持久化、流式问答、首次外发确认、会话历史/重命名/删除/服务端分支、provider CRUD 与凭据/能力缓存、迁移及旧库备份、禁用/初始化失败回退 | Provider、迁移、取消、分支复制、CSRF/隔离由 node:test 覆盖；E2E 验证面板、Agent 流式与历史恢复。Ask 流式成功、设置页新增服务与五能力检测在开发期间的真实浏览器探针中验证过；该部分未纳入最终 E2E 脚本。 |
| M2 上下文与 Skills | `@`/`/` 候选、三附件类型与上限、selected/version 范围、Plan/Ask 只读工具、Skills 在线新建/ZIP/文件夹/单文件、冲突、修订、复制、导出、内置 8 个、预算与作用域 | Skills 生命周期/安全/过期/回退测试；E2E 从 UI 导入 ZIP、自动匹配、显式 `/quality-review` 选择、`@Intent` 引用，确认技能正文进入模型系统提示。50 技能自动去重与必选超预算阻断未做专门压力测试。 |
| M3 建模执行器 | 严格操作 schema、领域/模型/字段/关系/主键/索引操作、字段改名同步键与索引、跨新增模型引用、泛化环、显式边与字段引用分离、投影复用、可读差异/风险、父提案操作链与修订重算、结构化/严格 JSON 降级 | `test/ai/operations.test.mjs` 9 项；引擎父提案 superseded、重算差异、未知/非法操作、协议失败纠正一次后仍失败无草稿均通过。 |
| M4 预览与事务提交 | 待审卡片、风险勾选、只读预览（模型/字段/关系/键与索引/表映射/SQL 文本差异）、应用当前/新版本、摘要/修订过期、CAS 修订与事务、幂等动作、同键双击、撤销、手动保存后撤销冲突、恢复为新版本 | 引擎测试覆盖新版本同名回滚、并发双击一次成功、当前应用/撤销、撤销冲突后恢复副本、手工保存 stale、校验失败不改修订、版本与旧提案不可重放。E2E 验证 UI 卡片/预览/另存 V2/返回 V1/原位应用/撤销及 refresh。 |
| M5 功能补齐与交互 | 8 个内置技能、Windows 安全的 ZIP/folder 预检、在线编辑修订、复制导出、服务错误引导、分隔条拖动与左右方向键、抽屉焦点圈/Esc/返回、初始外发确认、响应式 1440/1024/390/360 | E2E 验证分隔条 400→464（拖动 +64）、方向键 ±16、最小 320、当次最大 608、恢复 400；四档视口无页面/面板横向溢出、发送按钮在视口内、抽屉 Tab 循环 70 次不越出、Esc 关闭并由顶栏重开。IME 组合与真实触屏/拖拽手势未做设备级测试。 |
| M6 回归与交付 | README、本交接记录、E2E 结果 JSON、桌面/窄屏/离线截图、离线 HTML 导出；关闭开关与失败回退 | `docs/ai-evidence/`；旧库备份在迁移前只产生一次、二次启动不重复、projects/versions 未被迁移重写；禁用 AI 和初始化失败时旧接口仍可用。未执行针对正式 `data` 的 `npm start` 或全新机器 `npm ci` 复现。 |

## 实际改动路径及依赖

- 修改：`model.mjs`（只增加共享规则/投影导出）、`server.mjs`（同库接入 AI、备份/回退、CSRF/同源、静态白名单、启动构建）、`workspace.js`（在线桥接、面板宿主/拖动把手/抽屉/冻结与版本同步）、`editor.js`（选择通知、AI 上下文菜单、resize 保持画布中心）、`index.html`、`studio.css`、`package.json`、`package-lock.json`、`README.md`。
- 新增：`ai/model/operations.mjs`、`ai/server/{db,errors,providers,skills,engine,routes}.mjs`、`ai/client/{main,App,Settings,proposals,ui,api}.js[x]` 与 `ai.css`、`scripts/build-ai.mjs`、`scripts/e2e-ai.mjs`、`skills/builtin/**`、`test/ai/**`、`docs/AI-MODELING-PROGRESS.md`、`docs/ai-evidence/**`。
- 依赖版本：React/React DOM 19.2.1；@assistant-ui/react 0.15.44、react-ai-sdk 1.4.28、react-markdown 0.14.29；ai 7.1.15、@ai-sdk/openai-compatible 3.0.109、@ai-sdk/react 4.0.211；zod 4.6.7；yaml 2.9.1；esbuild 0.28.2；undici 8.14.1；yauzl 3.4.0；busboy 1.6.0；fflate 0.8.2；react-markdown 10.1.0、remark-gfm 4.0.1、rehype-highlight 7.0.2、highlight.js 11.11.1；devDependency Playwright 1.57.0。
- 运行产物 `output/ai/`、`node_modules/`、`data/` 等保持 git ignored；未把数据库、Key、debug 截图、临时目录加入交付。证据只包含合成技能、样例模型、本机随机端口和公开的测试摘要。

## 执行的命令 / 结果 / 复现

| 命令 | 结果 |
|---|---|
| `npm ls --depth=0` | 顶层依赖无缺失；Node v26.13.0 / npm 11.20.0 |
| `npm run build:ai` | 成功；最近产物约 `assistant.js` 1.1 MB、`assistant.css` 55.4 KB；离线不引外链 |
| `npm test` | 36 tests / 36 pass / 0 fail（约 1.4 s；此计数指 node:test 子测试，不把 fake helper 文件当测试） |
| `npm run test:ai` | 33 tests / 33 pass / 0 fail |
| `node --test --test-reporter=spec test/ai/engine.test.mjs` | 7 个引擎子测试全部通过（含父提案修订、Plan/Ask、分支复制） |
| `node scripts/e2e-ai.mjs` | 通过，退出码 0；最终产物时间见 `docs/ai-evidence/e2e-result.json` |

测试文件与覆盖面：
- `test/ai/operations.test.mjs`：9 项。样例新增 priority/联合索引、修订重算、严格 schema/无效果/重复索引/跨批引用、双模型互引、字段改名同步键和索引、主键/索引集合、泛化环与普通双向、cascade 清理三种布局、ID 不复用/字段重排。
- `test/ai/providers.test.mjs`：7 项。临时 Key 只在进程内与重启清空、环境变量凭据和敏感头引用、凭据不进入 API/DB、能力缓存指纹、完整/快速检测的能力区分、模型列表成功与 404、Base URL 端点/元数据/内网 HTTP/重定向、安全错误不泄露上游正文。
- `test/ai/engine.test.mjs`：7 项。Agent 多步工具流式、历史安全摘要、请求幂等/冲突、应用与撤销、并发双击与同名回滚、风险确认缺失/PATCH stale/撤销冲突/恢复副本、结构化与纯 JSON/纠正一次/两次非法无草稿、父提案链、Plan/Ask 只读、编辑重生成分支。
- `test/ai/boundaries.test.mjs`：4 项。CSRF/Origin、项目和版本隔离、过期修订、模型/提示词注入字段拒绝、附件限制、工具越权、同参数两次与 24 次限额、阻塞取消后的稳定终态与重发。
- `test/ai/skills.test.mjs`：4 项。在线新建、ZIP 预检默认安装、内置只读、编辑新修订、文件读取边界、导出再导入、复制；重复导入 revision/copy/skip；禁用不回退；ZIP 穿越/绝对路径/损坏/缺失引用/过期/作用域篡改；文件夹相对路径与目录名匹配。
- `test/ai/migration.test.mjs`：2 项。旧库备份内容/表/重复启动、迁移幂等、数据与设置保留；`MODELSTUDIO_AI_ENABLED=0` 与初始化 ENOTDIR 失败回退。
- `test/ai/fake-openai.mjs` 可编排流式分片、工具调用、失败队列、阻塞 hold、无流/无工具/无结构化、模型列表 404/成功与重定向；`test/ai/helpers.mjs` 只封装临时服务与请求，不作为测试文件计数。

## 浏览器验收证据

- 主脚本：`scripts/e2e-ai.mjs`（`npm run test:e2e`）。真实 Chromium 由显式可执行文件或 `%LOCALAPPDATA%/ms-playwright/chromium-*` 查找，也可用 `MODELSTUDIO_CHROMIUM` 指定。
- 结果：`docs/ai-evidence/e2e-result.json` — `passed: true`；`runtimeErrors: []`、`httpErrors: []`。
- 流程：设置 → Skills 管理 ZIP 预检 → 安装 `quality-review`（全局、自动匹配）→ 返回对话 `/quality-review` + `@Intent` → 首次外发确认 → 假服务 `get_model` / `load_skill` / `propose_changes` → 待审卡片、只读预览 SQL → 应用到 V2（V1 内容不变）→ 返回 V1 → 历史会话仍可打开且卡片为已应用 → 同一会话第二份草稿原位应用到 V1 revision 2 → 撤销到 revision 3 且内容恢复 → 离线 HTML 无 AI bootstrap/桥接、无外网请求 → 宽度拖动/方向键 → 四档窄屏/桌面 → 抽屉 Esc/Tab。
- 视图数据：1440×900 docked（host 400×834、无溢出、发送按钮在视口内）；1024×768 / 390×844 / 360×800 自动 drawer（host 右贴视口、无横向溢出、发送按钮在视口内、主控件均在视口内）。1024 档为 400px 抽屉；窄屏 390/360 为整屏宽度。拖动后恢复到 400。
- 截图：`desktop-applied-v2.png`、`desktop-chat.png`、`narrow-1024.png`、`narrow-390-chat.png`、`narrow-360-chat.png`、`offline-standalone.png`；离线样例 `offline-roundtrip.html`。
- 离线 HTML：剥离脚本/样式源码字符串影响后，实际标记中无 `modelstudio-ai-csrf`、无 `aiBoot` 脚本、无 `aiPanel/aiBackdrop/aiReturn` 标记，无 `/ai-assets/` 引用；在 `file://` + 阻断所有 HTTP(S) 请求的上下文打开，`window.ModelStudioBridge === undefined`，无页面错误、无外联。

## 实施中修复的集成问题（便于后续回归）

- assistant-ui 外部消息：user 消息不能带 `status`；Composer 表单提交不可在 capture 阶段拦截；`parseJsonEventStream + uiMessageChunkSchema` 先解析 SSE 再进入 `readUIMessageStream`，否则工具块被解析为未知 chunk，客户端中途取消使 run 被标 interrupted。
- 技能确认 UI 的确认接口应在顶层 `/api/ai/skills/imports/:token/confirm`，不是版本级路径；multipart 的 `payload` 字段解析已纠正；无同名冲突且默认 auto 时按安装处理。
- `studio` 要把测试/调用方传入的 `env` 交给 Provider 服务，不能固定读 `process.env`；取消路由不能返回 Promise（`JSON.stringify(async return)` 会变成 `{}`）；Origin 失败在 AI 路径保持统一错误外形；`checkIndexes` 使用 `invalid_index`。
- 引擎风险按相对原始版本最终状态生成，字段改名同步索引后不再误报删除索引，并补齐表投影里的改名风险匹配；Diff 不再对字段引用生成重复的派生引用条目；模型列表重定向/上游错误不回显正文。
- 旧页面失败注入路径：`syncCommittedVersion` 失败后设 `writeFrozen` 并阻止自动保存；操作失败/重复/过期均以事务拒绝；取消后迟到回调不翻终态。

## 偏离、未覆盖与残余风险

- **真实服务未验证**：所有模型调用均来自本地假服务。真实公司网关/模型对 OpenAI Chat Completions 工具、流式分片、`response_format json_schema`/无结构化、tool result 回传的兼容性、推理质量、费用、限流/超时/断连的真实表现均未验证；需要另行授权与配置环境验收。
- **预览范围**：实现了在 AI 面板内的只读候选预览（模型/字段/关系/键与索引/表与映射/SQL 文本差异）以及对原画布已存在模型的定位；没有把候选版本注入原三张画布的只读渲染器。对新增模型只能在只读预览定位，这是首版交付的已知限制。没有提供逐项排除，服务端要求整批确认。
- **用户交互未全部纳入最终 E2E**：Ask 流式、设置页新增服务/完整检测曾用 Playwright 探针通过，最终脚本从 API 预置服务；UI 停止按钮、中文输入法组合期 Enter、真实触摸拖拽、文件选择器（脚本用 setInputFiles）、逐条编辑/重新生成按钮未纳入最终自动证据。引擎层已测取消/分支/持久化。
- **未做压力/故障矩阵**：50 技能、自动候选与预算阻断、超大模型目录、长对话/引用分页、超时边界、进程在工具执行中崩溃后的 interrupted 恢复、DB 写入故障注入、完整 Windows/macOS/Linux 浏览器矩阵未单独验收。实现包含预算/限额/事务与重启标记，但未把它写成实测通过。
- **全新安装未重跑**：`package-lock.json` 与 `node_modules` 已存在，执行了 `npm ls` 与构建；没有删除依赖后做一次 `npm ci`，也没有在生产端口对正式 `data` 运行 `npm start`，避免触碰用户数据。首次真实启动前请先备份整个 `data/`。
- **SDK 警告**：测试日志出现 AI SDK 的 `responseFormat` 兼容警告，属于 OpenAI Compatible 结构化能力检测/结构化路径的 SDK 提示；功能断言通过，真实网关是否支持该协议仍需实测。
- **下一步第一项**：在获授权的真实兼容网关上用合成/脱敏模型走一遍 `full` 检测、长流式工具循环与结构化降级，然后补 UI 停止、IME、触屏和预算/超时专项；其余功能回归可直接运行上述 36 项测试与 E2E 脚本。

## 运行/回退提示

```text
npm install
npm start                  # 或先 MODELSTUDIO_AI_ENABLED=0 npm start 关闭 AI
npm test
npm run test:ai
npm run test:e2e
npm run build:ai
```

回退：停止服务并备份 `data/`；可用 `data/backups/studio-pre-ai-*.sqlite` 恢复旧库（先另存当前库），AI 新增表本身不参与原编辑器读取；正式版本不会被迁移重写。`MODELSTUDIO_AI_ENABLED=0` 可立即关闭 AI 而不删除数据和表。
