## Context

### Background

目标研究任务是提交级架构审查：判断一次代码变更是否触碰仓库架构约束，并向审查者提供可追溯证据。毕设第三章设计了固定 base/head 的类型化依赖快照、实体对齐、关系差分、潜在影响路径、并行首次建图和后续增量更新；第四章设计了代码单元跨版本身份、演化事件、按需历史追踪、规范核验和时空证据聚合。研究方案明确要求将事实、候选、确认结论和覆盖未知分开，实验章还要求评估准确性、误报、消融、成本、鲁棒性和跨仓泛化。

### Current state

- 当前仓库是 Pi 单仓，`packages/coding-agent` 已提供 Extension 注册自定义工具、命令、生命周期回调、进度和结果渲染，以及项目级 Skill 加载能力。
- 仓库中没有本变更的基线 OpenSpec 规范；本目录是一个新提案。
- Pi 没有负责毕设所需的跨版本代码实体对齐、依赖图差分和架构规则判定的内建分析器。
- `code-tracker-v2` 提供全量、指定 commits 和增量历史扫描入口，以及基于已录入标识符数据的多维历史查询；历史查询不是按 Pi 请求即时扫描源码，且当前仅支持 **C、C++、Java**。
- 因此，对于 `code-tracker-v2` 暂不支持的语言（如 TypeScript、Python）或尚未扫描入库的仓库，适配器内置只读的 **`git log -L <start>,<end>:<path> <head_sha>` 行号范围保底机制**（`analyzer_id: "git-log-fallback"`，支持按 Osana Py 的字节/行号范围回溯历史并严格截止于 `head_sha`，必要时退化为 `git log --follow`），同时对外暴露只读工具 `get_git_line_history`。保底结果显式标注 `coverage.status: "partial"` 与 `HISTORY_FALLBACK_GIT_LOG` 诊断，不冒充具备跨文件 `unified_id`、co-change 或克隆追踪能力。
- `osana_py` 已提供异步快照任务、版本化快照存储与跨提交差分接口；这些接口读取预先构建的 `READY` 快照，不能假设在审查调用中即时构造目标版本图。
- 两个系统都需要先验证精确 commit、分析配置和完成状态是否可查询；缺少的覆盖证明或截止能力需要通过对应后端改造补齐，或在适配器侧显式降级为 `not_ready`/`unknown`。
- CodeTracker v2 的录入接口位于 `/api/v1/evolution-history/jobs`（`/full-scan`、`/specific-commits-scan`、`/incremental-scan`、`/retry-failed`、`/full-scan-multi-process`），并另提供 `POST /api/v1/unified-id/jobs/generate`、`POST /api/v1/co-changes/pairs/jobs/precompute`、`POST /api/v1/responsibility/jobs/full-materialization` 与 `POST /api/v1/function-splits/materialization-tasks`。查询接口除 `GET /api/v1/evolution-history/track-chains` 外，还包括 `GET /api/v1/evolution-history/commit-change-relations`、`GET /api/v1/co-changes/pairs/{list,details}`、`GET /api/v1/physical-co-changes/pairs/by-file`、`GET /api/v1/clones/diff`、`GET /api/v1/function-splits`（返回实时 `COMPLETED/INCOMPLETE` 语义）和 `GET /api/v1/tags/{commit,file}`。当前缺口集中在两处：① `GET /api/v1/repos/{repoId}/overview` 只是仓库级最近扫描状态，无法直接证明指定 commit 集合全部 `commit_scan_status = SUCCESS` 及相关物化任务已就绪；② `track-chains` 与 co-change 查询缺少 `throughCommit` 截止参数，不能单独保证结果不含审查 head 之后的提交信息。
- Osana Py 已实现新的版本化分析链路：`POST /analysis/jobs`（202）提交按 `repo_id + ref + profile + configuration_ref` 标识的异步分析任务，`GET /analysis/jobs/{job_id}` 轮询任务状态（返回 `resolved_sha`、`analysis_id`、`state`、`phase`、`snapshot_id`、`provider_states`、`diagnostics`）；`GET /analysis/snapshots` 按 `repo_id + commit + profile` 列出 `READY`/`PARTIAL` 快照，支持 `/relations.csv`、`/evidence.jsonl`、`POST /query-v2` 和固定 Git blob 的 `GET /source/{symbol_id}`；`GET /analysis/delta` 直接对两个 `READY` 快照做符号与关系差分（配置不可比或缺快照返回 409，并返回 `ambiguous_symbol_groups`、`ambiguous_relation_groups` 和 `unavailable_sources`）；核心层另已实现 `compute_affected_units` 与 `verify_incremental_equivalence`。需注意 `/analysis/delta` 在未传 `base` 和 `parent` 时默认选择 `parent=1`，适配器必须在调用前拦截无策略的合并提交，并显式传入 `base` 或 `parent`。
- 因此后端准备层直接复用 Osana Py 现有 `/analysis/jobs`、`/analysis/snapshots` 与 `/analysis/delta` 契约，并在共同 readiness manifest 中记录其 `profile`、`analysis_id`、`snapshot_id` 和 `provider_states`；CodeTracker v2 侧通过补充 commit 级覆盖查询与 `throughCommit` 截止参数（未具备时适配器显式返回 `not_ready`/`unknown`）补齐契约。Pi 的 review 只消费通过这些检查的既有数据。
- `section/implement.tex` 目前是第五章提纲和待写提示，不是已经完成的 API 或部署规格。

