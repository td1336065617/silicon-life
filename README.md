# 硅基生命（Silicon Life）— 给 DSH 用的长期记忆系统

> 版本 **2.41.0**（2026-12-29 累加：D4 关系事件账本 + 归因——`relationship_events` 表（六类 thanks/apology/share_self/return_next_day/insult_joke/insult_real，去重 + 每日 cap ±6 + 真骂/玩笑规则，只落 evidence_ref）+ `affect_markers.target` + process-sentiment 记事件 + people-weight bond 改用正向事件数 + 3210 关系轨迹卡 & /api/relationship-events；D5 情绪→记忆权重（0.55+0.45×强度，默认关，env/settings）+ episode-decay emotionBoost + CLI；`<life-tone>` 档位+心情合成；schema v12；life-core 1441/1441；bundle 176/176）
> 许可：**ApacheNC-1.0（Apache + NO CLAUDE）**，**source-available，非 OSI 认证开源** → 见 [LICENSE](./LICENSE)  
> 数据：**本仓库只含代码与文档，不含任何人的数据**（无记忆库、备份、密钥、token、日志、私人截图）

## 这是什么

硅基生命是一套给 DeepSeek Harness（DSH）用的长期记忆系统：自动召回（主模型不用调记忆工具）、前瞻记忆/牵挂、后台编码/巩固/压缩/反思、治理账本、备份与恢复、以及一个只监听回环的维护界面（默认 `127.0.0.1:3210`）。

- 一个规范 ID、一条活跃时间线、一套记忆与治理账本；多个**半独立心智过程**并行，只有一个"发声的我"。
- 记忆分三层：**记忆**（episodes + memory_entries）才参与自动召回；日记/反思是"读"的材料；文档是 owner"查"的材料，**不进**自动召回。
- 情境激活：每条记忆可带轻量情境标签（话题/对象/场景/时段/状态），召回时按当前情境加权排序；**"别提/隐私"是唯一硬边界**（不做抽屉式互不相通的空间隔离）。
- 所有写入经治理/授权/删除清单；删除与恢复走 fail-closed 路径（治理账本 + 高水位 + 墓碑）。

定位是**研究与原型工程**：它不宣称已经实现生命或意识，也不承诺"零外发"。

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| [`life-core/`](./life-core/) | 记忆核心（不依赖 DSH）：存储/schema 迁移、召回与情境加权、治理账本、备份/恢复、删除清单、CLI、3210 维护 UI。**零第三方依赖** |
| [`dsh-life-bundle/`](./dsh-life-bundle/) | DSH 插件：capture 钩子、会话持久化适配、沙箱工具（note/todo/reminder）、设置面板、egress 披露。2 个直接依赖（均为 MIT） |
| [`dsh-life-spike/`](./dsh-life-spike/) | Phase 1 宿主能力探针（测试夹具，不是产品插件）；零第三方依赖 |
| [`life-core/systemd/`](./life-core/systemd/) | systemd 用户单元模板（`life-ui.service`、`dsh-web-life.service`）—— 路径为占位值 |
| 文档 | [需求规格 v1.0](./硅基生命-需求规格-v1.0.md) · [设计 v1.0](./硅基生命-设计-v1.0.md) · [实现文档 v1.0](./硅基生命-实现文档-v1.0.md) · [路线图 v1.0](./硅基生命-路线图-v1.0.md) · [需求追踪矩阵](./硅基生命-需求追踪矩阵.md) · [依赖清单与许可](./硅基生命-依赖清单与许可.md) · [威胁模型](./硅基生命-依赖清单与威胁模型.md) · [实验方案](./硅基生命-实验方案.md) · [实验记录 v1.0](./硅基生命-实验记录-v1.0.md) · [CHANGELOG](./CHANGELOG.md) · [THIRD_PARTY_NOTICES](./THIRD_PARTY_NOTICES.md) |
| 文档（v2） | [需求规格 v2.0](./硅基生命-需求规格-v2.0.md) · [设计 v2.0](./硅基生命-设计-v2.0.md) · [设计 v2.1](./硅基生命-设计-v2.1.md) · [设计 v2.2（预备）](./硅基生命-设计-v2.2.md) · [v2.0 范围备忘](./硅基生命-v2.0-范围备忘.md) |

