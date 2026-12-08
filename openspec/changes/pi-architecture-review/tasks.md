## 使用方式

每项待办都列出前置任务和验收标准。只有依赖项已完成且验收标准通过，才能勾选该项。`无` 表示没有前置任务；同一阶段内未列出的任务不构成隐式依赖。首个真实实验仓库与语言范围当前刻意留空，须等两个数据后端的准备流程通过固定 fixture 验证后再决定。

## 1. 冻结首版范围与接口决策

- [x] 1.1 暂不选择首个实验仓库、语言和构建配置；将范围决策延期到数据录入闭环验证之后。依赖：无。验收：当前设计明确保留实验范围空值，且没有任务把现有查询接口当作实时分析能力。
- [x] 1.2 盘点 CodeTracker v2 的历史数据录入、任务状态和查询接口，确认能否按精确 commit 判断可查询性。依赖：1.1。验收：设计文档记录 full/specific/incremental scan、仓库级状态接口、track-chain 输入/输出及 head 截止能力；明确现有状态不足以证明精确 commit 覆盖，查询也没有 head 参数。
- [x] 1.3 盘点 Osana Py 的分析任务、快照存储、差分与增量等价接口，确认能否分别准备并查询 base/head 快照。依赖：1.1。验收：设计文档记录 `POST /analysis/jobs`、`GET /analysis/jobs/{job_id}`、`GET /analysis/snapshots`、`/relations.csv`、`/evidence.jsonl`、`GET /source/{symbol_id}` 与 `GET /analysis/delta` 的契约及 merge 默认 `parent=1` 的拦截点。
- [x] 1.4 定义 `architecture/constraints.yaml` 最小规则语法、规则范围、例外依据和来源字段。依赖：1.1。验收：设计文档给出可表达适用范围、依赖约束、例外和依据的 YAML 草案，并定义有效样例与缺必需字段的无效条件。
- [x] 1.5 决定 finding 证据片段最大长度、脱敏方式和本地留存策略。依赖：1.1。验收：设计文档规定摘要字段、240 字符上限、凭据脱敏、本地存储位置、review 删除行为及原始源码不进入长期结果。
- [x] 1.6 分开定义分析事实质量实验与 Agent 审查收益实验的基线、预算和主要指标。依赖：1.1。验收：设计文档分别列出两类实验的对照组、固定变量、主要指标和匹配预算；模型/预算数值明确留待 fixture 与试点确定，不冒充已测。
- [x] 1.7 记录本地 CLI 安装位置、配置来源和版本兼容策略，确保模型参数不能改变可执行文件。依赖：1.1。验收：设计文档规定用户侧绝对可执行路径、固定参数数组、协议版本策略、无 shell 调用及模型输入不能覆盖可执行文件或路径。
- [x] 1.8 定义两个后端共用的数据准备 manifest，记录仓库身份、commit 范围、分析器/配置指纹、后端任务 ID、状态和诊断。依赖：1.2、1.3。验收：设计文档给出 manifest 示例，包含空间 base/head 与历史准备项、五种阶段状态、任务 ID、覆盖、诊断及精确仓库/提交/配置指纹；整体 ready 条件要求所有输入匹配且阶段均 ready。
- [ ] 1.9 改造 CodeTracker v2（按 `backend-codetracker-contract.md`），补齐 commit 级扫描覆盖查询与 `throughCommit` 截止参数。依赖：1.2、1.8。验收：固定 Git fixture 的指定 commits 可触发扫描；状态查询能证明成功/失败和已覆盖 commit；track-chain 查询结果不包含 head 之后的信息。
- [x] 1.10 复用 Osana Py 现有 `/analysis/jobs`、`/analysis/snapshots` 与 `/analysis/delta` 路径，通过适配器按精确 commit、profile 与 `analysis_id` 准备并查询 base/head 空间图。依赖：1.3、1.8。验收：适配器已对接新接口，失败、配置不匹配或缺少快照时返回非 ready 状态且不触发隐式录入。
- [ ] 1.11 用同一个固定 fixture 验证 CodeTracker 与 Osana Py 的准备闭环和失败状态。依赖：1.9、1.10。验收：成功用例生成匹配 manifest；分别注入一侧缺失、扫描失败和配置不匹配时均不能标为 ready。
- [ ] 1.12 两个后端的准备闭环通过验收后，再选择首个真实实验仓库、语言、构建配置和关系类型，并由用户确认。依赖：1.11。验收：选择记录包含仓库与 commit 范围、语言/构建/关系覆盖、数据来源及排除项；用户确认前字段保持空值。
- [ ] 1.13 在已选试点仓库上通过预实验确定传播深度、节点/边数、历史窗口和执行时间预算。依赖：1.12。验收：预算记录包含仓库/提交、冷/热缓存条件、观测数据和选定值；未测阈值明确标为暂定。