### Constraints

- 先做可运行的项目级原型，首版不修改 Pi Core、Agent loop 或模型 provider。
- 分析结果必须固定仓库、提交、配置、分析器和规则版本，供论文实验复现。
- 历史和静态分析提供审查证据；只有显式且适用的仓库规则支持时，才能标为确认违规。
- 源码、仓库配置和扩展均可能不可信；不能让模型参数变成任意 shell 命令或任意路径访问。
- 首个实验仓库和语言范围保持未选；只有 Osana Py 与 CodeTracker v2 的数据准备和就绪查询通过验证后，才选择真实实验数据集。

## Goals / Non-Goals

**Goals:**

- 将空间差分、影响传播、历史追踪、规则检查和结果聚合接入 Pi 的审查流程。
- 让用户能明确指定或核对审查的 base/head，并看见报告对应的精确提交。
- 通过结构化协议把事实、确认违规、风险候选和 unknown 状态传给 Agent。
- 允许用户按 finding ID 查看原始证据和分析边界。
- 使缓存、索引和规则更新可判定失效，并记录实验复现所需版本。
- 将 Osana Py 空间分析和 CodeTracker v2 历史分析的数据录入作为显式准备阶段，按精确 commit 与配置报告可查询状态。
- 支持后续用 RQ1–RQ9 评估分析质量、Agent 收益和资源成本。

**Non-Goals:**

- 首版不实现新的多语言静态分析器，也不在 TypeScript Extension 内重写 CodeTracker。
- 首版不自动阻止提交、修改代码、提交 PR 或替审查者批准架构变更。
- 不将历史频次、代码相似度、图可达性或 LLM 判断单独视为违规证明。
- 不对任意仓库宣称完整程序依赖恢复；分析器必须报告其语言、构建配置和关系类型覆盖。
- 不改 Pi Agent Core 或模型接口来嵌入领域算法。
- 不在架构审查请求里隐式启动耗时的数据录入/全量扫描。

## Decisions

### 1. Pi Extension + Skill 作为交互层，分析服务作为事实层

Extension 提供 `/arch-review` 命令、`check_architecture_readiness` 只读就绪检查工具、`review_architecture_change` 完整审查工具和 `get_architecture_finding` 取证工具；数据录入通过独立的 operator preparation 工作流触发，不由 LLM 审查工具隐式启动。Skill 描述如何查询已准备数据、解释结果及报告 unknown。图构建、变更传播、历史身份和规范核验在外部分析服务完成。

**理由：** Pi 已有足够的 Extension 和 Skill 接口；把算法留在分析侧可独立测试、复用并固定版本。LLM 负责组织审查和解释证据，不负责臆测静态事实。

**备选：** 修改 Agent loop 增加固定架构审查流程。首版不选，因为会扩大核心改动面，并把研究算法绑定到 Pi。

### 2. 首版使用本地 JSON CLI 适配器

