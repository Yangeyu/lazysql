# lazysql 架构设计

> 一个 lazygit 风格的终端数据库管理工具（TUI）。
> 设计目标：**架构干净、链路清晰、可持续演进、严格遵循 SOLID**。

---

## 1. 设计哲学与约束

### 1.1 三条不可妥协的原则

1. **领域无关于基础设施**：核心业务逻辑（连接、浏览、查询、编辑）不知道自己跑在 PostgreSQL 还是 MongoDB 上，也不知道 LLM 是 Claude 还是 OpenAI。
2. **能力驱动而非类型驱动**：UI 不写 `if (db === 'redis')`，而是问 `if (source.supports(Capability.RowEdit))`。新数据源进来不碰旧代码。
3. **副作用收敛在边缘**：所有 IO（DB、LLM、文件、密钥）只发生在最外层适配器，内核是可纯函数测试的。

### 1.2 关键约束（来自需求）

- 首期数据库：**PostgreSQL、MySQL/MariaDB、SQLite、MongoDB、Redis** —— 决定了抽象层必须是「通用数据源」而非「SQL 中心」。
- 首期功能：**数据浏览/编辑、SQL 查询编辑器、Schema 管理、连接/会话管理、语法补全、NL→SQL(LLM)**。
- 体验基准：lazygit —— 键盘驱动、面板式、快、零配置可上手。

---

## 2. 技术栈决策（ADR 摘要）

| 关注点 | 选型 | 理由 |
|--------|------|------|
| 语言 | **TypeScript (strict)** | LLM/补全生态一等公民；团队熟悉度高 |
| 运行时 | **Bun**（开发&分发）/ 兼容 Node 22 | `bun build --compile` 出单二进制；保持运行时无关 |
| 数据源驱动 | `bun:sqlite` · **postgres.js（PG）** · `mysql2` · `mongodb` · **ioredis 5（RESP2）** | 每引擎一薄驱动，藏在适配器后；PG 用 postgres.js 而非 Bun.SQL——后者不暴露结果列类型元数据（缘由见 `PgDriver.ts` 头注） |
| TUI | **OpenTUI (React)** | 原生 cell-diff 渲染器，任意终端零闪烁。初版为 Ink，其短板兑现后按 `adr/0003` 预设的撤退路径切换，影响止于 `presentation/` |
| 状态 | **Zustand** + 特性 slice | 轻量、可测、与 React 渲染解耦（export / connForm / rowInsert 各自独立） |
| LLM | **`SqlGenerator` 端口 + provider 适配器** | 端口即 provider 抽象；默认 **Qwen（百炼）**，可切 Claude / 任意 OpenAI 兼容 provider（见 `adr/0004`） |
| SQL 补全 | **自研 tokenizer 引擎**（`presentation/completion`，纯函数）+ `SqlVocabulary` 能力 | 半成品 SQL 上比 AST 解析器稳；共享语法与当前 Dialect 词汇组合，presentation 不识别具体驱动 |
| 行编辑 DML 生成 | **自研参数化 builder**（`adapters/…/sql/dml.ts`） | 绑定参数防注入；确认框回显同一 builder 的 value-inlined 预览（原计划 Kysely，未引入） |
| 密钥 | **FileSecretStore**（chmod 600）默认；macOS Keychain（`security` CLI）经 `LAZYSQL_SECRETS=keychain` 启用 | 不进 YAML；keytar 类 native 依赖被刻意避开 |

> ⚠️ **诚实的代价（已兑付）**：① Ink 的 ScrollView/FPS 短板在数据网格上如期出现，已按 `adr/0003` 切到 OpenTUI——这次撤退验证了「性能风险隔离在 presentation/」的分层假设；② native 模块的打包成本改由 CI 按平台编译子包吸收（`scripts/build-npm.ts`），运行时依赖保持纯 JS/Bun 内置。

---

## 3. 分层架构（Clean / Hexagonal）

依赖方向**严格自外向内**，内层永不 import 外层。

```
┌─────────────────────────────────────────────────────────────┐
│  presentation/ (TUI)   OpenTUI 组件 · keymap · store/slices    │  ← 可替换为 Web/GUI
├─────────────────────────────────────────────────────────────┤
│  application/ (用例)    ConnectDataSource · BrowseTable ·       │
│                        RunQuery · Insert/Update/DeleteRow ·     │
│                        GenerateSql（依赖 ports，不依赖具体实现） │
├─────────────────────────────────────────────────────────────┤
│  domain/ (内核)         DataSource 端口 · 能力接口 · ResultSet   │  ← 纯，无任何 IO
│                        Schema/Table/Column · Connection 实体     │
├─────────────────────────────────────────────────────────────┤
│  adapters/ (基础设施)   SQL/Mongo/Redis 适配器 · LLM provider ·  │  ← 实现内层端口
│                        Keychain · Yaml 配置仓储                  │
└─────────────────────────────────────────────────────────────┘
         ▲ 组合根 main.ts：把具体适配器注入用例（手动 DI）
```

**依赖倒置（DIP）的体现**：`application` 定义 *出站端口*（如 `SqlGenerator`、`ConnectionRepository`），`adapters` 实现它们，`main.ts` 在启动时装配。内核对「数据库」「LLM」一无所知。

---

## 4. 核心抽象：DataSource 端口模型（整个项目的心脏）

### 4.1 为什么要分段（Interface Segregation）

一个「胖接口」会逼着 Redis 去实现 `listForeignKeys()`、逼着只读连接实现 `editRow()`。所以拆成**基础接口 + 多个能力接口**：

