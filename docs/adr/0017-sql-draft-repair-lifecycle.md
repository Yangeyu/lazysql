# ADR 0017：SQL 草稿生成与失败修复的生命周期

- 状态：已接受
- 日期：2026-08-13
- 关联：ADR 0004（LLM provider 策略）、ADR 0016（NL→SQL schema 上下文）

## 背景

最初的修复能力把自然语言生成与失败修复塞进同一个扁平输入：`nl` 永远必填，`fix` 可选。
presentation 同时保存 `queryError` 与 `failedSql`，而 `queryError` 还承载 provider 配置和调用错误。
这产生了三个无法由类型阻止的问题：

1. 手写 SQL 没有自己的自然语言意图，修复只能借用 `nlHistory` 的最后一条，可能把无关请求带入；
2. 失败语句与数据库诊断可独立更新或清除，`^F` 的目标可能漂移；
3. provider 失败会覆盖数据库失败，展示状态与修复输入争夺同一个字段。

评测门禁也把「不可比较」当成跳过条件：缺失、损坏或身份不匹配的 baseline 都可能让失败运行退出 0；
夹具只按表行数指纹识别，同样行数下的数据变化无法被发现。这样的门禁不能作为发布判据。

## 决策

### 1. 端口以任务判别联合表达意图

`SqlGenerator` 接受 `SqlDraftInput`，其中 `task` 只有两种合法形状：

```ts
type SqlDraftTask =
  | { kind: 'generate'; prompt: string; currentSql?: string; focus?: string; resolvedInputs?: ResolvedInput[] }
  | { kind: 'repair'; statement: string; databaseError: string }
```

提交 `^G` 时，`currentSql` 优先取编辑器草稿，空白时取网格对应的语句，两者都没有时省略。草稿可以是
`WHERE` 片段，`focus` 来自正在浏览的对象或上次简写查询的表。模型按本次问题决定是否延续查询，
将 SQL 和其中的注释、字面值视作数据。生成任务不携带数据库诊断，修复任务不携带自然语言 prompt。
schema、方言、取消信号和一次有上限的
`TableRequest` 是两类任务共享的基础设施契约。provider adapter 只负责把判别后的任务渲染成各自 prompt，
application 用例仍保持同一条线性编排。

### 2. 数据库失败是一个原子状态

presentation 只保存一个可修复事实：

```ts
interface QueryFailure {
  statement: string
  databaseError: string
}
```

provider/配置反馈单独存为 `assistantError`，不参与修复输入。执行开始清除旧失败；数据库拒绝时一次写入
完整 `QueryFailure`；真实编辑、历史替换、补全接受、AI 草稿替换和成功执行统一经过 draft replacement，
使旧失败立即失效。provider 修复失败只更新 `assistantError`，保留原 `QueryFailure` 供用户决定是否重试。

### 3. `^F` 是显式命令，不是自动循环

只有 `queryFailure !== null` 且 LLM 可用时才展示和执行 `^F`。按键本身是把可能含数据值的数据库诊断
发给 provider 的知情动作。每次触发只拥有一次修复请求；上下文确实遗漏表时，application 可兑现一次
`TableRequest`，第二次追问仍被拒绝。

修复结果只替换编辑器草稿，绝不执行。若用户审阅并再次执行后数据库仍拒绝，该次执行会产生新的
`QueryFailure`，用户可再次按 `^F`。系统不保存重试计数、不加布尔补丁、不延时重试，也不自动外发错误。

### 4. 发布评测覆盖修复流程并 fail closed

`scripts/eval/cases.yaml` 的用例显式区分 `generate` 与 `repair`。修复用例通过真实 store 执行坏 SQL，使用
真实 SQLite 诊断触发 `repairFailedQuery`，再按与生成路径相同的执行结果裁判。生成的写语句不再用
SQL 子串猜测正确性，而是在隔离的 seed 副本上执行，并验证版本化业务后置条件的前后差值。baseline 身份由用例版本、
精确用例清单、provider、model 和 seed 的有序 schema/全量数据 SHA-256 共同确定；不直接散列 SQLite
文件字节，因为相同数据重建出的存储元数据并不稳定。

可比较时，任何曾通过用例回归或总分下降都失败；不可比较时，当前运行必须 100% 通过。baseline JSON
损坏或内部计数不一致直接失败；`--update-baseline` 只写入全绿运行。门禁判定提取为纯函数并进入
`bun test`，真实 provider 调用仍由 `bun run eval` 单独执行。

## 结果

- 修复的唯一事实来源是最近一次数据库拒绝，不依赖生成历史，也不区分 SQL 是 AI 生成还是手写。
- 端口、prompt、store、keymap 与评测使用同一套 generate/repair 语义，不再靠可选字段组合约定。
- 取消和 provider 失败不会吞掉数据库失败；修改草稿也不会留下可修复的陈旧目标。
- 无 API key 或 seed 文件时真实评测仍可明确跳过；一旦具备运行条件，baseline 问题不再放行失败结果。

## 代价 / 边界

1. 修复仍是单语句草稿，不解决 ADR 0016 所述的多语句计划。
2. 数据库诊断可能包含敏感值；只有用户显式按 `^F` 才外发，但 provider 自身的数据政策仍由用户选择。
3. 不可比较运行要求全绿，切换 provider/model 或有意修改夹具时门槛更严格；这是发布安全的有意取舍。