Extension 以固定可执行文件和参数数组启动本地 `pi-architecture-review` 适配器，通过 stdin/stdout 交换版本化 JSON；不拼接 shell 命令。适配器负责调用空间分析后端、CodeTracker v2 历史 API 和规则核验器。它可在内部复用索引缓存，Pi 只接触稳定协议。

**理由：** 本地 CLI 避免首版引入远程服务部署、认证与网络依赖；stdin/stdout 不要求空间分析和历史系统使用同一种语言。

**备选：** 直接让 Pi 连接多个 MCP 服务。当前不选，因为 Agent 会面对多个阶段工具，并可能漏掉差分、历史或规则步骤；以后若分析服务需要独立部署，可在不改证据协议的前提下换成 MCP transport。

### 3. 暴露一个完整审查操作和一个 finding 取证操作

`check_architecture_readiness` 输入 base/head 与可选规则集 ID，只查询本地 manifest 和后端状态，不启动录入。`review_architecture_change` 输入 base/head、可选规则集 ID 与查询预算；仓库根目录取自当前 Pi 工作目录并校验。它再次验证准备状态，再对已准备数据执行差分、影响传播、历史查询和规则核验。`get_architecture_finding` 只按已有 review ID 与 finding ID 返回证据详情。准备命令单独启动或查询后端录入任务；readiness 和 review 工具都不触发录入。

**理由：** 把流程封装成一次确定的分析，避免模型自由拼接多个阶段而遗漏必需步骤；单独取证工具避免首轮报告过大。

### 4. 证据协议采用显式 tagged states 和阶段状态

顶层结果包括 `protocol_version`、`review_id`、repo fingerprint、base/head SHA、analyzer/config/ruleset versions、`outcome`、findings、evidence references、coverage 和 diagnostics。`outcome` 为 `completed | partial | failed | cancelled`。Finding 用判别字段区分 `fact | risk_candidate | rule_violation | unknown`；历史关系状态区分 `observed | not_observed | unknown`。

空间差分先产生新增/删除候选；仅当端点身份和前后分析覆盖可比较时才能升级为确认关系变化。身份冲突、解析缺失和预算截断保留为 unknown 或候选，不写成空集合。相似度分数只说明匹配策略的输出，除非在独立数据上校准，否则不标成概率。

### 5. 规则文件由目标仓库维护并带版本

在被审查仓库保存 `architecture/constraints.yaml`，规则至少定义 rule ID、描述、主体与客体范围、禁止/要求的依赖关系、适用路径/语言/配置、例外机制及出处。结果记录规则文件摘要或版本和命中依据。

**理由：** 仓库架构约束属于仓库事实，不能写死在 Pi Extension，也不能只靠 Skill 自然语言临时推断。

**备选：** 仅用提示词维护规则。未选，因为提示词没有稳定版本、机器可核验的范围和例外语义。

### 6. 首版固定单父比较，合并提交要求显式策略

普通提交可在用户未提供 base 时建议其唯一父提交，并在执行前显示完整 SHA。合并提交不默认选第一个父提交；调用者必须明确 base 或父链策略。跨多父分析时每个比较单独保存来源。

**理由：** 空间差分及历史事件依赖确切的版本转换。隐式父选择会让不同审查者和实验运行得到不同的差分。

### 7. 后端缓存按完整输入指纹隔离

快照缓存键包含仓库身份、完整 commit SHA、分析器版本、构建/解析配置和输入依赖摘要；审查结果另包含 base/head、规则集摘要、传播策略和预算。分支名仅作显示，不作缓存身份。增量更新必须能与同配置全量结果核对，且失效图与影响传播图保持为不同概念。

**理由：** 分支会移动，规则和工具也会变化；仅按分支名或提交号缓存会复用不兼容事实。

### 8. TUI 只持久化定位信息，避免保存整份代码证据

Pi 会话保存 review ID、状态和简要摘要；完整结果及索引留在本地适配器/分析后端。给模型的 finding 摘要只含必要路径、位置和短证据片段；敏感长片段按需获取。