```ts
// domain/datasource/DataSource.ts —— 所有数据源的最小公共面
interface DataSource {
  readonly id: SourceId
  connect(): Promise<Result<void, ConnectionError>>
  disconnect(): Promise<void>
  ping(): Promise<boolean>
  capabilities(): CapabilitySet            // 声明自己支持哪些能力
}

// 能力接口（按需实现）—— ISP 落地
interface Queryable {            // 执行原生查询/命令 → 统一结果集
  execute(q: Query, signal?: AbortSignal): Promise<ResultSet>
}
interface SqlVocabulary {        // 可选：SQL 编辑器使用的方言词汇与对象名
  completionKeywords(): readonly string[]
  qualify(ref: ObjectRef): string
}
interface SchemaIntrospectable { // 列出命名空间/表/集合/列/索引/约束
  introspect(): Promise<SchemaSnapshot>
  describe(ref: ObjectRef): Promise<ObjectSchema>   // 单对象，服务 DDL 面
}
interface BulkIntrospectable {   // 一次往返描述多个对象（**速度**能力，非正确性）
  describeAll(refs, signal?): Promise<ReadonlyMap<string, readonly ColumnDef[]>>
}
interface RowEditable {          // 行/文档级 CRUD（参数化、带主键定位）
  insert(t: ObjectRef, row: RowPatch): Promise<EditResult>
  update(t: ObjectRef, key: RowKey, patch: RowPatch): Promise<EditResult>
  delete(t: ObjectRef, key: RowKey): Promise<EditResult>
}
type InsertBehavior =            // INSERT 省略列时的数据库事实
  | { kind: 'required' }
  | { kind: 'nullable' }
  | { kind: 'default'; expression?: string }
  | { kind: 'generated'; expression?: string }
interface Transactional {        // begin/commit/rollback
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>
}
```

> 随功能演进又按同一模式长出了 `Browsable`（分页读窗口，`BrowseSpec`
> 携带主键 `stableKey` 保证窗口顺序确定）、`BrowsePreviewable` / `EditPreviewable`（把将要执行的
> 读/insert/update/delete 渲染为可回显语句，display-only；预览与执行复用同一个 Dialect builder）、
> `DdlScriptable`（DROP 草稿 + CASCADE 升级）、
> `SqlDumpable`（导出 INSERT dump）、`RelationIntrospectable`（整库一次往返读**已声明**的外键；
> 无此能力者一律按「无边可走」降级）与 `WriteErrorExplainable`（把被拒绝的行写入分类为结构化
> 事实，如外键 "still referenced"，UI 据此措辞；不认识则回落原始报错）。`Streamable` 仍是未来
> 海量导出的候选能力，尚未伪装成已实现接口。完整清单以
> `domain/datasource/DataSource.ts` 为准——每个能力都配 `asXxx` guard，UI 只经 guard 触达。

| 数据源 | Queryable | SqlVocabulary | Schema | Browse | RowEdit | Transactional |
|--------|:---:|:---:|:---:|:---:|:---:|:---:|
| PostgreSQL / MySQL / SQLite | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| MongoDB | — | — | ✅（集合/文档） | ✅ | ✅（单文档） | — |
| Redis | — | — | ✅（keyspace） | ✅ | ✅（单键） | — |

UI 只问能力，不问类型 —— 这是「未来可演进」的根。

### 4.2 统一结果模型（让表格/文档/KV 收敛到一处）

```ts
// domain/datasource/ResultSet.ts
interface ResultSet {
  columns: ColumnMeta[]        // 名称、声明类型、JSON / 时间语义
  rows: Row[]                  // 与 columns 按位置对齐的有序值数组
  valueRefs?: (ValueReference | null)[][] // 对齐单元格；有引用则 rows 中的值仅为预览
  shape: 'tabular' | 'document' | 'keyvalue'   // 决定 UI 渲染策略
  affected?: number
  truncated: boolean           // 是否被分页/游标截断
}
```

- SQL → `tabular`，直接进数据网格。
- Mongo 文档 → `document`，网格按投影列展平 + 可展开为树。
- Redis → `keyvalue`，键列表复用数据网格；真实值由 adapter 归一为文本 / JSON，复用普通检查器。

adapter 在 `ResultSet` 诞生处把引擎类型归一为可移植列事实：`jsonKind` 区分声明 JSON 的写回/导出语义，
`temporalKind = instant | localDateTime | date | time` 区分全局时间点与墙上时间。只有 `instant`（或值本身带明确
offset 的 datetime）允许 presentation 投影为本机时区；原值仍供 grid、编辑、剪贴板与导出使用。Postgres driver
保留 date/timestamp 的 wire text，MySQL driver 保留 DATE/DATETIME 文本，避免 JS `Date` 给无时区值偷偷分配 offset。

一个结果模型、三种渲染策略（**策略模式**），UI 主流程不分叉。

### 4.3 SQL 内部的方言隔离（Strategy Pattern）

SQL 三家有差异（分页、引号、类型、内省查询）。因此**一个通用 `SqlDataSource` + 可插拔 `Dialect`**，而不是三个独立适配器：

```
SqlDataSource ──持有──▶ Dialect (接口)
                          ├─ PostgresDialect  (LIMIT/OFFSET, "ident", pg_catalog 内省)
                          ├─ MySqlDialect     (LIMIT, `ident`, information_schema 内省)
                          └─ SqliteDialect    (LIMIT, "ident", pragma 内省)
                       └持有──▶ Driver (薄封装 postgres.js / mysql2 / bun:sqlite)
```

新增一个 SQL 方言（如 ClickHouse）= 新 `Dialect`，`SqlDataSource` 一行不改（OCP）。
查询取消同样停在 Driver 边界：PG 走协议取消，MySQL 走独立控制连接的 `KILL QUERY`，同步
`bun:sqlite` 只在调用前后检查 signal；上层生命周期不按方言分叉（ADR 0019）。

---

## 5. LLM 子系统：NL→SQL + 语法补全

### 5.1 出站端口（领域不知道有 LLM）

