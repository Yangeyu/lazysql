# ADR 0019：TUI 动作入口、查询生命周期与自适应表面

- 状态：已接受
- 日期：2026-08-16
- 关联：ADR 0007（键位单一事实源）、ADR 0010（多行 SQL 编辑器）、ADR 0013（编辑器双档）

## 背景

键位表已经统一了描述与执行，但命令数量增长后，用户仍需先知道键位才能发现能力。查询执行期间又只有通用
loading 状态：没有运行语句、耗时和取消入口，迟到结果可能覆盖用户后来打开的视图。确认框、错误框和单元格
检查器各自处理长文本与窄终端，容易出现裁切、越界和中英文宽度不一致。

补全只展示字符串，既无法选择非首项，也不能区分关键字、表、列和 schema；共享 ANSI 词表也无法表达当前
数据库的方言词汇。鼠标虽可选择文本，却没有形成与键盘动作一致的可点击路径。

## 决策

### 1. F1 动作搜索仍以 keymap 为唯一事实源

`actionEntries` 从当前上下文和全局 key binding 派生可执行动作，并复用同一个 capability gate。palette 的
store 状态只保存 `{ query, index }`；结果列表始终由 keymap、上下文、能力和查询派生，不复制命令注册表。
F1 打开/关闭，文本过滤，方向键或 Tab 选择，Enter 执行，Esc 返回原上下文。
成对的方向手势（如上/下、前/后）只留在键位帮助中，不进入动作列表：一个 palette 行无法诚实表达要执行哪一半，
不得以去重后静默执行第一条。palette 捕获输入时阻止事件继续落到底层 native widget。

footer 对 Esc 等关键转移允许声明紧凑的精确文案，例如 `esc cancel query`，避免同一个“cancel/back”在不同
状态下含义模糊。帮助、footer、快捷键派发和动作搜索继续共享同一批 binding。

### 2. 查询由发起者拥有，并以 signal + 请求身份贯穿

SQL 执行进入独立的 `mode:'querying'`，`queryActivity` 只保存运行种类、语句与开始时间。presentation slice
持有 `AbortController` 和单调递增的请求 epoch：Esc 撤销当前请求的写回权并发送取消；旧请求无论成功或失败，
只要已被取消或取代都不能覆盖新状态。运行期间保留旧网格，结果区展示实时耗时与明确的取消提示。

`AbortSignal` 经 `RunQuery`、`Queryable`、`SqlDataSource` 到 `SqlDriver`。PostgreSQL 使用 postgres.js 的协议
取消；MySQL 通过独立控制连接执行 `KILL QUERY`，不销毁数据会话；`bun:sqlite` 是同步边界，只能在调用前后
检查信号，不能承诺抢占正在执行的同步语句。能力差异留在 driver，store 不按数据库类型分支。

### 3. 补全词汇是可选能力，候选是带类型的值

SQL source 实现纯能力 `SqlVocabulary`，由对应 `Dialect.completionKeywords` 提供额外词汇，`Dialect.qualify`
负责按方言引用对象名。presentation 只经 `asSqlVocabulary` 获取，不导入具体方言。对于以 `WHERE` 开头的草稿，
编辑器用当前表或视图的结果列做补全，提交时才补齐 `SELECT * FROM …`。完整语句沿用普通查询生命周期，
连续输入条件时保留表引用，查询结果始终只读。补全候选使用
`{ value, kind: 'keyword' | 'schema' | 'table' | 'column' }`。Tab/Shift+Tab 只选择，Enter 接受当前候选，
没有候选时 Enter 才执行 SQL；鼠标点击直接接受。提交判断收敛在 `submitEditor`，键盘与 F1 共用同一 action；
插入只替换光标前的部分标识符，光标后的 SQL 保持不动。
Esc 采用两级退出：候选可见时只 dismiss 当前列表且保持补全开关与编辑器焦点，再次按下才回到结果区。

### 4. 浮层共享滚动语义，布局按显示单元自适应

确认框和错误框共享 `dialogScroll/dialogMaxScroll`，新内容出现时归零；键盘与滚轮走同一 action。Help、Cell、
Confirm、Error 都用纯 `scrollWindow` 计算可见窗口。文本折行、截断和宽度计算以终端显示单元为准，宽字符不按
JavaScript 字符数猜宽度；弹层与连接表单的宽高永不超过终端。Cell inspector 在给定终端内自适应，但同一
内容与终端尺寸下几何稳定。

Data/DDL tab、网格列头和补全候选都可点击，分别调用已有的 `setMainTab`、选列/排序和补全 action；鼠标不另建
状态链路，SQL 文本拖选/复制的既有边界保持不变。

## 结果

- 功能可发现性提升，但没有第二份命令模型；新增动作仍只注册一行 key binding。
- 异步查询、取消、迟到响应与状态展示形成一条可测试的生命周期，数据库特性差异封装在 adapter。
- 窄终端、长错误、长确认 SQL 和 CJK 文本使用统一几何规则；键盘和鼠标最终落到同一组 store action。