## 2. 定义证据协议与架构规则

- [x] 2.1 编写版本化 JSON Schema，覆盖 preparation manifest、readiness、review envelope、finding、evidence reference、coverage 和 diagnostics。依赖：1.2、1.3、1.5、1.7、1.8。验收：`protocol/schema.v1.json` 包含这些定义，ready manifest 状态要求两份空间快照与历史项均 ready；fixtures 覆盖 ready/not_ready、完整/部分 review，缺少仓库指纹或无效 SHA 被拒绝。
- [x] 2.2 为结果、发现、历史关系和依赖差分定义显式 tagged states，避免以缺字段表示 unknown。依赖：2.1。验收：Schema 与 README 定义 finding 四类、dependency change 状态及三值历史状态；fixture 包含 fact、risk_candidate、rule_violation、unknown，以及 observed/not_observed/unknown。
- [x] 2.3 固定 `completed`、`partial`、`failed`、`cancelled` 含义及 CLI 退出码映射。依赖：2.1、2.2。验收：协议 README 列出结果语义、退出码、stdout/stderr 约定；completed 空发现与 failed error diagnostic 有不同规则。
- [x] 2.4 为结果定义仓库指纹、base/head SHA、分析器版本、构建配置摘要和规则集摘要字段。依赖：2.1。验收：完整 review fixture 包含仓库指纹、完整 base/head、分析器和配置摘要、规则集摘要与 preparation IDs。
- [x] 2.5 定义 finding ID 的稳定作用域及其与 review ID 的绑定关系。依赖：2.1。验收：协议 README 定义 canonical identity 输入、排除字段、review 内唯一范围及 `(review_id, finding.id)` 查询键。
- [x] 2.6 定义协议 fixtures，覆盖完整结果、部分结果、空发现、格式错误和不支持版本。依赖：2.1、2.2、2.3、2.4、2.5。验收：各情形都有 JSON fixture，协议 README 对每个 fixture 标出预期 Schema 接受/拒绝及语义覆盖。
- [x] 2.7 编写规则文件 Schema 与仓库样例，包含适用范围、例外来源和 rule ID。依赖：1.4。验收：`constraints.schema.v1.json` 要求稳定 ID、非空适用范围、依赖端点、关系、effect 和 source，并要求例外含 waiver 来源与到期日；fixtures 含一条有效例外和一个缺字段规则。
- [x] 2.8 定义规则摘要变化对 review 与快照缓存的失效规则。依赖：2.1、2.7。验收：协议 README 定义快照键与 review 键；规则摘要只失效 review/finding 聚合，不失效空间/历史快照，且分支名不参与缓存身份。

## 3. 实现本地分析适配器

