## Why

Pi 的代码审查 Agent 目前能读取 diff 和 Git 历史，但无法稳定获得跨版本依赖图、历史身份链和仓库架构规则的结构化证据。毕设方案已将这些信息组织为空间差分、潜在影响、代码单元历史和规范依据；本变更定义如何把这条分析链接入 Pi，同时避免把候选风险或分析盲区误报为确定违规。

## What Changes

- 增加项目级 Pi Extension，提供显式提交审查命令、LLM 可调用工具、进度/取消和证据结果展示。
- 增加架构审查 Skill，规定固定版本、读取规则、按需取证、结论分级和未知项报告流程。
- 定义版本化 JSON 证据协议及一个本地分析适配器边界，连接空间分析、CodeTracker v2 历史查询和规则核验。
- 将数据录入/索引与审查查询拆成两个阶段：先把精确仓库版本录入 Osana Py 与 CodeTracker v2 并检查就绪状态，再由 Pi 查询已有证据；审查调用不假设后端会实时分析。
- 为目标仓库定义版本化架构规则文件及例外依据格式。
- 首个实验仓库、语言、构建配置和初始预算暂不确定；待两个后端的数据准备流程通过验证后再选。
- 首版仅覆盖显式 base/head 的单父提交比较；合并提交必须由调用方明确比较基准或采用的父链策略。
- 首版不修改 Pi Agent Core、模型接口和内置文件工具；不把 Skill 本身当作静态或历史分析器。

## Capabilities

### New Capabilities

- `pi-architecture-review`: Pi 中的显式架构审查入口、工作流、结果展示和失败处理。
- `architecture-evidence-contract`: 分析服务与 Pi 之间的版本化证据结构、状态语义、来源与结论边界。

### Modified Capabilities

无。当前 OpenSpec 项目没有已存在的基线能力规范。

## Impact

- 项目级集成：`.pi/extensions/architecture-review/`、`.agents/skills/architecture-review/SKILL.md`。
- 规范配置：目标代码仓库中的 `architecture/constraints.yaml`。
- 分析侧：新增或复用本地 CLI/服务适配器，并评估/补齐 Osana Py 的空间数据录入与版本查询、CodeTracker v2 的历史数据扫描/就绪查询；Pi 审查只读取预先准备好的数据。
- Pi 内核：首版不改 `packages/agent`、`packages/ai` 或 `packages/coding-agent/src/core`。
- 验证：空间事实、历史身份、违规/风险分类、partial/unknown、预算截断、Agent 工具加 Skill 对照实验。
