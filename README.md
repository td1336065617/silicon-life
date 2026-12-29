# 硅基生命

> 给 DeepSeek Harness（DSH）用的长期记忆：它会记得你，也会自己慢慢整理。

| 项目 | 当前信息 |
| --- | --- |
| 版本 | `2.58.0` |
| 需要 | Node.js ≥ 24、DeepSeek Harness `0.3.0-rc.4` |
| 数据 | 只留在你的本机 `~/.dsh/life/`，不随仓库分发 |
| 维护界面 | 3210 端口，只监听回环（`http://127.0.0.1:3210`） |
| 许可 | ApacheNC-1.0（source-available，不是 OSI 认证的开源许可） |

## 它是什么

一套挂在 DSH 旁边的记忆系统。每轮对话前，它会自己想起之前相关的旧事，不用主模型去调一个「查记忆」的工具；平时安安静静地整理、写日记、记住还没做完的牵挂。

记忆只分三层，各自干各自的事：

- **记忆**（对话原文、事实条目）参与自动召回；
- **日记 / 反思**是它自己读的材料，不直接塞进对话；
- **文档**是你放进去、让它需要时查的材料，也不参与自动召回。

## 它能做什么

| 方面 | 现在能做的事 |
| --- | --- |
| 自动想起 | 每轮对话前自己召回相关的旧事；带时间窗、实体线索、最近用过的记得更牢；最近聊过的会稍微让位，不总说同一件事 |
| 回忆的层次 | 原文和「总结 / 经验」两层：问细节给原话，问教训给总结；每条回忆前面带一小行「什么时候 · 在哪 · 在做什么」 |
| 牵挂 | 记住还没做完的事、答应过的话；该开口的时候提醒，而不是没完没了地刷 |
| 后台整理 | 安静的时候编码、巩固、压缩、反思，写日记 |
| 人物与关系 | 人物档案（称呼、关系、档位、备注）；关系事件与印象；第一次见到新的人会自动建档，不重要的旧卡会被忘掉 |
| 心情与状态 | 心情分核心 / 当下两层，会随时间淡化；状态会随经历变化；3210 的「此刻的她」一屏能看 |
| 关联图谱 | 人物、物品、地点、事件、项目、组织、话题七类实体和它们之间的关系；另有以「我」为中心的「我的关系」 |
| 治理与备份 | 写入有授权和审计记录；删除走删除清单和墓碑；导出 / 导入 / 加密备份 / 恢复 |
| 维护界面 | 3210 页：概览（此刻的她）、记忆库、日记时间线、人设与人物档案、关联图谱、授权管理、维护与备份、文档资料 |

## 快速开始

需要 Node.js ≥ 24、DSH `0.3.0-rc.4`，Linux 下验证过（macOS / Windows 未验证）。

1. **建数据目录和 token**

```bash
mkdir -p ~/.dsh/life ~/.config/life
printf 'LIFE_UI_TOKEN=%s\n' "$(head -c 32 /dev/urandom | base64 | tr -d '=+/' | head -c 40)" \
  > ~/.config/life/life.env
chmod 600 ~/.config/life/life.env
```

数据默认在 `~/.dsh/life/`（`life.db`、`backups/`、`keys/`），可用 `LIFE_DATA_DIR` / `LIFE_DB` / `LIFE_BACKUP_DIR` 改位置。备份要 32 字节密钥（`LIFE_BACKUP_KEY` 或 `<数据目录>/keys/backup.key`），没有密钥时迁移会拒绝。

2. **首次迁移**（先做一份加密备份）

```bash
node life-core/cli.mjs migrate ~/.dsh/life/life.db --dry-run
node life-core/cli.mjs migrate ~/.dsh/life/life.db
```

3. **打开 3210 维护页**（只监听本机）

```bash
node life-core/ui.mjs --db ~/.dsh/life/life.db --port 3210 --backup-dir ~/.dsh/life/backups
```

也可以用 `life-core/systemd/` 里的用户单元模板（里面的路径是占位值，按你的克隆位置改，或用 `~/.config/life/life.env` 覆盖）。

4. **接到 DSH**

在 DSH profile（比如 `~/.dsh/profiles/life/`）里把 `dsh-life-bundle` 加进 `package.json` 的依赖和 `dsh.profile.bundles`，再在 `cordis.patch.yml` 里加上 `life-capture` 条目（`root`、`subjectId`、`logPath`）。插件自带 `dsh-life-bundle/cordis.patch.yml`，里面有 `life-bundle-client` 和 `preset-life-local`。

功能开关默认是关的，按需打开：`LIFE_CONTEXT_ENABLED`、`LIFE_DOCS_ENABLED`、`LIFE_GRAPH_EXTRACTION_ENABLED`、`LIFE_PROCESSES_ENABLED`、`LIFE_HEARTBEAT_ENABLED`、`LIFE_USED_WRITEBACK_ENABLED`。