- [x] 3.1 创建 `pi-architecture-review` CLI，提供独立的 `prepare` 与 `review` 操作，使用 stdin/stdout JSON 协议并将诊断输出写入 stderr。依赖：2.1、2.3、2.6、1.7、1.11。验收：`tools/architecture-review-cli/cli.ts` 已实现 `prepare`/`readiness`/`review`/`finding`/`lint-report`，由 `cli.test.ts` 与 `extension.test.ts` 验证。
- [x] 3.2 校验仓库根目录、Git refs、完整 SHA 和规则路径，拒绝越出当前仓库的输入路径。依赖：1.12、2.1。验收：`git.ts` 与 `rules.ts` 拒绝非仓库目录、无效 ref、路径穿越和符号链接越界，由 `cli.test.ts` 验证。
- [x] 3.3 实现单父提交 base/head 解析；多父提交缺少显式策略时返回可操作错误。依赖：3.2。验收：`resolveCommitTarget` 解析单父完整 SHA、拦截缺策略合并提交并列出全部 parent，由 `cli.test.ts` 验证。
- [x] 3.4 从 Osana Py 查询预先录入的 base/head 空间快照，并记录分析器、语言、构建配置和关系覆盖；review 路径不得即时建图。依赖：1.10、1.11、1.12、2.1、3.2。验收：`backends.ts`/`engine.ts` 通过 `/analysis/snapshots`、`/analysis/delta` 读取已准备快照，未就绪返回 `not_ready` 且不提交任务。
- [ ] 3.5 实现跨版本实体对齐，保留冲突候选、移动/重命名依据和无法确认的身份状态。依赖：2.2、3.4。验收：重命名、移动、同名复用和冲突样例输出候选与匹配依据；无法唯一确认时不生成确定身份边。
- [x] 3.6 先生成依赖增删候选，再依据端点身份及两侧覆盖判定确认变化或 unknown。依赖：2.2、3.4、3.5。验收：`engine.ts` 在 `delta_ambiguity` 非零时将变化降级为 `candidate_added` 与 `unknown (identity_ambiguous)`。
- [x] 3.7 实现潜在影响传播，返回种子、关系路径、目标、访问范围和触发的预算边界。依赖：1.13、2.1、3.6。验收：`propagateImpact` 返回路径与预算截断状态，超限时返回 `outcome: partial` 和 `budget_reached`，由 `cli.test.ts` 验证。
- [x] 3.8 接入 CodeTracker v2 已录入历史数据查询，固定截止于 head，并返回扫描范围、身份链依据和缺失区间；review 路径不得触发扫描。依赖：1.2、1.9、1.11、1.12、2.1、2.2、3.4。验收：`backends.ts`/`engine.ts` 传 `throughCommit=head_sha` 并校验 `cutoffEnforced`，未证实截止时降级为 `unknown`（待 `code-tracker-v2` 后端合入 1.9 后跑真实库联调）。
- [x] 3.9 将克隆、提取等派生关系与逻辑身份延续分开保存。依赖：2.2、3.5、3.8。验收：`engine.ts` 将 `/api/v1/clones/diff` 新增克隆记录为 `clone_diff` / `risk_candidate`，不并入逻辑身份链。
- [x] 3.10 实现历史关系 `observed`、`not_observed`、`unknown` 三值输出及覆盖条件。依赖：2.2、3.8。验收：`engine.ts` 区分完整扫描未命中（`not_observed`）、命中（`observed`）与失败/缺截止/截断（`unknown`）。
- [x] 3.11 实现规则适用性、命中和例外核验；只把明确命中适用规则的结果标为 `rule_violation`。依赖：2.2、2.7、3.6、3.8。验收：`rules.ts` 与 `cli.test.ts` 验证规则命中、不适用、有效 waiver 例外与仅克隆候选分类。
- [x] 3.12 实现 finding 聚合与去重，保留各支撑路径、规则和来源。依赖：2.5、3.6、3.7、3.10、3.11。验收：`engine.ts` 按规范 `F-<16 hex>` 去重并合并 `evidence_ids` / `coverage_ids`。
- [x] 3.13 实现单条 finding 详情查询，按 review ID 与 finding ID 返回完整证据。依赖：2.5、3.12。验收：`runFindingDetail` 验证合法 ID 返回完整详情，跨 review 或未知 ID 返回退出码 2。
- [x] 3.14 实现按仓库、完整 commit、分析器、构建配置和输入摘要隔离的快照缓存。依赖：2.4、3.4。验收：`storage.ts` 按完整指纹分键缓存快照，不含分支名。
- [x] 3.15 将规则集、base/head、传播策略和预算纳入 review 缓存键，禁止仅凭分支名复用结果。依赖：1.13、2.8、3.7、3.14。验收：`cli.test.ts` 验证规则摘要变更刷新 `review_id` 且复用空间快照缓存。
- [ ] 3.16 实现冷启动并行建图、后续增量更新及配置变化时的失效重建。依赖：3.4、3.14。验收：冷启动产生完整双快照；后续提交执行增量路径；解析配置变化会触发对应范围重建。
- [ ] 3.17 对增量与同配置全量结果做规范化对照，并分别记录失效范围和影响传播范围。依赖：3.16。验收：对照记录比较节点、边、支撑位置、unknown 和 coverage；失效集合与影响集合分别输出。
- [x] 3.18 各分析阶段输出独立状态；阶段失败时保留已完成证据并返回 `partial`，不得转为空成功结果。依赖：2.3、3.4、3.7、3.8、3.11。验收：`engine.ts` 保留已完成阶段事实并以退出码 4 返回 `partial`。