```ts
// application/ports/SqlGenerator.ts
type SqlDraftTask =
  | { kind: 'generate'; prompt: string; currentSql?: string; focus?: string; resolvedInputs?: ResolvedInput[] }
  | { kind: 'repair'; statement: string; databaseError: string }

interface SqlGenerator {
  generate(input: {
    task: SqlDraftTask          // 生成与修复互斥，不共享含义不明的可选字段
    schema: SchemaContext       // 表 → ColumnFact[]（名/类型/主键/可空/枚举值）+ 未送出的表名单
    dialect: string             // 方言标签，如 "PostgreSQL"
    canRequestTables?: boolean  // 调用方能否兑现「我还需要某张表」
    canRequestInput?: boolean   // 调用方能否让用户选择声明外键的父记录
  }, signal?: AbortSignal): Promise<GeneratedSql | TableRequest | InputRequest>
}
```

`generate` 以本次自然语言请求为指令，`currentSql` 优先取非空编辑器草稿，否则取网格对应的 SQL。
`WHERE` 简写执行后，`queryTable` 继续提供聚焦表。只有 `repair` 接收失败语句和数据库诊断的组合，
修复不读取自然语言历史。

`SchemaContext` 是补全用的 `SchemaCatalog` 的**投影**，不是它本身：补全只要名字，生成 SQL 还要类型、
主键、可空与枚举取值（枚举字面量往往是领域词，模型无从猜起）。选表按
「**问题或当前 SQL 点名的表与聚焦表** → 沿已声明外键 2 跳 → 聚焦表所在命名空间」，其余只报**表名**（列不发），
列预算仍是上限。只发送两端都在上下文中的**已声明外键**，既参与选表，也作为可复制的 join 事实进入
prompt；没有声明不等于禁止连接。早期评测未量出外键文本的平均分收益，因此不据此声称提分，边界见 adr/0016。

返回值是联合而非单一形状：模型可以答「这个请求需要一张你没给我的表」并点名，也可针对缺少唯一父记录的
声明外键返回 `InputRequest`。后者由 presentation 的共享父记录选择器兑现，再把精确键值作为数据而非提示词
附回 `resolvedInputs`；仍走同一个 `SqlGenerator` 端口和 provider adapter，不引入第二套生成器。
表请求由用例
（`GenerateSql`）兑现一次——从已在内存的 catalog 取列，必要时才 `describe` 一次——然后**关掉追问**
重发。回填是 `SchemaFragment`（列 + 两端都可见的已声明外键），不是丢失关系的裸表。

catalog 是**惰性构建、且被生成路径等待**的：全局列加载上限之前先放当前表及其 2 跳外键邻居；如果 catalog
早于当前表建成，生成前再定向补齐。`generateFromNl` 在构建未完成时会 join 进行中的构建，
而不是拿空 schema 去问模型——后者在大库上曾是常态而非边缘情况（实测 168 表库构建耗时 10.4s，
批量化后 0.4s）。等待期间按 `esc` 取消则一次 provider 请求都不发。

### 5.2 NL→SQL 安全链路（绝不自动执行破坏性语句）

```
用户输入自然语言，或编辑 SQL 草稿
   │
   ▼ ① 收集相关 schema（含 required/default/generated 插入事实；按相关性裁剪）
   ▼ ② SqlGenerator.generate(signal) —— 仅生成路径；手写 SQL 不经过 LLM
   ├─ 外键父记录不唯一 → 共享选择器 → resolvedInputs → 再生成一次
   ▼ ③ 按首关键字分类；dangerKind 标记无 WHERE 的 UPDATE/DELETE、DROP、TRUNCATE
   ▼ ④ 【强制】LLM 产物只填入编辑器，等待用户审阅并按 Enter
   ▼ ⑤ dangerKind 命中 → y/n 确认；其余语句执行
   ▼ ⑥ 结果回灌网格；数据库拒绝则原子记录 statement + databaseError
```

- Provider 无关：`SqlGenerator` 端口即抽象，`createSqlGenerator` 按 env 选 provider。
  默认 **Qwen（百炼）**（配 `DASHSCOPE_API_KEY`），可切 **Claude** 或任意 OpenAI 兼容 provider
  （DeepSeek / Moonshot / 本地 Ollama）—— 新增只动 `adapters/llm/`，见 `adr/0004`。
- 手写 SQL 以 `WHERE` 开头时，编辑器通过 `SqlVocabulary.qualify` 引用已打开的表或视图，在分类前补齐
  `SELECT * FROM …`。执行、刷新、报错和历史使用完整语句。只读结果通过 `queryTable` 保留连续查询所需的表引用，
  行编辑所需的 `current` 仍清空。执行其他完整语句成功、打开其他对象或切换连接时清除该引用。
- **只读优先**：system prompt 要求除非请求明确修改数据，否则生成读语句。所有 LLM 产物都先落编辑器；
  当前额外 y/n 保护的范围以 `dangerKind` 为准，不虚构尚未实现的 EXPLAIN/dry-run。
- **AI 插入主路径**：自然语言 INSERT 仍生成完整 SQL 草稿，不新增第二个 provider/生成器端口。
  `ColumnFact.insertBehavior` 来自 adapter 声明，模型提供 required 列、默认省略 default/generated 列；缺少
  可唯一确定的声明外键时返回 `InputRequest`，禁止 placeholder/任意 `LIMIT 1`，用户选择后才继续生成；
  无 provider Key 时入口隐藏且不影响 Quick Add、测试、构建或发布（ADR 0021）。
- **修复闭环（`^F`）**：`queryFailure` 是 `{ statement, databaseError }` 的原子状态，和 provider/
  配置反馈 `assistantError` 分离。用户按 `^F` 才把这两个字段发给 provider；不附加 `nlHistory`，
  改写结果只替换编辑器草稿。每次按键只发起一次修复（若上下文裁剪遗漏表，可走一次有上限的
  `TableRequest`）；不会自动重试。用户审阅、再次执行后若数据库仍拒绝，会形成新的 `queryFailure`，
  此时可再次显式按 `^F`。任何真实编辑/历史替换/新生成都会使旧失败失效。详见 ADR 0017。