**理由：** Pi 工具结果可能进入会话上下文，完整索引或大段源码会增加上下文开销和数据暴露面。Pi 的 `appendEntry` 可持久化不进入模型上下文的 UI 元数据，但不能替代分析服务存储。

### 9. 数据录入与架构审查查询分开执行

新增独立的 `prepare` 工作流，为 Osana Py 录入 base/head 的空间分析数据，并为 CodeTracker v2 扫描覆盖 head 的历史数据。两个后台任务均结束后写入一个 readiness manifest，记录仓库身份、commit 范围、分析器/配置指纹、后端任务 ID 和终态。`review` 只检查 manifest 并查询已准备的数据；缺失或指纹不匹配时返回 `not_ready`，不回退到即时解析或隐式全量扫描。

现有扫描/导入 API 优先复用；只有当它们不能区分精确版本、配置或任务状态时，才改造相应后端。首个真实实验仓库与语言保持空值，先用小型固定 fixture 验证两个后端的数据准备闭环，再由用户确认实验范围。

**理由：** 当前历史查询和空间图查询都读取已录入数据。把“查询不存在”混同为“无分析结果”，会产生空报告并掩盖未准备数据。

### 10. 首版规则采用受限 YAML DSL

`architecture/constraints.yaml` 使用 `schema_version` 和 `rules[]`。每条规则有稳定 `id`、说明、`applies_to` 范围、`subject`/`object` 选择器、`relation`（及可选 `relation_subtype`）、`effect` 和来源。首版选择器仅支持路径 glob、语言、构建配置 ID、profile ID、模块 ID 与实体类型；`relation` 采用 Osana Py 已声明的 11 种规范关系（`CALL`、`USE`、`IMPLEMENTS`、`HAS_MEMBER`、`IS_TYPE_OF`、`EXTENDS`、`CONTAINS`、`ANNOTATED_BY`、`SUPER`、`HAS_PARAMS`、`RETURNS`）以及显式展开到依赖关系族的聚合关系 `DEPENDS_ON`。`effect` 只支持 `forbid` 与 `require`。例外必须引用已批准的 waiver ID、批准来源、理由和到期日，不能用自由文本直接绕过规则。

```yaml
schema_version: 1
rules:
  - id: ARCH-001
    description: UI 层不得依赖存储实现
    applies_to:
      languages: [JAVA]
      profiles: [java-bytecode-v1]
      paths: ["src/ui/**"]
    subject:
      module: ui
    relation: DEPENDS_ON
    object:
      module: persistence
    effect: forbid
    source: "architecture/overview.md#layers"
    exceptions: []
```

规则必须校验 ID 唯一性、范围非空、关系类型受支持和来源非空。缺少这些字段，或例外缺少 waiver ID/批准来源/理由/到期日，均视为无效。首版不支持任意表达式、脚本或规则中执行代码，避免 DSL 变成不受控分析入口。样例仅说明语法，不代表任何实际试点仓库已选定或有此架构约束。

无效规则示例：

```yaml
schema_version: 1
rules:
  - description: 缺少稳定 ID、范围、关系、effect 和来源
```

### 11. 证据摘要默认短留存，源码按需读取

审查摘要只返回 finding ID、分类、路径/位置、规则来源、覆盖状态和不超过 240 个 Unicode 字符的脱敏证据片段。脱敏至少处理常见凭据字段（token、password、secret、API key）及其值；证据按原始行边界截断，不能静默拼接不连续源码。Pi 会话仅持久化 review ID、状态和摘要。完整结构化结果、索引及按需取回的源码证据留在本地用户数据目录下的架构审查存储中，不写入项目源码目录；删除 review 时同步删除其详情，索引可重建。原始源码不被复制进长期审查结果；详情由本地仓库和已准备快照按需读取。平台密钥环/加密和定期过期策略留给实现阶段按现有 Pi 配置能力确定，不在协议层假定某个系统密钥方案。

### 12. 两类实验分开比较，并采用匹配预算

分析事实质量实验以人工标注为金标准，报告依赖变化 precision/recall/F1、身份匹配准确率、历史三值覆盖与校准、规则命中准确率及 unknown 比例；对照为空间图/历史查询各自已有输出或人工可复核的简单基线，固定仓库、base/head、准备 manifest、规则集和分析器版本。预算记录扫描覆盖、最大节点/边访问、传播深度和运行时/资源；数据准备成本与 review 查询成本单独计量。