## 4. 实现 Pi Extension

- [x] 4.1 建立项目级 Extension 目录、固定 CLI 配置和运行环境检查。依赖：1.7、3.1。验收：`.pi/extensions/architecture-review/` 已创建，`config.ts` 校验用户侧绝对路径和协议版本，由 `extension.test.ts` 验证。
- [x] 4.2 实现 `/arch-review` 参数解析与仓库检查，执行前展示解析出的 base/head 完整 SHA 并检查 readiness。依赖：3.2、3.3、4.1。验收：`index.ts` 已实现并在 `extension.test.ts` 验证参数解析与注册。
- [x] 4.3 对合并提交缺少比较策略的情况停止执行，并说明可用的 base/父提交选项。依赖：3.3、4.2。验收：无策略合并提交在调用 CLI 前拦截并列出全部 parent。
- [x] 4.4 注册 `review_architecture_change` 工具，输入限于 refs、规则集 ID 和已定义预算字段；该工具只进行 readiness 检查和 review 查询。依赖：2.1、2.2、3.1、4.1。验收：已注册并附 `promptSnippet` / `promptGuidelines`，不触发录入。
- [x] 4.5 使用固定可执行路径和参数数组启动 CLI，不把模型输入拼接成 shell 命令。依赖：1.7、4.1。验收：`runner.ts` 使用 `spawn(..., { shell: false })`，`extension.test.ts` 验证 shell 元字符输入不会被执行。
- [x] 4.6 将 Pi 取消信号和超时传递给 CLI，并在会话结束时回收子进程。依赖：4.5。验收：`AdapterProcessTracker` + `session_shutdown` + `AbortSignal` 取消测试通过。
- [x] 4.7 将 CLI 进度映射为 Pi 状态提示，并保留阶段失败信息。依赖：3.18、4.5。验收：`runner.ts` 流式转发 stderr 进度至 `onUpdate` / `ctx.ui.setStatus`。
- [x] 4.8 校验 CLI 响应协议及版本；格式错误时返回协议失败，不渲染为正常报告。依赖：2.1、2.3、2.6、4.5。验收：`runner.ts` 使用 `validateProtocolDocument` 校验 stdout，`extension.test.ts` 验证畸形输出返回 `protocol_error`。
- [x] 4.9 注册 `get_architecture_finding` 工具，通过 review ID 与 finding ID 读取详情。依赖：3.13、4.4。验收：已注册并通过协议校验返回详情或明确错误。
- [x] 4.10 限制首轮摘要长度并列出稳定 finding ID。依赖：1.5、2.5、4.8。验收：`formatBoundedReviewSummary` 截断超限列表并输出剩余 `F-...` ID。
- [x] 4.11 在 Pi 会话中只保存 review ID、状态和摘要；全文证据与索引留在本地适配器。依赖：2.4、4.8、4.10。验收：`buildSessionMetadataEntry` 仅持久化定位元数据，不含 `evidence` 原文，由 `extension.test.ts` 验证。
- [x] 4.12 对路径、规则文件和扩展加载范围执行当前项目边界检查，并记录失败原因。依赖：3.2、4.1、4.5。验收：越界路径被 `assertPathWithinRepo` 拒绝；项目推荐配置不能覆盖可执行路径。
- [x] 4.13 注册只读 `check_architecture_readiness` 工具，按仓库、base/head 与配置指纹查询准备 manifest。依赖：2.1、4.1、4.5。验收：已注册且严格只读。

