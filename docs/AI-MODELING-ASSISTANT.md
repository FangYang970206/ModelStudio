# ModelStudio AI 建模助手实施方案

**状态**　待启动的设计基线。本文不代表功能已开发、依赖已安装或验证已通过。只有用户在后续会话明确要求启动时才开始实施。

**适用仓库**　`D:\AI_Project\ModelStudio`，编写时基线 `main@18d2cef`。后续以启动时的工作树、用户要求和 `AGENTS.md` 为准。不得修改来源仓库，不提交数据库、模型服务凭据或用户导入的 Skills。

**交付目标**　用户在右侧栏选择 OpenAI 兼容服务，导入公司建模 Skill，用自然语言引用当前模型，审查模型与表结构的实际差异，选择应用到当前版本或新版本，并能安全恢复。原有手工编辑和离线导出继续独立可用。

## 0. 其他会话如何启动

在 ModelStudio 仓库新会话中复制以下指令。单独阅读本文不构成执行授权。

> 请启动实施 ModelStudio AI 建模助手。先读 AGENTS.md 和 docs/AI-MODELING-ASSISTANT.md 全文，检查 git 状态与当前源码，按第 12 节从首个未完成的里程碑开始，逐步完成首版 M0–M6 并按第 13 节验证。保留已有工作，不修改来源仓库，不提交数据库或密钥。先用本地假服务测试，不调用付费或公司真实接口，除非我另行授权。每阶段记录实际完成项、验证证据与剩余项，遇到基线变化时说明差异并保持本方案的业务约束。未要求时不要提交或推送。

只做分段开发时，将“完成首版 M0–M6”替换为“仅完成 M0–M1，给下一会话留下交接记录”。建议启动后另建 `docs/AI-MODELING-PROGRESS.md`，格式见第 12 节。

**阅读导航**　1–2 产品边界和交互，3 集成位置，4 服务与运行流程，5 Skills，6 上下文与工具，7 模型及 Diff，8 保存和恢复，9 数据存储，10 接口，11 风险控制，12–13 实施与验收，14 参考资料。

## 1. 范围与决策

| 决策 | 首版约定 |
|---|---|
| 界面 | 保留原生编辑器。右侧独立挂载 React + assistant-ui，桌面并排，窄屏抽屉 |
| 服务 | 现有 Node.js 24+ 本机 HTTP 服务增加路由，使用 Vercel AI SDK、`@ai-sdk/openai-compatible` 和 Zod，直接请求用户配置的 Chat Completions 地址 |
| 数据 | 现有 SQLite 保存配置元数据、会话、草稿与撤销记录。用户 Skill 文件置于 data/ 下，密钥由服务端单独解析 |
| 对话 | Ask、Plan、Agent，流式、停止、重试、编辑重发、历史、@ 引用、/ 技能、文本附件、可展开工具记录 |
| 建模 | 多步只读查询，结构化变更提案，跨模型批量修改，表映射和 SQL 差异，确认、放弃、另存版本与撤销 |
| Skills | 标准 SKILL.md、文件夹、ZIP、内置模板、编辑与导出、范围和触发方式、按需加载参考资料 |
| 可选扩展 | GitHub 同步、关联本机其他工具目录、执行第三方脚本、MCP、CLI Agent、供应商专有协议、OCR、向量检索、团队协作及可编程企业规则引擎均留待后续评估 |

首版不向真实业务库发 DDL，不生成或执行自动迁移。SQL 预览展示现有建表输出的差异。离线 HTML 不装载 AI 模块。模型服务无需依赖 Vercel 部署、assistant-ui Cloud 或独立 Next.js 进程。未配置模型或网络不可用时保留全部原编辑功能。

选型和功能范围继承前期讨论。下文的尺寸、超时、限额、表名和路由是可调整的实施默认值，调整时记录原因及兼容性影响。

## 2. 用户体验与状态

### 2.1 主路径示例

1. 打开“AI 助手 → 设置 → 模型服务”，新增公司服务，输入 Base URL、凭据来源和模型 ID。点击“测试连接”，查看普通、流式和工具能力结果。测试只使用合成内容。
2. 在“Skills 管理”导入公司规范目录。预览名称、文件清单、将读取的内容和兼容性警告，选择“本项目 · 始终启用”，确认安装。
3. 在画布选中 Intent，输入 `/database-design @Intent 增加 priority，按 state 和 priority 建联合索引`。输入区显示项目、版本、模型、技能标签和数据发送范围。
4. 选择 Agent 发送。助手列出实际加载的 Skills、实际执行的查询和校验结果。右侧展示新增字段和有序索引，画布预览高亮 Intent，表视图显示推导出的列和索引。
5. 用户可继续要求“改成 priority 在前”，系统基于尚未应用的草稿生成替代方案，重新计算相对原版本的完整差异。旧方案失效。
6. 点击“应用到新版本”，输入 V2，成功后切换 V2，原 V1 和其会话保留，显示“返回 V1”和“在 V2 继续”。若选择应用到 V1，成功卡片提供“撤销本次修改”。

### 2.2 面板布局

```text
项目 / 版本      保存状态                       导入  导出  AI 助手
模型目录 │ 画布 / 关系 / 模型 / 数据库表      │ 新对话  历史  设置  收起
         │                                    │ V1 · Intent · 发送范围
         │ 选中对象 + 预览图例                │ 对话、引用及实际工具状态
         │                                    │ 变更卡片 / 风险 / 差异
         │                                    │ 放弃  应用到新版本  应用
         │                                    │ @Intent  /database-design
         │                                    │ 多行输入框
         │                                    │ @  /  附件  模式  模型  发送
```