- **Prompt 历史不落盘**：presentation 只保留当前连接最近 50 条已提交 prompt（连续重复去重）；
  `↑/↓` 的浏览位置与未提交草稿归原生 input，切换/断开连接即清空，不经 `QueryHistoryStore`。
- **Prompt 拥有 editor 焦点**：`beginNl` 原子进入 `mode:'nl'` + `focus:'editor'` 并展开编辑器；
  `focusPane` 是 SQL/sidebar/grid 的统一入口并退出未提交 prompt。Ask input 自己消费鼠标事件，点击它
  保持 `mode:'nl'`；点击同面板的 SQL 区则进入普通 editor focus，避免 pane focus 与子模式互相覆盖。
- **取消不报错**：presentation 持有本次请求的 `AbortController`，signal 经 use case / port 传到 provider；
  `esc` 立即回到编辑器并保留原草稿。取消或被新请求取代的迟到响应没有写回权。

### 5.3 语法补全（与 LLM 解耦，独立引擎）

补全 ≠ LLM。用 **schema 感知的确定性补全**（快、离线、零成本）：

```
SchemaAwareCompleter:
  光标前缀的本地 token / identifier 扫描
    ├─ FROM/JOIN 后 → 补全表/集合名（来自最近一次 introspect 快照）
    ├─ SELECT/WHERE 中 → 按 FROM/JOIN 补全列名，WHERE 简写使用当前结果的列
    └─ 句首/子句中 → 共享 SQL 关键字 + SqlVocabulary 方言词汇
```

候选是带 `keyword/schema/table/column` 类型的值；Tab/Shift+Tab 选择，Enter 或鼠标点击接受。Enter 由
`submitEditor` 统一判定：有候选时只接受补全，无候选时才执行 SQL，避免半成品语句被误运行。
Esc 只清空当前候选而不关闭补全能力；候选已空时再次按 Esc 才把焦点交回结果区。
LLM 仅用于「整句生成」，补全走本地引擎 —— 两条独立链路，互不阻塞。

---

## 6. TUI 架构（lazygit 风格）

### 6.1 面板布局

```
┌──────────────┬───────────────────────────────────────────────┐
│ Connections  │  SQL editor (展开编辑 / 收起回显)                  │
│  ▾ prod-pg   ├───────────────────────────────────────────────┤
│    ▾ public  │  Results (Data / DDL)                          │
│      users   │  id │ name      │ created_at                  │
│    ▸ orders  │  1  │ alice     │ 2026-01-02                  │
│  ▸ cache-rds │  2  │ bob       │ 2026-01-03  [虚拟化渲染]     │
├──────────────┴───────────────────────────────────────────────┤
│ StatusBar: prod-pg · public.users · 1.2k rows · 23ms  [? help] │
└───────────────────────────────────────────────────────────────┘
```

- 左：连接/库/Schema/表的树（Sidebar）。
- 右上：可展开/收起的 QueryEditor；右下：共享 DataGrid / DDL 结果表面。
- 底：状态栏 + 命令栏。
- 叠加层：连接配置、Quick Add、共享父记录/闭集值选择器、确认/错误、帮助、记录/单元格检查器、**F1 动作搜索**。

### 6.2 键位表：描述 + 行为的唯一真相（详见 ADR 0007）

键位是一张上下文感知的表 `GROUPS: Record<KeyContext, KeyGroup>`，每个 binding **同时**携带匹配、展示与行为：

```ts
interface KeyBinding {
  match: readonly string[];                 // 'up' / 'k' / '^g' …（机器匹配）
  keys: string; hint: string; desc: string; // footer 与 ? 帮助的展示
  run: (s: AppState, env) => void;          // 行为：作用于 store 活态
  enabled?: (flags) => boolean;             // 能力门控：同时决定显隐与是否触发
}
```

`footerHints`/`helpGroups` 与唯一派发器 `dispatchKey` **读同一批行**，所以一个键定义一次，
footer、帮助、真实行为永不漂移。`deriveContext(state)` 是「在哪个上下文」的唯一纯函数。
`App` 的键位处理器退为一行 `useKeyboard(k => dispatchKey(store.getState(), k, env))`；独立的 bracketed-paste
事件同样只做 `usePaste(e => dispatchPaste(store.getState(), e))` 委派。
`actionEntries` 也从当前上下文 + 全局 binding 派生 F1 列表；palette 只保存查询和选择索引，不复制命令。

文本输入用 OpenTUI **原生 widget**（过滤 / Quick Add / NL ask 用 `<input>`，单元格与 SQL 编辑器用多行
`<textarea>`，详见 ADR 0008/0010）：widget 自己持有文本 + 光标（光标是终端的，不跳），编辑经事件报告、
`onSubmit` 提交。store 只留**已提交值**（SQL 编辑器为 widget→store 的文本 + 光标镜像，ADR 0010；
编辑器面板默认收起为一行回显条，`^O`/`:` 展开，ADR 0013）。聚焦的 widget 自吃文本键与 `⏎`，NL input 额外自管
`↑/↓` prompt 历史；`dispatchKey` 只处理它不消费的应用级键（`Esc`/`^G`/`Tab`/`^C`）；这些 widget 自管的键在表里留作展示行。
其中 `match` 可省略而 `run` 保留，使 native widget 的提交命令仍可由 F1 执行。SQL 面板的鼠标边界跟随档位：收起回显条只参与文本选择与复制，不改变 pane
focus 或档位；展开态点击 SQL 区聚焦 editor（并退出 Ask input），Ask input 自己持有其鼠标事件；拖拽仍可
选择/复制，且不改变展开档位。Data/DDL tab、网格表头与补全候选的鼠标事件只调用既有 store action，
不维护平行状态。连接表单的密码字段仍用 append-only 掩码渲染；`dispatchKey` 与 `dispatchPaste` 都汇入同一个
`connFormInsert(text)`，其他字段的粘贴仍完全归原生 widget。编辑连接经 `ConnectionService.readPassword`
读取已存密码（`Result` 区分读取失败与无密码），默认掩码、`^R` 显示；无密码留空。
连接弹窗的 `^Y` 和 Copy URL 按钮共用 `connFormCopyUrl`，经现有剪贴板接口复制含密码的数据库地址。
密码加载期间或读取失败时不写剪贴板。复制不保存表单，反馈中不显示 URL。