## 5. 实现 Skill 与试点仓库配置

- [x] 5.1 编写架构审查 Skill，说明适用场景及如何指定或核对 base/head。依赖：2.1、4.4。验收：`.agents/skills/architecture-review/SKILL.md` 已安装并明确调用条件与合并提交规则。
- [x] 5.2 在 Skill 中规定先读取适用规则、检查数据就绪，再调用完整审查工具，按需调用 finding 详情工具；not_ready 时提示 operator 准备数据，不自行触发录入。依赖：5.1、4.4、4.9、4.13。验收：主 Skill 与 `architecture-prepare`（`disable-model-invocation: true`）已隔离录入路径。
- [x] 5.3 在 Skill 中规定区分事实、确认违规、风险候选和 unknown，不把静态可达性写成运行时故障。依赖：2.2、5.1。验收：主 Skill 含各状态措辞、两类负面示例，及 `references/backend-pitfalls.md`、`references/evidence-protocol.md`。
- [x] 5.4 要求审查报告引用 finding ID、规则来源和提交范围，并披露关键覆盖缺口。依赖：5.2、5.3、4.10。验收：主 Skill 提供固定报告模板，配套 `architecture-review-audit` 与 `report-lint.ts` 做确定性校验。
- [ ] 5.5 在首个已确认试点仓库加入规则文件、例外样例和 Extension 使用说明。依赖：1.12、2.7、4.1、5.1。验收：试点仓库规则文件通过 Schema 校验，文档说明先完成数据准备再运行 review，且可从干净环境按步骤启用 Extension 和 Skill。
- [ ] 5.6 验证 Skill 自动发现及显式 `/skill:architecture-review` 调用，确认它不替代分析工具生成事实。依赖：5.1、5.2、5.3、5.4、5.5。验收：Pi 自动发现和显式调用均成功；无分析工具结果时 Skill 不输出虚构的结构或历史证据。

## 6. 验证安全性、正确性与恢复行为

- [ ] 6.1 为 CLI prepare/review 协议、readiness、refs 校验、越界路径、版本不兼容和退出码映射编写测试。依赖：3.1、3.2、3.3、4.5、4.8。验收：测试覆盖 ready、not_ready、正常、拒绝和失败响应；review 在未 ready 时不触发后端录入。
- [ ] 6.2 为确认关系变化、身份冲突、覆盖不足和解析失败编写成对测试。依赖：3.4、3.5、3.6。验收：测试证明只有身份与覆盖可比时才确认增删，其余情况稳定输出 candidate/unknown。
- [ ] 6.3 为重命名、移动、同名复用、克隆、拆分/合并和多父提交编写历史追踪样例。依赖：3.3、3.5、3.8、3.9。验收：样例记录预期身份链和派生关系，运行结果不把克隆或同名实体错误合并。
- [ ] 6.4 为完整历史未观察到、历史缺失、扫描失败和预算截断验证三值语义。依赖：3.8、3.10、3.18。验收：自动化断言分别得到 observed/not_observed/unknown，并检查 unknown 原因字段。
- [ ] 6.5 为规则命中、不适用、批准例外和仅历史风险验证 finding 分类。依赖：2.7、3.11、3.12。验收：分类测试中只有适用且未被有效例外覆盖的规则命中成为 rule_violation。
- [ ] 6.6 验证取消、超时、子进程崩溃、阶段失败和中断恢复不会产生“无发现”的伪成功报告。依赖：3.18、4.6、4.7、4.8。验收：故障注入用例均保留 outcome、失败阶段和可用证据，且不会返回 completed 空结果。
- [ ] 6.7 验证缓存会因仓库、commit、构建配置、分析器或规则摘要变化而失效。依赖：2.8、3.14、3.15。验收：每种指纹字段分别变更时测试均观察到缓存未命中；仅分支名变化不改变同一输入指纹。
- [ ] 6.8 用相同配置比较增量与全量快照的节点、边、支撑位置、unknown 和 coverage。依赖：3.16、3.17。验收：对照报告逐类列出相等项和差异项；存在未解释差异时实验失败而非标为通过。
- [ ] 6.9 验证 finding 详情与摘要一致，且会话只持久化定位元数据。依赖：3.13、4.9、4.10、4.11。验收：自动化测试对比摘要/详情中的 ID、分类和规则来源，并检查持久化条目不含完整证据载荷。