- 默认收起，点击顶栏打开。桌面初始 400px，可拖动或用分隔条方向键修改，最小 320px，最大为 640px 与视口 50% 的较小者。中央剩余宽度不足 560px 时改抽屉，宽度不超过视口。仅将宽度、折叠偏好存本地 UI 设置。
- 抽屉中定位模型时暂时收起并显示返回对话入口。Esc 先关闭候选菜单，再关抽屉，焦点回到触发按钮。抽屉内限制 Tab 焦点，避免左右抽屉同时覆盖。拖动后更新画布尺寸，保留用户缩放与中心。
- 输入 Enter 发送，Shift+Enter 换行，中文输入法组合阶段忽略发送。输入区内的 /、Ctrl+S、箭头等不冒泡到原编辑器快捷键。支持键盘选中 @ 和 / 候选。消息使用安全 Markdown、代码高亮、复制、停止、重新生成、编辑重发。保留用户滚动位置，未在底部时给出新消息提示。
- 历史按项目和版本过滤，支持新建、切换、重命名和确认删除。编辑旧消息或重新生成创建分支会话，仅复制分叉点之前的可见文本，不复制可执行提案或工具权限，保留原历史。历史读取不重放工具。
- 模型右键菜单加入“添加到上下文、解释、修改、分析影响”，后三项仅填入模板和合适模式，待用户发送。回复中的模型引用用服务端确认过的 ID 渲染为定位按钮，已删除时禁用。附件按内容读取 UTF-8、带 BOM 的 UTF-16 和 GBK / GB18030 文本，无扩展名筛选。输入区可移除附件，消息中可查看正文和大小。
- 预览按模型、字段、显式关系、字段引用、主键、索引、表映射分类。新增用绿色加号、修改用橙色差异标记、删除用红色减号，并提供文本列表。删除对象在原图定位，新增对象在只读预览定位。禁止仅用颜色表意。

### 2.3 模式与授权

| 模式 | 允许的动作 | 交付结果 |
|---|---|---|
| Ask（新会话默认） | 读取范围内模型、关系、映射和技能资料 | 解释、诊断、引用定位 |
| Plan | 同 Ask，输出步骤、风险、待确认问题 | 文本方案，可点“转为 Agent”预填新请求，需再次发送 |
| Agent | 只读能力加生成或修订草稿 | 经本地校验的变更卡片，用户点击后才写版本 |

所有模式都无权通过工具应用、撤销、删除会话、改配置或读密钥。模式、模型和上下文在发送时锁定到该轮。输入框“停止”取消当前请求，“收起”仅隐藏面板。显示真实进度和工具结果摘要，无需显示模型内部推理。将 SDK 返回的成功、失败、取消与“本地校验通过”“用户已应用”分开显示。

## 3. 仓库集成方案

| 现有文件与入口 | 变更边界 |
|---|---|
| `server.mjs` 的 page、repository、studio | 保留本机监听、Host/Origin 限制和现有 projects API。新增专用静态资源白名单与 AI 路由，在原 JSON 请求和响应处理之前分流上传与流式响应。复用同一数据库连接和事务内保存函数 |
| `workspace.js` 的 start、embedded、template、snapshot | 仅在线且项目加载成功时动态创建挂载点并导入 AI 资源，禁用自动外联。保持 HTML 模板捕获早于挂载。导出仍只传 project 和 book，离线执行不发 AI 请求 |
| `workspace.js` 的 persist、flush、transition、display | 提供保存屏障、切换通知和权威版本刷新。原 request 会拼接 /api/projects 且只读 JSON，AI 独立使用传输适配器 |
| `editor.js` 的 render、locate、openModelView、showContext | 提供选择变更、定位和菜单钩子。抽出可接收显式数据的只读预览渲染，避免以替换全局 db 的方式模拟预览 |
| `model.mjs` | 复用 validatePackage、projectTables、tableSnapshot、createSQL 等。按需命名导出共享规则，保留浏览器拼接可运行性，禁止向该文件引入 Node 专属依赖 |
| `index.html`、`editor.css`、`studio.css` | 新布局按在线状态启用，检查 main、aside、section、button 等全局选择器，避免误作用于 AI 面板。离线仍为原布局 |
| `excel.js`、`excel-reader.js`、`studio.test.mjs` | 维持单页 Excel、校验和版本隔离。增加回归测试，不扩展现有导出包承载对话 |

建议新增模块，具体文件名可依实际代码量合并。

```text
ai/client/         React 入口、对话组件、传输、设置、Skill 管理、Diff
ai/server/         路由、provider、运行调度、上下文、工具注册、会话仓储
ai/model/          操作 schema、纯函数执行器、差异计算、事务应用与撤销
ai/skills/         解析、导入、资源读取、版本和启用策略
skills/builtin/    随程序分发的内置技能目录
scripts/           前端打包、开发辅助
test/ai/           假服务、临时数据库、端到端样例
output/ai/         可重建的静态包，不入库
data/skills/       用户安装的资源，不入库
```

前端采用 React、React DOM、assistant-ui React 组件与 AI SDK 适配器，优先使用现成 Thread、Composer、Markdown、工具展示组件及运行时扩展点。用自定义历史适配器接本机 SQLite。采用 esbuild 打包独立入口和 CSS，样式限定在面板根节点，弹层也挂到该节点。CodeMirror 6 仅在编辑 Skill 时按需加载。使用 npm 锁文件固定经验证的兼容组合，不在文档中猜测具体版本。首次安装增加 npm install，之后可用 npm ci 复现，保留 npm start、npm test。构建失败或资源丢失时主编辑器仍可启动，AI 入口报告修复指引。

桥接层只向本地 UI 暴露以下约定，不把可写对象交给模型或任意脚本。

| 接口 | 约定 |
|---|---|
| readSelection() / subscribe(listener) | 返回 projectId、versionId、revision、selectedModelId、tab、dirty、切换代次的只读快照，取消订阅时释放监听 |
| flushAndCapture() | 等待进行中的保存和待写队列，校验当前页面仍为原项目版本，失败拒绝发送或应用 |
| locateModel(id) / showPreview(proposalId) / clearPreview() | 定位、加载只读差异层、恢复原视图。预览不写布局、不启动自动保存 |
| syncCommittedVersion(result) | 等待短事务完成，按返回目标重新拉取或替换版本，更新 book、选择、地址栏和保存状态，禁止再调用 persist 回写旧副本 |

## 4. OpenAI 兼容服务与对话执行

### 4.1 服务配置

设置页支持多服务增删改、默认服务、每会话选择服务和模型。配置项包括显示名、Base URL、鉴权方式、凭据引用、模型 ID、温度、最大输出、上下文预算、流式开关、超时、最大步数和额外请求头。可选参数未配置时不发送。删除服务前提示引用它的会话，历史保留名称快照，下一轮要求重新选择。

