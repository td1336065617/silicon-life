# 第三方依赖与许可（THIRD_PARTY_NOTICES）

本文件列出 `dsh-life-bundle` 锁定的第三方依赖及其许可（数据来自 `dsh-life-bundle/package-lock.json`，
生成日期 2026-12-27；`npm ci` 安装的就是这些版本）。`life-core` 与 `dsh-life-spike` **零第三方依赖**
（只用 Node 内置模块，如 `node:sqlite`）。

- 许可分布：MIT × 50、BSD-3-Clause × 6、ISC × 1、Apache-2.0 × 1、0BSD × 1
- 本仓库**不 vendor** 第三方代码：`node_modules/` 被 .gitignore 排除，由 `npm ci` 在本地还原。
- 无 GPL / LGPL / AGPL 等 copyleft 许可；均为宽松许可（MIT / BSD-3-Clause / Apache-2.0 / ISC / 0BSD）。
- `jsbi` 为 Apache-2.0：再分发其代码时须保留其版权与许可声明；其余依赖再分发时按其许可保留声明。
  实际分发构建产物时，应把相应依赖的 LICENSE 文本一并附上（本文件只做汇总，不替代许可原文）。

## 与 ApacheNC-1.0 的兼容判断

ApacheNC-1.0 对非 Excluded Party 按 Apache 式宽松条款授权；上述宽松依赖只要求保留版权/许可声明，
不要求衍生作品采用相同许可，也不含针对 Anthropic 的歧视性条款，因此与本仓库的许可**兼容**
（可与之组合分发；`jsbi` 的 Apache-2.0 许可另有 NOTICE 保留义务）。这只适用于本仓库**自己**的代码；
第三方依赖各自仍按其原许可授权，不受本仓库 LICENSE 第 2 条约束。

| 包 | 版本 | 许可 | 备注 |
| --- | --- | --- | --- |
| `@deepseek-ai/cordis` | 4.2.1 | MIT | runtime |
| `@deepseek-ai/cosmokit` | 1.10.1 | MIT | runtime |
| `@deepseek-ai/dsh-agent` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-attachment` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-brand` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-commands` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-compaction` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-compaction-image-offload` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-error` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-llm` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-scope` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-session` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-session-data` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-session-format` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-session-format-catalog` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-session-format-v0-to-v1` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-session-format-v1-to-v2` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-session-format-v2-to-v3` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-session-format-v3-to-v4` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-session-persistence` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-session-persistence-jsonl` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-session-projection` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-session-store` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-system-prompt` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-timeout` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-typert-protocol` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-util-crypto` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-util-time` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/dsh-util-values` | 0.3.0-rc.4 | MIT | runtime |
| `@deepseek-ai/node-addon-system` | 0.1.2 | BSD-3-Clause | runtime |
| `@deepseek-ai/node-addon-system-darwin-arm64` | 0.1.2 | BSD-3-Clause | optional / 平台相关 |
| `@deepseek-ai/node-addon-system-darwin-x64` | 0.1.2 | BSD-3-Clause | optional / 平台相关 |
| `@deepseek-ai/node-addon-system-linux-arm64` | 0.1.2 | BSD-3-Clause | optional / 平台相关 |
| `@deepseek-ai/node-addon-system-linux-x64` | 0.1.2 | BSD-3-Clause | optional / 平台相关 |
| `@deepseek-ai/schemastery` | 3.20.1 | MIT | runtime |
| `@js-temporal/polyfill` | 0.5.1 | ISC | runtime |
| `@koromix/koffi-darwin-arm64` | 3.1.1 | MIT | optional / 平台相关 |
| `@koromix/koffi-darwin-x64` | 3.1.1 | MIT | optional / 平台相关 |
| `@koromix/koffi-freebsd-arm64` | 3.1.1 | MIT | optional / 平台相关 |
| `@koromix/koffi-freebsd-ia32` | 3.1.1 | MIT | optional / 平台相关 |
| `@koromix/koffi-freebsd-x64` | 3.1.1 | MIT | optional / 平台相关 |
| `@koromix/koffi-linux-arm64` | 3.1.1 | MIT | optional / 平台相关 |
| `@koromix/koffi-linux-ia32` | 3.1.1 | MIT | optional / 平台相关 |
| `@koromix/koffi-linux-loong64` | 3.1.1 | MIT | optional / 平台相关 |
| `@koromix/koffi-linux-riscv64` | 3.1.1 | MIT | optional / 平台相关 |
| `@koromix/koffi-linux-x64` | 3.1.1 | MIT | optional / 平台相关 |
| `@koromix/koffi-openbsd-ia32` | 3.1.1 | MIT | optional / 平台相关 |
| `@koromix/koffi-openbsd-x64` | 3.1.1 | MIT | optional / 平台相关 |
| `@koromix/koffi-win32-arm64` | 3.1.1 | MIT | optional / 平台相关 |
| `@koromix/koffi-win32-ia32` | 3.1.1 | MIT | optional / 平台相关 |
| `@koromix/koffi-win32-x64` | 3.1.1 | MIT | optional / 平台相关 |
| `@standard-schema/spec` | 1.1.0 | MIT | runtime |
| `jsbi` | 4.3.2 | Apache-2.0 | runtime |
| `koffi` | 3.1.1 | MIT | runtime |
| `p-limit` | 7.3.3 | MIT | runtime |
| `rrule` | 2.8.1 | BSD-3-Clause | runtime |
| `tslib` | 2.9.1 | 0BSD | runtime |
| `yocto-queue` | 1.2.2 | MIT | runtime |
| `zod` | 4.6.6 | MIT | runtime |

> 注：表中含 lockfile 里所有平台相关的 optional 条目；实际安装到本机 `node_modules` 的是其中
> 当前平台需要的那部分（Linux x64 实装 42 个）。许可字段取自 lockfile / package.json 的 `license`，
> 未逐包核对 LICENSE 正文（见《硅基生命-依赖清单与许可.md》§10）。