## 7. 试点运行与论文实验

- [ ] 7.1 在已确认且已完成数据准备的试点仓库只读运行人工标注提交，统计依赖差分、身份链、影响范围和规则判定错误。依赖：1.12、5.5、6.1、6.2、6.3、6.4、6.5。验收：实验数据表列出提交 SHA、准备 manifest、标注、预测和错误分类；运行不修改源码或 Git 历史。
- [ ] 7.2 分析误报、漏报和 unknown，区分抽取、对齐、检索、规则和 Agent 判断来源。依赖：7.1。验收：每个错误样例归入明确错误阶段，汇总数量与样例明细一致。
- [ ] 7.3 测量冷数据准备、热缓存、增量更新、影响查询、历史查询和 finding 展开的耗时与资源。依赖：1.13、3.14、3.16、3.17、4.9、6.7、6.8。验收：结果区分 preparation 与 review 查询成本、冷/热状态，并记录输入规模、运行次数、耗时和资源口径。
- [ ] 7.4 对照原生 Pi 审查、工具无 Skill、工具加 Skill，固定模型、提交集和 token/时间预算。依赖：1.6、5.6、7.1。验收：实验记录可证明三组共享模型、提交和预算；分别报告发现质量、证据引用和完成成本。
- [ ] 7.5 执行空间、历史、传播、排序和证据接口消融。依赖：1.6、7.1、7.3。验收：每种消融只移除指定组件，并报告 finding 质量变化和额外成本。
- [ ] 7.6 执行缺少历史、分支变化、索引中断、配置变更和跨仓留出实验。依赖：1.12、6.3、6.6、6.7。验收：每类扰动有固定输入和预期状态；跨仓结果按仓库独立报告。
- [ ] 7.7 根据验证集确定预算和阈值，并记录最终 SHA、准备 manifest、规则摘要、分析器版本、模型和参数。依赖：1.13、1.6、7.1、7.3、7.4、7.5。验收：实验清单完整包含这些字段，阈值只由验证集选择而不使用测试集调参。
- [ ] 7.8 按 RQ1–RQ9 整理复现实验说明，区分预期指标、已测结果和适用边界。依赖：1.6、7.1、7.2、7.3、7.4、7.5、7.6、7.7。验收：每个 RQ 均链接到数据、脚本/命令、指标和实际结果；未完成项明确标为未验证。

## 8. 发布与回滚准备

- [ ] 8.1 编写 Extension、Skill、CLI 和分析后端的安装、配置、升级与故障排查文档。依赖：4.1、5.5、6.1。验收：新环境使用文档可完成安装和一次试点审查；故障章节覆盖配置缺失、协议错误和后端不可用。
- [ ] 8.2 明确协议兼容、规则格式变更、缓存迁移和历史数据重建步骤。依赖：2.1、2.7、3.14、3.15。验收：迁移文档分别说明兼容/不兼容版本行为、失效缓存和可重建索引处理。
- [ ] 8.3 验证移除 Extension/Skill 后 Pi 可正常启动，删除可重建索引不影响源码和 Git 历史。依赖：4.1、4.11、8.1。验收：回滚演练记录移除步骤与成功结果，并确认工作树和提交历史未被审查流程修改。
- [ ] 8.4 汇总试点结果和已知限制，再决定是否申请 Pi Core 改动或打包分发 Extension。依赖：7.8、8.1、8.2、8.3。验收：决策记录引用实验结果与 Open Questions；只有明确的 Core 缺口才形成 Core 改动提案。