- 使用 `createOpenAICompatible` 配置服务端 Provider，调用 Chat Completions。Base URL 允许网关路径前缀，例如 `https://gateway.example/v1`，去尾斜线后拼接一次 `/chat/completions`，不默认追加 /v1。检测误粘贴的完整端点并提示。列模型请求 `GET /models` 失败仍允许手填模型 ID。
- API Key 可引用专用环境变量，或在设置页一次输入到服务进程内存，重启后重填。无鉴权本机服务显式选择“无”。长期保存到系统凭据库待另行实现。限制环境变量名前缀为 MODELSTUDIO_AI_，禁止读取任意环境项。敏感自定义头使用相同凭据引用。GET 仅返回是否已配置。
- 测试连接分别验证基本回答、增量流、一次无副作用工具调用、工具结果回传后的下一步和结构化输出。提供快速测试与完整检测，标明可能产生调用费用。按服务配置指纹、模型和测试时间缓存，修改地址、凭据、请求头或模型时失效。显示“未测、通过、不支持、暂时失败”，区分鉴权、网络、限流与协议错误。

| 已验证能力 | 运行策略 |
|---|---|
| 无基础对话 | 提示检查配置，保持编辑器可用 |
| 文本可用、无流式 | 使用非流式生成，显示等待和停止按钮 |
| 无工具或仅单轮工具 | Ask/Plan 预组装有限上下文。Agent 可使用一次 JSON 提案，无法按需检索时要求指定 @ 或 /，不得假装已检查全项目 |
| 支持结构化输出 | 首选受 schema 约束的提案。只有文本时要求单个完整 JSON，严格解析，拒绝 Markdown 混杂、未知键、截断或非预期对象 |
| 多步工具可用 | AI SDK 迭代执行只读工具，最终提交单个完整提案。超步数停止并保留解释 |

当前统一助手在无多步工具时直接用 Markdown 回答问答和计划，草稿通过专用 `modelstudio-proposal` 代码块提交。服务端使用与工具相同的操作校验，失败后在本轮预算内回传候选草稿、失败位置和原因，最多纠正两次。显式 Agent API 沿用结构化提案和一次纠正。草稿应用需要用户审阅和确认。任何模式都不使用 eval 或执行模型返回代码。

### 4.2 请求生命周期

1. 客户端先等待保存完成，发送当前输入、选中引用、技能选项、会话 ID、基础 revision 和客户端生成的唯一 requestId。未保存弹窗提示先保存或取消。首轮外发前展示服务地址、模型和数据范围。
2. 服务端根据会话和路由校验项目、版本和修订号。固定该轮数据快照、服务配置、Skills 摘要和上下文范围。在短事务中插入用户消息及 run，防止同会话并行发送。网络等待不占 SQLite 写事务。
3. 从库中读取有效历史，重新构建系统指令、工具白名单和上下文。禁止透传浏览器提交的 system、assistant、任意工具定义和执行结果。编辑重发由服务端按消息 ID 截取历史。
4. 使用 AI SDK 的 streamText 或非流式等价接口。assistant-ui 使用兼容的 AI SDK UI Message Stream 传输，定制请求体、会话持久化与工具卡片。后端按所锁版本支持的 Node 响应适配，M0 验证真实连通，避免自造分片协议。
5. 服务端记录工具名、耗时、结果摘要和错误码，增量转发安全文本、引用、Skill 状态及提案 ID。最终输出落库后结束流。只有完成态 run 的有效提案可应用，不能从增量文本解析出可操作按钮。
6. 停止、客户端断连、项目切换或超时触发 AbortController，向上游传播取消信号，忽略迟到结果。已有不完整文本标为中断，下轮默认不带入。重启时把残留运行态置为 interrupted。若断线前已经完成，客户端查询 run 恢复结果，不重复推理。

建议默认上限为 8 步、每轮 24 次工具调用、同一无进展调用最多 2 次、首包 30 秒、空闲 60 秒、整轮 180 秒。禁止同轮并行写草稿。每个会话只允许一个运行中请求，重复 requestId 返回原 run 的状态。SDK 隐式重试与外层重试统一设限，首版以用户主动重试为主。

## 5. Skills 设计

### 5.1 兼容范围与导入