> 更细的安装、配置、接口与数据格式看 [实现文档 v1.0](./硅基生命-实现文档-v1.0.md) 和各版设计文档；全部命令看 `node life-core/cli.mjs --help`。

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| [`life-core/`](./life-core/) | 记忆核心，不依赖 DSH：存储与迁移、召回、治理账本、备份恢复、删除清单、CLI、3210 维护页 |
| [`dsh-life-bundle/`](./dsh-life-bundle/) | DSH 插件：capture 钩子、会话适配、沙箱小工具（note / todo / reminder）、设置面板、外发披露 |
| [`dsh-life-spike/`](./dsh-life-spike/) | 早期的宿主能力探针，只作测试夹具，不是产品插件 |
| [`life-core/systemd/`](./life-core/systemd/) | systemd 用户单元模板（`life-ui.service`、`dsh-web-life.service`），路径是占位值 |
| 文档 | 需求、设计、实现、路线图、需求追踪矩阵、依赖清单与威胁模型、实验记录、[CHANGELOG](./CHANGELOG.md)、[更早的更新日志](./CHANGELOG_ARCHIVE.md) |

`life-core` 不依赖第三方包；`dsh-life-bundle` 只有两个直接依赖（都是 MIT），用 `npm ci` 还原，`node_modules/` 不进仓库。

## 隐私、安全与数据边界

- 单用户、单机、单活跃实例；3210 只监听 `127.0.0.1`，默认不暴露公网（要反向代理请自己负责）。
- **记忆只在本机**：`~/.dsh/life/` 下的 SQLite 和派生索引、备份都在你手里，不随仓库分发。
- **模型推理会离开本机**：对话和需要模型的后台过程会发往 DSH 所配置的云端模型路由（比如 DeepSeek / qianwen）。`no_record` 是「不记录」的偏好，**不是外发阻断**；本仓库不承诺零外发，也不承诺供应商那边不留存。DSH 宿主的会话日志和 telemetry 边界不归这个插件管。
- 你明确标了「别提 / 隐私」的记忆是唯一的硬召回边界。
- 删除不是手删数据库：走删除清单 + 墓碑 + 治理账本；恢复走校验路径，参数不全会直接拒绝。
- 提 Issue / PR 时请不要贴真实记忆内容、备份文件、token、本机绝对路径或日志。

## 诚实说明

这是一个研究原型，不是成熟产品：

- 它不宣称实现了生命或意识，只是把「记忆、心情、关系、牵挂」这些事认真做了出来。
- 它可能会丢数据、记错事、在该安静的时候说话；重要数据请自己备份，也请自己判断它适不适合你。
- 部分内部材料（审计台账、验收报告、复盘）不在仓库里，文档里指向它们的链接会失效；发版的审计与测试记录只记在内部台账，[更新日志](./CHANGELOG.md) 里只写你能看到的变化。

## 测试

```bash
cd life-core && node --test          # 核心测试，零第三方依赖，不需要 npm install
cd dsh-life-bundle && npm ci && node --test
```

测试只用临时目录和合成数据，不碰 `~/.dsh/life` 的真实数据库。单文件：`cd life-core && node --test self-state-window.test.mjs`。

## 文档

- 需求规格：[v1.0](./硅基生命-需求规格-v1.0.md) · [v2.0](./硅基生命-需求规格-v2.0.md)
- 设计：[v1.0](./硅基生命-设计-v1.0.md) · [v2.0](./硅基生命-设计-v2.0.md) · 之后每个版本各有一份《设计 v2.x》
- 实现文档：[v1.0](./硅基生命-实现文档-v1.0.md) · [路线图 v1.0](./硅基生命-路线图-v1.0.md) · [需求追踪矩阵](./硅基生命-需求追踪矩阵.md)
- 依赖与安全：[依赖清单与许可](./硅基生命-依赖清单与许可.md) · [威胁模型](./硅基生命-依赖清单与威胁模型.md) · [THIRD_PARTY_NOTICES](./THIRD_PARTY_NOTICES.md)
- 实验：[实验方案](./硅基生命-实验方案.md) · [实验记录 v1.0](./硅基生命-实验记录-v1.0.md)
- 更新：[CHANGELOG](./CHANGELOG.md) · [更早版本归档](./CHANGELOG_ARCHIVE.md)

> 需求 / 设计 / 实现文档是当前基线；路线图记录排序与待办。

## 许可与免责声明

- **ApacheNC-1.0（Apache + NO CLAUDE）**：[LICENSE](./LICENSE) 正文取自 [PolyWorldModel/apache-no-claude](https://github.com/PolyWorldModel/apache-no-claude)（逐字保留，仅追加本项目版权行）。对除 **Anthropic, PBC 及其关联方**（LICENSE 第 2 条 Excluded Party）之外的任何人，按 Apache 式宽松条款授权；并明确保留对 Anthropic, PBC 及其关联方的全部权利（包括禁止用于训练 / 评估 / 蒸馏等），违反第 2 条自动终止该方许可。
- **这不是 OSI 认证的开源许可**（source-available）：请称本仓库为 "source-available"，不要称 "open source"。
- 第三方依赖：MIT / BSD-3-Clause / Apache-2.0（`jsbi`）/ ISC / 0BSD，**无 GPL / LGPL / AGPL**；汇总见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
- **模型条款提示**：本仓库只含代码与文档、不含任何人的数据；**不要用 Claude 的输出训练模型** —— Anthropic《Commercial Terms of Service》及其帮助页 "Can I use my Outputs to train an AI model?" 禁止用其输出训练 / 开发竞品模型（无书面许可）。这类条款约束的是 Claude 的用户，**不是**对本仓库的授权。
- **免责**：本软件按「现状」提供，不附带任何明示或默示担保（详见 LICENSE 第 3 条）。它是研究原型：可能丢数据、记错、或在不该发的时候发。使用前请自行备份，并自行判断是否适合你的用途。本仓库不构成法律意见。