Agent 收益实验分为原生 Pi、分析工具无 Skill、分析工具加 Skill 三组。固定模型和版本、系统提示、提交集、规则集与每提交 token/时间上限；每组使用同一基线和输入，报告发现质量、证据引用准确性、结论分类一致性及完成成本。模型及可用预算数值在固定 fixture 和试点范围明确后预注册；在此之前只规定组间严格匹配，不伪造已测数值，也不选择真实仓库。

### 13. CLI 入口由本地可信配置确定

Extension 的本地配置只接受管理员/用户配置的可执行文件绝对路径、固定参数数组、协议主版本和可选超时/输出上限。路径从本地配置解析，不从工具参数、仓库文件或模型输入读取；调用使用无 shell 的进程 API，模型仅能提交协议允许的 refs、规则集 ID 和预算字段。配置缺失、路径不可执行或协议主版本不兼容时明确失败，不回退到 PATH 搜索。协议小版本可在同一主版本下增加可选字段，未知主版本直接拒绝。

配置位置沿用 Pi 既有 Extension 用户/项目配置机制，但可信可执行文件路径必须来自用户侧配置；项目级设置只能给出推荐值，不能覆盖执行文件路径。适配器首版仅在本机同一用户权限下运行，不接收任意环境变量覆盖或 cwd 外路径参数。

### 14. 共用 readiness manifest 精确记录两类数据

每次准备请求用仓库身份、base/head 完整 SHA、分析器版本、解析/构建配置摘要和请求 ID 唯一标识。Manifest 分别记录 Osana Py 的 base/head 空间快照和 CodeTracker v2 截至 head 的历史覆盖；每项包含状态 `queued | running | ready | partial | failed`、后端任务 ID、实际覆盖范围、输入指纹、开始/结束时间及诊断。只有两个空间快照和所需历史范围均匹配输入指纹且状态为 `ready` 时，整体 readiness 才为 `ready`；任一 `partial`/`failed`/缺失项会阻止 review 并保留对应诊断。

```json
{
  "manifest_version": 1,
  "request_id": "<stable-request-id>",
  "repository": { "id": "<repo-id>", "fingerprint": "<git-origin-and-root-digest>" },
  "range": { "base_sha": "<full-sha>", "head_sha": "<full-sha>" },
  "analysis": { "analyzer_version": "<version>", "config_digest": "<sha256>" },
  "spatial": {
    "base": { "status": "ready", "commit_sha": "<full-sha>", "task_id": "<job-id>", "profile": "java-bytecode-v1", "analysis_id": "<sha256-hex>", "snapshot_id": "<snapshot-id>", "config_digest": "<sha256>", "provider_states": {}, "coverage": [] },
    "head": { "status": "ready", "commit_sha": "<full-sha>", "task_id": "<job-id>", "profile": "java-bytecode-v1", "analysis_id": "<sha256-hex>", "snapshot_id": "<snapshot-id>", "config_digest": "<sha256>", "provider_states": {}, "coverage": [] }
  },
  "history": { "status": "ready", "through_sha": "<full-sha>", "task_id": "<task-id>", "config_digest": "<sha256>", "materializations": {}, "coverage": [] },
  "readiness": "ready",
  "diagnostics": []
}
```

占位值仅用于说明结构；实际 Schema 必须约束完整 SHA、摘要格式、状态和 coverage 类型。`ready` 是基于本 manifest 的输入指纹和后端覆盖证明，不代表对任意语言或关系类型完整。

## Data Flow

