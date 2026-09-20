# ADR 0011：单元格编辑并入 cell inspector（多行 textarea,取代 status-bar 行内编辑）

- 状态：已接受
- 日期：2026-07-01
- 关联：ADR 0008（原生输入 widget）、ADR 0010（多行 SQL `<textarea>`）、ADR 0006（lazygit 导航）

## 背景

原来编辑一个单元格(`e`)走的是 **status bar 里一个单行 `<input>`**(顶层 `mode:'edit'`):种子为该格的值,`⏎` 提交 → 暂存 confirm → `updateRow`(RowEditable 端口)写回。

单行是硬伤:**JSON / JSONB / 长文本根本没法编辑**——看不到结构、放不下多行。而 cell inspector(`⏎` 打开)本就是"整值只读面":pretty-print JSON、按宽换行、`j/k` 滚动。读在这里、改却在别处(挤在状态栏),既割裂又受限。ADR 0010 又刚落地了多行 `<textarea>`,正是编辑大值要的部件。

## 决策

**编辑并入 cell inspector,读写同面。** `CellInspect` 从"只读切片"升为一个判别联合:

```ts
interface CellInspect { column; value; offset; mode: 'view' | 'edit' }
```

- **入口(单一)**:grid 上 `⏎` 开 inspector(`mode:'view'`),view 面里 `e` 进 edit(`mode:'edit'`)。grid **不再保留 `e` 直进编辑的快捷键**——编辑统一「先看清整值,再改」,入口只此一条 `⏎ → e`。
- **edit 面**:值区换成聚焦的 `<textarea>`,种子为**原始值**(见下),`wrapMode="word"`。
- **键位**:值是"内容"不是"命令",所以 **`Enter`=换行**(textarea 默认)、**`^S`=保存**(经 `keyBindings` 加 `{name:'s',ctrl,action:'submit'}` → `onSubmit` → `submitEdit`)、**`esc`=丢弃编辑、回到 view**(不直接关掉 inspector)。`submitEdit` 仍暂存同一个 update confirm(y/n)→ `updateRow`。**domain / application / adapter 与写回路径一行未改**——只换了输入面。
- **导航是一条栈,`esc` 每次弹一层**:`grid → ⏎ → view → e → edit`,`esc` 反向 `edit → view → grid`。之所以能让 `edit` 的 `esc` 干净地回落到 `view`(而非直接关掉、或需要记「从哪进来的」),正因为入口收成了单一路径——`edit` 必经 `view`,所以 `esc→view` 永远是「回到编辑开始的地方」,零路径依赖、无需 `returnTo` 状态。`cancelEdit` 因此从「置 `cellView:null`」改为「把 `mode` 翻回 `view`」。
- **状态形状**:顶层 `mode:'edit'` 退役(从 `Mode` 联合删除),编辑态收进 `CellInspect.mode`(不加 `isEditing` 补丁标志,符合状态守则的"不重叠/联合表达")。`deriveContext`:`cellView.mode==='edit'` → `cellEdit` 上下文,否则 `cell`。status-bar 的行内编辑分支及其 props 一并删除。

### 编辑原始值,不 pretty-print

view 面会美化 JSON;edit 面**按原始值编辑**(`cellEditText`,不美化)。原因:美化后保存会**重排** —— 对 `json/jsonb` 列无所谓(DB 归一化),但对**存了 JSON 字符串的 `text` 列会静默改字节**。取原始值最安全;紧凑 JSON 靠 textarea 换行兜底可读性。二进制(blob)不可文本编辑,`beginEdit` 前置拦截。

## 代价 / 边界（记录在案）

1. **编辑从状态栏变成浮层**:短标量的快速改动多一个浮层,但换来一个面统一读写、且能处理任意大小的值——一致性优先。
1a. **进编辑多一次按键**:原来 grid `e` 一键直改,现在 `⏎ → e` 两键。刻意为之——被编辑的多是 JSON/长文本(本 ADR 的动因),本就该先看清再改;换来单一入口 + `esc` 单层弹栈的干净心智模型。
2. ~~**`null` 与空串不可区分**~~：已由 2026-08-22 补记中的判别草稿解决，`NULL` 与 `''` 不再共用空文本哨兵。
3. ~~**`json/jsonb` 列按类型美化编辑**~~：已由 2026-07-03 补记中的 `jsonKind` 声明解决。
4. **超大值**:`$EDITOR` 外部编辑(挂起 TUI 调起 vim)是 power-user 的后续方向,不在本 ADR。

## 结论

单元格的读与写回归同一个浮层:多行 `<textarea>` 让 JSON/长文本可编辑,`Enter=换行 / ^S=保存 / esc=丢弃回 view`,写回与端口零改。入口收成单一 `⏎ → e`,导航成一条 `grid→view→edit` 的栈、`esc` 逐层弹回。顶层 `edit` 模式退役,编辑态收进 `CellInspect` 的联合里——状态更不重叠、少一个状态栏特例。

## 补记（2026-07-03）：边界 3 落地——JSON 编辑格式化

「按列类型美化编辑」落地,原始值原则不变、只在**可证明无损**处放开:

- **词法级 pretty-printer**(`prettyJson`):只在 token 之间重排空白,token 原样搬运——`JSON.parse→stringify` 会写坏 2^53 以上的大数、解掉转义,故弃用;view 面同步换用。**端到端边界**:PG `jsonb` / MySQL `json` 由驱动(postgres.js / mysql2)先解析成 JS 对象、`normalizeCell` 再 stringify,大数在进 UI 之前就已按 JS number 归一——formatter 的保真只对**以字符串抵达的 JSON**(TEXT 列、SQLite)端到端成立;根治需驱动层 json-as-string(后续项)。
- **`ColumnDef.jsonCanonical`**(adapter 声明,「存储不保留 JSON 文本格式」):PG `jsonb`、MySQL `json` 标记之;PG `json` 保留原文**刻意不标**,Mongo 写回是字符串原样存(`patchToDoc` 不解析)也不标。标记列的编辑种子自动美化、保存前先验 JSON、与种子全等的保存视为 no-op 不落 UPDATE。列类型来自打开对象时已缓存的 describe(`structure`);自由查询无此元数据 → 维持原始值编辑。
- **手动格式化(`^R`)曾实现后移除**:非白名单来源(text 列 / SQLite / 自由查询)本可显式按键重排,从简砍掉——它需要一条「命令经 store 状态传给 widget」的信号通道(`formatSeq`),复杂度与收益不配。若将来需要,先补 store 侧草稿镜像(照 ADR 0010 §2 的 reconcile 形状)再做,不走信号计数器。

## 补记（2026-08-22）：schema-aware editor 与显式 NULL

入口与确认栈保持不变（`grid → ⏎ → view → e → editor → exact UPDATE confirm`），edit 子态从单一 textarea 扩为由 adapter 声明事实选择的 `CellEditor = text | choice`：

- 普通文本与 JSON 仍用原生多行 `<textarea>`；草稿改成 `null | value(text)` 判别联合。可空列以 `^N` 选择数据库 `NULL`，以 `^E` 选择空字符串，输入非空文本才从 NULL 状态切回 value，二者不再共享哨兵。
- `enumValues` 与 `valueKind:'boolean'` 使用可搜索闭集选择器；nullable 列把 NULL 作为同一闭集里的显式选项。选择器与 Quick Add 共用过滤、索引钳制和渲染组件，避免两套交互漂移。
- 命中声明外键时复用共享 `referencePicker`。父行以安全的人类标签优先、声明键为次；真正写回只取 `refColumns`，复合外键的全部 child column 组成一个 `RowPatch`，不能只改其中一格。全部 child column 可空时，`^N` 整组清 NULL。
- `insertBehavior:'generated'` 在没有独立 update 语义前 fail closed 为只读；无可靠列事实时保守退回文本编辑，不从 `dataType` 字符串猜控件。
- picker 接受调用者注入的完成命令，只负责返回声明键；Quick Add、Ask AI 和 cell edit 的后续动作留在各自 slice，不在共享组件里增长消费者分支。

写回端口、事务与二次确认未变；所有编辑器都冻结打开时的 object ref 与 row key，再走同一个 `RowPatch → previewUpdate → y/n → updateRow` 路径。

## 补记（2026-08-26）：统一检查器状态与只读记录视图

网格的 `v` 打开只读 record inspector：它冻结选中记录的列、解析后的行值与显示行号，按位置纵向展示全部字段。已加载值直接使用，预览引用先经统一读取流程解析。按位置保存是查询结果的必要契约——JOIN 可以产生重名列，转成以列名为 key 的对象会丢数据。长值沿用 cell inspector 的格式化、显示宽度换行和滚动窗口；空字符串、NULL、JSON 与二进制预览保持可区分。

时间显示也复用同一条格式化路径：adapter 通过 `ColumnMeta.temporalKind` 声明语义，Record/Cell view 只为 `instant`（或文本自带明确 offset 的 datetime）在原值后附加本机时区结果。无时区 datetime、date、time 原样显示；编辑草稿、`y` 复制、grid 与导出都继续读取原始 `CellValue`，本地时间从不进入写回数据。

检查器由一个 `Inspector` 判别联合表达，避免多个浮层同时拥有输入；原 cell 的 `view → edit → confirm` 栈仍完整收在 `cell` 分支内。record 保持只读，复制的是解析后的记录，不将预览当作真实值。

## 引用值的统一读取

`ResultSet.valueRefs` 与单元格按位置对齐，标记需要按需读取的预览。`openValue` 与 `openRecord` 只决定选择一个值还是整行，共用 `openInspection → ReadValues → ValueReadable`，随后分别进入现有 Cell/Record 布局。`ValueLoadInspect` 只承载这条公共链路的加载与错误状态。普通值不产生额外读取。

数据源差异在 adapter 内适配：Redis String 返回文本，集合返回保留原始字符串的 JSON 表示；`ValueContent` 只包含可展示内容、截断标记与限制说明。不向上层泄露集合类型、扫描游标或成员引用，不为 Redis 引入额外导航栈或改变 `Enter` / `v` 语义。

引用内容当前只读。Redis 内容最多展示 100 成员、64 KiB；未完成扫描和截断在单值及整行视图都明确标记，禁止复制为完整内容。Redis value 更新还在服务端原子检查键类型，只允许现存 String，防止集合被 `SET` 替换。SQL 等已加载单元格的编辑入口与确认流程不变。