收益：① footer/帮助自动生成且永不漂移；② 派发是纯逻辑、脱离终端可测；③ 光标 / 编辑（undo、词操作、选区）
由经验证的原生内核提供，不自造轮子。

### 6.3 状态流（单向数据流）

```
键位/输入 ──▶ dispatchKey/dispatchPaste ──▶ store action / 用例 ──▶ 更新 Zustand store
                                                                    │
   OpenTUI 组件 ◀── selector/ViewModel 派生视图状态 ◀────────────────┘
```

原生输入 widget 自持编辑态并用事件镜像必要状态；连接表单的密码字段是唯一仍由 dispatcher 路由键入与粘贴文本的输入面。
AI 生成的 INSERT 经 `^G → SqlGenerator → SQL editor` 主路径供用户审阅，绝不自动执行；声明外键缺少父记录
时先经过共享 `referencePicker` slice。该 slice 只浏览父记录并返回声明键，完成动作由调用者注入，因此 Quick Add、
Ask AI 澄清与 cell edit 复用同一选择器而无需在选择器内按消费者分支。离线 Quick Add 的 `rowInsert` slice 按来源持有字段：database 默认省略，
program 通过 `IdGenerator` 按 adapter 从字段类型/长度投影出的 `idGeneration` 约束为 required 单列 PK 生成一次；
随机文本约束显式携带长度与允许字符集，生成器不内置业务 ID 格式，
reference 只接受选择器的 bound value，user 才接收业务文本；无法声明安全 ID 格式时阻断 Quick Add，绝不退回
裸 ID 输入。user 字段中声明枚举的列不接受自由文本：`⏎` 打开其 `enumValues` 的值选择器（共享
`filterChoiceValues` 纯函数同时驱动索引钳制与渲染，二者永不漂移；大小写不敏感的边打边过滤 + `↑/↓`
高亮 + `⏎` 回填为 value 文本 + `esc` 保留原值），`^Space` 保留为表单上的单键循环，布尔列只用 `^Space`。
选择器是嵌在 `rowInsert` 草稿内的瞬态状态（`picker`），随草稿一起取消/重置，无需平行清理点。
输入判别联合为 `omit | null | value(text) | bound(value)`。错误定位到字段。
`i` 只在 table 且具备 `Queryable + SchemaIntrospectable + RowEditable + EditPreviewable` 时出现；取消/失败
保留草稿，成功后才刷新 browse。详见 ADR 0021。

检查器状态由 `Inspector = CellInspect | RecordInspect | ValueLoadInspect` 判别联合统一表达，同一时间只有一个浮层拥有输入。
`Enter → openValue` 与 `v → openRecord` 只决定选中一列还是整行，随后都经过 `inspect.openInspection`。
已加载值直接使用；`ResultSet.valueRefs` 标记的预览经 `ReadValues → ValueReadable` 读取，再进入普通 Cell/Record 展示。
`ValueReference.path` 只由适配器解释；`ValueContent` 只携带可展示值、是否不完整及限制说明，没有引擎类型、成员导航或分页状态。
Redis adapter 将 String 保持为文本、Hash 转为 JSON 对象、List/Set 转为 JSON 数组、ZSet 转为 member/score 对象数组。
其中原始字符串不被自动解析为 JSON、数字或布尔值，score 保留原始文本。集合最多展示 100 成员，全部内容最多 64 KiB；
扫描未结束、成员或字节截断都明确标记不完整，Cell/Record 均禁止将其复制为完整值。引用值只读；取消、关闭和切换连接撤销旧读取的 UI 写入权。
网格按 `v` 将解析后的列、行值与行号冻结为只读 `RecordInspect`；因此自由查询中的
重名列不会被对象 key 合并，浮层打开后底层光标移动也不会让内容漂移。`RecordView` 只做值格式化、按显示宽度
换行和纵向窗口化，不发起查询、不触及 datasource port；adapter 声明的 `instant` 在原值后附加本机时区投影，
但复制/编辑仍消费原值。Record 上下文的小写 `y` 将冻结的 columns + row 交给 `domain/export/RowFormatter.ts`
中的 `formatRecordJson`，再经 clipboard port 复制有序 `fields[{ name, value }]`；该形状允许重名列，并复用 JSON
导出的值归一规则，不另建并行序列化语义。大写 `Y` 保留未绑定。browse 显示分页后的绝对行号，query 显示结果内行号。

Cell inspector 的 edit 子态由 `CellEditor = text | choice` 判别联合表达：普通文本/JSON 使用原生多行
`<textarea>`，草稿显式区分 `null | value(text)`；声明 enum/boolean 使用同一闭集过滤规则；声明外键转交共享
`referencePicker`，复合键的所有 child column 组成一个 `RowPatch`。数据库 generated 列在没有独立 update
语义前 fail closed 为只读；缺少列事实则退回文本编辑。所有路径冻结打开时的 `ObjectRef + RowKey`，再进入同一条
精确预览 → y/n → `updateRow` 写回链路，绝不从 data type 字符串猜编辑器。详见 ADR 0011。
异步 DB/LLM 操作通过判别后的 mode 与 activity 状态驱动 UI，**用 `AbortController` 贯穿取消**；
controller 与请求 epoch 由发起操作的 presentation slice 持有，跨层只传 `AbortSignal`，取消或被新请求
取代的迟到结果不得写回。查询期间保留旧网格，状态条展示运行种类、实时耗时和 `esc cancel query`。