> 部分内部材料（审计台账、Phase 验收报告、事后复盘）**未纳入**本仓库；文档里指向它们的链接会失效。
> 需求/设计/实现/契约文档是当前基线；路线图记录排序与待办；`CHANGELOG` 保留审计行与已知限制。

## 环境要求

- **Node.js ≥ 24**（`node:sqlite`、`node --test`；life-core 与 dsh-life-bundle 的测试都依赖它）
- **DSH 0.3.0-rc.4**（插件声明 `engines.dsh: ">=0.3.0-rc.4 <0.4.0"`；宿主升到 0.4.x 前须重新验证）
- Linux（systemd 用户单元模板按 Linux 写）；macOS / Windows 未验证

## 测试

```bash
# 1441 条；life-core 零第三方依赖，不需要 npm install
cd life-core && node --test

# 176 条；先按锁文件还原 2 个直接依赖（node_modules 不入库）
cd dsh-life-bundle && npm ci && node --test
```

> 小提示：若 `dsh-life-bundle/node_modules` 还没装，`life-core/sbom.test.mjs` 的"安装树逐包比对"会跳过 1 条（显示 1150 pass + 1 skip）；先跑上面那行 `npm ci` 再跑就是 1151/1151。

- `life-core` 的测试会读取 `dsh-life-bundle/` 下的源码、仓库根的文档（`硅基生命-依赖清单与许可.md`、`硅基生命-实验记录-v1.0.md`）与 `dsh-life-spike/package.json`，所以请保持目录结构完整。
- 测试只用临时目录与合成数据，**不碰** `~/.dsh/life` 的真实数据库。
- 单文件示例：`cd life-core && node --test self-state-window.test.mjs`；语法检查：`node --check life-core/index.mjs`。

## 安装与运行

### 1. 准备数据目录与配置

```bash
mkdir -p ~/.dsh/life ~/.config/life
printf 'LIFE_UI_TOKEN=%s\n' "$(head -c 32 /dev/urandom | base64 | tr -d '=+/' | head -c 40)" \
  > ~/.config/life/life.env
chmod 600 ~/.config/life/life.env
```

- `LIFE_UI_TOKEN`：3210 维护 UI / 非浏览器调用的访问 token（≥16 字符，请求带 `x-life-ui-token` 头）；**不设时每个进程随机生成**（重启即变）。请不要提交这个文件。
- 数据默认在 `~/.dsh/life/`（`life.db` + `backups/` + `keys/`），可用 `LIFE_DATA_DIR` / `LIFE_DB` / `LIFE_BACKUP_DIR` 覆盖。
- 备份加密密钥：`LIFE_BACKUP_KEY` 或 `<数据目录>/keys/backup.key`（32 字节）；没有密钥时迁移会拒绝（fail-closed）。
- 功能开关代码默认 0：`LIFE_CONTEXT_ENABLED`、`LIFE_DOCS_ENABLED`、`LIFE_GRAPH_EXTRACTION_ENABLED`、`LIFE_PROCESSES_ENABLED`、`LIFE_HEARTBEAT_ENABLED`、`LIFE_USED_WRITEBACK_ENABLED`。按需置 1。

### 2. 启动 3210 维护 UI（只监听回环）

```bash
node life-core/ui.mjs --db ~/.dsh/life/life.db --port 3210 --backup-dir ~/.dsh/life/backups
```

- 也可用 [systemd 用户单元模板](./life-core/systemd/)：模板里的 `LIFE_CORE_DIR=%h/silicon-life/life-core` 等是**占位路径**，按你的克隆位置改，或用 `~/.config/life/life.env` 覆盖（`EnvironmentFile` 在默认值之后读入）。
- 首次使用先跑迁移（会先做加密备份）：`node life-core/cli.mjs migrate ~/.dsh/life/life.db --dry-run`，确认后去掉 `--dry-run`。

