# ADR 0018：真实数据库契约门禁与跨方言评测

- 状态：已修订（在线评测的发布耦合由 ADR 0020 取代）
- 日期：2026-08-16
- 关联：ADR 0002（能力化 DataSource）、ADR 0017（SQL 草稿评测生命周期）

## 背景

适配器测试为了本地开发可用，在数据库不可达时会自动跳过。这是合理的测试行为，却不能回答发布时最重要的
问题：PostgreSQL、MySQL、MongoDB、Redis 的契约究竟有没有真的执行。过去只看 `bun test` 的退出码，
可能在四个服务全部缺席时仍然得到绿色结果。

NL→SQL 评测也只有 SQLite 单一夹具。它能检查提示词和业务结果，却无法发现 PostgreSQL/MySQL 的布尔值、
日期函数、标识符和运行时语义差异；单个 baseline 也无法区分不同方言夹具。

## 决策

### 1. 开发测试保留自动跳过，发布门禁在套件外收紧

共享契约套件继续遵守“服务不可达则 skip”，不伪造连接，也不修改跳过逻辑。新增
`scripts/test-live-contracts.ts` 作为严格编排器：

1. 用 `docker-compose.test.yml` 启动并等待 PostgreSQL、MySQL、MongoDB、Redis 健康；
2. 只运行四个真实库契约入口并生成 JUnit 报告；
3. 进程失败、断言失败或 `skipped > 0` 任一出现即失败；
4. 可用 `--down` 在本地验证后回收服务，CI 则用 `always()` 统一回收并在失败时打印日志。

因此 `bun test` 仍适合没有 Docker 的快速开发，`bun run test:contracts:live` 才是发布级 LSP 验收。
普通 CI、tag 发布和本地 release 都执行严格门禁。

### 2. 一份业务夹具，三个真实 SQL 目标

用户、订单、承运商、包裹和转账数据只在 `fixtureData.ts` 定义一次。`targets.ts` 负责各引擎的生命周期、
方言 DDL、参数占位和种子写入；评测主循环只依赖统一的 `EvalDatabase` 形状，不按方言复制流程。

`cases.yaml` 声明目标集合。逻辑相同的 gold SQL 复用字符串，确有方言差异的用例才按
`sqlite/postgres/mysql` 分支。读取结果在真实目标上比较；写入在该目标的真实事务中验证影响行数与业务
后置条件，随后回滚，不污染下一例。

### 3. 基线按方言隔离并 fail closed

每个目标拥有独立的 `baseline.<dialect>.json`。身份同时包含用例版本、方言、provider、model，以及通过
DataSource 内省和完整有序夹具行计算的 SHA-256。方言、schema 或数据任一变化都不会误用旧基线。

缺基线或身份不匹配时，本次必须全绿；可比较时，单例回归或总分下降都失败。`eval:full` 强制 provider
存在且三个目标全部可达。它只由拥有 API Key 的开发者显式运行；本地 release 与 tag 发布不调用在线评测
（ADR 0020）。

## 结果

- “套件存在”和“套件真实执行”不再混为一谈，发布证据明确为四库零 skip。
- 评测的业务用例、裁判和生命周期只有一条链路；新增 SQL 方言只需新增 target、方言 gold 与独立基线。
- 发布成本包含 Docker 启动和真实数据库契约；真实模型调用属于独立、显式的开发者评测。