### 6.4 渲染性能纪律（OpenTUI）

初版按 `adr/0003` 选 Ink；其 ~30 FPS / 无 ScrollView 短板在数据网格上如期兑现，已按同一 ADR 预设的撤退路径切换到 **OpenTUI**（原生 cell-diff 渲染，逐格差量重绘，任意终端零闪烁）——切换影响止于 `presentation/`，domain/application 一行未动。迁移不豁免以下纪律：

1. **严格分页 + 游标**：DB 侧分页（并以主键 `stableKey` 保证窗口顺序确定），永不全量进内存（第 4、12 节）。
2. **视口虚拟化**：网格只渲染可见行；半页跳转按组件上报的实际视口行数计算。
3. **memoization + store 切片**：组件 `React.memo` 化；store 按特性切 slice，杜绝全树重渲染。
4. **stdout 独占**：日志绝不写 stdout（架构测试机械强制）；运行期诊断走 F12 的 OpenTUI console 覆盖层。
5. **显示单元几何**：折行/截断以终端 cell width 计算；所有 overlay 尺寸不超过终端，长内容经共享
   `scrollWindow` 窗口化，CJK 与窄屏不另写特例。

---

## 7. 目录结构（按层 + 按特性）

```
src/
  __tests__/                   # 架构闸门（依赖方向 · 命名导出 · no-console，机械强制）
  domain/                      # 纯内核，零 IO，可独立单测
    datasource/
      DataSource.ts            # 基础端口 + 全部能力接口 + asXxx guards
      capabilities.ts          # Capability 枚举 + CapabilitySet
      ResultSet.ts             # 统一结果模型（tabular/document/keyvalue）
      schema.ts / insert.ts    # schema 事实 + 纯插入值来源判定
      edit.ts                  # RowKey/RowPatch/EditResult
    connection/                # ConnectionProfile 值对象
    query/                     # Query/Page/Sort/Filter/BrowseSpec · classify（危险语句分类）
    export/                    # RowFormatter：CSV/JSON/SQL 行格式化（纯函数）
    errors/                    # 领域错误类型 + Result 边界助手（toDataSourceError/attempt）
  application/
    usecases/                  # 一文件一用例：BrowseTable · RunQuery · Insert/Update/DeleteRow · ListObjects ·
                               # OpenConnection · ConnectDataSource · GenerateSql ·
                               # ExportResult/ExportTable/ExportTablesCombined ·
                               # browsePages/streamExport（导出的分页与流式驱动）
    ports/                     # ConnectionService · ConnectionRepository · SecretStore ·
                               # SqlGenerator · Exporter · QueryHistoryStore · Clipboard ·
                               # DataSourceFactory
  adapters/
    datasource/
      sql/
        SqlDataSource.ts       # 通用 SQL 适配器（能力实现共用一套）
        dialects/              # PostgresDialect · MySqlDialect · SqliteDialect（Strategy）
        drivers/               # BunSqliteDriver · PgDriver(postgres.js) · MySqlDriver(mysql2)
        whereBuilder.ts        # 共享 WHERE/ORDER BY 构建（注入安全 + stableKey 尾键）
        dml.ts / inlineParams.ts # 参数化 DML 构建 · 预览用 value-inline
        __tests__/sqlContract.ts # 参数化共享契约套件（三引擎装配运行）
      mongo/                   # 文档源 → 'document' 形态（_id 稳定排序尾键）
      redis/                   # 键值源 → 'keyvalue' 形态
      tunnel/SshTunnel.ts      # SSH 本地端口转发（系统 ssh，key/agent 认证）
      registry.ts              # DataSourceFactory：driver → 适配器（OCP 扩展点）；
                               # profile.ssh 先建隧道再改写 host/port，隧道随源断开而关闭
    llm/
      createSqlGenerator.ts    # provider 工厂：env/config → SqlGenerator
      providers/               # AnthropicSqlGenerator · OpenAiCompatible + presets（OCP）
    persistence/               # YamlConnectionRepository · File/KeychainSecretStore ·
                               # JsonQueryHistoryStore · appConfig · paths
    export/FileExporter.ts     # 导出 sink（原子写 + abort 丢弃半成品）
    clipboard/SystemClipboard.ts
  presentation/
    app/                       # App/Root 装配 · store.ts（组合根+连接生命周期）· layout
      slices/                  # 特性切片：browse · inspect · editor · tree · export · connForm · rowInsert · referencePicker（互不导入）
    keymap/                    # 键位注册表：描述+行为唯一真相（ADR 0007）
    components/                # Sidebar · DataGrid · QueryEditor · CellView · RecordView · HelpOverlay · …
    completion/                # 自研 tokenizer 补全引擎（纯函数）
    input/ · theme/ · tree/    # 键解码 · 主题/CARET · 树投影
    testing/                   # renderTest：headless TUI 测试基建
  shared/                      # Result<T,E> · path（跨层纯工具，禁业务逻辑）
  cli/                         # spec/parse/help：argv → 意图判别联合（adr/0009）
  main.tsx                     # 组合根：唯一 import 具体 adapter 处
```

---

## 8. SOLID 映射（逐条兑现）

| 原则 | 在本架构中的落地 |
|------|------|
| **S** 单一职责 | Driver（连接&发请求）/ Dialect（方言差异）/ Adapter（端口适配）三者分离；用例只编排不实现 |
| **O** 开闭 | 加数据库 = 新 Adapter + 注册到 `registry`；加 LLM provider = 新 provider；**核心零修改** |
| **L** 里氏替换 | 所有适配器遵守端口契约；用**能力接口**避免「被迫实现不支持的操作」，从而保证可替换性在声明能力内恒成立 |
| **I** 接口隔离 | `Queryable/SchemaIntrospectable/RowEditable/Transactional/Streamable` 分段，而非一个胖接口 |
| **D** 依赖倒置 | domain/application 只依赖端口；adapters 依赖内层；`main.ts` 注入具体实现 |