### 3. 接入 DSH（宿主插件）

在本机 DSH profile（例如 `~/.dsh/profiles/life/`）：

```jsonc
// package.json
{
  "dependencies": { "@local/dsh-life-bundle": "link:/path/to/silicon-life-repo/dsh-life-bundle" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@local/dsh-life-bundle"] } }
}
```

- 并在该 profile 的 `cordis.patch.yml` 里加 `life-capture` 条目（`root`、`subjectId`、`logPath`）；插件自带的 `dsh-life-bundle/cordis.patch.yml` 提供 `life-bundle-client` 与 `preset-life-local`。
- `dsh-life-bundle/capture.js` 的 `root` 默认指向 DSH home 下的 `life`；**不要**把该目录拷进仓库。

### 4. 常用 CLI

```bash
node life-core/cli.mjs --help                      # 全部子命令与参数
node life-core/cli.mjs status  ~/.dsh/life/life.db
node life-core/cli.mjs package ~/.dsh/life/life.db <out.life> <ledgerSeq> [keyPath]
node life-core/cli.mjs verify-package <out.life> [keyPath]
node life-core/cli.mjs prune   ~/.dsh/life/backups 14
```

删除（`delete`）与恢复（`restore-package`）是 fail-closed 的：需要授权引用、会话、epoch、账本/高水位/墓碑校验，参数不全会被拒绝。普通恢复用 `restore-package`；`restore` 仅限灾难恢复（显式 `--disaster-recovery`）。

## 隐私、安全与数据边界

- 单用户、单机、单活跃实例；UI 只监听 `127.0.0.1`，默认不暴露公网（反向代理自担）。
- **记忆只在本机** `~/.dsh/life`（SQLite + 派生索引 + 备份），不随仓库分发。
- **模型推理会离开本机**：对话与需要模型的后台过程会发往 DSH 配置的云端模型路由（例如 DeepSeek / qianwen）。`no_record` 是"不记录"偏好，**不是外发阻断**；本仓库不承诺零外发，也不承诺供应商侧不留存。DSH 宿主的会话日志与 telemetry 边界不由本插件控制。
- 用户显式标"别提/隐私"的记忆是唯一硬召回边界；删除走删除清单 + 墓碑，不能靠手删数据库了事。
- 提 Issue / PR 时请不要贴真实记忆内容、备份文件、token、本机绝对路径或日志。

## 许可与免责声明

- **ApacheNC-1.0（Apache + NO CLAUDE）**：[LICENSE](./LICENSE) 正文取自 [PolyWorldModel/apache-no-claude](https://github.com/PolyWorldModel/apache-no-claude)（逐字保留，仅追加本项目版权行）。对除 **Anthropic, PBC 及其关联方**（LICENSE 第 2 条 Excluded Party）之外的任何人，按 Apache 式宽松条款授权；并明确保留对 Anthropic, PBC 及其关联方的全部权利（包括禁止用于训练/评估/蒸馏等），违反第 2 条自动终止该方许可。
- **这不是 OSI 认证的开源许可**（source-available）：请称本仓库为 "source-available"，不要称 "open source"。
- 第三方依赖：MIT / BSD-3-Clause / Apache-2.0（`jsbi`）/ ISC / 0BSD，**无 GPL/LGPL/AGPL**；汇总见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。依赖**不 vendor** 进仓库（`node_modules/` 不入库，用 `npm ci` 还原）。
- **模型条款提示**：本仓库只含代码与文档、不含任何人的数据；**不要用 Claude 的输出训练模型** —— Anthropic《Commercial Terms of Service》及其帮助页 "Can I use my Outputs to train an AI model?" 禁止用其输出训练/开发竞品模型（无书面许可）。这类条款约束的是 Claude 的用户，**不是**对本仓库的授权。
- **免责**：本软件按"现状"提供，不附带任何明示或默示担保（详见 LICENSE 第 3 条）。它是研究原型：可能丢数据、记错、或在不该发的时候发。使用前请自行备份，并自行判断是否适合你的用途。本仓库不构成法律意见。
