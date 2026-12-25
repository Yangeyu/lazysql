# lazysql

[English](README.md) · **简体中文**

[![npm](https://img.shields.io/npm/v/@vascent/lazysql)](https://www.npmjs.com/package/@vascent/lazysql)
[![license](https://img.shields.io/npm/l/@vascent/lazysql)](LICENSE)
![platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey)

> 一个 lazygit 风格的终端数据库客户端(TUI)。键盘驱动、面板式、跨数据库,并能用自然语言生成 SQL——全程不离开键盘。

在终端里像用 lazygit 操作 git 一样操作数据库:连接、浏览、编辑、查询、管理 schema。

![lazysql 演示](docs/assets/demo.gif?v=0.1.21)

## ✨ 功能

- 🔌 **多数据源**:PostgreSQL · MySQL/MariaDB · SQLite · MongoDB · Redis
- 📊 **浏览 / 编辑**:分页 · 列排序 · 列筛选 · 离线 **Quick Add** 按 database/program/reference/user 来源处理字段(约束驱动的 ID 生成 + 父记录选择器)· 行级编辑与删除(参数化、跑在真事务里,`affected≠1` 自动回滚)
- ⌨️ **SQL 编辑器**:**多行编辑** · 可取消执行与实时耗时 · 按连接持久化的历史(`^P/^N`)· **schema + 方言感知补全**,候选区分关键字/表/列/schema(Tab/Shift+Tab 选择,Enter 或点击接受)
- 📤 **数据导出**:导出为 **CSV · JSON · SQL**——当前网格视图、整张表、整个 schema/类别,或多选(`v` 标记)的若干表;流式写盘、常量内存、可取消(`esc`)、实时行数进度。CSV 一表一文件,JSON 与 SQL 各自合并为单文件
- 🧬 **Schema 内省**:表 / 视图 / 索引 / 序列 / 触发器 / 存储过程;查看对象的列与 DDL 定义
- 🛡️ **破坏性操作守卫**:无 `WHERE` 的 `UPDATE/DELETE`、`DROP`、`TRUNCATE` 一律弹**居中确认弹窗**,回显将执行的完整 SQL;Postgres 因依赖而 `DROP` 失败时,提供 `CASCADE` 重试并**点名列出会被连带删除的对象**
- 🌳 **tree 实时同步**:DDL(`CREATE/DROP/ALTER/…`)执行成功后自动刷新对象树
- 🤖 **NL→SQL**:`^G` 用自然语言描述查询或 INSERT,LLM 生成 SQL **填入编辑器供审查**(绝不自动执行);声明外键缺少具体父记录时用可搜索选择器澄清,不接受 placeholder;Ask AI 中 `↑/↓` 召回 prompt,`esc` 取消,`^F` 修复失败语句
- 🗂️ **连接管理**:多连接配置 · in-TUI 新建 / 编辑 / 测试连接 · 密码与配置分离存储(可选 OS Keychain) · **SSH 隧道**直连跳板机后的数据库(key/agent 认证,支持 `~/.ssh/config` 别名)
- 🔎 **动作搜索**:`F1` 搜索并执行当前上下文可用动作;palette、footer、帮助和快捷键都来自同一份能力门控 keymap
- 🖱️ **现代终端体验**:鼠标 / 滚轮 · 可点击 Data/DDL、表头和补全候选 · 系统剪贴板复制 · 长弹窗可滚动 · 窄终端安全 · 完整单元格与整行记录检查器(长文本按显示宽度换行,中文不截断;带时区的时间点保留数据库原值并附加本机当地时间)

## 📦 安装

**装好即用,无需 Bun**——预编译的 `bun --compile` 原生二进制经 npm 分发,每平台一份,只装匹配你系统的那个。支持 **macOS(Apple Silicon)· Linux(x64 / arm64)· Windows(x64)**。

### 包管理器(推荐)

| 方式 | 命令 |
|------|------|
| npm | `npm i -g @vascent/lazysql` |
| bun | `bun add -g @vascent/lazysql` |
| 免安装试用 | `npx @vascent/lazysql --list` |

装完直接敲 `lazysql`。

> 用 `bun add -g` 安装时,若敲 `lazysql` 提示 command not found,是 Bun 的全局目录 `~/.bun/bin` 不在 `PATH`——`bun add -g` 结尾通常会提示你加(`npm i -g` 一般无此问题)。

### 从源码(尝鲜未发版的改动)

想用尚未发布的最新代码,或本地改完即用:

```bash
git clone https://github.com/Yangeyu/lazysql && cd lazysql
bun install
bun link            # 注册全局 lazysql → ~/.bun/bin/lazysql(软链到本仓库)
```

`bun link` 把命令放进 Bun 的全局目录 `~/.bun/bin`,需确认它在 `PATH` 上(`command -v lazysql` 有输出即可);没有就加一行——**和 `bun add -g` 需要的配置完全一样**:

```bash
echo 'export PATH="$HOME/.bun/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc
```

软链指向仓库,`git pull` 或改完代码即时生效、无需重装;撤销在仓库内 `bun unlink`。

### 升级

```bash
npm i -g @vascent/lazysql@latest      # bun: bun add -g @vascent/lazysql@latest
```

从源码安装的走 `git pull`,软链即时生效。

### 卸载

```bash
npm un -g @vascent/lazysql            # bun: bun remove -g @vascent/lazysql;从源码: bun unlink
```

卸载只移除程序本身。配置与历史(连接、密码、SQL 历史)留在 `~/.config/lazysql/`,如需彻底清除:

```bash
rm -rf ~/.config/lazysql
```

> macOS 上若曾设 `LAZYSQL_SECRETS=keychain`,密码存在系统钥匙串里,删 `~/.config/lazysql` 不会清掉——在「钥匙串访问」中搜索 `lazysql` 手动删除对应条目。

## 🚀 用法

```bash
lazysql                   # 打开默认(第一个已保存的)连接
lazysql <name>            # 按 id / 名称打开已保存的连接
lazysql <file.db>         # 临时打开一个 SQLite 文件
lazysql --list            # 列出已保存的连接并退出
```

首次运行会自动生成 `~/.config/lazysql/connections.yml`。进入 TUI 后:按 `?` 看完整键位、`` ` `` 切换连接、`n` 新建连接——其余见下方「键位」。

## ⌨️ 键位

vim 风格,面板式。下面按上下文分组;完整列表在 app 内按 `?` 查看(footer 与帮助都从同一张键位表渲染,永不漂移)。

**全局**

| 键 | 作用 |
|----|------|
| `F1` | 搜索并执行当前上下文可用动作 |
| `` ` `` | 切换连接(回到选择器) |
| `:` | 打开 SQL 编辑器 |
| `^O` | 展开 / 收起 SQL 编辑器 |
| `^G` | 用自然语言生成 SQL |
| `^F` | 让 AI 修复失败的 SQL——语句和数据库报错原文发给 provider,改写结果仍填入编辑器供审查(仅在运行失败后出现) |
| `tab` | 在树 ↔ 结果间切焦点 |
| `^H` / `^L` | 直接聚焦树 / 结果网格 |
| `_` / `+` | 收窄 / 加宽连接侧栏 |
| `!` | 重新打开当前错误详情 |
| `F12` | 切换运行时调试控制台(日志 / 未处理异常) |
| `?` | 切换帮助 |
| `q` | 退出 |

写入被拒、连接丢失或导出失败时会自动弹出完整错误详情。长诊断可用 `j`/`k`、方向键或滚轮滚动;`esc` / `⏎` 关闭,`!` 可重新打开保留的详情。

**侧栏(树)**

| 键 | 作用 |
|----|------|
| `k` / `j` · `↑` / `↓` | 移动选择 |
| `⏎` / `space` | 展开 / 折叠 / 打开对象 |
| `→` / `l` | 展开 |
| `←` / `h` | 折叠 / 跳到父节点 |
| `a` | 干净 `SELECT *` 浏览选中表 |
| `v` | 标记 / 取消标记一张表以批量导出(多选) |
| `X` | 导出——已标记的表,否则节点下所有表(schema / 类别),否则当前这张 |
| `esc` | 清空所有导出标记 |
| `g` / `G` | 跳到首 / 尾 |
| `D` | 查看对象的 DDL / 结构 |
| `d` | 把 `DROP` 草拟进编辑器 |
| `r` | 刷新连接与对象树 |
| `n` / `e` | 新建 / 编辑连接 |
| `x` | 移除选中的连接 |

**结果网格**

| 键 | 作用 |
|----|------|
| `k` / `j` | 移动行光标 |
| `h` / `l` · `←` / `→` | 移动列光标 · 宽表横向滚动 |
| `g` / `G` | 跳到首 / 尾行 |
| `^u` / `^d` | 上 / 下半页 |
| `⏎` | 检查完整单元格值 |
| `v` | 查看当前行的全部字段和值 |
| `a` | 浏览选中表(`SELECT *`) |
| `s` | 循环排序(升 → 降 → 无) |
| `/` | 按列子串筛选 |
| `i` | 不经 AI 快速新增一行(仅在关系型表具备安全预览/写入能力时出现) |
| `d` | 删除行(`⏎` 检查后按 `e` 编辑单元格) |
| `X` | 导出当前视图——浏览的表导出 CSV / JSON / SQL(含筛选与排序),查询结果导出 CSV / JSON |
| `n` / `p` | 下 / 上一页 |
| `D` | 切换 Data / DDL 标签 |

Data/DDL 标签可点击。点击列头会选中该列,并把当前 browse 排序依次切为升序、降序、无;拖拽单元格文本仍走终端原生选择。

**Quick Add（手工兜底）**

普通自然语言插入应按 `^G` 描述需求；AI 生成的 SQL 只进入编辑器审阅，绝不自动执行。Quick Add 用于无 Key/离线场景以及少量、明确的单行数据。

| 键 | 作用 |
|----|------|
| `tab` / `⇧tab` · `↓` / `↑` | 移到下 / 上一个字段 |
| `^D` | 从 `INSERT` 中省略字段 |
| `^N` | 插入显式 `NULL` |
| `^E` | 插入显式空字符串 |
| `^Space` | 循环选择声明过的 boolean 或 enum 值 |
| `⏎` | 外键字段选择父记录,枚举字段打开值选择器;其他字段校验并审阅精确 `INSERT` |
| `esc` | 丢弃插入草稿 |

数据库 default/generated 字段自动省略并跳过。required 单列主 ID 由程序根据 adapter 声明的字段约束生成一次(当前支持 UUID 与有界不透明文本);文本约束同时携带长度和允许字符集,而不是把某一种 ID 格式硬编码在生成器内部。它不会显示为用户输入项,取消确认、数据库失败都保持同一个值。无法声明安全格式时,Quick Add 会直接阻断,不会退回裸 ID 输入。声明外键只打开父记录选择器、永不自行生成;声明过枚举的 user 字段(Postgres 枚举类型、MySQL `ENUM(...)`)不再接受自由文本,`⏎` 只从合法值中选择——非法值根本进不了数据库(MySQL 宽松模式会把非法 ENUM 静默写成 `''`)。其余字段校验失败跳到准确字段。当前只为 SQL 表开启;MongoDB/Redis 要等类型化输入契约能安全保留 BSON/Redis value kind 后再放行。

**父记录选择器(Quick Add / Ask AI 澄清共用)**

| 键 | 作用 |
|----|------|
| `↑` / `↓` · `k` / `j` | 移动父记录 |
| `/` | 按人类可读展示字段搜索 |
| `n` / `p` | 下 / 上一页 |
| `⏎` | 绑定所选记录的声明键 |
| `esc` | 不选择返回(搜索中先取消搜索) |

**枚举值选择器(Quick Add)**

| 键 | 作用 |
|----|------|
| (直接输入) | 边打边过滤合法值(大小写不敏感的子串匹配,字母全部进入过滤器) |
| `↑` / `↓` | 在匹配值之间移动 |
| `⏎` | 采用高亮值并回到字段表单 |
| `esc` | 保留原值回到字段表单 |

**SQL 编辑器**

打开表或视图后，按 `:` 直接输入 `WHERE id = 1`，编辑器会补全当前表的列名，执行时自动补上 `SELECT * FROM 当前表`。再次输入 `WHERE` 可以换条件。查询结果只读，历史记录保存完整 SQL。需要限制行数时请自行加上 `LIMIT`。执行其他完整 SQL 后，要重新打开表或视图才能使用简写。

| 键 | 作用 |
|----|------|
| `⏎` | 有候选时接受当前候选;无候选时运行查询 |
| `⇧⏎` | 插入换行——编写多行 SQL |
| `tab` / `⇧tab` | 选择下 / 上一个补全候选;无候选时切换面板 |
| `^P` / `^N` | 上 / 下一条历史 |
| `^T` | 开关 schema 感知补全 |
| `^G` | 从自然语言生成 SQL(`esc` 或点击任一面板/SQL 编辑区退出输入;`esc` 可取消生成) |
| `^F` | 用 AI 修复失败的 SQL——语句 + 数据库报错发给 provider,改写结果填入编辑器供审查(失败后可用的 ^F) |
| `↑` / `↓`(Ask AI) | 召回上一条 / 下一条已提交 prompt(仅存内存,切换连接后清空) |
| `^C` | 清空草稿 |
| `esc` | 先关闭可见补全,再次按下回到结果网格;查询运行中则取消查询并保留原网格 |

**确认弹窗**

| 键 | 作用 |
|----|------|
| `y` | 应用待执行的写操作 / 执行导出 |
| `n` | 取消 |
| `f` | 循环导出格式(CSV / JSON / SQL)——仅导出确认 |
| `j` / `k` · `↑` / `↓` | 滚动长语句或详情 |

**单元格检查器**

| 键 | 作用 |
|----|------|
| `j` / `k` · `↑` / `↓` | 滚动值 |
| `g` / `G` | 跳到首 / 尾行 |
| `e` | 就地编辑该单元格 |
| `y` | 复制完整值到剪贴板 |
| `q` / `esc` / `⏎` | 关闭 |

适配器明确声明为时间点的值（如 Postgres `timestamptz`、MySQL `TIMESTAMP`、MongoDB `Date`）先显示数据库原值，再用圆括号附加本机当地时间。无偏移量的 `timestamp` / `DATETIME`、`DATE` 与 `TIME` 不会被擅自赋予时区；编辑与剪贴板复制始终只使用原值。

**引用值与 Redis 集合**

`⏎` 查看一个值，`v` 查看整条记录，两者共用同一内容读取流程。Redis 预览在进入任一检查器前都先解析为真实内容：String 保持文本，Hash 转为 JSON 对象，List/Set 转为 JSON 数组，ZSet 转为 `{ member, score }` 数组。原始字符串和 score 文本保持不变，不猜测嵌套 JSON 或数字类型。没有额外的 Redis 导航模式，滚动、复制、关闭沿用原检查器键位。

引用内容目前只读。网格预览上的 `y` 先打开值；完整值或记录中的 `y` 复制解析后的内容。Redis 查看最多展示 100 个集合成员、64 KiB 文本；扫描未结束或发生截断时明确标记 `TRUNCATED`，不能作为完整值或整行复制。键列表导出仍是列表预览，不是 Redis 全量转储。

**记录检查器**

| 键 | 作用 |
|----|------|
| `j` / `k` · `↑` / `↓` | 滚动纵向展开的记录 |
| `g` / `G` | 跳到记录顶部 / 底部 |
| `y` | 将冻结记录复制为无损 JSON |
| `q` / `esc` / `⏎` | 关闭 |

在结果网格按 `v` 会读取所选记录中的引用值,并按结果中的原始顺序展示全部字段。JOIN 产生的重名列按序号分别保留;`NULL`、空字符串、JSON 与二进制预览明确区分。按小写 `y` 会复制两空格缩进的 `{ "fields": [{ "name": "id", "value": 1 }] }` JSON,因此列顺序与重名列都不会丢失;声明为 JSON 的字段保持嵌套结构,大整数与二进制沿用 JSON 导出的安全字符串表示,时间字段使用数据库原值而不包含本地时间注解。大写 `Y` 保留未绑定。它只读,同时适用于表浏览和任意查询结果;已经加载的值不额外访问数据库。

**新建 / 编辑连接表单**

| 键 | 作用 |
|----|------|
| `↑` / `↓` | 在驱动与字段间移动 |
| `←` / `→` | 切换驱动(在 Driver 行) |
| `^R` | 显示 / 隐藏密码 |
| `^Y` | 复制连接 URL，包含被遮挡的密码 |
| `^T` | 测试连接(不保存) |
| `⏎` | 保存连接 |
| `esc` | 取消 |

点击 **Copy URL** 或按 `^Y` 复制当前表单的连接地址，弹窗保持打开，不保存修改。**密码即使显示为圆点也会复制到系统剪贴板**，编辑已有连接时请先等待密码加载完成。SSH 连接只复制数据库端地址，SQLite 文件复制为绝对路径的 `file://` URL。

Redis 连接使用 RESP2，兼容不支持 `HELLO` 的旧版服务端及仅密码认证。DB 索引从 0 开始，上限由服务端决定，不固定为 0–15。

数据库在跳板机后面时,在 **SSH** 行填 `user@host[:port]`(或 `~/.ssh/config` 里的 Host 别名),**SSH key** 行可选填私钥路径——详见下方「SSH 隧道」。

## ⚙️ 配置

均位于 `~/.config/lazysql/`:

| 文件 | 内容 |
|------|------|
| `connections.yml` | 连接配置,**不含密码**,可手动编辑 |
| `secrets.json` | 密码(`chmod 600`) |
| `config.yml` | 应用设置(含 NL→SQL 的 `llm:` 块) |
| `history.json` | 每个连接的 SQL 历史(各上限 100 条) |

密码默认存 `secrets.json`;macOS 上设 `LAZYSQL_SECRETS=keychain` 改用系统钥匙串(零 native 依赖)。

### SSH 隧道

给连接加一个 `ssh:` 块(或在 in-TUI 表单里填 SSH 行),即可穿过跳板机连数据库。lazysql 调用系统 `ssh` 做本地端口转发,所以 `~/.ssh/config`、密钥和 agent 全部生效——`host` 可以直接写 config 里的 Host 别名:

```yaml
connections:
  - id: prod
    name: prod
    driver: postgres
    options:
      host: db.internal        # 从跳板机视角的地址
      port: 5432
      user: app
      database: app
    ssh:
      host: bastion.example.com   # 或 ~/.ssh/config 的 Host 别名
      user: ubuntu                # 可选
      port: 22                    # 可选
      keyFile: ~/.ssh/id_ed25519  # 可选(-i);agent/config 里的密钥无需填
```

适用于 PostgreSQL / MySQL / MongoDB / Redis,且仅支持离散的 `host`/`port` 选项——`url`/`connectionString` 形式无法走隧道(URL 内嵌的 host 无法改写)。认证**仅支持 key/agent**:TUI 独占终端,SSH 的交互式密码提示无法应答(强制 `BatchMode`,需要提示的连接会快速失败并带回 ssh 的报错,而不是挂住)。

走隧道的 MongoDB 连接会自动固定 `directConnection=true`——副本集成员的真实地址只在隧道对端可达。SSH 链路死掉时,keepalive 会让 ssh 在约 90 秒内自行退出,而不是端着一个不通的转发;按 `r` 重连即可。

### NL→SQL(LLM)

**接着当前查询提问**。执行 `WHERE status = 'paid'` 后，可以按 `^G` 输入「按金额降序」，在保留筛选条件的基础上调整排序。提交问题时，lazysql 会把 SQL 草稿发给模型服务。草稿为空时发送当前结果对应的 SQL，包括浏览表时的查询。SQL 中的字面值和注释会一并发送，结果行和提问历史不会随查询发送。

provider 经 `SqlGenerator` 端口隔离;**不配密钥则 `^G` 静默关闭**。可在 `config.yml` 固定,或用环境变量临时覆盖(env 优先)。**API key 只从环境读,绝不写入 config.yml。**

**INSERT 存在外部依赖时**:lazysql 不允许模型发明外键 placeholder,也不允许用任意 `LIMIT 1` 猜父记录。生成器会返回结构化澄清请求;用户按可读标签选择父记录后,程序把声明过的真实键值交回同一个生成器,最终 SQL 仍只填入编辑器审阅,整个澄清过程不执行 SQL。大库中当前表及外键邻居会优先于全局列加载上限;按需补表也同时补回声明关系,不会只拿到列却丢失外键。

**SQL 运行失败时**:无论语句来自 AI 还是手写,按 `^F` 都只把该次失败的语句**和数据库报错原文**发给模型,不会借用 Ask AI 历史里的无关 prompt。改写结果只填入编辑器供审查,绝不自动执行。每次按键发起一次有上限的修复请求,系统不自动重试;若你审阅并再次执行后数据库仍拒绝,新的失败会再次启用 `^F`。报错可能含数据值,只有显式按下 `^F` 才会外发。

`config.yml`:

```yaml
llm:
  provider: alibaba        # anthropic | alibaba | openai | deepseek
  model: qwen3.7-plus      # 可选,覆盖默认模型
  # baseUrl: https://...   # 可选,覆盖默认 base URL(如海外节点)
```

| Provider | id | API key 环境变量 | 默认模型 |
|----------|----|------------------|----------|
| Alibaba Cloud(Qwen) | `alibaba` | `DASHSCOPE_API_KEY` | `qwen3.7-plus` |
| OpenAI | `openai` | `OPENAI_API_KEY` | `gpt-4o` |
| DeepSeek | `deepseek` | `DEEPSEEK_API_KEY` | `deepseek-chat` |
| Anthropic(Claude) | `anthropic` | `ANTHROPIC_API_KEY` | `claude-opus-4-8` |

未显式指定 `provider` 时,按「哪个 API key 存在」自动探测(Qwen 优先、Anthropic 最后)。每次运行还可用 `LAZYSQL_LLM_PROVIDER` / `LAZYSQL_LLM_MODEL` / `LAZYSQL_LLM_BASE_URL` 覆盖。

```bash
export DASHSCOPE_API_KEY=sk-xxx && lazysql              # 默认 Qwen
ANTHROPIC_API_KEY=sk-ant-xxx LAZYSQL_LLM_PROVIDER=anthropic lazysql  # 临时切 Claude
```

## 🏗️ 架构

**技术栈**:`TypeScript(strict)` · `Bun` · `OpenTUI`(`@opentui/react` + React 19)· `Zustand` · `yaml`。LLM 经 `@anthropic-ai/sdk` + 任意 OpenAI 兼容后端(Qwen / OpenAI / DeepSeek)。

**Clean / Hexagonal** 分层,核心是**能力分段(capability-segmented)的 `DataSource` 端口**——UI 询问数据源「支持哪些能力」(`Queryable` / `Browsable` / `RowEditable` / `Transactional` / …)而非「是什么类型」,所以新增一个数据库 = 新增一个 adapter,核心零修改。跨层一律经 `Result<T,E>` + port 握手,内层永不依赖外层。

```
src/
  domain/         纯业务规则 / 实体 / 值对象(无 IO)
  application/    ports(出站接口)+ usecases(用例编排)
  adapters/       datasource · llm · persistence · clipboard(连真实 IO)
  presentation/   app · components · keymap · tree(TUI,单向数据流 + Zustand)
  shared/         跨层纯工具(如 Result)
```

设计的事实来源是 **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**;关键决策记录见 **[docs/adr/](docs/adr/)**(能力模型、TUI 框架、NL→SQL provider 策略、键位派发等)。

## 🛠️ 开发

> 需要 [Bun](https://bun.sh)。SQLite 用 Bun 内置的 `bun:sqlite`,无 native 依赖。

```bash
bun install        # 安装依赖
bun run seed       # 生成样例库 data/sample.db
bun start          # 从源码运行(「用法」里的启动参数同样适用,如 bun start <name>)
```

### 测试

```bash
bun run typecheck   # 严格类型检查
bun test            # 单元 + 当前可达的适配器契约 + 持久化 + 无头 TUI 集成
bun run test:contracts:live --down   # 自管四个真实库;任何契约 skip 都失败
bun run eval        # SQLite/PostgreSQL/MySQL NL→SQL 矩阵;不可达目标可跳过
bun run eval:full   # 开发者显式本地评测:需自己的 provider Key 和全部三个目标
bun run eval --update-baseline   # 全绿后替换所选方言各自的 baseline
```

`bun run eval` 是 prompt、schema 上下文、修复与方言改动的裁判:在 SQLite、PostgreSQL、MySQL 上跑真实 store → catalog → provider → database 链路;修复用例先取得目标数据库的真实报错,再调用与 `^F` 相同的 action。读语句比较执行结果;写语句在目标的真实事务里检查影响行数和版本化业务后置条件,随后回滚,不拿 SQL 子串当正确性。用例集在 `scripts/eval/cases.yaml`,只有真实语法差异才写分方言 gold。每个方言有独立 baseline,身份包含 provider/model、dialect,以及有序 schema + 全量夹具数据的 SHA-256。可比较时任何单例回归或总分下降都失败;不可比较时要求当前目标 100% 通过。baseline 格式错误直接失败,`--update-baseline` 只写入全绿运行。真实 provider 评测不进 `bun test`;`eval:full` 不允许缺 provider 或缺目标,只由拥有所需 API Key 的开发者显式在本地运行,绝不作为 CI 或发布前置条件。

本地「完成」的客观裁判是 `bun run typecheck && bun test` 全绿。每个数据源适配器都过共享契约(LSP 的可执行验收);普通测试在服务**不可达时自动跳过**,所以无 Docker 的机器仍可开发。CI 与发布要求更强的确定性证据:`test:contracts:live` 从 `docker-compose.test.yml` 启动并等待 PostgreSQL、MySQL、MongoDB、Redis,只跑真实库契约,JUnit 中出现一个 skip 也失败。构建或发布 lazysql 永远不要求用户的付费 LLM 凭据。

```bash
bun run test:contracts:live --down
```

贡献者请先读 **[CLAUDE.md](CLAUDE.md)**(工作守则:分层、命名、提交规范)与 **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**。提交走 Conventional Commits(`.githooks` + commitlint 强制),`bun install` 时 `prepare` 脚本会把 `core.hooksPath` 指向 `.githooks`。

## 📄 许可

[MIT](LICENSE) © yangwb