---

## 9. 横切关注点

- **错误处理**：边界返回 `Result<T,E>`，领域错误带类型；TUI 统一错误展示层。
- **取消**：`AbortController` 由操作发起边界持有，`AbortSignal` 贯穿查询/LLM 调用；长操作可中断，迟到结果按请求身份丢弃。
- **日志**：结构化日志写文件（`~/.local/state/lazysql/`），含查询耗时；调试面板可视。
- **密钥**：连接密码进 OS Keychain；配置文件只存引用（`secret://` 或 env 占位）。
- **配置**：`~/.config/lazysql/config.yml`（连接、偏好、键位）；schema 可校验。

---

## 10. 测试策略

| 层 | 手段 | 特点 |
|----|------|------|
| domain / application | 纯单元测试（无 IO） | 快、稳、覆盖核心逻辑 |
| adapters | SQLite 文件库 + `docker-compose.test.yml` 管理 PG/MySQL/Mongo/Redis 真实库 | 普通 `bun test` 在服务不可达时自动跳过；严格入口读取 JUnit 并拒绝任何 skip |
| **契约测试** | 共享参数化套件 `sql/__tests__/sqlContract.ts`（三 SQL 引擎装配同一组断言，结构上不可漂移）；Mongo/Redis 各自验证能力矩阵的「有与无」 | 强制 LSP，新适配器接入即验收 |
| TUI | `renderTest`（@opentui/react test-utils 无头渲染真实 App）+ keymap/store 行为测试 | 覆盖键位→状态→真实 SQLite→帧；窄宽度必须断言无溢出 |
| **架构闸门** | `src/__tests__/architecture.test.ts` | 依赖方向 / 命名导出 / no-console 由测试机械强制，不靠自觉 |
| **NL→SQL / repair 评测** | `scripts/eval-nl2sql.ts`（`bun run eval`）——同一版本化用例在 SQLite/PostgreSQL/MySQL 跑真实 store → catalog → provider → database 链路；gold 可按方言声明。读语句比较执行结果；写语句在目标真实事务中验证影响行数与业务后置条件后回滚。baseline 按方言分文件，身份含 dialect + provider/model + 有序 schema/全量夹具 SHA-256；不可比较时要求当前 100% 通过。`eval:full` 由拥有 provider Key 的开发者显式运行，不进入 CI/发布。详见 ADR 0017/0018/0020 |

> 「适配器契约测试套件」是本设计的专业要点：它把「LSP 是否被遵守」变成**可执行的验收**。
> 本地开发门禁是 `bun run typecheck && bun test`；发布证据还必须包含
> `bun run test:contracts:live` 的四库零 skip。真实 provider 评测使用用户/开发者自己的 Key，永不阻断发布。见 ADR 0018/0020。
> 自动门禁之外，涉及 TUI 的版本还要在真实 PTY 中验收常用与窄宽度的布局、焦点、裁切和关键交互；
> 测试全绿不能单独替代终端产品验收。

---

## 11. 演进路线（每阶段都是可运行的垂直切片）

> 关键策略：**NoSQL 排在后期，但抽象从第 0 天就为它设计**——这是「未来可演进」的真正含义。