1. Operator 为固定 fixture 或已选仓库运行独立 preparation 工作流，分别启动/复用 Osana Py 的空间数据录入和 CodeTracker v2 的历史扫描。
2. Preparation 工作流轮询两个后端状态，写入带仓库、commit 范围、分析器/配置指纹和任务 ID 的 readiness manifest；只有所需版本均可查询时才标为 ready。
3. 用户在已信任项目中执行 `/arch-review base..head`，或要求 Agent 进行审查。
4. Extension 校验 refs，解析仓库根目录和完整 SHA；合并提交缺少策略则停止并说明如何继续。
5. Agent 可先调用只读 readiness 工具；若数据缺失或过期，Pi 返回 `not_ready` 和准备指引，不启动实时解析或全量扫描。
6. readiness 为 ready 后，Agent 调用一次完整审查工具。工具再次检查 manifest，再查询预先录入的两个快照和历史链，生成实体/边差分候选、潜在影响路径及带来源的规则结果。
7. 适配器对关键实体按需查询已录入的历史数据；将身份匹配依据、扫描范围、缺口和规则适用性纳入证据包。
8. 规则层独立判定明确规则命中；聚合层按候选原因去重，但保留所有支撑路径及状态。
9. Extension 校验响应协议，展示 completed/partial 状态、摘要、finding IDs 和覆盖边界；Skill 指导 Agent 基于这些证据撰写审查意见。
10. 用户或 Agent 可调用 finding 查询工具展开某一条发现。任何阶段失败都保留已完成阶段事实并标记 partial，不返回“无问题”。

## Risks / Trade-offs

- [身份错链] 重命名、移动、克隆或同名复用可能导致历史串接 → 保存竞争候选、匹配依据和规则版本，克隆作为派生关系而不是自动继承身份。
- [覆盖误读] 语言解析、构建或动态调用缺口可能被误读为没有依赖 → 分类型报告覆盖与 unknown，禁止从分析失败推导删除或无风险。
- [分析成本] 冷启动索引可能明显慢于一次审查 → 前台返回进度和取消，后端缓存按内容指纹复用，分别测冷/热路径成本。
- [规则漂移] 规则或例外没有版本会导致同一提交的结论改变 → 结果固定规则摘要和来源；任何变更使结果缓存失效。
- [Agent 遗漏证据] Skill 不是强制策略执行器 → 关键阶段由单一完整审查工具编排；Agent 报告必须引用 finding ID。
- [本地扩展权限] Extension 和 CLI 具备本机执行权限 → 仅加载已审查的项目扩展；固定可执行入口和 argv，不接受模型提供命令字符串；限制当前仓库和输出体积。
- [实验泄漏] 使用审查提交之后的修复或历史信息会产生前视偏差 → 历史查询截止到目标 head；修复记录仅用于离线标注和评估。

## Migration Plan

1. 盘点 Osana Py 与 CodeTracker v2 的录入、版本隔离和任务状态接口；定义共同的 preparation/readiness manifest。
2. 复用或改造两个后端，以固定 fixture 的精确 commits 完成空间与历史数据录入，并验证就绪/失败状态。
3. 通过小型 fixture 闭环后再由用户选择首个真实实验仓库、语言和构建配置；在选择前保持这些字段为空。
4. 固化 JSON 证据协议、规则样例和人工标注样本；实现 CLI 的 `prepare` 与 `review` 两条独立路径。
5. 在选定试点仓库添加规则文件和项目级 Extension/Skill；只在 readiness 为 ready 时运行审查。
6. 先用只读报告模式收集误报、错链、unknown 和运行成本；不自动阻断或修改提交。
7. 达到准确性、覆盖和成本门槛后扩大实验仓库与任务集；任何门槛均由实验方案预注册或在验证集上确定。

回滚时移除项目级扩展和 Skill 即可；分析索引是可从 Git 和配置重建的缓存，不改变源码或提交历史。保留报告和协议版本以支持实验审计。

## Open Questions

- 首个真实实验仓库、语言和构建配置暂留空；何时两个后端的数据准备闭环达到可选条件？
- readiness manifest 应由 CLI 维护还是由两个后端的任务状态聚合生成？
- 首版规则文件使用受限 YAML DSL；后续若需适配现有规则格式，应通过独立解析器转为同一内部规则模型。
- 传播与历史查询预算需在数据准备闭环和真实试点选择后，通过预实验确定。
- 源码片段默认上限为 240 个 Unicode 字符；不复制原始源码进长期结果，review 删除时删除本地详情；后续可在用户配置中收紧限制。
- 工具事实质量和工具+Skill 对 Agent 发现的增益是两项独立实验，使用不同对照和指标，不合并为单一结论。
