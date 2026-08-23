# ADR 0021：AI 主路径与关系型 Quick Add 共用插入事实

- 状态：已接受
- 日期：2026-08-16
- 关联：ADR 0002（能力分段 DataSource）、ADR 0004（LLM provider）、ADR 0007（keymap）、ADR 0018（真实数据库契约）

## 背景

`SqlGenerator` 已能把自然语言写操作生成为 SQL 草稿并放入编辑器审阅，因此用户不需要手写 `INSERT`。
另一方面，无 API Key、测试数据和少量精确字段仍需要确定性的单行新增。二者的安全边界不同：AI 路径要表达
任意 SQL，Quick Add 则可以使用参数化 `RowEditable.insert`。

原列模型只有类型、主键和 nullability，无法说明省略字段后数据库会拒绝、写入 NULL、采用默认值还是自行生成。
让 UI 或模型从 `id`、主键或类型猜测会在 identity、generated column、SQLite `WITHOUT ROWID` 等场景失真。

## 决策

1. `^G Ask AI` 是自然语言插入的主路径：复用 `SqlGenerator → GenerateSql → SQL editor`，生成结果永不
   自动执行；write 仍展示解释、进入精确 SQL 确认。若声明过的外键缺少可唯一确定的父记录，provider 返回
   `InputRequest`，TUI 让用户选择父记录后把精确键值作为 `resolvedInputs` 重发；禁止 placeholder 和任意
   `LIMIT 1`。`i Quick Add` 是无 Key 可用的单行兜底，键义不随配置变化。
2. 不新增 `RowDraftGenerator`，也不解析模型生成的 SQL 回填表单。第二套 provider 工具协议会重复 Qwen、Claude
   等适配器，并且无法完整表达批量 INSERT、`INSERT … SELECT`、函数或冲突处理。
3. `ColumnDef.insertBehavior` 由数据源适配器声明为 `required | nullable | default(expression?) |
   generated(expression?)`。PostgreSQL 读取 default/identity/generated 元数据，MySQL 读取 default/extra/
   generation expression，SQLite 使用 `pragma_table_xinfo` 并区分 rowid alias 与 `WITHOUT ROWID`。adapter
   另把主键字段的 SQL 类型/长度投影成可选 `idGeneration` 约束；随机文本约束显式携带长度与允许字符集，
   生成器不内置某一种业务 ID 格式。该约束只描述格式，不改变数据库所有权。
4. AI 的 `ColumnFact` 投影携带同一插入行为。Prompt 要求模型提供所有 `INSERT REQUIRED` 列、忽略
   `GENERATED` 列，并默认省略 `DEFAULT` 列，不再从 PK/nullability 猜测。
5. Quick Add 先把字段归为四种来源：database（default/generated，省略且不可编辑）、program（required
   单列 PK 交给 `IdGenerator` 按 `idGeneration` 约束生成一次并锁定）、reference（只接受父记录选择器返回的
   声明键）、user（普通业务输入）。优先级为 database → reference → program → user，外键 ID 永不生成。
   历史行不能证明当前应用的 ID 格式，因此禁止采样现有值猜 UUID/CUID；缺少受支持约束时直接阻断 Quick Add，
   不能退化为用户手填。草稿输入为 `omit | null | value(text) | bound(value)`；程序 ID 在确认取消和写入失败后
   保持稳定，只有丢弃整个草稿才重新生成。校验错误跳到准确字段。声明枚举的 user 列不接受自由文本：
    `⏎` 打开 `enumValues` 值选择器（同一 `filteredEnumChoices` 纯函数同时驱动索引钳制与渲染；大小写不敏感
    边打边过滤 + `↑/↓` 高亮 + `⏎` 回填为 value 文本 + `esc` 保留原值），`^Space` 保留为表单上的单键循环，
    布尔列只用 `^Space`。选择器是嵌在 `rowInsert` 草稿内的瞬态 `picker` 状态，随表单一同取消/重置。
6. Quick Add、Ask AI 与 cell edit 共用一个可搜索、可分页的父记录选择器。显示字段只用于人类识别（优先
   name/title/label/username/email/code 并排除 password/token/secret 等），渲染时人类标签在前、声明键在后；
   真正写入只绑定声明外键的目标列，组合键按位置成组回填，绝不让用户手填裸 ID。选择器通过调用者注入的
   完成命令交还选择结果，不在共享 slice 内按三种消费者分支。
7. Quick Add 只对 table 且同时具备 `Queryable + SchemaIntrospectable + RowEditable + EditPreviewable` 的源开放。
   预览与执行复用 Dialect builder；全字段 omit 时 PostgreSQL/SQLite 用 `DEFAULT VALUES`，MySQL 用
   `() VALUES ()`。确认取消或数据库失败保留草稿，成功后才刷新。
8. catalog 在全局列加载上限之前优先当前表及其外键邻居；`request_tables` 回填的是包含列与关系的
   `SchemaFragment`，不是丢失外键的裸表。大库中当前表不得因命名空间排序落在上限之外。
9. 没有 provider Key 时 Ask AI 隐藏但 Quick Add 正常工作。真实 provider 评测由开发者显式运行，永不成为
   单元测试、构建或发布门禁。

## 结果

- AI 负责高表达力 SQL，Quick Add 负责离线、确定性的单行写入；两条路径不互相伪装，也不重复 provider。
- adapter、AI prompt 和 UI 共享数据库声明的插入事实；ID 格式来自字段约束，默认值/生成列不再靠命名或历史值猜测。
- 参数化 Quick Add 保留默认值、NULL 与空字符串的区别；程序 ID 与外键不再交给用户猜。同样地，枚举列的值域
  由选择器锁定——非法枚举值没有产生路径，MySQL 非严格模式静默写 `''` 的错误类别被消除。AI write 在缺少
  父记录时先澄清，最终仍只进入编辑器，必须由用户审阅与执行。