- **Phase 0 · 行走骨架** ✅：SQLite 适配器 + 连接 + 浏览一张表 + Ink 外壳。打通端到端纵切，验证抽象。（SQLite 零部署，联调成本最低）
- **Phase 1 · 核心浏览** 🚧：分页/筛选/排序 + PG/MySQL 适配器 + 连接管理 + Keychain。
  - ✅ PostgreSQL 适配器：复用 `SqlDataSource`，仅加 `PostgresDialect`(`$n` 占位/`information_schema` 内省/schema 限定名) + `PgDriver`(postgres.js)，过与 SQLite 同一套契约测试。**新增引擎零改动 domain/application/presentation**（OCP 实证）。
  - ✅ 列排序：引入 `BrowseSpec`(page + sort，为 filter 预留)，两个 Dialect 各自生成 `ORDER BY`；UI 列光标 + ▲/▼ 指示。同一增量在 SQLite/PG/TUI 三处验证。
  - ✅ 列筛选：`Filter` 结构化条件挂入 `BrowseSpec`（未改 `Browsable` 签名，验证预留扩展位）；共享 `whereBuilder` 参数化生成 WHERE（`?` vs `$n`、`LIKE` vs `ILIKE`），count 同步应用 filter；TUI `/` 进入输入态，contains 筛选当前列，应用后 `esc` 一层回退到筛选前的 page/sort 与聚焦 cell。
  - ✅ MySQL/MariaDB 适配器：再次复用 `SqlDataSource`，仅加 `MySqlDialect`(反引号标识符 / `DATABASE()` 限定 / `COLUMN_KEY='PRI'` 查主键) + `MySqlDriver`(`mysql2`)。**三个 SQL 引擎(SQLite/PG/MySQL)过同一套契约测试**——方言隔离的最强证据。
  - ✅ 连接管理：`ConnectionRepository`/`SecretStore`/`DataSourceFactory` 三个出站端口；`YamlConnectionRepository`(`connections.yml`，无密码，可手编) + `FileSecretStore`(`secrets.json`，`chmod 600`)。`OpenConnection` 用例解析密钥并合并进 options 后连接。**in-TUI 连接选择器**(`Root` 组件管理 选择器↔浏览 阶段机) + 会话内切换(``` ` ``` 键经 `ShellContext`)；组合根无 arg 进选择器、带名称/文件直连、首次运行写起始配置。
  - ✅ `KeychainSecretStore`：`SecretStore` 的第二实现(macOS `security` CLI，零 native 依赖)，`LAZYSQL_SECRETS=keychain` 开启。**新增引擎/密钥后端只动 `adapters/`，端口之上零改动**——三度兑现 OCP/DIP。
  - ✅ in-TUI 新建/编辑/测试连接表单；Linux/Windows Keychain 后端仍未实现，默认文件密钥库跨平台可用。
- **Phase 2 · 数据编辑** ✅：启用 `RowEditable`/`Transactional` 能力。参数化 DML（`dml.ts`，**拒绝无 WHERE 的 update/delete**）；每次写入跑在真事务里，`affected≠1 → 回滚`（防误改多行）；TUI 在 cell inspector 内用 `e` 进入 schema-aware editor（文本/JSON、enum/boolean 闭集、声明外键父记录选择、显式 NULL，复合外键整组更新，generated 列只读）、网格用 `d` 删除，`i` 提供无需 AI 的 Quick Add。三者均经二次确认展示精确语句。Quick Add 按 database/program/reference/user 四种值来源处理字段；程序按字段约束生成单列主 ID、声明外键选父记录，草稿显式区分 omit / NULL / 空字符串 / bound value；三引擎共享契约覆盖列事实与普通/全默认插入（ADR 0011/0021）。
- **Phase 3 · 查询编辑器** ✅：第二个主视图(`view: browse | query`)。经 `Queryable` 执行自由 SQL、复用 `DataGrid` 渲染结果、按连接持久化历史(`^P/^N`)。**schema 感知补全**——纯 tokenizer 引擎按前置关键字给表/列/共享关键字，并经 `SqlVocabulary` 合入当前方言；候选有类型、可选择/点击。执行进入可取消的查询生命周期，PG/MySQL 真正中止服务端语句，迟到结果没有写回权（ADR 0019）。
- **Phase 4 · Schema 管理** ✅：对象内省、列/关系/定义视图、Data/DDL tab、方言正确的 DROP 草稿及依赖 CASCADE 二次确认。
- **Phase 5 · NL→SQL (LLM)** ✅：`SqlGenerator` 出站端口（**端口即 provider 抽象**）。`GenerateSql` 用例：生成或返回结构化表/输入请求；拿到 SQL 后才 `classify`(read/write/ddl)→`Result`，**绝不执行**。TUI `^G` 是自然语言查询与 INSERT 的主入口；schema context 携带 required/default/generated 与声明外键事实。缺少父记录时共用可搜索/分页选择器，精确键值回传后再生成；生成中 `esc` 经 `AbortSignal` 取消且保留既有 SQL；结果填入编辑器供审查，用户自行回车运行。
  - **多 provider（ADR-0004）** ✅：`createSqlGenerator` 工厂按 env 选 provider。默认 **Qwen（百炼）**——`OpenAiCompatibleSqlGenerator`（一个适配器服务一类 OpenAI 兼容 provider，forced function-calling 出 `{sql, explanation}`，原生 `fetch`，`DASHSCOPE_API_KEY` + `qwen3.7-plus`）；可切 **Claude**（官方 `@anthropic-ai/sdk` strict tool use，`ANTHROPIC_API_KEY` + `claude-opus-4-8`）。`LAZYSQL_LLM_PROVIDER` 显式指定、否则按密钥自动探测；`LAZYSQL_LLM_MODEL`/`LAZYSQL_LLM_BASE_URL` 覆盖。**新增 provider 只动 `adapters/llm/`**——四度兑现 OCP/DIP，且证明端口对两种异构 SDK/线格式都成立。
- **Phase 6 · NoSQL** ✅：**MongoDB（文档）+ Redis（键值）适配器——能力模型的试金石（adr/0005）**。
  两源均声明 `SchemaIntrospect`+`Browse`+`RowEdit`，Redis 另通过 `ValueRead` 解析引用值，刻意**省略 `Query`（非 SQL）与 `Transaction`（无回滚）**；
  `RowEditable` 靠单文档/单键原子性在**无事务**下保持安全。Mongo 走官方 `mongodb` 驱动、`find().skip().limit()`
  映射、`'document'` 形态（列取并集、`_id` 在前、ObjectId/Date/嵌套压平）；Redis 走 **ioredis 5（RESP2）**，
  兼容无 `HELLO` 的旧版服务端、按 `:` 前缀分组为 keyspace、`'keyvalue'` 形态。**唯一的 `presentation/` 改动**：store 由
  `asQueryable` 派生 `queryable`，`:`/`^G` 对非 `Query` 源自动隐藏——按能力门控、零 `if (db===…)`。
  **领域/用例零改动**，改动全落 `adapters/`。两套契约测试（真实 Mongo/Redis，不可达则跳过）。
- **Phase 7 · 进阶** 🚧：✅ SSH 隧道（`profile.ssh` → 系统 `ssh -L` 本地转发；`DataSourceFactory` 因此异步化。
  仅离散 host/port 选项可走隧道——URL 形式的 host 无法改写指向本地转发；BatchMode 强制 key/agent 认证，
  TUI 独占终端无法应答交互式密码）。✅ CSV/JSON/SQL 有界内存导出（ADR 0012）。导入与插件化尚未实现。
- **Phase 8 · 可发现、可取消、自适应 TUI** ✅：F1 动作搜索从 keymap 派生；查询运行反馈与取消；
  Help/Cell/Confirm/Error 统一窗口化，CJK/窄终端几何按显示单元；tab、表头、补全候选接入原有 action（ADR 0019）。

---

## 12. 一眼看懂的数据流（端到端示例：浏览一张表）

```
用户在 Sidebar 选中 public.users，按 Enter
  → Command 'table.browse'
  → 用例 BrowseTable(sourceId, ObjectRef)
       → asBrowsable(DataSource).browse(ObjectRef, BrowseSpec)
            → SQL adapter: Dialect.browseQuery → Driver.run
       → 返回 ResultSet{ shape:'tabular' }
  → store.grid.setResult(rs)
  → DataGrid 组件按 shape 选渲染策略 + 虚拟化只渲染可见行
  → StatusBar 显示 "public.users · 1.2k rows · 23ms"
```

全程领域内核不知道底层是 Postgres —— 换成 SQLite 同一条链路不变。