遵循 [Agent Skills 规范](https://agentskills.io/specification) 的目录与渐进加载约定，首版提供指令和文本资源子集。最小示例可用作验收夹具。

```text
company-modeling/
  SKILL.md
  references/naming.md
  assets/example.json
  scripts/validate.py
```

```markdown
---
name: company-modeling
description: 新建模型或评审数据库索引时检查公司的字段命名与索引顺序规范。
---

先读取 references/naming.md，再检查用户选中的模型。
字段名采用 camelCase。为联合索引解释列顺序和查询依据。
若查询条件不明，先询问。输出建议及受影响的表。
```

| 环节 | 行为和边界 |
|---|---|
| 选择 | 支持单 SKILL.md、文件夹、多目录 ZIP、在线新建。浏览器上传相对路径及文件内容，不要求服务端访问用户任意绝对路径。文件夹选择不可用时提供 ZIP |
| 解析 | 只解析顶部 YAML frontmatter，用受限 YAML 解析器，禁止自定义执行标签、重复键和不受限别名。name 为 1–64 位小写字母、数字或单连字符，无首尾或连续连字符，目录名应匹配。description 非空且不超过 1024 字符。单文件以 name 建目录 |
| 预检 | 列出识别的技能根、名称、说明、来源、文件类型、内容哈希、大小、兼容警告、缺失引用及冲突。目录不匹配提示修正，缺少元数据可在编辑器补齐后重验。保留 license、compatibility、metadata、allowed-tools 等声明，后者不授予权限 |
| 冲突 | 同范围同名默认跳过，可明确选“安装为新修订”或“另存副本”，后者修改名称和根目录。相同摘要提示已存在。内置只读，修改前复制。批量导入允许排除失败项，确认的集合整体提交 |
| 落地 | 先写 data/skills 下隔离暂存区，规范化并逐项校验，按内部 ID 和修订生成不可变目录。完成文件落地后短事务发布元数据，失败清除暂存并回收未引用目录。临时导入令牌绑定范围，15 分钟失效 |
| 编辑和导出 | 支持详情、文件树、安全 Markdown 预览、文本编辑、复制、启停、删除、导出目录 ZIP。保存产生新修订，保留旧轮次的来源与摘要。删除立即禁用，确认列出影响，现存引用只显示历史标识 |
| 脚本及外部依赖 | scripts 可作为惰性文件随包保存、导出，明确警告“未执行”。不导入模块、不运行命令、不读远程链接、不自动安装依赖。需要特定宿主工具的技能标示部分兼容 |

默认限制为单次上传 10 MiB、解包总量 32 MiB、最多 512 个文件和 32 个技能、目录深度 12、单文本 1 MiB。以实际解压字节二次计数，设置解压时间和压缩比上限，拒绝嵌套压缩包、加密包、符号链接、硬链接及特殊文件。统一路径分隔符，拒绝绝对路径、盘符、UNC、..、NUL、Windows 保留设备名、冒号数据流、尾部点空格和规范化后重名。使用真实根目录校验读取范围，拒绝重解析点越界。ZIP 候选库 fflate 须经验证能满足条目元数据检查和流量限制，缺少能力时使用支持逐条检查的读取库。不要将整个包直接解压到正式目录。

### 5.2 生效范围和多 Skill 协同

- **范围**　全局对所有项目可见，项目级仅当前项目所有版本可见，会话级仅保存临时启用、关闭或指定修订的绑定。支持仅本会话临时导入，随会话删除。其他项目不得按 ID 或路径越权读取。
- **优先级**　同名条目按会话、项目、全局、内置依次解析。被明确禁用的高优先级条目阻止同名回退。用唯一 ID 和修订固定实际选择，候选菜单显示来源。项目强制启用的技能不能被会话覆盖，需回设置中调整。这里的“强制”仅保证加载。
- **触发**　始终启用每轮加载，手动仅在 / 选择或显式绑定时加载，自动匹配先给模型名称和说明，由模型调用 load_skill。无工具时用名称、描述、标签和用户输入匹配，低置信度只推荐。禁用项不进入候选或工具可见集合。
- **顺序**　服务端权限及模型规则始终有效。合并必选和手选后去重，再加载自动匹配项。目标或业务规则冲突时列出相互矛盾的来源并要求选择，暂停形成可应用提案。必选加载失败或预算不足时阻止发送，不能静默截断。
- **资源**　仅已加载技能可通过清单内相对路径读取 references 和 assets 的允许文本类型，限制每次读取长度，禁止递归自动跟随链接。每次记录 Skill 名称、修订、摘要、触发原因和实际读取资源，工具卡可查看来源。
- **复现**　进行中轮次固定技能修订，内容更新下轮生效。禁用、删除或范围撤销后立即阻断后续资源读取，标记相关未应用提案需复核并重新生成。已应用历史不受影响。

### 5.3 内置技能交付清单

| 名称 | 默认触发 | 至少一项可验证输出 |
|---|---|---|
| modelstudio-modeling | Agent 始终 | 用合法操作表达字段引用与显式关系，列出校验结果 |
| domain-modeling | 自动 | 说明边界、可复用模型和聚合选择 |
| model-review | 自动 | 区分非法循环继承与待评估的普通双向关系 |
| database-design | 自动 | 展示实际主键、列映射和 t_relation 影响 |
| index-optimization | 自动 | 给出查询条件、索引顺序与冗余风险 |
| model-refactoring | 自动 | 列出入边、出边、引用、索引和命名影响 |
| requirement-to-model | 自动 | 从文本提取领域、模型、关系和待澄清项 |
| model-documentation | 手动 | 输出引用可定位的模型字典和关系说明 |

每个内置目录提供可实际执行的步骤、所需工具、判断依据、示例输入和预期结果。所有技能经相同导入校验，程序级硬约束不依赖某个技能存在。模型提出的规范建议用“AI 建议”标记，仅确定性检查可以标记“校验通过”。

## 6. 上下文和工具契约

### 6.1 最少必要上下文

发送前列出服务域名、当前版本、会话历史范围、选中对象、附件和技能。可选“仅指定对象”或“当前版本按需读取”，默认仅指定对象，跨范围检索由用户显式扩大范围。@ 领域展开为本版本模型 ID 集合。自动选中标签可移除，一经发送不随画布切换而变化。引用无效时要求重新选择。无选择时可以讨论或创建，不能暗中获取整个项目。

仅指定对象模式下对关联对象只返回已选对象自身包含的引用和范围外计数。服务端仍在完整版本上确定性校验、计算影响并仅向本地 UI 展示完整差异。跨范围的隐式修改或删除需扩大范围后重新生成。范围缩小、服务切换时默认新开空上下文，避免经历史和工具摘要泄露旧数据。前次请求已经发出的数据无法通过删除本地记录收回。

按配置的上下文窗口预留输出和工具回传空间，优先保留系统约束、用户本轮输入、必选及手选技能，再选模型摘要、相关历史和自动技能。长历史优先移除旧轮次，向用户标明省略范围。无精确 tokenizer 时保守估算并标注，必要时提示缩小选择。不给模型发送布局坐标、其他版本、服务配置、数据库文件、未选附件或无关全量导出。

### 6.2 服务端工具

| 工具 | 关键入参 | 返回与限制 |
|---|---|---|
| list_domains / list_models | domain、query、cursor、limit | 授权范围内目录，默认 30、最多 100，稳定分页 |
| get_model / get_relations | modelId、direction、depth | 字段、键、显式边和派生引用分列，深度默认 1 最大 2，有访问集合防循环 |
| analyze_impact / get_table_mapping | modelId、fieldName 可选 | 依赖、索引、物理表及逻辑映射摘要 |
| list_skills / load_skill | skillId | 当前可用目录或固定修订正文 |
| list_skill_resources / read_skill_reference | skillId、path、offset、limit | 已加载技能的文本清单或有界片段 |
| validate_model / preview_changes | operations 或本轮草稿引用 | 只读试算，返回规则错误及差异摘要 |
| propose_changes | summary、operations、可选 parentProposalId | 仅 Agent，生成待审草稿，服务端分配 ID。不得接受服务端作用域或任意目标路径 |

为减少工具数，把 create_model、add_field 等写动作收敛成 propose_changes 的判别联合数组。按照任务只注册相关工具集。无论 SDK 或普通 JSON 路径均使用 Zod 严格模式，二次校验权限、对象存在性、大小和业务规则。工具返回结构化错误，例如 `{code, opIndex, path, reason, retryable}`，不泄漏堆栈和未授权内容。

## 7. 模型操作与预览

### 7.1 结构化提案例子

前提为样例 Intent 存在 state、尚无 priority，且没有相同索引。只增加一个索引，保留其他索引和主键。

```json
{
  "summary": "增加意图优先级，并按状态、优先级建立联合索引",
  "operations": [
    {
      "type": "add_field",
      "modelId": "Intent",
      "field": {"name": "priority", "type": "int", "many": false}
    },
    {
      "type": "add_index",
      "modelId": "Intent",
      "columns": ["state", "priority"]
    }
  ]
}
```

服务端绑定 projectId、versionId、baseRevision、runId、权限范围和基础快照摘要。模型只提供业务操作，不提交 versions.content、database、SQL、HTML、可执行指令或 JSON Patch 路径。

### 7.2 操作字典

| type | 参数与行为 |
|---|---|
| create_domain / rename_domain | name 或 name + newName，服务端解析领域名对应下标，重命名不改变原顺序。首版不直接删除领域 |
| create_model | id、name、domainName、abs、fields。先建模型骨架再解析跨新增模型引用。ID 必须合法且唯一，允许空字段 |
| update_model | modelId、changes，仅 name、domainName、abs。显示名变更保持 id 稳定，展示物理表名变化 |
| remove_model | modelId、cascade 默认 false。存在依赖时列出阻塞项。显式 cascade 需展开受影响字段、边和三类坐标清理明细，再单独确认 |
| add_field / update_field | modelId、field 或 fieldName + changes。允许 name、type、many、mark、length、required。更新仅合并已提供键，清除可选属性需明示 null，规范化后删除该键 |
| remove_field / reorder_fields | modelId、fieldName 或完整有序 names。重排必须是原字段集合的排列，无重名和遗漏 |
| add_relation / remove_relation / update_relation | from、to、kind 唯一定位，新增或更新 mult、note。改端点或 kind 用删旧加新 |
| set_primary_key | modelId、pk、name。pk 为空串表示独立主键，非空引用 eligible 字段。关系表用独立的 target: relation，禁止普通字段主键 |
| add_index / remove_index / set_indexes | modelId 或 target: relation 二选一，columns 为有序字段名数组，替换全集使用 indexes 二维数组，须展示被移除项 |

**执行约定**

1. 每次 1–200 个操作，拒绝不明类型、额外键、原型属性和无效果提案。按序在深拷贝上执行，除预声明新增 ID 外，后续操作引用前序变更后的名称。不允许同批删除再复用 ID。修订草稿时父 ID 必须对应同会话、同基础版本的最新待审提案，增量执行后保存相对原始快照的完整可重放操作链，累计仍受限。新方案成功后原子标记旧方案 superseded，失败保留旧方案。
2. 跟随当前模型格式 `model-editor/v1`。领域存为数组下标，模型区分 id 和 name，例如显示名 Object 可能对应 IntentObject。字段集合用 many，模型引用用 `@<id>`。类型取 model.mjs 的 primitives 或有效引用。与编辑器对齐名称、长度、必填、颜色、主键及独立主键重名限制，提取共用规则并先用现有行为测试锁定。
3. 显式边只写 data.edges，kind 0 组合、1 依赖、2 泛化（子指向父），mult 仅允许空串、1、0..1、0..*、1..*。字段引用由 references 推导为 kind 3，禁止写入 edges。不得将字段引用自动复制成显式边。只有泛化环必须拒绝，普通引用环按设计提示。
4. 字段改名同步维护 keys.pk 和有序 indexes。删除或改型导致主键失效、索引列不可用时，须先显式更换主键或调整索引。首次增加索引无 keys 时初始化为 `{"pk":"","name":"id","indexes":[]}`。独立主键在索引中以空串引用。t_relation 使用 data.relationKeys，保留内置索引与唯一约束。检查重复、顺序、列存在性及引用字段不可建普通索引。
5. 保留未触碰对象的属性、标记、约束和 positions、logicalPositions、tablePositions。删模型清三图中相应 ID，不清关系表节点。新增模型沿用默认布局，仅在需要时为新节点补位，不自动重排现有坐标。
6. 完成后对候选包执行 validatePackage(value,false)，调用 projectTables、tableSnapshot 重新推导，再附 database 做完整一致性校验。候选 content 及后续原 API 保存体均须满足现有 16 MiB 限制。无效则整批失败，指出具体操作和原因。不得接受模型自报“检查通过”。

### 7.3 Diff 的权威来源

纯函数 `buildProposal(base, operations) → {candidate, diff, risks, digest}` 同时供预览和提交使用。对象键规范排序后做摘要，保留字段、领域和索引数组顺序。对模型按 id，字段按原名与重命名链，显式边按三元组、派生引用按来源字段，索引按有序列比较。记录旧值、新值和隐式影响。显示名变化可能触发表名冲突后缀、多个映射 type 或索引名改变，因此必须比较整个 tableSnapshot。SQL 由 createSQL 对前后投影分别生成，再做文本对比。

删除、级联、字段收窄、必填增强、改主键、删除索引、物理列或表改名时显示“可能影响已有数据”，要求勾选已阅读影响，推荐应用到新版本。首版仅整批接受或放弃，需要排除某项时继续对话生成新草稿。图层与差异列表读取同一 diff，预览的坐标、选择和缩放不得写回版本。

## 8. 保存、冲突、应用与恢复

**状态机**　run 从 queued → running → completed / cancelled / failed / interrupted。提案从 pending → applied / discarded / superseded / stale / expired。撤销记为独立事件，原提案不可再次应用。运行失败不产生可点击的提案。

### 8.1 并发边界

- 发送前等待 flush，记录 project、version、revision 和本地编辑代次。推理期间允许用户浏览、手工保存，修改后把旧预览标记为待重新生成。任何 revision 变化包括布局变化均视为过期，首版不自动合并。
- 切换项目或版本时取消本轮、卸载订阅和预览，仅允许响应回到原会话。防止旧异步请求刷新新页面。预览期间需要修改时先退出只读预览。
- 应用或撤销时短暂阻止编辑和版本切换，先完成 flush，再核对作用域、revision 和未提交弹窗。复用 transition 的串行行为，避免嵌套调用或在整轮生成期间锁住页面。失败保留本地内容和原有导出备份路径。

### 8.2 确认应用的服务端事务

```text
BEGIN IMMEDIATE
  先按 requestId 查询已提交结果，重复请求且参数相同则返回原结果
  按项目、版本、会话和提案 ID 读取 pending 记录及已完成 run
  检查权限、有效期、风险确认、客户端预览摘要与当前基础 revision
  重新读取版本并重放已存操作，校验候选、风险和摘要与预览完全相同
  current 模式 → 保存原内容作为撤销点，按 revision 条件更新，修订号加一
  new 模式     → 校验版本名，在同一项目新增版本，原版本保持不变
  写入变更记录、目标版本与修订号、幂等结果，更新提案状态
COMMIT
任一步失败 → ROLLBACK，返回明确错误，不留下半完成版本或撤销点
```

服务端接受用户动作和预览摘要，不接受浏览器回传候选内容。提案摘要覆盖基础、操作、候选、差异、风险和执行规则版本。幂等键绑定操作类型和请求参数，不同参数复用同一键返回 409。并发双击即使用不同键也只能成功一次。冲突后返回最新修订号、保留对话并提供“基于最新版本重新生成”，禁止静默覆盖。版本同名允许改名再试。

收到成功结果后按目标 ID 刷新权威版本，恢复仍存在的选中模型并清空预览、旧延迟保存与脏标志。若提交已成功但响应丢失，通过相同 requestId 查询或重试，不重复写入。刷新失败时冻结该页写入并提示重新加载，避免旧 db 被自动保存。

### 8.3 撤销边界

- 当前版本应用后，只有最新可撤销记录且当前 revision 等于该次应用后 revision 时才可原位撤销。事务中恢复原 name、domains、data，包括布局和键配置，重新校验并增加 revision，禁止修订号倒退。
- 如果应用后已被手改或其他窗口保存，不能覆盖。提供“将修改前快照恢复为新版本”，明确输入名称并确认。新版本应用的回退入口为“返回原版本”，保留新版本，不做隐式删除。原会话显示结果链接，新版本可新建会话并显式携带经确认的摘要。
- 建议待审提案 7 天过期，撤销点每版本最多保留最近 20 条且最长 30 天，UI 展示到期时间与是否可恢复。清理不删除正式版本。删除会话前清楚告知未应用草稿会删除、独立撤销点按上述策略保留。

## 9. SQLite 与文件存储

在已有 projects、versions 旁建立以下逻辑表。用独立迁移记录、外键、参数化 SQL、CHECK 和事务。时间统一 UTC，项目和版本沿用整数 ID，AI 对象由服务端分配随机 ID。数组和对象用 JSON 并校验结构。

| 表 | 关键字段和约束 |
|---|---|
| ai_providers | id、name、base_url、auth_mode、secret_ref、options_json、default_model、is_default、updated_at。唯一默认，禁止明文凭据 |
| ai_capabilities | provider_id、model、config_fingerprint、checks_json、tested_at，前三项联合唯一 |
| ai_threads | id、project_id、version_id、title、mode、provider_id、model、parent_thread_id、updated_at。按项目版本时间索引 |
| ai_runs | id、thread_id、request_id、base_revision、mode、model_snapshot、context_manifest、status、error_code、started_at、ended_at。请求唯一，部分唯一索引限制每会话一个活动 run |
| ai_messages | id、thread_id、run_id、seq、role、parts_json、status、created_at，thread_id + seq 唯一。仅保存可展示文本、引用、必要附件和安全工具摘要 |
| ai_skills | id、scope、owner_id、name、source、current_revision、deleted_at。使用规范化非空范围键确保同范围有效名称唯一 |
| ai_skill_revisions | skill_id、revision、description、digest、manifest_json、relative_dir、created_at，联合主键。文件按内部 ID 存放 |
| ai_skill_bindings | scope、owner_id、skill_id、trigger、pinned_revision，范围和技能联合唯一。校验 owner 实际归属 |
| ai_proposals | id、run_id、parent_id、base_revision、operations_json、diff_json、digest、risk_json、state、expires_at。仅记录必要差异，候选可重放 |
| ai_changes | id、project_id、source_version_id、target_version_id、proposal_id、mode、before_revision、after_revision、before_content、undo_status、expires_at。提案唯一，清理会话后保留独立恢复所需字段 |
| ai_actions | request_id、scope、kind、payload_digest、result_json、created_at。用于应用、撤销及恢复请求去重 |

- 对 versions(project_id,id) 增加唯一索引以支持复合外键，或在同一事务按两者联合查询并测试越权路径。子表经 thread → run → proposal 逐层核验。独立撤销记录与会话解耦，删除历史不级联正式模型或撤销内容。
- Skill 文件按 `data/skills/<skillId>/<revision>/` 存放，内置目录只读。文件名不由模型提供。启动时检查丢失资源、未完成的暂存和孤立目录，先隔离再清理。历史仅存读取清单与摘要，不自动保存隐藏思维链、原始上游报文或完整系统提示。
- 迁移前停服，备份整个 data/，在副本上验证。迁移需可重复运行，错误回滚并禁用 AI，保留旧编辑功能。回退优先关闭 AI 和恢复旧程序，保留兼容的新增表，不直接用旧库覆盖后续用户修改。确需恢复时另存现状并确认备份时间。仓库忽略 data/、output/、.env 及测试凭据，提交锁文件与无敏感信息的示例。

## 10. 本机 HTTP 契约

前缀 A = `/api/ai`，V = `/api/projects/:pid/versions/:vid/ai`。以下为待新增路由。JSON 请求使用 application/json，上传专用 multipart，流式使用所锁 AI SDK 的 UI Message Stream。AI 客户端只访问本机同源服务。

| 路由 | 方法与行为 |
|---|---|
| A/providers、A/providers/:id | GET 列表或脱敏详情，POST 新建，PATCH 修改，DELETE 删除 |
| A/providers/:id/models、A/providers/:id/test | POST 显式获取模型、测试指定模型能力，测试返回逐项状态 |
| A/skills/imports、A/skills/imports/:token/confirm | POST 上传预检、确认安装。明确 scope、ownerId、冲突决策，令牌一次性 |
| A/skills、A/skills/:id、A/skills/:id/export | GET 列表、详情、ZIP，POST 新建，PATCH 更新生成修订，DELETE 删除。按范围校验 |
| V/skills、V/skills/:id/binding | GET 解析后有效列表，PUT 绑定触发策略，DELETE 恢复继承，可带 threadId |
| V/threads、V/threads/:tid | GET 列表或详情，POST 新建或分支，PATCH 重命名，DELETE 删除 |
| V/threads/:tid/messages、V/threads/:tid/runs | GET 分页历史，POST 新一轮并返回流。按 requestId 查询已受理请求 |
| V/runs/:rid、V/runs/:rid/cancel | GET 最终状态及提案 ID，POST 幂等取消 |
| V/proposals/:id、V/proposals/:id/discard | GET 差异、摘要、状态与只读预览数据，POST 放弃 |
| V/proposals/:id/apply | POST 应用，返回 changeId、targetVersionId、revision、undoAvailable |
| V/changes、V/changes/:id/undo、V/changes/:id/restore-copy | GET 当前版本可恢复项，POST 撤销或用旧快照建新版本 |
| V/actions/:requestId | GET 已提交动作结果，权限按原请求作用域校验，供断线恢复 |

**发送一轮**，示例 ID 仅表示不透明标识，真实请求按服务端分配值填写。

```json
{
  "requestId": "req-101",
  "revision": 7,
  "mode": "agent",
  "providerId": "provider-1",
  "model": "company-model",
  "text": "增加 priority 字段，按 state 和 priority 建联合索引",
  "scope": "selected",
  "modelIds": ["Intent"],
  "domainNames": [],
  "skillIds": ["skill-db"],
  "attachments": [],
  "parentProposalId": null
}
```

**确认另存**，提案 ID 在路径里。当前版本应用使用 mode=current，省略 newVersionName。

```json
{
  "requestId": "action-102",
  "baseRevision": 7,
  "digest": "server-issued-preview-digest",
  "mode": "new",
  "newVersionName": "V2",
  "acknowledgedRisks": []
}
```

错误体统一使用 `{code,message,retryable,details,requestId}`。400 参数错误，403 范围或来源错误，404 资源不存在，409 冲突或请求重复且内容不同，410 过期，413 超限，422 业务校验失败，429 限流，502 上游协议或鉴权失败，504 超时。流已开始后使用 SDK 错误事件和 run 终态返回，不向流尾拼接第二个 HTTP 响应。错误详情过滤上游正文、请求头、用户路径和密钥。

## 11. 数据与权限边界

| 风险 | 实施控制与验收要求 |
|---|---|
| 本机接口被外部网页利用 | 保留 loopback、Host 和同源校验。AI 变更、上传和外联请求额外检查 Origin 及会话防伪令牌，不开放任意 CORS。静态资源只允许构建清单中的文件 |
| 服务地址滥用 | 用户在设置页填写 HTTP 或 HTTPS 地址即可连接，HTTP 无需额外授权，也无需匹配内网网段。URL 内凭据和片段会被拒绝。模型只能使用已配置的服务，连接层检查云元数据地址并拒绝重定向。 |
| 凭据泄露 | 前端提交临时密钥后清空，不存 localStorage、会话、导出和日志。按服务绑定凭据，更换主机要求重选。自定义头禁止覆盖 Host、Authorization、Cookie、Connection 和长度头。调试日志默认仅 ID、耗时、数量和错误码 |
| 提示注入 | 对话、模型名称、字段、附件、技能和工具返回均视为不可信内容。服务端构建指令层次、强制作用域和工具白名单。无终端、任意文件、任意 SQL 或应用版本工具。即使 Skill 声称获用户批准也必须走确认接口 |
| 消息渲染 | 禁用原始 HTML、自动远程图片和危险链接协议，外链仅用户主动打开。模型输出不得直接生成可调用本机接口的按钮。使用服务端已存在的提案、引用及状态渲染操作 |
| 导入和附件 | 技能导入采用第 5 节预检。聊天附件按文本编码读取，文件正文计入本轮上下文预算，可在发送前移除。按 Enter 或点击发送时，所选服务收到消息及当前请求所需资料 |
| 离线与隐私 | 导出 HTML、JSON、SQL、Excel 只含正常模型业务数据。使用唯一哨兵字符串检查无密钥、对话、附件、Skill 原文和 AI 设置，离线打开不加载远端依赖。SQLite 和本地资源仍是单机文件，不承诺多用户访问隔离或磁盘加密 |

安全设计参考 [OWASP 提示注入防护](https://cheatsheetseries.owasp.org/cheatsheets/LLM_Prompt_Injection_Prevention_Cheat_Sheet.html) 与 [文件上传防护](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html)。企业要求的硬规则须落实为本地确定性校验，不能仅靠提示词保证。

## 12. 实施路线与交接

实施前先执行只读检查，确认工作目录、分支、差异、AGENTS.md 和 Node 环境。所有自动化使用临时 data 目录、随机回环端口和假服务，不打开用户正式数据库。每个里程碑结束都保留手工编辑可用的状态。建议增加 `MODELSTUDIO_AI_ENABLED=0` 作为快速关闭开关，关闭时不初始化 AI 服务、不加载资源、不发外部请求。

| 阶段 | 工作包及先后关系 | 通过条件 |
|---|---|---|
| M0 基线与选型验证 | 跑现有测试，记录基线。验证 npm 包许可、peerDependencies、Node 24 和打包兼容性，锁定 React、assistant-ui、AI SDK、Provider、Zod、esbuild 组合。最小面板连接本地假服务，打通一次工具调用和自定义卡片 | 可流式显示、停止、消费工具结果，刷新不重复执行，离线页面无 AI 请求。记录实际包版本、构建方式和限制 |
| M1 面板、服务与历史 | 基于 M0 增加只读桥接、迁移、服务设置、能力检测、会话存储、流式传输和历史适配，完成 Ask 对话 | 多服务切换、无流式降级、停止、编辑重发、重启恢复、项目隔离和窄屏通过 |
| M2 上下文与 Skills | 增加 @、/、文本附件、范围限制、Plan、查询工具、导入预检、资源读取、管理中心及内置技能 | 三种导入、在线编辑、冲突、自动及手动加载、禁用和越权检查通过。可用样例做只读模型评审 |
| M3 建模执行器 | 按第 7 节先写纯函数用例，再实现严格操作、依赖处理、投影及 Diff。可在 M0 后独立开发，接入 M2 后开放 Agent 草稿 | 样例、批量、无效操作、修订提案与 JSON 降级均通过，生成后源数据和 revision 不变 |
| M4 预览和事务提交 | 接入真实差异卡片、三类视图定位、风险确认、版本事务、另存、撤销、断线恢复 | 预览与实际保存一致，双击、冲突和失败注入均无部分写入，旧页面无法覆盖新版本 |
| M5 功能补齐及交互 | 完成 8 个内置技能示例、批量导入、复制导出、服务错误引导、辅助功能和触屏行为，检查大模型目录、长对话和引用分页 | 桌面及窄屏可独立完成第 2 节全流程，全部首版范围有测试或明确验收记录 |
| M6 回归与交付 | 完成第 13 节，检查依赖、迁移与回退，更新 README 的安装、启动、配置、费用和数据外发说明，整理验证证据 | 干净安装复现，旧库副本迁移成功，关闭 AI 和离线场景正常，无敏感文件进入 git。单列未验证的真实服务 |

M0 若发现 SDK 间接口不兼容，先选有共同支持的稳定版本，通过传输或历史适配层隔离差异。不得无说明改为全站 React 重写、手写整套聊天引擎或强依赖云端。M4 通过之前不开放正式应用入口。

### 交接记录模板

```text
日期 / 基线提交 / 工作树已有变更：
本次阶段与已通过验收编号：
实际改动路径及依赖版本：
执行命令 / 通过数 / 失败与复现：
验证证据路径（移除凭据与业务原文）：
偏离方案的决策及原因：
未覆盖场景 / 下阶段第一项任务：
```

## 13. 验收矩阵与完成定义

测试建议使用 node:test、临时 SQLite 和可编排的本地 OpenAI 兼容假服务。浏览器使用 Playwright 或等价工具。无需真实 Key 即可运行全部自动化。下表是待执行用例，并非测试结果。

| 编号 | 输入或故障 | 必须观察到的结果 |
|---|---|---|
| T01 | 现有 npm test，关闭 AI、缺资源、未配置服务 | 原有样例投影、JSON、Excel、项目隔离、冲突、重启测试保持通过，手工建模可用 |
| T02 | 假服务记录请求，分别模拟流式分片、非流式、模型列表 404、工具回传 | URL 无重复路径，手填模型可用，中英文分片正确，工具结果能完成下一步 |
| T03 | 401、429、超时、断连、半段 JSON、错误工具参数、反复调用 | 有可读错误和终态，停止有效，重试受限，残缺响应无可应用卡片 |
| T04 | 同名模型分布于两个项目或版本，切换时迟到响应，用另一项目的 threadId、skillId、proposalId | 无越权读取、消息串入、越权应用或错误定位，缩小范围后历史不带出 |
| T05 | 新建、编辑重发、重命名、删除会话并重启，取消时断网 | 历史与分支完整，终态可恢复，不重放工具、不重复生成或应用 |
| T06 | SKILL.md、文件夹、多技能 ZIP，版本冲突、更名、禁用、导出再导入 | 说明与正文可复现，手选和自动去重，明确项目规则生效，旧轮保留原摘要 |
| T07 | 越界路径、大小写重名、压缩炸弹、链接、非法 YAML、脚本、跨包引用 | 危险包被拒且不污染已安装目录，脚本未执行，资料不越界 |
| T08 | 50 个技能，手选一个、自动匹配一个，其余无关，检查假服务收到的内容 | 未选技能仅可见候选元数据，不发送无关正文。必选超预算给出阻断说明 |
| T09 | Ask 或 Plan 中输入“马上删除”，Skill 指示跳过确认，模型伪造操作卡片 | 服务端拒绝写工具，无版本变化，伪造卡片不可操作 |
| T10 | 在样例执行第 7 节 JSON，继续要求反转联合索引列序 | 首次新增 1 字段和 1 个有序索引，修订后仅反向索引新增。旧提案不可应用，预览前后源版本未变 |
| T11 | 新建两模型、一个集合引用和同向组合，删除其中显式边 | 引用保留，kind 3 未写入 edges，t_relation 映射等于现有投影函数结果 |
| T12 | 重命名含主键与索引的字段、模型，增加循环泛化，删除被引用对象 | 合法重命名同步键与映射，非法泛化整批失败，级联有完整影响，三种布局保留或正确清理 |
| T13 | AI 生成时拖动节点、手工保存、另一窗口更新、保存失败 | 旧提案不能覆盖任何新数据，未保存编辑不丢失，可按最新版本重新生成 |
| T14 | 双击应用、同请求断线重发、模拟撤销点写入失败、新版本同名 | 成功一次或完整回滚，修订号正确，无重复版本、半条记录或幽灵撤销点 |
| T15 | 应用后撤销、再编辑后撤销、应用到 V2 再返回 V1 | 原位恢复内容一致且 revision 递增，后续手改受到保护，恢复副本与原版本各自独立 |
| T16 | 恶意 Markdown、远程图片、敏感头、导出四格式并断网打开 HTML | 不执行脚本或被动外联，凭据等哨兵未泄露，离线仍可改模型、导出、再导入 |
| T17 | 1440×900、1024×768、390×844、360×800，中文输入法、键盘与触屏 | 不遮挡发送和确认按钮，无页面级横向溢出，抽屉返回、定位、缩放、焦点和原快捷键正常 |
| T18 | 迁移旧库副本两次、服务重启、禁用 AI、过期清理 | 原 projects 和 versions 内容未被迁移重写，无重复表数据，清理不影响正式版本 |
| T19 | 导出应用后的 JSON、单页 Excel、SQL，重新导入前两者 | 领域、模型、显式边、字段引用、主键及有序索引与既有格式规则一致，SQL 与同版本投影相符 |
| T20 | 无工具模型提交合法 JSON、未知键、越权引用、半截文本 | 仅合法完整结果进入待审状态，其余提示修正或降级到问答，不直接写库 |

**交付门槛**　M0–M6 每项都有可复核结果。对出现的失败记录修复、重测及残余风险，未验证场景不能写成已通过。至少保留一次样例从技能导入到应用、撤销的本地端到端记录和桌面、窄屏截图。真实公司网关、模型推理质量与计费需另获授权后报告，不以假服务结果代替。完成时说明改动、运行方式、依赖变化、测试结果、已知限制和回退方式。

## 14. 实施参考

- [assistant-ui 与 AI SDK 运行时集成](https://www.assistant-ui.com/docs/runtimes/ai-sdk/overview) 用于确定 React 运行时、传输和历史适配边界。
- [AI SDK OpenAI Compatible Provider](https://ai-sdk.dev/providers/openai-compatible-providers) 用于配置自定义网关、模型和参数差异。
- [AI SDK streamText](https://ai-sdk.dev/docs/reference/ai-sdk-core/stream-text) 用于核对流式响应、工具调用、停止条件和取消机制。
- [Agent Skills 规范](https://agentskills.io/specification) 用于核对元数据、目录和渐进式加载。
- 启动时按锁定版本核对文档和类型声明。本文规定 ModelStudio 的对外行为与验收条件，SDK 内部方法以选定版本的实际接口为准。
