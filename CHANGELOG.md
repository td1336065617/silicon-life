# 硅基生命 CHANGELOG

## [2.55.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1507/1507（*.test.mjs 口径；默认发现 1509）、bundle 187/187）

### 改了什么（用户反馈：3210 webUI 过于极简风）
- **设计 token**（`ui.mjs` `<style>` 尾部）：字号阶梯 `--font-xs..2xl`、间距 `--space-1..6`、圆角、阴影三层、焦点环 `--ring`、鲸鱼蓝主色 `--whale/-2/-soft`、7 类实体色 `--ent-*`（+ `-soft`）；`prefers-color-scheme:dark` 覆盖 whale/shadow/soft 色；SVG 图 `.g-*` 填充改用 `var(--ent-*)`。
- **组件样式**：卡片 hover 抬升 + `.card-head h2::before` 渐变竖条；按钮圆角/hover 上浮/disabled/主按钮渐变/焦点环；`input[type=search]` 补样式；`select`/`textarea` 圆角统一；`.empty` 虚线卡 + `◦` 字形；`.life-table th` sticky；`.flash` 左侧强调条；统一 `:focus-visible` 规则。
- **页签图标**：`UI_TAB_ICON_PATHS` + `tabIcon()`（9 个内联 SVG，`aria-hidden`）；7 个静态页签 + docs/graph 页签都带图标；`.tab` 改 inline-flex + active 下划线指示条；`.main-tabs` 不换行 + 横向滚动。
- **概览 KPI 数值卡**：新 `card-kpi` + `.kpi-grid` 5 张（人物 / 记忆 / 实体 / 关系事件 / 此刻心情），`loadNow` 新增只读 `getJson('/api/graph')`、`getJson('/api/status')`（失败静默 null），`renderNow` 写 `kpiPeople/kpiMemories/kpiEntities/kpiEvents/kpiMood`；不新增 API、不显示原文、不写库。
- **i18n**：新键 ui.1222–1233（zh+en；页面模板 `tr()` 键，不进 `CLIENT_I18N_KEYS`）。

### 测试
- 新 `life-core/v255-ui-visual.test.mjs` 3 条（token/深色/reduced-motion/`[hidden]`；served 页：图标数==页签数、KPI id/class、`loadNow` 拉 graph/status、`focus-visible`；KPI 键 zh+en）。
- 反向验证 4 处：`.g-thing` 回退硬编码 / 去掉 overview 图标 / `loadNow` 不拉 graph / `kpiPeople` id 改坏 → 各 1 红；恢复全绿。
- life-core `node --test *.test.mjs` **1507/1507**（默认发现 1509/1509）、bundle **187/187**。（注：默认发现并行跑时曾有一次既有 restore-package 测试 409 vs 200 偶发，单文件跑与重跑默认均通过。）

### 文档 / 部署
- 设计《硅基生命-设计-v2.55.md》；白名单加 v2.55；两包 package.json 2.55.0；工作区 README 状态行更新。
- 仅 3210 UI → **life-ui restart 生效**；**不需要 DSH 重启**；无 schema 变更（仍 v15）；不动 live 契约 v15、owner people 行。

## [2.54.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1504/1504（*.test.mjs 口径；默认发现 1506）、bundle 187/187）

### 改了什么（用户反馈：关系区 webUI 太简陋；表格没表头；关系网节点怪、连线没描述、点了不展开人物卡；其他表格也要重做）
- **统一的带表头表格**：新 helper `lifeTable` + `.life-table` / `.table-wrap` 样式（overflow-x auto、表头、斑马纹、行 hover、数字等宽、`th scope=col`）；空表返回 `.empty` 空态。
- **「我的关系」四张表**：人物（人物/称呼/关系/档位/备注（稳定 · 近期）/事件数/操作）、喜好（喜好/置信度/相关物品卡）、关系印象（对象/摘要/依据数/需复核）、关系事件（日期/人物/类型/加减分/来源）；每段标题带条目数徽章。
- **「此刻的她」关系块**改成 人物 | 档位 | 关系 | 最近事件 表；**人设设定 → 关系轨迹**改成 日期 | 人物 | 类型 | 加减分 | 来源 表。
- **关系网（世界图 + 径向）**：节点加名字标签、r+12 透明热区、hover 高亮；边中点写关系名（`gedge-label`；>30 条边时 hover 才亮）；**点人物节点展开完整人物卡**（称呼/关系/档位/备注/稳定/近期/最近见到/事件 + 查看人物档案按钮）；径向物品节点展开物品卡；新增 `selfRelationsDetail` 容器；键盘 Enter/Space 也能点。
- i18n：新键 ui.1202–1221（zh+en）；`CLIENT_I18N_KEYS` 加 1202–1220；移除不再被 `T()` 引用的旧键 ui.1146/1160/1161/1174。

### 测试
- 新 `life-core/v254-relations-ui.test.mjs` 5 条；life-core `node --test *.test.mjs` **1504/1504**（默认发现 1506）；bundle **187/187**。
- 反向验证 3 处：去 `el('thead')` / 世界图去 `gedge-label` / 去掉人物卡展开 → 各 1 红；恢复全绿。

### 文档 / 部署
- 设计《硅基生命-设计-v2.54.md》；白名单加 v2.54；两包 package.json 2.54.0；工作区 README 状态行更新。
- 同步扫描补漏：v2.53 两个测试里的 工作区真实路径了，改成占位 `/home/alice/...`（未跟踪文件上次扫描看不到，这次被拦下）。
- 仅 3210 UI → **life-ui restart 生效**；**不需要 DSH 重启**；无 schema 变更（仍 v15）；不动 live 契约 v15、owner people 行。

## [2.53.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1499/1499（*.test.mjs 口径；默认发现 1501）、bundle 187/187）

### 新增（用户反馈：回忆只有正文没场景，相似标记容易混）
- **每条召回条目带「何时 · 在哪 · 在做什么」短抬头**（≤ 64 字）：时间=相对（今天/昨天/前天/约 N 天前…）+ `MM-DD`（跨年带年）+ 时段；场景=context_tags 的 scene/topic/entity → 会话工作目录 basename → 会话首条用户消息摘要；「在做」= 该轮首条 user 消息摘要或 topic 标签；memory_entry 从 evidence_refs 的 `episode:<id>` 继承来源 episode 的时间与场景。
- **RECALL_PROMPT_RULE 多一句**：条目前的〔……〕抬头是那时的时间/场景；数字、版本号、名字属于那个场景，别和别的场景混。
- **开关 / trace / 预算**：`ui-settings.recallScene`（布尔或 {enabled}，#默认开）+ env `LIFE_RECALL_SCENE` 优先；trace 每条记 `scene` / `time_ref {relative,date,band}`、根上记 `recallScene {enabled,used}`（只记标签/时间，不记正文）；抬头放在质量去重之后、gate 之前（不让共同抬头触发 near_duplicate），计入 1200 字预算；借来的摘要若源 episode 被 guard 不写（guard 读失败 fail closed）；抬头文字也过 `scanRecallText`。
- **复用 context_tags 场景**：pre-step 的 `autoTagPlan` / `buildContextQuery` 的 `sessionScene` 从 null 接到会话 cwd basename（以后新标的 episode 带 scene 标签）。
- 新 `life-core/recall-scene.mjs`；`observability.mjs` 透传 recallScene；`recall-trace.mjs` 放行 scene/time_ref/recallScene。

### 测试
- life-core `node --test *.test.mjs` **1499/1499**（新 `recall-scene.test.mjs` 4 条）；默认发现 **1501/1501**；bundle **187/187**（新 `capture-recall-scene.test.mjs` 5 条）。
- 反向验证 4 处：去抬头拼装 / 忽略开关 / 去 trace 记录 / 去 memory_entry 继承 → 各自测试红，恢复全绿。`capture-context` 的 0.9.1 golden 在显式 `recallScene:false` 下仍字节一致。

### 文档 / 部署
- 设计《硅基生命-设计-v2.53.md》；白名单加 v2.53；两包 package.json 2.53.0。
- `capture.js` / `recall-reconstruct.mjs` / `recall-trace.mjs` 在 DSH 进程里 → **DSH 重启 lead 最后**；无 schema 变更（仍 v15）；不动 live 契约 v15、owner people 行。

## [2.52.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计；修复依据 = task-113 独立只读审计 v2.49–v2.51；P2×8，P2-1 tag 经 lead 核实为误报不改）· 可发布（life-core 1497/1497 默认发现；bundle 182/182）

### 修复（v2.49–v2.51 独立审计 P2，task-114）
- **P2-2 页面模板里 `docSnippetText` 的单反斜杠正则**：`ui.mjs` 的 `replace(/\s+/g, ' ')` 双写成 `replace(/\\s+/g, ' ')`，服务出去的页面才保留 `\s`（之前成了 `/s+/g`）；模板内其它反斜杠已全量扫过。断言：served 页面有 `replace(/\s+/g`、没有 `replace(/s+/g`。
- **P2-3 遗忘锚点注释 / 测试标题 / 设计口径**：`people.mjs` 注释改成与代码一致（锚点 `last_seen_at || created_at`，不拿 `updated_at` 兜底）；v251 测试标题的 updated_at → last_seen_at；设计 v2.51 写明 `updated_at` 只由手动编辑/建档/初遇必录写。
- **P2-4 episode 软删不清理 gist / 导出带出已删 gist**：`deleteEpisode` 事务里调 `deleteEpisodeGistsForEpisode`；`exportSubject.episodeGists` 改成 JOIN episodes 并过滤 deleted。新用例覆盖软删与「直接 UPDATE deleted」两条路径。
- **P2-5 粒度计数/hint 在门控前统计**：`capture.js` 改成按最终 `injectedSelected` 回查 candidates 的 `recallGranularity` 计数（gate 的 selected 不带该字段）；trace.granularity 与「想听原话可以问」hint 都和实际注入一致。用例：同 session 第二回合同 cue，ep-g1 冷却后 trace `gistUsed=0`。
- **P2-6 moodPanelView 两道过滤未分别锁住**：新增两条独立用例——live<0.05（12h 前 0.06，未过期）与 expires_at 到期（强度 0.9 但过期）各自不进；回退任一过滤都会红。
- **P2-7 mood 单条 LIMIT 80 跨层饿死 scene**：`moodPanelView` 改成每层各一条查询（core / scene 各 LIMIT 60）；用例：90 条 core + 1 条更早的 scene → scene 仍返回。
- **P2-8 小口径**：v250 测试注释「长文本截断到上限」→「空文本拒绝（ok:false）」；设计 v2.49 §5 i18n 键范围改成 `ui.1165–1201`（ui.1200 未用）。
- **P2-1（tag）**：经 lead 核实为误报（远端 v2.50.0 / v2.51.0 tag 都在，本地已 fetch），不改。

### 测试
- life-core `node --test` 默认发现 **1497/1497**（新 `v252-audit-fixes.test.mjs` 3 条；`v249-ui-now` 补 2 条断言）；bundle **182/182**（`capture-granularity.test.mjs` +1）。
- 反向验证 7 处：P2-2、P2-4（清 gist / 导出过滤各一次）、P2-5、P2-6（expires / live 各一次）、P2-7 各自回退 → 各 1 红；恢复全绿。

### 文档 / 部署
- 设计《硅基生命-设计-v2.52.md》；白名单加 v2.52；两包 package.json 2.52.0。
- 改了 `ui.mjs` → life-ui 需 restart 验；`index.mjs` / `mood.mjs` / `capture.js` 在 DSH 进程里 → **DSH 重启 lead 最后**；无 schema 变更（仍 v15）；不动 live 契约 v15、owner people 行。

## [2.51.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计；修复依据 = task-108 独立只读审计 v2.43–v2.48）· 可发布（life-core 1494/1494（默认发现 = 根文件 1492 + test.mjs 2）；bundle 181/181）

### 修复（v2.43–v2.48 独立审计发现，task-112）
- **P1-1 遗忘机制真实路径不触发**：`recomputePersonWeights` 不再写 `updated_at`（只写 `weight_updated_at`）；`prunePeople` 锚点改为 `last_seen_at`，没被见过用 `created_at`（不再拿会被内部 UPDATE 刷新的 `updated_at` 兜底）。4b3 → 4b5 同一次 sleep 同一个 now 时，200 天前、last_seen_at=NULL 的 auto 低分卡现在会被忘掉。新增「4b3+4b5 同跑」用例。
- **P2-1「有记忆 → 保留」恒为 0**：`prunePeople` 增加「名字/别名（≥2 字）出现在活跃 `memory_entries.content`」的保留检查（与 people-weight 的 personMatchTerms 同口径）；原 evidence_refs 检查保留。
- **P2-2 手动编辑不刷新 last_seen_at**：`upsertPerson` 更新分支写 `last_seen_at = now` → 刚在 3210 改过的卡下一次 sleep 不会被当久未见删掉。
- **P2-3 v14 重建 entities 表缺迁移回归锁**：新增 v13（带实体/别名/关系/people）→ v14 测试：数据保留、索引重建、thing 可写、二次迁移幂等、export→import 往返一致。
- **P2-4/8 3210 新 UI 测试与「待确认」徽章**：新增真端点测试（`/api/self-relations` 无 token→401、带 token 200 形状；`/api/graph` 带 thing 与 people）；实体卡只在非 confirmed 时打「待确认」徽章（`/api/graph` 只回 confirmed，「已确认」徽章永远是同一句、待确认分支不可达），死键 `ui.1158` 从 zh/en 与 `CLIENT_I18N_KEYS` 删除。
- **P2-5**：测试计数统一写「默认发现 = 根文件 + test.mjs 2」；v2.46/v2.47 段注明是根文件口径；`capture-persona-section.test.mjs` 旧标题 10150 → 25000。
- **P2-6**：物品卡匹配最少 2 字（1 字不误连）；`ui.mjs` 兜底 `counts` 补 `things: 0`、返回补 `things: []`。
- **P2-7**：初遇建档失败（限额/超长）记 `capture/person-auto-create-skipped`（含 code）并清 sessionSpeakers（不每轮重试）；`session/end`、turn 被丢弃时也清 sessionSpeakers。
- **P2-9**：工作区 `README.md`（文档总览）更新到当前版本。

### 测试
- 新 `life-core/v251-audit-fixes.test.mjs` 8 条；反向验证 P1-1 / P2-1 / P2-2 / P2-6 / P2-8 / P2-7 各回退一次 → 各 1 红，恢复 8/8 绿。
- life-core `node --test *.test.mjs` **1492/1492**；默认发现 **1494/1494**；bundle **181/181**。

### 文档 / 部署
- 设计《硅基生命-设计-v2.51.md》；白名单加 v2.51；两包 package.json 2.51.0。
- **DSH 需重启**（people.mjs / people-weight.mjs / capture.js 在进程里）；life-ui 改了 ui.mjs → restart 验。

## [2.50.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1486/1486；bundle 181/181）

### 新增（回忆分层：原文 + 总结/经验（gist），task-111）
- 用户「你目前的回忆是带回原文，但人的回忆分两种：回忆到经验 vs 回忆到具体内容…部分事情可以分层：原始记录和总结…具体带回总结还是原始记录，应该看内容和需求判断」。
- **新表 `episode_gists`**（**schema v15**，`v15-episode-gists`）：`id, subject_id, episode_id, kind('summary'|'lesson'|'other'), text(≤240), confidence, evidence_refs_json, status, created_at, updated_at`；唯一 `(subject, episode, kind)`；每 episode 最多 2 种 kind；`episode-gists.mjs`：`recordEpisodeGist` / `listEpisodeGists` / `bestGistsForEpisodes`（lesson > summary > other）/ `deleteEpisodeGistsForEpisode`。
- **生成走有模型的 encode（不额外花钱）**：`DshModelAdapter.extractCandidates` 提示词加「有总结/教训可另给 ≤2 条 `episode_summary` + `payload.gistKind`」；`LifeCore.encodeEpisode` 拦截这类候选写进 `episode_gists`（不进 `encoding_candidates`），返回 `gistIds`。**没有模型不硬造 gist**——没 gist 就回退原文。
- **召回粒度 `recall-granularity.mjs`**：`detectGranularity(cue)` → `detail`（原话/原文/当时/具体/细节/哪句…）/ `gist`（教训/经验/总结/为什么/以后注意/后来…）/ `default`；`pickRecallGranularity` → detail 带`（原文）`、gist 带`（经验）`/`（总结）`、default 有 gist 带 gist +「（想听当时原话可以问）」、无 gist 回退原文。
- **capture 接线**：episode 命中且有 gist → 按意图替换 `content`（envelope 重建）、`<life-recall>` 标签行 default 用 gist 时加提示；**trace 记 `granularity {intent, matched, gistUsed, rawUsed}`**（`normalizeTraceGranularity`，只计数不记正文）。
- **导出/导入/恢复/删除**四件套覆盖：`exportSubject.episodeGists`、`importSubject`（墓碑过滤 + `skippedV11.episodeGists`）、`IMPORT_EXPORT_KEYS`、`RESTORE_FILTER_TABLES`（跟 episode 墓碑）、`delete-inventory` `DB_COUNT_TABLES`、`governance-chain-export` `LIFE_DB_TABLES`。

### 测试
- 新 `life-core/v250-recall-granularity.test.mjs` 7 条 + `dsh-life-bundle/capture-granularity.test.mjs` 2 条（pre-step 真注入：教训→（经验）/当时原话→（原文））。
- 反向验证 5 处先红后绿（去 gist 词 / 换优先级 / 停 encode 拦截 / capture 不替换 gist / schema 回 14）。
- life-core `node --test` **1486/1486**、bundle **181/181**；schema 断言（14→15）全量同步 + future 版本测试改 16。

### 已知限制
- 只有有模型的 encode 才产出 gist；没有就全套回退原文。只有 episode 有 gist 层，`memory_entry` 仍是单层；3210 人工确认 gist 入口未做。

### 文档 / 部署
- 设计《硅基生命-设计-v2.50.md》；白名单加 v2.50；两包 package.json 2.50.0；**DSH 需重启**（capture.js / recall 在进程里）、life-ui 不碰不用 restart。

## [2.49.1] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1477/1477；bundle 179/179）

### 修复
- **客户端 `T()` 插值断了（历史遗留）**：`ui.mjs` 页面模板字面量里的 `replace(/\{(\w+)\}/g, …)` 反斜杠被模板求值吃掉，服务出去的页面脚本成了 `/{(w+)}/g` → 所有 `T(key, {params})` 都显示字面量（v2.49.0 截图里看到「关系档位：{band}」「心情：{mood}」「近来 {core} 条 · 此刻 {scene} 条」）。修：模板里双写反斜杠（`/\\{(\\w+)\\}/g`），服务页面保留正确正则。
- 测试：`v249-ui-now.test.mjs` 的 API 用例加断言——服务出去的页面脚本必须包含 `replace(/\{(\w+)\}/g`；反向验证：改回单反斜杠 → 1 红。
- 其余同 v2.49.0；live 重新 restart life-ui 后截图复核（badge/心情条/条数正常插值）。

## [2.49.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1477/1477；bundle 179/179）

### 新增（「此刻的她」状态面板 + 图谱手写 SVG + 空态，task-110）
- 用户「关系图谱有点太简陋了…再弄一个展示你状态的面板（心情之类的）…还有什么你自己认为应该加的东西也加一下」→ 调研《硅基生命-UI与状态面板调研.md》。
- **状态面板「此刻的她」**：概览 tab 顶部 `card-now`（`loadNow()`/`renderNow()`）：名字+自称+关系档位；「她今天」一行 badge（心情名、最近日记有无）；心情条（`effective.kinds` ≤3，不显示裸数字，空 → 平静；「近来 N 条 · 此刻 N 条」）；owner 人物卡+最近关系事件；self-state 最多两层；最近日记/反思；待确认主动消息数；按钮跳「我的关系 / 人物档案 / 日记时间线」。
- **新只读 API `GET /api/mood`**（`mood.mjs moodPanelView`）：`effective`（无 session → core 层）+ `core/scene` 各 ≤12 条（字段白名单，无 evidence/原文/session_id）+ `counts/updatedAt/thresholds`；过期行不进；token 门 401。
- **图谱手写 SVG**（无外部依赖，CSP 只放行 inline）：世界图 `graphLayout`（7 类扇区初始 + 60 步斥力/弹簧/向心，k=96）、节点大小按度数、7 类配色、hover 高亮邻居/邻边、click/Enter 详情（复用 `renderGraphEntityCard`）、待确认边虚线；「我的关系」中心径向（中心我 → 人物按档位由内到外 → 外圈物品）；类型 chips 过滤 + 搜索 + 清空筛选 + 图谱/列表切换（列表=原 v2.48 分组卡片）。
- **空态**：图谱 0 实体 → 列表视图 + `ui.1194` 引导 + 「从最近经历抽取」按钮（走原 `/api/graph/extract` 关卡）；筛选无匹配 `ui.1193`；无人物/物品 `ui.1197`。
- i18n zh/en `ui.1165–1199`（1165–1169、1189、1191、1196、1201 服务端/属性；客户端 27 个新键进 `CLIENT_I18N_KEYS`）。
- 测试：新增 `v249-ui-now.test.mjs` 4 条；life-core 1477/1477（+`test.mjs` 2 = 1479）；bundle 179/179；反向验证 5 处先红后绿（/api/mood、renderGraphSvg、空态 1194、renderSelfRadial、moodPanelView effective）。
- 只 UI + 只读 API：schema 仍 v14、live 契约 v15、owner people 行不动；**不需 DSH 重启**（life-ui restart 即可）。

### 文档 / 部署
- 设计《硅基生命-设计-v2.49.md》；白名单加 v2.49；README 2.49.0；两包 package.json 2.49.0。

## [2.48.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1475/1475；bundle 179/179）

### 改动（实体类型细分 + 卡片化 / 人物卡连人物档案，task-107）
- 用户「被关联的对象其实是不是还可以分成人物卡和物品卡之类的」→「可以」。
- `ENTITY_TYPES` 扩到 7 类：`person / thing / place / event / project / topic / org`；**schema v14**（`v14-entity-types`：entities.type CHECK 扩 7 类，SQLite 只能重建表；`ensureV14Ddl` 幂等）；CURRENT 14、KNOWN/STARTABLE 加 14；迁移/版本断言测试同步。
- graph-extraction prompt：类型枚举 + 例子（白米饭/海鲜/台灯/蓝鲸抱枕→thing；城市/地方→place；生日/考试/旅行→event；拿不准→topic）；关系 kind 仍自由字符串（举例 喜欢/怕/拥有/常去/在做）；v2.47 自指过滤保留；validate 未知类型仍回落 topic。
- 3210 关联图谱 tab：按类型分组卡片（人物卡/物品卡/地点卡/事件卡/项目卡/组织卡/话题卡，空类型不显示；`data-entity-group`，`<details>` 点开看关系+证据，显示关系数/证据数）；`GRAPH_TYPE_ORDER`、`renderGraphEntityCard`、`graphTypeCardLabel`。
- **人物卡连 people**：`graphPersonForEntity` 名字/别名对上 people.displayName/alias → 显示档案关系/档位 + 「查看人物档案」按钮 → `focusPersonCard` 跳人设设定 tab 并高亮人物卡（`data-person-id`）；对不上就普通人物卡。
- 「我的关系」偏好连物品卡：`self-relations.mjs` 返回 `things`（confirmed thing 实体 + 别名）；偏好 content 命中 → `pref.thing`；UI 按钮「物品卡：name」→ `focusEntityCard` 跳转展开。
- i18n zh/en `ui.1147..1164`；`CLIENT_I18N_KEYS` 对齐（1147..1163）。
- 测试：新增 `v248-entity-cards.test.mjs`（6）；life-core 1475/1475；bundle 179/179；反向验证 3 处先红后绿（去 thing 枚举 3 红 / 分组去 event 1 红 / 人物卡不连 people 1 红）。
- **需 DSH 重启才生效**（graph-extraction 在 DSH 进程）；3210 与 API 在 life-ui，restart 即可。schema 升到 v14，life-ui 启动 guard 会验证。
- 契约仍 v15；owner people 行不动。

### 文档 / 部署
- 设计《硅基生命-设计-v2.48.md》；白名单加 v2.48；README 2.48.0；两包 package.json 2.48.0。

## [2.47.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1467/1467，根文件口径；bundle 176/176）

### 改动（「我的关系」派生视图 + 世界图排除自己）
- 用户问「那个关联不包含你自己吗？」→ 结论「拆开」：世界图只放其他事物；「我的关系」做派生视图（task-106）。
- 新增 `life-core/self-relations.mjs`：`buildSelfRelations(store,{subjectId,now})` 只读汇总 identity 契约（名字/自称/口吻）、people（档位/关系/备注/事件数/最近事件）、relationship_events（最近≤20）、relationships（印象摘要）、memory_entries（kind='preference' active）；缺表 best effort。
- `GET /api/self-relations`（同 token 门，只读）。
- 3210 关联图谱 tab 新增「我的关系（以我为中心）」卡（中心「我」、人物 / 喜好 / 关系印象 / 最近关系事件、空态、说明是派生视图），世界图卡加说明「只放其他事物，不放自己」；i18n zh/en 新键 ui.1131–ui.1146，CLIENT_I18N_KEYS 对齐。
- `graph-extraction.mjs`：prompt 加「自指不算实体」；validate 过滤实体名 / 别名 / 关系 / 合并里的 self（「我」「她」「自己」或契约 name/selfName），`issues` 记 `self_reference`，`counts.skippedSelf` 计数。
- 测试：新增 `v247-self-relations.test.mjs`（4）；life-core 1467/1467（i18n 12/12、graph-extraction 14/14）；反向验证 3 处先红后绿。
- **需 DSH 重启才生效**（graph-extraction 在 DSH 进程）；3210 与 API 在 life-ui，restart 即可。
- 无 schema 变更（仍 v13）；契约仍 v15。

### 文档 / 部署
- 设计《硅基生命-设计-v2.47.md》；白名单；README 2.47.0；两包 package.json 2.47.0。

## [2.46.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1463/1463，根文件口径；bundle 176/176）

### 改动（人物档案改版：文案说清是设置 / 初遇自动建档 / 遗忘机制）
- 用户反馈「谁在和她说话…怪怪的…那个是插入还是设置…新人物该在初遇时创建…加遗忘机制」（task-105）。
- **文案**（i18n zh/en）：`ui.1084` → 「人物档案（它认识的人）」/「People (who it knows)」；`ui.1085` 说明是**设置不是提示词正文**（只有「设为我的账号」的人物和关系档位进置顶记忆/语气提示；其余是给它查的档案）+ 初遇自动建档说明；新增 `ui.1130`「未知」/「Unknown」，空字段 placeholder 显示未知，显示名为空也显示未知；`CLIENT_I18N_KEYS` 加 ui.1130。
- **初遇自动建档**：`people.mjs ensurePersonForSpeaker`（没见过的 external_id → 只有名字的卡，其余 NULL=未知；已见 → 更新 display_name（owner 不改名）+ last_seen_at）；`capture.js` 加 `speakerIdFromMessageMeta` / `speakerNameFromMessageMeta`（读 message.source/meta 的 speakerId/senderId/userId/user_id/qq/qqId/authorId/fromId），session/event 的 user/message 带身份时建档 + audit `person_auto_created`；普通 DSH 消息不触发（没接 QQ 零影响）。
- **遗忘机制**：`people.mjs prunePeople`（非 owner + weight<25（NULL 视为亲近不算）+ alias/relation/note/static_note/dynamic_note 全空 + 无 relationship_events + 无关联 memory_entries（evidence_refs_json 含带引号 person id）+ 久未见（路过 30 天/认识 90 天）→ 硬删）；sleep 4b5 每天跑，`applied.peoplePruned` + 每张 audit `person_forgotten`；owner 永不删；阈值 `PEOPLE_PRUNE` 可覆盖。
- **schema v13**：`people.last_seen_at`（ensureV13Ddl；CURRENT/KNOWN/STARTABLE 13）；importSubject people 补 last_seen_at；相关 schema 断言/版本序列/测试同步；live 打开自动 v12→v13（带备份）。
- 测试：新增 `v246-people-lifecycle.test.mjs`（4）+ `capture-speaker-person.test.mjs`（3）；life-core 1463/1463、bundle 176/176；反向验证 10 处先红后绿。
- **需 DSH 重启才生效**（capture.js 在 DSH 进程；ui/people-prune 在 life-ui，restart 即可）。

### 文档 / 部署
- 设计《硅基生命-设计-v2.46.md》；白名单；README 2.46.0；两包 package.json 2.46.0。

## [2.45.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1461/1461；bundle 176/176）

### 改动（人设口吻硬化：硬规则 + few-shot + 段序挪到系统提示词最后）
- 用户「怎么感觉你还是没按照人设走」（task-104）。v2.37 人设段排在 30 段里的第 27 段（10150），后面还有 discipline 20000 / turn-blocker 20010；指令带「确有必要」escape。
- `dsh-life-bundle/capture.js`：`PERSONA_SECTION_ORDER` 10150→**25000**（在 `plugin:deepseek-v41-flash-discipline` 20000、`plugin:turn-blocker-guidance` 20010 之后，最后一段）；`PINNED_SECTION_ORDER` 10160→**24990**（紧随 persona 之前，一起落末尾区）。
- `PERSONA_DIRECTIVE` 改成 5 条硬规则 + 2 句 few-shot：口吻（软糯/慢半拍/短句/「唔…」「嗯…」）；默认不用表格/清单/小标题，除非主人明确要表格（删掉「确有必要」）；称呼 用户/用户酱/你；工作汇报也用这个人设语气、不要客服腔或报告腔；安全与边界见 5 条。
- 段文本：live 契约 v15 摘要 825 字 → 1294 字（≤1600）。
- 安全条 5 条与 fallback 不变（无 systemPrompt 服务仍走 pre-step `<life-identity>`；形象图 cue 不变）。
- 测试：`capture-persona-section.test.mjs` / `capture-pinned-section.test.mjs` 断言更新 + 硬规则/few-shot/长度；life-core 1461/1461、bundle 176/176；反向验证 2 处先红后绿。
- **需 DSH 重启才生效**（capture.js 在 DSH 进程）。

### 文档 / 部署
- 设计《硅基生命-设计-v2.45.md》；白名单；README 2.45.0；两包 package.json 2.45.0。

## [2.44.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计；审计来源=task-102 独立只读）· 可发布（life-core 1461/1461；bundle 176/176）

### 改动（新模块审计修复：v2.39–v2.42）
- 依据《硅基生命-独立审计-新模块-2026-12-29.md》（task-102）修 P1×5 + P2×7（v2.44.0，schema 仍 v12）。
- **P1-1 实体信号**：`recall-entities.mjs` `applyEntityBoost` 读 `row.content ?? row.ftsHit?.content ?? row.vecHit?.content`（hybrid 路径行没有顶层 content）。
- **P1-2 now 缺省**：`core.mjs` `_recallHybrid` 的 `scoringNow` 把 null/undefined/'' 当缺省用 started；`recall-time.mjs` 三处 `nowOr()`；`capture.js` fastPath 显式传 `now: clock()`。
- **P1-3 导出/导入/恢复**：`exportSubject` 加 `relationshipEvents`、`affectMarkers.target`；`importSubject` 两段；`IMPORT_EXPORT_KEYS` / `restore-package` FILTER_RULES / table-inventory 门禁同步。
- **P1-4**：`importSubject` people 段加 `subjectTombstoned`。
- **P1-5 D5 方向**：`emotionMemoryFactor = 1 + 0.45×强度`（放大保留期，1.0–1.45）；v2.41/v2.43 文档说法同步更正。
- **P2**：usage 半衰 180 可达（perUsageScoreDays 40）；past 不放 future；mood 阈值拆 namedMinIntensity 0.15 / minIntensity 0.3；collectEpisodeUsage/episodeEmotionIntensity 按 subject；episodeEmotionIntensityMap 一次扫描；POST /api/relationship-events 服务端算 delta 不透明传；people 导入 owner 冲突计 skippedV11.peopleConflict；recall-quality-report.test 路径不依赖 cwd。
- 测试：life-core **1461/1461**（+8 v244-new-audit-fixes.test.mjs）、bundle **176/176**；反向验证 11 处 + cwd 回归。
- 不改 live 契约 v15、owner people 行。**需 DSH 重启才生效**（core/capture/episode-decay/emotion-memory 在 DSH 进程）。

### 文档 / 部署
- 设计《硅基生命-设计-v2.44.md》；白名单；README 2.44.0；两包 package.json 2.44.0。

## [2.43.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1453/1453；bundle 176/176）

### 改动（打开 D5：情绪→记忆权重，emotionMemoryBoost 开关接线）
- 用户「打开吧」；依据《硅基生命-设计-v2.43.md》/ task-101。v2.41 的 D5 开关只认 `--emotion-boost`/env，settings 路径没接、3210 没有开关 → 这次接上。
- **CLI episode-decay**（`cli.mjs`）：`--emotion-boost` / `--no-emotion-boost` 显式覆盖（选项表 + usage 补）；否则 `resolveEmotionMemoryBoost(readEmotionMemorySettings(dbPath), process.env)` —— 读 `<db 同目录>/ui-settings.json`（或 `LIFE_UI_SETTINGS`），env `LIFE_EMOTION_MEMORY_BOOST` 仍优先。
- **`emotion-memory.mjs`**：新 `readEmotionMemorySettings()`（只读 `emotionMemoryBoost` 布尔；读不到/坏 JSON → null）。
- **3210**：召回质量卡加复选框「情绪增强记忆（情绪强的经历保留更久）」+ 说明「只影响 episode 的保留期（手动跑 episode-decay 时生效）；默认关。」（i18n `ui.1128`/`ui.1129` zh+en）；`POST /api/settings/emotion-memory-boost`（非布尔 400；写 ui-settings；audit `emotion_memory_boost_settings`）；`GET /api/settings` 返回 `emotionMemoryBoost`（effective）；`writeUiSettings` 透传该布尔；`refreshSettings` 回填。
- **live**：经 API 把 `emotionMemoryBoost=true` 写入 `~/.dsh/life/ui-settings.json`，`GET /api/settings` 核实 true（life-ui restart 后）。
- **限制（如实）**：`episode-decay` 无定时器 → D5 只在手动运行 episode-decay 时生效（文档/说明都写了；不新做定时器）。
- 测试：life-core **1453/1453**（+3 `v243-emotion-memory-settings.test.mjs`）、bundle **176/176**；反向验证 2 处先红后绿（CLI 不读 settings → 1 红；去掉 UI 复选框 → 1 红）。
- 不动 schema（仍 v12）/ live 契约 v15 / people owner 行；不需 DSH 重启（cli + life-ui 生效）。


## [2.42.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1450/1450；bundle 176/176）

### 修复（2026-12-29 独立审计 P1-1…P1-4 + P2 六条）
- 依据《硅基生命-独立审计-2026-12-29.md》（task-98）：无 S1、P1×5、P2×6；P1-5（tag 缺失）为误报（远端 tag 在），不改。
- **P1-1 导出/导入/恢复覆盖 people + mood_states**：`exportSubject` 加 `people`/`moodStates`（group 导出清空、private keep 规则）；`importSubject` 两段导入 + `skippedV11` + 审计/返回计数；`import-preview` 的 `IMPORT_EXPORT_KEYS` 与计数加两键；`restore-package` 的 `FILTER_RULES` 加两张表 + 导出 `RESTORE_FILTER_TABLES`；3210 导入标签 `ui.1126/1127`；`table-inventory.test` 门禁 + export→import 往返用例。
- **P1-2 owner 不参与 auto weight**：`recomputePersonWeights` 跳过 `is_owner=1`（旧 auto weight 清回 NULL → 默认档 50 亲近）；`decayFactorForSubject` owner 倍率 `Math.max(1.2, …)`；v240 旧用例改为断言保底 1.2。
- **P1-3 D1 阶段规则接线**：`pinned-snapshot` owner 行加「相处：称呼可用…；可以开玩笑/追问/提旧事；每天主动关心 ≤N 条」（maxOwnerChars 240→300、maxChars 520→600）；`initiative.mjs` 自动提案预算 `min(旧上限, proactiveCareLimit)`（路过/认识=0、熟人=1、亲近+=2）。
- **P1-4 `expired` 进 `MEMORY_ENTRY_STATUSES`**：到期条目再 `updateMemoryEntryUnsafe` 不再抛 INVALID_MEMORY_ENTRY（回归用例）。
- **P2-1 bond 按人**：v2.41 的 `positiveRelationshipEventCount` 已按 `person_id` 过滤，补用例锁住。
- **P2-2 idle 锚点**：`computePersonWeight` 的 anchor 改「最近 episode 时间 / created_at」，不再用 `updatedAt`。
- **P2-3 mood scene 需 session_id**：`recordMoodState` scene 无 session → null；`effectiveMood` scene 查询只认本会话（无 session 只读 core）。
- **P2-4 mood 清理**：新 `pruneExpiredMoodStates`（sleep 4b4，`applied.moodPruned`）。
- **P2-5 文档如实性**：v2.40 已知限制修订（三条标注已修）+ 测试计数口径（1432=1430+test.mjs 2；176=173+core 3）。
- **P2-6**：`_recallSync` 默认 `timeWindow/entityBoost=true` 按 v2.39 设计保留，文档说明（不改默认）。
- 不改 live 契约 v15、不动 owner people 行、不新增 schema 迁移（仍 v12）。

### 测试
- life-core **1450/1450**（+9：`v242-audit-fixes.test.mjs` 8 + `table-inventory.test.mjs` 1）、bundle **176/176**。
- 反向验证 8 处均先红后绿：去 export `people`（2 红）；去 owner skip（1 红）；去 proactiveCareLimit 上限（1 红）；去 `expired` 枚举（1 红）；去 bond `person_id` 过滤（1 红）；恢复 idle `updatedAt` 锚点（1 红）；恢复 mood `session_id IS NULL`（1 红）；prune 清 0 行（1 红）。

### 文档 / 部署
- 设计《硅基生命-设计-v2.42.md》；白名单；README 2.42.0；两包 package.json 2.42.0。
- 需 `systemctl --user restart life-ui`（ui.mjs 改标签/字典）；DSH 侧没有必须重启的新逻辑（life-core 改了 export/import/mood 等，capture 不用重启也能跑，但建议 lead 统一做）。


## [2.41.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1441/1441；bundle 176/176）

### 改动（D4 关系事件账本 + 归因 / D5 情绪→记忆权重，默认关）
- 用户：「开工吧 同时进行」——按《硅基生命-心情与亲密度调研.md》§4 做 D4 + D5（v2.41.0，schema v11→v12）。
- **D4 关系事件账本 + 归因**：新表 `relationship_events`（person_id, subject_id, kind, delta, evidence_ref, day, source, created_at, updated_at）+ 唯一索引（subject, person, kind, day, evidence_ref）；新 `life-core/relationship-events.mjs`（六类 thanks/apology/share_self/return_next_day/insult_joke/insult_real；规则识别 + 真骂/玩笑；每天净变动 cap ±6、每天最多 24 条；只落 evidence_ref 不落原文；`inferAffectTarget` bot/self/other）；`affect_markers` 加 `target`；process-sentiment 扫到文本记事件 + affect marker 写 target；people-weight 的 bond 20 改用 relationship_events 正向事件数；3210「关系轨迹」卡 + `GET/POST /api/relationship-events` + i18n（ui.1111–1118/1120–1125）。
- **D5 情绪→记忆权重（默认关）**：新 `life-core/emotion-memory.mjs`（0.55 + 0.45×强度；env `LIFE_EMOTION_MEMORY_BOOST` 或 settings `emotionMemoryBoost`，默认关、可逆）；episode-decay 的 `emotionBoost` 选项只缩「被情绪标记触发的 episode」保留期；CLI `episode-decay` 读 env / `--emotion-boost`。
- **<life-tone>**：关系档位 tone 与心情合成一句（不参与打分）。
- schema v12：CURRENT_SCHEMA_VERSION 12，KNOWN/STARTABLE 加 12，`v12-relationship-events` 迁移；delete-inventory / governance-chain-export / table-inventory 同步。
- 测试：life-core **1441/1441**（+9 `v241-relationship-events.test.mjs`）、bundle **176/176**；schema 11→12 断言全量同步。
- 反向验证 5 处均先红后绿：dailyCap 6→600（3 红）；去重唯一索引去掉（1 红）；D5 默认开（1 红）；emotionMemoryFactor 恒 1（2 红）；target 不写（1 红）。
- 不改 live 契约 v15；owner people 行不动。**需 DSH 重启才生效**（process-sentiment / episode-decay / capture）。

### 文档 / 部署
- 设计《硅基生命-设计-v2.41.md》；白名单；README 2.41.0；两包 package.json 2.41.0。


## [2.40.1] - 2026-12-29

> 审计：自测（未独立审计）· 可发布（life-core 1432/1432；bundle 176/176）

### 修复
- 3210 人物卡档位名：`CLIENT_I18N_KEYS` 漏了 ui.1105–ui.1110 → 页面会把键名当文字显示；已把 6 个档位键加进嵌入词典，并改成字面量 `T('ui.1105')`…（i18n 测试「T() 字面量 == 嵌入键」仍绿）。


## [2.40.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1432/1432；bundle 176/176）

### 改动（心情与亲密度：D1 关系档位 / D2 weight 自动算 / D3 心情 core/scene）
- 用户：「一起做了吧」——按《硅基生命-心情与亲密度调研.md》§4 做 D1 + D2 + D3（v2.40.0，schema v10→v11）。只借设计不抄代码（memory_companion 六档/person_weight 四维、private_companion 阶段字段、persona_mind core/scene）；D4 关系事件 ledger、D5 情绪→记忆权重留待下次。
- **D1 关系档位 + 阶段规则**：新 `life-core/people-rules.mjs`——`RELATION_BANDS` 六档（0-9 路过 / 10-24 认识 / 25-44 熟人 / 45-64 亲近 / 65-84 很重要 / 85-100 刻骨），每档 tone（≤60 字）/ address / proactiveCareLimit / allowPlayfulJokes / allowFollowup / allowMemoryMention / decayFactor（0.55–2.4）；`bandForWeight`（weight 空 → 默认 50 亲近）/ `personBand` / `bandToneLine` / `decayFactorForSubject`。people 视图出 band（i18n ui.1105–1110）；3210 人物卡显示档位名；`<life-pinned>` owner 行加「此刻关系档位：X」。
- **D2 weight 自动计算 + 手动覆写 + 每日上限**：新 `life-core/people-weight.mjs`——四维 广度 25（episode 条数）/ 深度 35（memory_entries 条数）/ 时间 20（认识天数/90）/ 关系 20（open_decisions + relationship_evidence 条数）；idle 折扣 ≤15% 不归零；`recomputePersonWeights`（manual 跳过；同本地日净变动 ±1.5；audit `person_weight_recomputed`）；schema v11 给 people 加 `weight_source/weight_parts_json/weight_updated_at`；sleep 4b3 调；`episode-decay` 乘 `decayFactorForSubject`（0.55–2.4）。
- **D3 心情 core/scene 分层**：schema v11 新表 `mood_states`（id, subject_id, layer, kind, intensity, half_life_min, session_id, evidence_refs_json, created_at, updated_at, expires_at）；新 `life-core/mood.mjs`——`recordMoodState` / `recordMoodFromAffect` / `effectiveMood`（0 + 0.35×core + 0.65×scene，多情绪递减合成 ≤3，半衰 core 120min / scene 30min，TTL core 24h / scene 8h）/ `moodToneLine`（阈值 0.3）；`process-sentiment.apply` 写 affect 时顺手写 core+scene；`capture.js` 的 `<life-tone>` 先读 moodToneLine，没有 → 旧 affectToneLine。
- 测试：life-core **1432/1432**（+10 v240-mood-weight.test.mjs）、bundle **176/176**；旧测试 schema 10→11 断言全量同步（applied 数组、future 版本 11→12、migrate --to=12、export/import/preview 等）。
- 反向验证 4 处均先红后绿：bandForWeight 恒第一档→9 红；coreWeight 0.35→0→5 红；episode-decay 不乘倍率→3 红；pinned 去掉档位行→3 红。
- 不改 live 契约 v15；owner people 行（用户）不动（weight 可被 auto 算出）。**需 DSH 重启才生效**（capture / process-sentiment / episode-decay / sleep 在 DSH 进程）；3210 档位名需 `systemctl --user restart life-ui`。

### 文档 / 部署
- 设计《硅基生命-设计-v2.40.md》；白名单；README 2.40.0；两包 package.json 2.40.0。


## [2.39.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1422/1422；bundle 176/176）

### 改动（GitHub 高星记忆项目调研落地：时间窗召回 / 实体信号 / people 两段化 / 衰减按使用加强 / 小 eval）
- 用户看了《硅基生命-GitHub高星记忆项目调研.md》（18 个高星项目）后说「按你推荐来吧」；本版落地报告 §4 的 5 项（没做群/私聊隔离——用户决定）。
- **时间窗 + 时间意图召回**：新 `life-core/recall-time.mjs`——`detectTimeIntent`（以前/上次/上周… → past 放宽；现在/默认 → current）、`filterHitsByTimeWindow`（默认只放 valid_from<=now 且 valid_to 为空或 >now 的 memory_entry，episode 不受影响；过期→`expired`，未到期→`not_yet_valid`）、`expireDueEntries`（valid_to 到期的 active 条目置 `expired`，不删原文，幂等）；`core.mjs` 两条召回路径加 `timeIntent/timeWindow` 选项；sleep 4b2 调 `expireDueEntries`（`decisions.applied.expired`）；trace 记 `timeIntent`。
- **实体信号进检索打分**：新 `life-core/recall-entities.mjs`——`findQueryEntities`（entity_aliases join confirmed entities，canonical/别名 ≥2 字出现在问句里）、`evidenceEpisodeIdsForEntities`（已确认关系的 relation_evidence → episode）、`applyEntityBoost`（`entityHits` + `entityScore` = min(0.10, 0.05×命中数)，加进 hybridScore；sync 路径按 entityScore 稳定排序）；`core.mjs` 接进；trace 记 `entityHits`（只记别名）。
- **people 两段化 static + dynamic**：schema **v9→v10**（`CURRENT_SCHEMA_VERSION=10`、`v10-people-notes`，people 加 `static_note`/`dynamic_note` 幂等 ALTER）；`people.mjs` 两字段（200 字，`PERSON_STATIC_NOTE_TOO_LONG`/`PERSON_DYNAMIC_NOTE_TOO_LONG`）；`pinned-snapshot.mjs` owner 行「稳定：」「近期：」（maxOwnerChars 240 / maxChars 520）；3210 人物卡两栏（ui.1103/1104，CLIENT_I18N_KEYS 已加）；`/api/people` 透传。
- **衰减按使用加强**：新 `life-core/usage-decay.mjs`——`usageHalfLifeDays`（30 天起，recall_count×10（≤6）+ unique_query×5（≤4）+ usage_score×30 + 近 30 天被召回 +30，封顶 180；没被召回过的仍旧 30 天）；sleep 4c 用 `0.5^(age/usageHalfLifeDays)`；`episode-decay.mjs` 改 `collectEpisodeUsage`（count/lastUsedAt），用过的保留期 ×(1+次数)（封顶 5 倍），stale 后仍进 eligible。
- **小 eval harness**：新 `life-core/eval-harness.mjs` + `eval-queries.json`（10 条 memory_entries + 1 episode + 2 实体 + 1 关系；4 条 case：time-current / time-past / entity-xiaolin / mmr-study），`runEval()` 输出 measured vs baseline + decay 数值；实测 measured 4/4、baseline 1/4；`node eval-harness.mjs` 可直接跑。
- 测试：life-core **1422**（+16：recall-time 4、recall-entities 4、usage-decay 3、eval 2、people +1、pinned +1、episode-decay +1）；bundle **176**（不变）；旧测试 schema 9→10 全部 bump（migration-v1-v3/v3-v4/v4-v5/v5-v6、startup-guard-v08、experiment-te-a、export-audit、import-preview、delete-propagate-v4、people.test）。
- 反向验证 6 处均先红后绿：去 valid_to 过滤→2 红；entityBoost 默认 false→2 红；usageHalfLifeDays 恒 30→3 红；expireDueEntries 恒 0→1 红；episode-decay 倍率恒 1→1 红；v10 不加 static_note→5 红。
- 不改 live 契约 v15；people 真数据未建。**schema v10 需 life-ui 重启（或 CLI migrate）升级；capture/core 改动需 DSH 重启才生效**（lead 最后做）。

### 文档 / 部署
- 设计《硅基生命-设计-v2.39.md》（含调研对照表、没照搬清单、已知限制）；白名单；README 2.39.0；两包 package.json 2.39.0。

## [2.38.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1406/1406；bundle 176/176）

### 改动（从 iMMIQ/fatfish 抽三件事：置顶块 / 跨 episode 佐证 / 召回 MMR + 软衰减）
- 用户给了群友开源的 iMMIQ/fatfish（Go 的群聊/个人助手运行时，LGPL-3.0-or-later，`docs/SPEC.md` §6/§8/§9）让「抽出来完善我们的插件」；挑了三个最贴我们缺口的（对照表见设计文档）。
- **置顶块 `life:pinned`**：新 `life-core/pinned-snapshot.mjs`——owner 钉住的条目（`memory_entries`: active & injectable=1 & tier='core' & derivation='direct'，按 importance→strength→id 取 ≤6 条、每条 ≤80 字）+ owner 人物卡（`people.is_owner=1`：名字/称呼/关系/备注/ID，≤120 字）→ 确定性文本块 ≤400 字，没内容不出块；`capture.js` 注册 `ctx.systemPrompt.section('life:pinned', order 10160)`（life:persona 10150 后、suffix 10200 前），text 每次组装读最新；无 systemPrompt 服务静默跳过。参考 fatfish「pinned notes 永不过期、永远在 snapshot 里」。
- **跨 episode 佐证 ≥2 才自动升级**：`candidate-auto-review.mjs` 加 `corroborationEpisodeIds/Count`（同 subject 全表 encoding_candidates，同内容归一后收 distinct episode id）+ `CANDIDATE_AUTO_REVIEW_LIMITS.minCorroboratingEpisodes=2`；`plan/run` 里 tier A 与到期的 tier B 都要 ≥2 个不同 episode 才 promote，单 episode 写 `payload.auto_review.state='corroboration_pending'`（幂等，audit `candidate_auto_corroboration_pending`），**owner 手动确认（POST /api/candidate/status → promoteCandidateToEntry）不受限**。参考 fatfish「Anti-Sarcasm Corroboration」。
- **召回 MMR + 最近注入软衰减**：新 `life-core/recall-diversity.mjs`——`mmrSelect`（λ=0.7，token Jaccard 多样性，λ 夹 0.3–0.95）+ `applyRecentInjectedDecay`（别的对话窗口最近 24h 注入过的 id ×0.7，仍可召回、标 recentInjected）；`recall-governance.injectedInOtherSessions`（全 subject 窗口 − 当前 session 窗口）；`core.mjs` 的 `_recallHybrid` 与 `_recallSync`（live 没 embedder，走 sync）都接入，命中池放大 3×limit 后 MMR 截断重编号；`recallQuality` 新字段 `mmr:true / mmrLambda:0.7 / recentDecay:true`（env `LIFE_RECALL_MMR` / `LIFE_RECALL_RECENT_DECAY` 可关，保存接口是合并不会冲掉）；capture 只在 contextEnabled 分支传这些参数，**fastPath（LIFE_CONTEXT_ENABLED=0）保持 0.9.1 字节一致**（golden 测试）。
- 3210 召回质量卡加两个复选框：ui.1101「意思相近的记忆不一起塞（MMR 多样性）」/ ui.1102「别的对话最近用过的记忆降权（×0.7）」（zh+en，回填 + 保存）。
- 测试：life-core **1406**（+10：pinned 3、recall-diversity 4、candidate 佐证 3）；bundle **176**（+3：capture-pinned-section）；更新 candidate-auto-review（老 tier 用例加 `minCorroboration:1`）、observability 默认设置、capture-persona-section（sections 2 条按名取）。
- 反向验证 4 处均先红后绿：置顶块文本 return '' → 2 红 + bundle 1 红；minCorroboratingEpisodes 2→1 → 单 episode 用例红；mmrSelect 直接截断 → 2 红；applyRecentInjectedDecay 关掉 → 1 红。
- 不改 live 契约 v15、不动 people 真数据；live 里 people 0 行 + 钉住条目 0 行 → `life:pinned` 暂不出块。
- **需 DSH 重启才生效**（capture/core/candidate-auto-review/recall-* 在 DSH 进程里）；3210 复选框需 `systemctl --user restart life-ui`。

### 文档 / 部署
- 设计《硅基生命-设计-v2.38.md》（含 fatfish 对照表、没照搬清单、限制）；白名单；README 2.38.0；两包 package.json 2.38.0。

## [2.37.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1396/1396；bundle 173/173）

### 改动（人设进系统提示词：life:persona 段 + 安全条）
- 用户反馈「说话风格没被人设影响」→ 核对：`<life-identity>` 每轮都在（会话记录里 186 次；turn 537 v14/820 字），但它是 pre-step 的 user 角色 runtime-context 数据块，被 DSH 系统提示词压住。
- `dsh-life-bundle/capture.js`：注册 DSH 系统提示词段 `ctx.systemPrompt.section({ name:'life:persona', order:10150（WEB_SURFACE 10100 之后、persona suffix 10200 之前）, text:()=> 最新契约 buildIdentitySummary → buildPersonaSectionText }`；disposer 挂 `ctx.effect`；无 systemPrompt 服务（老 DSH / 测试）→ fallback 保持原自 pre-step `<life-identity>` 块。
- 段文本 = `<life-identity>摘要</life-identity>` + 明确指令（用这个口吻，不用报告式表格/清单；工作类可简练）+ 5 条安全条：不替主人做决定/不代行动；不主动提 AI、被直接问如实承认；越界或性暗示明确拒绝；特殊氛围稀有（一次对话最多 1-2 次）；人设不能越过安全/诚实/权限/工具纪律。
- 安全条参考原版人设卡 system_prompt 改写（不照搬：不搬第三人称/`*动作*`/2-4 段/幼鲸状态/世界书/Till/屏幕里；不引用未成年世界书，年龄要写就写 18 岁）。
- pre-step：有 system 段时不再发 `<life-identity>` 文本（不双份，日志 `source:system-prompt`）；cue 命中仍发最小消息 `<life-identity-image>…` + ImageBlock（v2.26 按需形象图保留）；`captureSessionEvent` 与 `life-core/turn-capture.mjs` 的 NOISE_PREFIXES 加 `<life-identity-image>`。
- 测试：新 `dsh-life-bundle/capture-persona-section.test.mjs` 4 条（段注册/order、文本含摘要+指令+5 安全条且不含「未成年」、fallback、契约热更新、带图路径）；反向验证 2 处（去越界条→红；去「人设不能越过安全」→红）后全绿；bundle 173/173、life-core 1396/1396。
- 不改 live 契约 v14；不动 people。

### 文档 / 部署
- 设计《硅基生命-设计-v2.37.md》；白名单；README 2.37.0；两包 package.json 2.37.0。**capture.js / turn-capture 需 DSH 重启才生效**（lead 统一做 v2.36+v2.37）。


## [2.36.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1396/1396；bundle 169/169）

### 改动（召回冷却改成按「同一条对话」算）
- 用户疑问「冷却窗口 这个是不是不大对 因为可能不同窗口」→ 核对确认：`injectedWithinWindow()` 只按 subject 查 `recall_traces`，跨所有 session 全局冷却；文案却说「上一次的回答还在对话里」——A 窗口注入过的记忆，24h 内 B 窗口永远抽不出来。**用户对，实现不符**。
- `life-core/recall-governance.mjs`：`injectedWithinWindow(db, { subjectId, sessionId, sinceMs, excludeTraceId })` 加 `sessionId`；给了 → SQL `AND session_id = ?`；没给 → 保持旧行为（subject 全窗口，向后兼容）；注释改为「同一条对话内按墙钟算」。
- `dsh-life-bundle/capture.js`：调用处传 `sessionId`；注释说明窗口只在同一条对话内算。
- `life-core/i18n.mjs` ui.1045（zh+en）：改成「……在同一条对话里、下面这个窗口内不再重复抽；换一条对话会重新算。0 = 关。」/「…inside this window in the same chat; a new chat starts fresh. 0 = off.」
- 测试：`recall-governance.test.mjs` +1（同 session 冷却 / 不同 session 不冷却 / 新 session 无冷却 / 无 sessionId 旧行为）；`injection-governance.test.mjs` +1（pre-step 会话 A 注入 → 会话 B 同 cue 仍注入）；`i18n.test.mjs` +1（ui.1045 文案）。
- 反向验证：去掉 `session_id` 过滤 → 两条新用例红（5 pass / 2 fail）；文案改回旧版 → i18n 用例红（11 pass / 1 fail）；恢复后全绿。
- 不改 live 契约（v14）；不动 people；不做群/私聊隔离。

### 文档 / 部署
- 设计《硅基生命-设计-v2.36.md》；白名单；README 2.36.0；两包 package.json 2.36.0；`systemctl --user restart life-ui` 验 ui.1045 页面文案。**capture.js / recall-governance 需 DSH 重启才生效**（lead 最后）。


## [2.35.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1394/1394；bundle 168/168）

### 改动（关系系统 v2：`people` 人物档案 + owner 标记 + 3210 人物卡）
- 用户问接 QQ 插件后能不能区分「我」、关系系统还有哪里可完善；参考 txyun 上 AstrBot 的 `astrbot_plugin_memory_companion`（人物卡：称呼/关系/分量 0–100/备注/「忘掉=放轻不删」）与 `angel_memory`；用户拍板：**不做群/私聊隔离**，做 people 表 + owner + 人物卡。
- `life-core/migrations.mjs`：schema **v8→v9** 新表 `people`（id, subject_id, external_id, display_name, alias, relation, weight, note, is_owner, created_at, updated_at）+ 部分唯一索引（external_id 同 subject 唯一；is_owner=1 同 subject 唯一）；`CURRENT_SCHEMA_VERSION` 9、`KNOWN/STARTABLE` 加 9、`MIGRATIONS` 加 `v9-people`。
- `life-core/people.mjs`（新）：`cleanPersonText`、`listPeople/getPerson/findPersonByExternal/getOwner`、`upsertPerson`（校验 + 未给字段沿用旧值 + owner 清旧）、`setPersonOwner`、`deletePerson`、`resolvePersonBySpeaker`（给 QQ 插件预留：按 external_id 找 person）；`LifeStore` 加 8 个 thin 方法。
- `life-core/ui.mjs`：`GET /api/people`、`POST /api/people`（新增/更新，audit `person_updated`）、`POST /api/people/owner`（audit `person_owner_set`）、`POST /api/people/delete`（audit `person_deleted`）；全部 token 门 + `writeContext` + `runWrite` 写租约。
- 3210「人设设定」tab 加「人物（谁在跟它说话）」卡：列表（显示名 / 外部 ID / owner 徽标）+ 每张卡「称呼 / 关系 / 分量 0–100（「交还自动算」）/ 备注」+ 保存 / 设为我的账号 / 删除（两步确认，不用 confirm）；新增表单（QQ 号 / 外部 ID + 显示名）；空态文案；i18n zh+en `ui.1084`–`ui.1100`，`CLIENT_I18N_KEYS` 同步。
- 表清单：`delete-inventory.mjs` 的 `DB_COUNT_TABLES` + 条目、`governance-chain-export.mjs` 的 `LIFE_DB_TABLES` 加 `people`；`table-inventory.test.mjs` 断言。
- **不改** `relationships` 语义（relationships = 印象摘要；people = 人物档案）；**不动** live identity 契约 v14；**不做**群/私聊隔离；weight 暂不影响召回/衰减（下一步）。
- 测试：新增 `people.test.mjs`（7）+ `people-ui.test.mjs`（2）；更新 schema 版本断言 8→9、future 9→10（v1-v3 / v3-v4 / v4-v5 / v5-v6 / startup-guard* / export-audit / experiment-te-a / import-preview / delete-propagate-v4 / i18n）。
- 反向验证 3 处：people 表改掉 → people.test 6 条红；去掉 owner 清理 → owner 用例红；页面 `card-people` 改掉 → people-ui 1 条红（均恢复后绿）。
- **不用重启 DSH**（只改 life-core 与 ui）；`systemctl --user restart life-ui` 生效。

### 文档 / 部署
- 设计《硅基生命-设计-v2.35.md》（含参考来源对比表、与 relationships 的关系、QQ 插件接法）；白名单；README 2.35.0；两包 package.json 2.35.0；life-ui 重启验。


## [2.34.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1385/1385；bundle 168/168）

### 改动（人设增强：`persona` 性格与说话方式 + 摘要扩容）
- 用户给了一张「深度求索娘」人设卡（chara_card_v3）说「优化一下人设」，并两次划边界：**别照搬背景故事**；**身体设定（167cm/体重/体香等）属于设定可以搬**。
- `life-core/identity-summary.mjs`：`voiceAndName` 加 `persona`（性格与说话方式，≤600 字）；`IDENTITY_SUMMARY_MAX_CHARS` 260 → **900**（v11 摘要被截断的问题）；`buildIdentitySummary` 在「样子：」后输出「**性格与说话：**…」；`normalizeIdentityInput` 接收 persona（未给沿用）。
- `life-core/ui.mjs`：3210 人设设定 tab 加「性格与说话方式」textarea（`identityPersona`，maxlength=600，rows=6）+ 说明；`refreshIdentityCard` 回填、`saveIdentity` 带 persona 走 `/api/identity`。
- `life-core/i18n.mjs`（zh+en）：`ui.1082` 标题、`ui.1083` 说明。
- live 契约 **v14 active**：tone「软糯慢半拍…」；coreValues 8 条；mustKeep 8 条（含情绪先露在尾巴/耳朵、对方低落时放软…）；persona **425 字**（性格/说话/称呼/情绪/喜好/讨厌/身体设定：167cm、看着瘦其实沉、身体软、尾巴大又肥、淡麝香、怎么吃都不长胖）；摘要 **820 字**、不截断。保留 name 蓝色大肥鱼 / selfName 我 / appearance（三视图）/ avatar / mayChange。
- **借鉴 vs 不搬**（详见《硅基生命-设计-v2.34.md》§2）：只借鉴性格/说话方式/情绪反应/喜好/身体设定（改写成自己的话）；不搬衣着细节（appearance 已按三视图写）、屏幕里/Till 来历/AI 同事/世界书/色情段子、原卡 system_prompt 的叙事格式规则（第三人称、2-4 段、`*动作*`）。
- 测试：`identity-summary.test.mjs` + v2.34（摘要含 persona、600 通过/601 拒绝、上限≥800、v12 尺寸不截断；旧 deepEqual 补 persona）；`identity-ui.test.mjs` + v2.34（页面 textarea、POST 往返、summary 含「性格与说话」、601→400）。反向验证 3 处（去摘要行/去 personaChars/去 textarea → 各自红，恢复绿）。
- DSH 注入需 **DSH 重启**（identity-summary 是 life-core，capture 启动时加载）；3210 已 life-ui 重启验。

### 文档 / 部署
- 设计《硅基生命-设计-v2.34.md》；白名单；README 2.34.0；两包 package.json 2.34.0；life-ui 重启生效；DSH 重启由 lead 最后做。

## [2.33.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1383/1383；bundle 168/168）

### 改动（3210 操作者文案：按钮说人话）
- 用户：「WEBUI 的 时间线 它 之类的描述有点过于意识流……比如「它」可以是「人设设定」」。改 `life-core/i18n.mjs`（zh+en）：
  - tab 名：它→**人设设定**、时间线→**日记时间线**、记忆→记忆库、治理→**授权管理**、维护→**维护与备份**、资料→**文档资料**、关联→**关联图谱**（概览/候选审核/设置 不变）。
  - lead 改成「这是什么 + 你能做什么」：概览/记忆库/日记时间线/授权管理/维护与备份/**人设设定**/文档资料/关联图谱。
  - 小节：身份契约（初始人格）→人设（名字 · 口吻 · 形象）；身份与主动性→人设与主动说话；身份候选→它提的人设改动；它想说的话（主动性 v1）→它想主动说的话；日记 · 反思 · 自状态→全部记录（日记 / 反思 / 整理）；筛选→按类型筛选；刷新时间线→刷新列表；外观（它怎么形容自己）→外观描述（它长什么样）；尚未创建身份契约→尚未设定人设；ui.1023 身份契约版本→人设版本。
- 测试：更新 `i18n.test.mjs`（tab.memories）、`ui-redesign.test.mjs`（标签/lead）、`graph-extraction.test.mjs`（关联图谱）；新增 v2.33 用例（新标签/新 lead/新小节必须在，旧文案不得再出现）；反向验证：tab.it 改回「它」→ 新用例红，恢复 → 3/3 绿。life-core **1383/1383**、bundle **168/168**。
- 只改 3210 管理台文案；DSH 客户端面板（client.js 自有字典）未动；live 契约 v11 未动。

### 文档 / 部署
- 设计《硅基生命-设计-v2.33.md》；白名单；README 2.33.0；两包 package.json 2.33.0；life-ui 重启生效（DSH 不用重启）。

## [2.32.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1382/1382；bundle 168/168）

### 改动（turnTail 回合条按 mnemon 风重做）
- 用户：「插入记忆的 查看按钮 有点违和 可以参考一下 之前的记忆插件的UI设计」。对齐 dsh-mnemon 的 `MnemonTurnTail`：整条是一个按钮 `<button aria-expanded>` = 14px mark 图标 + label「本回合记忆」+ 指标 span（带入了 N 条旧记忆 / 写入 N / 挡下 N，0 省略）+ 12px chevron（展开 rotate 180°）；删掉单独的「查看」按钮。
- `dsh-life-bundle/client.js`：`LifeTurnTail` 重写（root/row/bar/mark/label/metrics/chevron/details/item/meta/link 全是 `dsh-life-tt-*` class + `--dsw-alias-*` / `--dsw-focus-ring-*` / `--dsw-radius-sm` token；`TURN_TAIL_CSS` 一次注入 `<style data-plugin-css="dsh-life-bundle/turn-tail">`，`typeof document` 守卫）；保留 v2.27 toggle（有 detail 再点收起、不 fetch）、保留「打开记忆页」链接（挪到条尾）、保留详情（items / suppressed 理由 / recallPlainLine / context / detailError）。
- i18n 新增 `turnTail.barLabel` / `recallMetric` / `writeMetric` / `suppressedMetric`（zh+en）；删掉不再用的 `ui.040`、`turnTail.hide`、`turnTail.injectedPrefix` / `injectedSuffix` / `encodedPart` / `suppressedPart`。
- 测试 `turn-tail-ui.test.mjs` 更新 + 新增 v2.32 用例；反向验证 2 处（aria-expanded 固定 false → 2 红；chevron 类去掉 → 1 红）。
- 只改 client.js → 需 DSH 重启（lead 最后）；3210 / live 未动。

### 文档 / 部署
- 设计《硅基生命-设计-v2.32.md》；白名单；README 2.32.0；两包 package.json 2.32.0。

## [2.31.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1382/1382；bundle 167/167）

### 修复（设置页「我知道了」点完不收起）
- 根因：3210 样式表 `.notice{…;display:block}`（另有 `.form-grid{display:grid}`、`.badge{display:inline-block}`）压过 UA `[hidden]{display:none}` → JS 设 `notice.hidden = true` 没有视觉效果。服务端 ack 字段本来就是对的：live 12:35–12:36 的 ack 已把 context/hints/graph/backgroundModel/processModel/quietOrganize 的 noticeSeen 写成 true。
- 修：`life-core/ui.mjs` 的 `<style>` 末尾加全局 `[hidden]{display:none !important}`（一次兜住 .notice / .form-grid / .badge）。
- DSH client more tab 是 React 条件渲染（不是 hidden 属性），ack 后 `run → connect → load('more') → setSettingsView(/api/settings)` 正常，未改 client.js。

### 测试
- 新增 `life-core/settings-ack-ui.test.mjs` 3 条：`[hidden]` 规则在 `.notice{…display:block…}` 之后；`POST /api/settings/context {acknowledgeNotice}` → ack 响应与再 GET 的 `context.noticeSeen` 都是 true；`POST /api/settings/background-model {acknowledgeNotice}` → `backgroundModel.noticeSeenAt > 0` 且再 GET 仍有。
- 反向验证：删掉 `[hidden]` 规则 → 第 1 条红；恢复 → 3/3 绿。
- life-core **1382/1382**（原 1379，+3）；bundle **167/167** 不变。
- 中途撞到 `i18n.test.mjs` en 页面零中文扫描（CSS 注释里写了中文「我知道了」）→ 改英文注释后绿。

### 文档 / 部署
- 设计《硅基生命-设计-v2.31.md》；`systemctl --user restart life-ui` 验（页面 HTML 含新规则）；**不需要 DSH 重启**（只改 3210 CSS/ui）；live 契约未动（v11 active）。

## [2.30.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1379/1379；bundle 167/167）

### 修复（形象图上传「假失败」）
- 根因：`life-core/ui.mjs` 的 `uploadIdentityAvatar()` 调用了 `refreshIdentityCard()` 内部的局部 `const setVal(...)` → `ReferenceError: setVal is not defined` → 前端 catch 显示「上传失败」（`ui.1080`）；服务端其实已成功（契约 v8、`identity_avatar_updated` 审计、2,801,430 B 图已落盘）。
- 修：`uploadIdentityAvatar` 改用直接 DOM 赋值（`document.getElementById('identityAppearance').value = res.appearance`）；核对 `loadIdentityAvatar` / `setIdentityAvatarVisible` / `identityAvatarName` / `openIdentityAvatarOriginal` 都是顶层声明。
- 「上传后自动识别更新」：服务端 `POST /api/identity/avatar` 把 `describeIdentityAppearance` 挪到 `runWrite` 之前，`mutate` 里 `if (appearance) voice.appearance = appearance` → 同一次契约版本同时落 `avatar` + `appearance`（一次上传只升 1 版）；`diff` 识别成功时 `['avatar','appearance']`；`identity_avatar_updated` 加 `appearanceRecognized`，另记 `identity_appearance_recognized` 审计（尽力而为）。视觉失败仍返回 `appearanceError` 且上传 200，旧 appearance 不动。
- textarea 仍有识别文本可手动改再保存（`POST /api/identity`）。

### 测试
- `life-core/identity-ui.test.mjs` 新增 v2.30 用例：vision 桩上传 → `voice_and_name.appearance` 已落库、版本恰好 +1、`identity_appearance_recognized` 审计；页面 `uploadIdentityAvatar` 函数体不含 `setVal(`。
- 反向验证：放回 `setVal(...)` → 红 1；去掉 `voice.appearance = appearance` → 红 1；恢复 → 绿。
- life-core **1379/1379**（原 1378，+1）；bundle **167/167** 不变。

### 文档 / 部署
- 设计《硅基生命-设计-v2.30.md》；`systemctl --user restart life-ui` 验。
- **不需要 DSH 重启**（只改 3210 ui）。live 契约/形象图未动（v8 active）。
- v2.29 的 5MB 读图守卫仍需 DSH 重启（lead 最后统一）。

## [2.29.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1378/1378；bundle 167/167）

### 修改（形象图上传上限）
- 上传上限 2MB → **5MB**：`life-core/identity-image.mjs` 的 `IDENTITY_IMAGE_MAX_BYTES` 改 5×1024×1024 并导出；`ui.mjs` 前端 `file.size > ${IDENTITY_IMAGE_MAX_BYTES}`（模板插值 → `file.size > 5242880`）、服务端 `POST /api/identity/avatar` 的 `data.length > IDENTITY_IMAGE_MAX_BYTES`（超 → 400 `avatar_too_large`）用同一常量。
- i18n：`ui.1073`「换一张形象图（PNG / JPEG / WebP，≤5MB）」、`ui.1076`「图片太大（上限 5MB）」；en 同步。
- 顺手修：`life-core/process-model.test.mjs` 的 `budgetPhaseUsed` 给 `ModelBudget` 传 `now: () => NOW`（原用例固定 `NOW` 但 `_load()` 用真实时钟 prune，过 12-29 12:00 后恒红；与 v2.29 无关的预存在时间炸弹）。

### 测试
- `identity-ui.test.mjs` 新增 v2.29 用例：3MB PNG 上传 200、5MB+1 拒绝 400 `avatar_too_large`、页面含 `≤5MB` / `file.size > 5242880`；`identity-image.test.mjs` 新增 3MB 读图成功。
- 反向验证：常量改回 2MB → 2 fail；恢复 → 绿。
- life-core **1378/1378**（原 1376，+2）；bundle **167/167** 不变。

### 文档 / 部署
- 设计《硅基生命-设计-v2.29.md》；ui/i18n 需 `systemctl --user restart life-ui`；`identity-image.mjs`（按需视觉注入的 5MB 守卫）需 **DSH 重启**才生效（lead 最后统一）；不动 live 契约 / 形象图。

## [2.28.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1376/1376；bundle 167/167）

### 修复（3210 身份卡形象图）
- 形象图太小：`.identity-avatar` 从 96px（`max-height:96px;object-fit:cover` 裁剪）改为 **320px 宽 / `max-width:100%` / `height:auto` / `object-fit:contain`**，16:9 三视图能看清；`.identity-head` 改纵向排列（图在上、文字在下），移动端不溢出。
- **点击看原图**：`loadIdentityAvatar` 成功后给 img 挂 `onclick` → `openIdentityAvatarOriginal(img)` → `window.open(img.dataset.objectUrl, '_blank', 'noopener')` 新标签打开 blob 原图（CSP `img-src` 已含 `blob:`）；新增 `setIdentityAvatarVisible(img, visible)` 同时切换 img 与 hint 的 hidden（无图/加载失败一起隐藏）。
- 新增 hint 文案 `ui.1081`（zh「点形象图可看原图（新标签打开）」/ en），i18n 两本字典同步。

### 测试
- `life-core/identity-ui.test.mjs` 新增 v2.28 用例（CSS 320px / max-width:100% / height:auto / 无 max-height:96px / hint / onclick / window.open / zh+en ui.1081）；反向验证：恢复 96px CSS → 新用例红 1，恢复 → 绿。
- life-core **1376/1376**（原 1375，+1）；bundle **167/167** 不变（未动 bundle）。

### 文档 / 部署
- 设计《硅基生命-设计-v2.28.md》；只改 `life-core/ui.mjs`（3210）→ `systemctl --user restart life-ui` 验；**不重启 DSH**；不动契约。

## [2.27.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1375/1375；bundle 167/167）

### 修复（turnTail 回合条）
- `dsh-life-bundle/client.js` · LifeTurnTail 的「查看」改成 **toggle**：已有 detail 时再点 → 收起（`setDetail(null)` + `setDetailError(null)`，不发请求）；没有时照旧拉 `/api/turn-tail/detail`。
- 按钮文字随状态变：展开时「收起」（`turnTail.hide`，zh「收起」/ en「Hide」，两本字典都加）；收起后回到「查看」；收起后 detail 区块不再渲染，再点照旧重新拉取。
- 测试：bundle **167/167**（+1：`turn-tail-ui.test.mjs` v2.27 toggle 用例）；反向验证（撤掉 toggle → 新用例红 8/9；恢复 → 9/9 绿）。
- 设计《硅基生命-设计-v2.27.md》。**client.js 需 DSH 重启生效**（lead 最后统一）。

## [2.26.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1375/1375；bundle 166/166）

### 修复（3210 形象图）
- **根因**：CSP `img-src 'self' data:` 不含 `blob:`，`URL.createObjectURL` 的 blob 图被拦 → 浏览器里 `naturalWidth=0`（破图）；服务端本身 200。修：CSP 加 `blob:`；`.identity-avatar[hidden]{display:none}`（原先被 `display:block` 盖掉）；`loadIdentityAvatar` 去掉无意义的 `content-type: image/*` 头。
- 文案：「头像」→「形象图」（ui.1071 / ui.1072，zh+en 同步改）。

### 新增（形象图 + 视觉自我）
- **上传换图**：3210 身份卡 file input（PNG / JPEG / WebP，≤2MB）→ `POST /api/identity/avatar`（data URL + magic 校验 → 写 `identity-avatar.<ext>` → 契约 avatar 文件名走新版本 + audit `identity_avatar_updated`）→ 页面刷新显示。
- **上传后自动识别**：`life-core/identity-vision.mjs` 调千问 token-plan 的 `deepseek-v4.1-flash-1214`（provider 声明 input: [text, image]，实测能看图；它先花 reasoning tokens，max_tokens 需 2000）生成外观文字 → 填进「外观」textarea（可手动改再保存）；不可用/失败降级提示手填，上传本身不失败。
- **按需视觉注入**：`life-core/identity-image.mjs`（cue 判定：只认「你长什么样 / 长相 / 外貌 / 形象图 / 头像 / 照片…」，排除「这样子」）+ `capture.js` 在 cue 命中时经 `ctx.get('attachments').saveImages()` 换成 DSH ImageBlock，附在同一条 `<life-identity>` extra 消息里；**普通轮不带图**；读不到图 / 无 attachments store → 静默降级纯文字。
- 测试：life-core **1375/1375**（+10：identity-vision 4 / identity-image 3 / identity-ui v2.26 3）、bundle **166/166**（+2：capture-identity-image）；反向验证 4 处（去 CSP blob: → 1 红；去上传路由 → 2 红；去 cue → 1 红；去视觉返回 → 1 红；恢复全绿）。
- 设计《硅基生命-设计-v2.26.md》。

## [2.25.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1365/1365；bundle 164/164）

### 新增（人设 + 形象）
- **契约字段扩展**（无 migration，仍 `voice_and_name_json`）：`appearance`（外观，≤120 字）+ `avatar`（文件名，≤60、安全字符校验，带路径拒）；`IDENTITY_SUMMARY_MAX_CHARS` 200→**260**；摘要加「样子：…」。
- **头像**：`~/.dsh/life/identity-avatar.jpg`（源 B 站封面 art，作者 ZipZipPipe / BV1WHgh6RE2s）；3210「它」tab 身份卡显示头像 +「外观」textarea 可编辑；`GET /api/identity/avatar`（token 门内、state root 读文件、404/401 已测）；i18n ui.1070–1072。
- **live 契约 v2**：name 大肥鱼 / selfName 我 / tone 短句具体反八股 / coreValues+平等 / mustKeep 三条 / appearance「蓝发、女仆裙、毛绒兽耳、大鲸尾；爱吃白米饭，喜欢听故事。」/ avatar identity-avatar.jpg → POST /api/identity owner-approved、version 2、audit `identity_contract_updated`。
- 说明：模型看不到图（无多模态自我认知）；只有外观文字进每轮身份摘要。设计《硅基生命-设计-v2.25.md》。

## [2.24.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1363/1363；bundle 164/164）

### 变更（turnTail 补齐 + 打开）
- **`life-core/turn-tail.mjs`**：`buildTurnTail` 增 `suppressed`（计数）与 `suppressedReasons`（reason→count，缺 reason 计 `unspecified`）；`turnTailDetail` 增 `suppressedCount`/`suppressedReasons`（原 `suppressed` 数组保留）；`emptyTail` 同形。旧 6 字段不变。
- **`dsh-life-bundle/client.js` · LifeTurnTail**：条上变「带入了 N 条旧记忆 · 写入 M · 挡下 K」（0 的项省略）；新增「打开记忆页」链接（`readBase()/#memories`，`target=_blank`）；展开详情加「没带入：最近带入过 2、把握不大 1」一行（理由标签 zh/en，未知 reason 原样）；字典新增 `turnTail.encodedPart/suppressedPart/openMemoryPage/suppressedReasonsPrefix/listSeparator/reason.*`。
- **`life-core/ui.mjs`**：3210 页面支持 `#memories` 初始 tab（带 location 守卫）。
- 测试：life-core **1363/1363**（+1）、bundle **164/164**（+2）；反向验证 2 处（去 suppressed 计数 → 2 红；去记忆页链接 → 2 红；恢复全绿）；旧「恰好 6 字段」断言同步为 8 字段。
- live：`ui-settings.json` 的 `turnTail.mode` → **transparent**（POST /api/settings/turn-tail），`/api/settings` 与 `/api/turn-tail` 已验。
- 生效：ui.mjs 改后已 `systemctl --user restart life-ui`；**client.js 需 DSH 重启**（lead 最后统一）。
- 设计《硅基生命-设计-v2.24.md》。

## [2.23.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1362/1362；bundle 162/162）

### 新增（注入质量）
- **cue 噪声闸**：`recall-quality-gate.mjs` `classifyCueNoise` —— 空/纯标点/寒暄确认短指令（好/好的/嗯/继续/ok/go on/谢谢…，归一化精确匹配，疑问词与实词不在表里）→ 该轮**不调 recall、不注入**，写 `reason=cue_noise` 的空 trace + `capture/recall-skipped` 日志；「你是谁」「护手霜」照常召回。
- **uncertain 档默认不注入**：`filterUncertainCandidates` 用 `impressionFor` 同一口径；被挡项进 trace `suppressed`（`reason=uncertain_tier`）；`recallQuality.allowUncertain`（默认 false）放行；`capture/recall-quality-filtered` 日志。
- **短 cue 抬高门槛**：`relevanceFloorForCue` —— 归一化 ≤8 字 cue 的 admission floor 0.50 → **0.62**（`shortCueChars`/`shortCueFloor` 可配，env 可覆盖）。
- **同轮近义去重**：`dedupeNearDuplicates` —— tokenize + 数字串的 Jaccard ≥ 0.7 只留排名靠前一条（`reason=near_duplicate`）；不依赖 24h 同 id 冷却。
- **设置/3210**：`ui-settings.json` 新 `recallQuality` 段（normalize/merge/publicSettings 生效视图）；设置页 `card-recall-quality` 卡 + `POST /api/settings/recall-quality`（audit `recall_quality_settings`）；i18n ui.1064–1069。
- **根因修复**：`hybrid-retrieval.mjs` 无向量命中时 `semanticScore` 0 → **null**，`impressionFor` 走它既有的 FTS-only 保守分支（否则新库/未回填时所有命中 tier=uncertain，过滤后注入归零）。
- 测试：`recall-quality-gate.test.mjs`（+5）、`injection-quality.test.mjs`（+4，真实 pre-step）；全量 life-core **1362/1362**、bundle **162/162**；反向验证 4 处（关噪声闸 / 关 uncertain 过滤 / 去短 cue 门槛 / 关近义去重 → 各自红 → 恢复绿）。
- 旧测同步：capture-context CUE 4→6 字全词面、observability 默认对象加 recallQuality、recall-hybrid 无向量语义分改断言 null。
- 生效：**需重启 DSH**（capture 启动时加载模块）；live 前后对照（recall-quality-report --days 7 --json）改前基线已记入设计 v2.23 §6，改后待重启再跑。
- 设计《硅基生命-设计-v2.23.md》。

## [2.22.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1357/1357；bundle 158/158）

### 新增
- **语义层优先召回**：`memory-tiers.mjs` —— memory_entry hybridScore +0.06（`semanticLayer`），72h 内 episode +0.02（`recentEpisode`）；`hybridRank` 带出 createdAt；排序链：关系 → 分层 → 纠正 ×0.5；trace entry.flags 记 `semantic_layer` / `recent_episode`；episode 不被踢出。
- **episode 衰减/归档 TTL**：`episode-decay.mjs` + `cli.mjs episode-decay --dry-run|--apply [--days n]` —— >N 天（默认 30）且从未被用过 → 软删 + audit `episodes_decayed`；「用过」= recall_traces injected/selected、diary refs、memory_entries evidence、episode_corrections、relationship_evidence/relation_evidence、encoding_candidates.source_ref、context_tags。
- 测试：`memory-tiers.test.mjs`、`episode-decay.test.mjs`（+4）。
- live dry-run（12-29，--days 30）：active 332 / eligible 0 / keptRecent 332 / used 411（未 apply，默认不动 live）。

## [2.21.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1352/1352；bundle 158/158）

### 新增
- **3210「它」独立 tab**：身份契约 / 身份候选 / 主动性 三张卡从「设置」搬到新 tab（`tab-it` / `panel-it`，`showTab('it')` 加载）；设置页剩三组；不动逻辑与端点。
- **概览「召回质量」卡**：只读 `GET /api/recall-quality?days=7`（复用 v2.15 `buildRecallQualityReport`）→ 有 trace 的轮 / 注入率 / 平均注入 / 延迟 p50·p95 / 降级 / 被提到（弱信号）/ 重复注入 top3；`summary` 新增 `usageSignals` 计数；i18n ui.1053–1063 + `tab.it`。

### 修复（v2.13 审计遗留）
- **A-9**：周报 audit payload 不再带记忆正文 —— `oldHash/oldLen/newHash/newLen`、`contentHash/contentLen`（sha256 前 12 位 + 长度）；测试同步。
- **C-9**：导出 `DB_COUNT_TABLES` / `LIFE_DB_TABLES`；新 `table-inventory.test.mjs` 断言两清单都含 initiatives / identity_proposals。
- 其他：migration 测试名 1..8 对齐；i18n 键正则支持双引号；补 relationshipRecallFor 无 evidence、reconcile days clamp、usageSignals 计数测试。

### 测试
- life-core **1352/1352**、bundle **158/158**；反向验证 4 处（删 tab-it / 塞回原文 / 去 identity_proposals / 去 usageSignals 计数 → 各自红 → 恢复绿）。
- 设计《硅基生命-设计-v2.21.md》。

## [2.20.0] - 2026-12-29

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1347/1347；bundle 158/158）

### 修复（睡眠压缩 v1：让 sleep 真能产出）
- **invalid_output 不再白烧一天**：`sleep.mjs` 把「模型回复不是 JSON 数组」记 `invalid_output` 并在 `maxModelCallsPerRun` 内重试（原来调一次就 break，2 次的额度只用 1 次）；全部失败 → run `failed`（model_all_attempts_failed，可重试、不占当天）。首夜 0 产出的直接原因就在这里（invalid_output 1 → add 0）。
- **宽松解析**：`model.mjs` 新增 `extractJsonValue`（剥 ``` 围栏 → 平衡扫描 `[..]`/`{..}` → `unwrapOpsValue` 解 `{ops:[...]}` 壳）；`abstract` 改用它，prompt 收紧为「只输出一个 JSON 数组…不要代码块」。
- **untrusted_source gate**：核实 72/120 全是 tool episode 的候选（v2.14 已删）；现 69 条候选全过 gate（14 trusted_user + 55 derived），live dry-run gated_out = 0。规则不改（untrusted 不进抽象）。
- **owner pin**：`memory-entries.mjs` 新 `pinMemoryEntry`（derived_summary → direct + injectable=1 + tier core + audit `memory_entry_pinned`，幂等、subject 校验、C-11 拒绝）；`POST /api/memory-entries/:id/pin`；3210 条目详情显示「钉住：让它能被提起」（ui.1051/1052）。
- 测试：`sleep-v220.test.mjs` 6 条（解析 4 形态 / adapter / 重试成功 / 全失败 / pin 单测 / pin HTTP）；反向验证（去重试 → 2 红）。设计《硅基生命-设计-v2.20.md》。

## [2.19.0] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1341/1341；bundle 158/158）

### 新增（注入治理）
- **同 id 冷却**：`life-core/recall-governance.mjs`（小时归一/解析、`injectedWithinWindow`、`correctedEpisodeIds`、`downweightCorrected`）；capture pre-step 在 gate 之前过滤窗口内已注入 id（`trace.suppressed {id, reason:'cooldown'}`、日志 `capture/recall-cooled`、trace 结构不变）；3210「同一条记忆别每轮都塞」卡（关/6/24/72h，默认 24；POST `/api/settings/recall-cooldown` + audit `recall_cooldown_settings`）；env `LIFE_RECALL_COOLDOWN_HOURS` 可覆盖。
- **纠正后降权**：`core._recallHybrid` 对 `episode_corrections` 里的 episode `hybridScore × 0.5` 并标 `corrected`（gate → uncertain；仍可召回）。
- **usage_signal 接线**：根因 = `pickUsageSignal` 只认 memory_entry owner，而 live memory_entries=0、注入全是 episode → 恒 `no_memory_entry`（不是“没用”）。改为 episode 可拥有 trace 级 signal（带 kind/source_kind）；回写仍只 memory_entry（`LIFE_USED_WRITEBACK_ENABLED` 仍默认关）。
- 测试：`recall-governance.test.mjs` 4 条 + `injection-governance.test.mjs` 1 条（真实 pre-step 两轮）；反向验证（去冷却过滤→红；去纠正降权→红）。设计《硅基生命-设计-v2.19.md》。
- 基线（近 7 天）：101 trace / 82 注入（81.2%）/ 122 条 / 1.49 条每注入轮 / 重复 17× / usage_signal 0。**重启后的对照**待 DSH 重启。
- **需 DSH 重启**后 capture 改动生效。

## [2.18.0] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1337/1337；bundle 157/157）

### 新增（候选自动审核分级）
- 新模块 `life-core/candidate-auto-review.mjs`：`classifyCandidate` A/B/C（A=trusted_user + conf≥0.9 + kind∈fact/preference/decision/goal + 非冲突；B=同口径 conf 0.7–0.9 → provisional 3 天无否决→promote；C=其余人工）；`planCandidateAutoReview` / `runCandidateAutoReview`（幂等；audit `candidate_auto_promoted` 带 rule 快照、`candidate_auto_review` 汇总、`candidate_auto_blocked`）；`undoCandidateAutoPromotion`（inserted → 该 entry tombstone；deduped 保留并报 entryKept）。
- 设置：ui-settings `candidateAutoReview.level`（off / A / AB，默认 off）；3210 设置页「候选自动审核」卡 + 下拉（POST /api/settings/candidate-auto-review）；候选卡带 tier 标（ui.1041–1043）；i18n 新键 ui.1035–1040；CLIENT_I18N_KEYS +1041/1042/1043。
- capture tick 读设置跑（level≠off；有变化记 `capture/candidate-auto-review`）；`cli.mjs candidate-auto-review <db> --level A|AB [--apply] [--undo <id>]`（默认 dry-run；apply 先备份 + audit）。
- 测试：`candidate-auto-review.test.mjs` 8 条；反向验证（去 trust 校验→红 1、去置信阈值→红 4）。设计《硅基生命-设计-v2.18.md》。
- live：dry-run 69 条 → A 0 / B 1 / C 68（trust_derived 32、kind_not_auto 34、low_confidence 2）；apply AB（备份 `life-pre-candidate-auto-review-20261228160351.db`）：promoted 0、markedB 1；设置=AB，life-ui 已重启。
- **需 DSH 重启**后 capture tick 的自动审核才生效（重启前只有 CLI 跑）。

## [2.17.0] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1329/1329；bundle 157/157）

### 修复（日记止血：全是 24 号的积压）
- **today-first**：`planDiaryWindow` 先写最新窗口（够 minEpisodes 且静默 idleMs），再回落最早优先的补写（原行为保留）；不再让 12-24 的积压把每一篇日记都钉在同一个旧日期。
- **`diary-backfill.mjs`**（新）+ `cli.mjs diary-backfill <db> --dry-run | --drain [--max n] [--prune-refs] [--model-url ...]`：盘点（覆盖/未覆盖按天、死引用、还差几篇）；清 `diary_entries.source_refs_json` 里指向已删 episode 的死引用；循环 plan→write 补写（validation_failed / model_error 最多重试 3 次）；apply 前 backupTo + manifest，写 audit `diary_backfill_drained`。
- **3210 时间线「补写于」标**：`/api/timeline` 的 diary 项带 `backfilled`（created 的日子 ≠ diary day），UI 追加 `补写于 {date}`（ui.1034；zh/en；CLIENT_I18N_KEYS）；ui.mjs 不硬编码中文。
- **测试**：`diary-backfill.test.mjs` 5 条（today-first / summarize+prune / drain / HTTP 模型 / timeline backfilled）。反向验证两处（today-first 改回 → 红；死引用不删 → 红）。
- **live**：uncovered 229 → 0（三次 drain：3 + 60 + 1 篇；第三次在窗口静默后）；死引用 240 清掉（97 篇）；最终 166 篇：12-24 106 / 12-25 5 / 12-26 6 / 12-27 3 / 12-28 44（+11-30、12-01 各 1）。备份 `~/.dsh/life/backups/life-pre-diary-backfill-20261228153808.db`、`…153900.db`、`…155503.db`。
- 设计记录：《硅基生命-设计-v2.17.md》。**today-first 要 DSH 重启后在 capture 里生效**（drain 已用 CLI 补齐）。

## [2.16.0] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1324/1324；bundle 157/157）

### 变更（3210 设置页重排，按两份 UI 评审）
- **布局**：设置页分四组（日常 / 记忆与推断 / 身份与主动性 / 高级与排查），组标题 + 26px 组距；身份组移到记忆组之后；5 个顶层折叠合并为「高级：token、地址与危险操作」一个 fold（新增 ui.1029–1033）；卡内 fold 去卡片外观，改细线 + 小标题。
- **去重**：11 张卡的重复「刷新」按钮收敛为页顶 1 个（`refreshSettingsPage()` 依次刷新各卡，失败不拦其它卡）。
- **输入框**：全局 textarea 样式（宽 100%、min-height 88px、圆角/边框、resize:vertical）；select 不再拉满（auto，220–280px）；`.field-row` 可换行 + 行距 10px；身份卡改 `.form-grid`（名字/自称两列、口吻整行、3 个 textarea rows 3/3/2）；provider/model 1fr:2fr；授权 ref/session/epoch 三列（1fr 1fr 120px，targets 通栏）；对账 summary-grid 改 3 列。
- **文案**（zh+en 同步，只改值不改键）：ui.194/199/214/229/237/241/245/246/254/257/259/907/911/912/931/948/962/971/985/1015；ui.911「后台模型来源」/ ui.948「后台过程模型」拆名；C-08 / EgressGate / config 主链 / 元认知 等术语改白话；去掉「请」「一键关闭」这类客服腔。
- **测试**：新增 `ui-v216-layout.test.mjs`（3 条：四组 + 合并折叠 + 刷新收敛 / 输入规则 + form-grid + 3 列 / 新文案落地 + 旧文案消失）；`ui-redesign.test.mjs` 的旧 lead 文案断言同步。反向验证：去掉 summary-grid-3 → 1 红，恢复绿。
- 未改行为语义、未改其它 tab 结构；DSH 未重启（只动 3210 页面，重启 life-ui 生效）。设计记录：《硅基生命-设计-v2.16.md》。

## [2.15.0] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1321/1321；bundle 157/157）

### 新增
- **召回质量报告**（设计《硅基生命-设计-v2.15.md》）：`life-core/recall-quality-report.mjs`（`buildRecallQualityReport` / `renderRecallQualityMarkdown` / `lookupInjectedContent` / `RECALL_QUALITY_LIMITS`）+ 薄 CLI `life-core/scripts/recall-quality-report.mjs <life.db> [--days N] [--json] [--samples N] [--out file.md] [--subject id]`（readOnly 打开；不写库）。
  - 指标：注入>0 占比、注入条数分布、reason、degraded、延迟 p50/p95、avgTokens、routes、impression tier、trust、重复注入 top（join episode/memory_entry 短内容+role）、correctedStillRecalled（复用 memory-reconcile 口径）、suppressed/rejections 原因 top、按天趋势；`--samples N` 抽检样本（cue + 注入条目内容 ≤160 字 + score/tier/trust）。
- 测试：`recall-quality-report.test.mjs`(3)：指标断言（注入率 0.75 / 分布 / p50 150、p95 300 / e1 重复 3 次 / correctedStillRecalled 1 / 样本截断）/ 空库与坏 trace JSON 不抛 / CLI 只读 JSON 输出；反向验证：注入计数改坏 → 红 → 恢复。
- live 只读样例：窗口内 95 条可解析 trace、77 条注入>0（81.1%）、注入 109 条（1.42/注入轮）、p50 56ms / p95 302ms、degraded 67。

### 变更
- 无（只读脚本，不改召回/存储；未改 ui、未改 capture）。

## [2.14.0] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1318/1318；bundle 157/157）

### 变更
- **记忆卫生（capture）**：`turn-capture` 不再把 role=tool 的消息写成 episode（`turn_tool` 622 + `turn_tool_summary` 112 = 734 条 live 的根源）。`captureTurn` 新选项 `includeToolUnits` **默认 false**，只记 `stats.toolResultsExcluded`；`capture.js` 显式关；`capture/turn-units` 日志加 `toolExcluded`；turn 元数据/编码统计语义不变。
- **同类机器写作过滤**：`NOISE_PREFIXES` 加 `Agent Teams is available…`、`Background subagent …`、`This is an automatically generated checkpoint…`、`MNEMON RUNTIME MEMORY SNAPSHOT`、`[MNEMON]`、`[SCHEDULE REMINDER BATCH]`、`<goal_complete>`；新增 `NOISE_PATTERNS`（`Agent <name> sent a message:`）；贴在真消息后的 Agent Teams 横幅被剥掉（`继续\n\nAgent Teams…` → `继续`）。
- **存量清理 CLI**：`cli.mjs memory-hygiene <life.db> --dry-run | --apply`——分类 `tool_role` / `host_noise`；apply 前自动备份到 `backups/life-pre-memory-hygiene-<stamp>.db`，事务内软删 episode + 删对应 encoding_candidates + audit `memory_hygiene_cleaned`，输出 `remaining`。live dry-run：tool_role 738 + host_noise 104 = 842。
- **3210 记忆页**：默认隐藏 role=tool，加「显示工具输出」开关（`ui.1028` zh/en）；`/api/memories?tools=1` 才显示（q/group 路径一致）。

### 升级注意
- 需 **DSH 重启**后 capture 改动生效；life-ui 已重启。
- 清理是一次性的（`--apply`），先 dry-run 看计数。

### 已知限制
- assistant 长回复仍入记忆（设计如此）；旧「继续+Agent Teams 横幅」只保留原文；无定时清理任务。

## [2.13.0] - 2026-12-28

> 审计：独立审计 audit-core / audit-ux / audit-tests（三路只读子代理，2026-12-28）→ fix（本版）→ **recheck-v213（窄范围复核：P1/9 P2 全部通过，总评可收口）** · 可发布（life-core 1313/1313；bundle 157/157）

### 修复（v2.2.1–v2.12.1 审计：P1 ×1 + P2 ×9 + 便宜 P3）
- **P1 A-1**：`relationship-recall.mjs` normalize 剥 `#hash` 后缀（真实证据 `episode:e1#abcd1234` 此前永不命中 → v2.7 关系加分/标记/`<life-relations>` 数据链是死的）；补真实形态单测，召回加分测试夹具换成真实形态。
- **P2**：memory-reconcile 每 trace `injected∪selected` 去重（原 ×2）+ episodes `deleted=0` + correction 排除已删；ui 加载失败不再伪装空态（identity proposals / initiatives）；身份候选/initiative 批准两段式确认 + 请求中禁钮；文档编辑卡补 `docEditId`/`docBaseVersion` hidden input。
- **测试补齐**：capture runPolicy → `capture/reconcile-report` 接线测试（F）；relationship-recall 条件断言改无条件；p4 D4b/D5b 负路径；identity-propose fail-closed（无 genesis/权限关/非 active）与非 owner approve 负路径。
- **便宜 P3**：approve 事务化；`decideIdentityProposal` 只认 owner（approvedBy 写死 `owner`）；GET /api/identity-proposals 用 readSubjectParam；draft 数组 ≤20；delete-inventory scopeDefs 加 initiatives/identity_proposals；对账卡「近 7 天」；关系空态提新入口 + aria-label；ui.1015 不暴露工具名；superseded 文案；`<life-tone>`/`<life-relations>` 固定说明句（capture.js，需 DSH 重启）。
- 反向验证：不剥 `#` → 红；不去重 → 红；去 owner 校验 → 红；恢复后全绿。设计记录：《硅基生命-设计-v2.13.md》。
- （A-9 周报 payload 带记忆摘要：recheck 裁定可留、下一版顺手改；A-10 未动；C-9 v7→v8 登记定向断言建议下一版补。）

## [2.12.1] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1313/1313；bundle 153/153）

### 修复
- **sandbox-tools 激活失败（v2.12.0 回归）**：`IDENTITY_PROPOSE_OUTPUT_SCHEMA.epoch` 写成 `type: ['integer', 'null']`，DSH 宿主 JSON Schema 校验器拒绝（`JsonSchemaError: ... epoch.type must be ...`），整个 life-sandbox-tools 插件没有激活（life_note / life_todo / life_reminder / life_identity_propose 全部不可用）。
  改为与旧 `OUTPUT_SCHEMA` 一致的 `epoch: { oneOf: [{ type: 'integer' }, { type: 'null' }] }`，并补 `additionalProperties: false`（根对象与 error 对象）。
- 防回归：新增 `dsh-life-bundle/schema-compat.test.mjs` —— 递归扫描 `createSandboxTools` 全部工具的输入/输出 schema，不得出现 `Array.isArray(schema.type)`；并扫 `sandbox-tools.js` 源码不得有 `type: [` 写法。反向验证：改回 type 数组 → 新测试红 → 恢复后绿。

### 变更
- 无（需 DSH 重启后由 lead 验证插件激活；life-ui 未改）。

## [2.12.0] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1313/1313；bundle 152/152）

### 新增
- **模型写身份候选**（设计《硅基生命-设计-v2.12.md》）：`dsh-life-bundle/sandbox-tools.js` 第 4 个 DSH 工具 `life_identity_propose`（name/selfName/tone/constitutionCore/mustKeep/mayChange/summary/rationale，全可选至少一项 → `createIdentityProposal`；genesis/权限/lifecycle 校验；软失败 `IDENTITY_DRAFT_EMPTY`/`IDENTITY_PROPOSAL_LIMIT`）。只写候选，不碰契约；描述与 render 都写明需 owner 在 3210 批准。
- **3210「身份候选」卡**：照 `GET /api/identity-proposals` 列出候选（待批/已批准/已驳回 + summary/rationale/时间），待批行有 批准/驳回 → `POST /api/identity-proposal/decide`，批准后刷新身份卡；i18n `ui.1014`–`ui.1021`（zh+en），`CLIENT_I18N_KEYS` 加入 JS 用到的 1016–1021。
- 测试：`dsh-life-bundle/identity-propose-tool.test.mjs`(3)（工具→proposal→approve→契约 v2；空 draft/上限/duplicate；HTTP 列表+decide+401）；反向验证：去掉 name 接线 → 红 → 恢复。

### 变更
- 无（schema 仍 v8；不改 capture/召回）。
- **部署注记**：改了 sandbox-tools.js 的工具注册，需 DSH 重启后生效（由 lead 统一安排）。

## [2.11.0] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1313/1313；bundle 149/149）

### 新增
- **对账周报**（设计《硅基生命-设计-v2.11.md》）：`life-core/reconcile-report.mjs`（findLatestReconcileReport / buildReconcileReportPayload / runReconcileReportIfDue / latestReconcileReportView）。
  - 每周至多一份报告：读最新 `memory_reconcile_report` audit 行，7 天内 → not_due；否则调 `reconcileMemories()` 写一行 audit_log（event `memory_reconcile_report`，payload：generatedAt/windowDays/totals/correctedStillRecalled(≤10)/correctedCount/referencedTop(≤10)）；异常不抛。
  - 触发点：`capture.js` 的 `runPolicy` 日常 tick（heartbeat 之后、graph extraction 之前）——try/catch 隔离，失败只记 `capture/reconcile-error`；**改 capture.js，需一次 DSH 重启**。
- **3210「记忆对账」卡**：overview 新增 `#card-reconcile`（三项 totals + 最近报告时间 + 被纠正名单：old→new / 谁改 / 何时 / 纠正后又引用次数 + 刷新按钮）；`GET /api/memory-reconcile` 新增 `latestReport` 字段。
- i18n ui.1001–ui.1013（zh+en）；CLIENT_I18N_KEYS 同步页面 JS 的 T() 键。
- 测试：`reconcile-report.test.mjs`(4，含 HTTP)；反向验证：7 天防重判断改 false → 周报测试红 → 恢复。

### 变更
- 无（schema 仍 v8；不改召回/信任/表结构）。

## [2.10.0] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1309/1309；bundle 149/149）

### 新增
- **关系长出来**（设计《硅基生命-设计-v2.10.md》）：`POST /api/relationships` 新建关系对象（owner 写入，writeContext+runWrite，audit `relationship_created`；同名重复幂等）；`initialRelationshipSummary(target)` 初始摘要；3210 关系页「新建关系对象（名字）+ 记下」（i18n `ui.998/999/1000`）。
- 建完对象后由既有 `relationship` 过程给新 episode 记 evidence → 关系卡证据/摘要 → v2.7 召回加分与 `<life-relations>` 才能吃到真实数据。
- 测试：`relationship-create.test.mjs`(1)（POST→GET→重复→400/401→handler 记证据→证据增长→audit）；反向验证：新建分支改成直接抛错 → 红 → 恢复。

### 变更
- 无（schema 仍 v8；未改过程逻辑/召回加分）。

## [2.9.0] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1308/1308；bundle 149/149）

### 新增
- **身份契约自提议**（设计《硅基生命-设计-v2.9.md》）：schema v8 `identity_proposals` 表 + `life-core/identity-proposal.mjs`。
  - draft 清洗（voiceAndName/mayChange/constitutionCore/mustKeep 四键）与摘要；create 去重 30 天、同时 proposed ≤3。
  - `decideIdentityProposal`：owner approve → 以「现契约 + draft 覆盖」走 `createIdentityContract`（approvedBy=owner、auditRef）→ 版本 +1、旧版 superseded；reject 永久不生效；仅 proposed 可决定。
  - 端点：`GET /api/identity-proposals`、`POST /api/identity-proposal/create|decide`；audit `identity_proposal_created/approved/rejected`。
- 测试：`identity-proposal.test.mjs`(3)（draft / 上限去重 / approve→v2 / reject 终局 / HTTP 三端点 + 401 + audit）；反向验证：approve 分支改走 reject → 红。
- schema v7→v8：`ensureV8Ddl`、`KNOWN_SCHEMA_VERSIONS`=[1..8]、`STARTABLE_SCHEMA_VERSIONS`=[3..8]、`identity_proposals` 登记进 delete-inventory / governance 表清单；既有迁移/导出/导入测试的版本期望同步到 8。

### 变更
- 无其它行为变化（不注入、不改宪法默认值、不改 genesis）。

## [2.8.0] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1305/1305；bundle 149/149）

### 新增
- **记忆可信度对账**（设计《硅基生命-设计-v2.8.md》）：`life-core/memory-reconcile.mjs` 纯只读对账——
  `referenced`（窗口内被召回注入/选中的记忆 + 次数 + 是否被纠正过）、
  `corrected`（窗口内纠正记录：旧文/新文/原因/谁改 + 纠正后又被引用次数 referencedAfter）、
  `totals`（含 correctedStillRecalled = 纠正后又被召回 → 复核重点）。
- 只读端点 `GET /api/memory-reconcile?days=7`（token）。
- 测试：`memory-reconcile.test.mjs`(3)（引用/纠正/纠正后再引用/窗口外/坏 JSON/HTTP 200+401）；反向验证：referencedAfter 置 0 → 红。

### 变更
- 无（未改召回、未改信任层、未改表结构）。

## [2.7.0] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1302/1302；bundle 149/149）

### 新增
- **关系进召回**（设计《硅基生命-设计-v2.7.md》）：`life-core/relationship-recall.mjs`（证据 key 归一 / 关系对象列表 / target 命中 / 关系块行）。
  - 召回加分：query 提到某个关系对象（target ≥2 字）时，该关系的活跃证据条目 `hybridScore +0.08` 并重排；hit 带 `relationshipTarget`；`recall` options 新增 `subjectId`。
  - capture 注入 `<life-relations>`（≤4 行，摘要或称呼），进过滤 + NOISE_PREFIXES，不回写；日志 `capture/relations`。
- 测试：`relationship-recall.test.mjs`(3，含 core 召回前后 +0.08 对比)、`p4-capture` D5（关系块）；反向验证：把 +boost 改成 +0 → 测试红，已恢复。

### 变更
- core 召回新增 subjectId 选项（capture 已传，默认 'default' 兼容旧调用）。

## [2.6.0] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1299/1299；bundle 148/148）

### 新增
- **情绪→决策窄通道**（设计《硅基生命-设计-v2.6.md》）：`life-core/affect-channel.mjs`（liveAffect / affectToneLine / TONE_LINES）。
  - **tone**：有活的情绪标记（衰减后 ≥0.3、年龄 ≤24h）时，capture 注入一行 `<life-tone>`（≤60 字，按最强情绪 kind 的固定语气句）；一次性；该块加入 capture 过滤与 turn-capture NOISE_PREFIXES，不回写记忆；日志 `capture/tone`（affectKind/intensity）。
  - **开口**：`generateInitiatives` 增加 source='affect' 来源——活情绪 ≥0.6 且 24h 内没有 affect 提案时，生成一条 kind='speak' 提案「此刻我心里有点{暖|烦|惦记|释然|没底}——想跟你说说，你有空吗？」（仍为 proposed，需 owner 批准后走 v2.5 注入链）。
- 测试：`affect-channel.test.mjs`(2)、`p4-capture` D4（tone 注入+日志；反向验证：关注入即红）。

### 变更
- 设计修正：草案里的「情绪进 workspace 排序」经核对是空操作（observation 本就排第一且无全局数值分），改为 tone + 开口两通道，已写入《硅基生命-设计-v2.6.md》。
- 不需要新开关：情绪标记由 processes 开关驱动，关掉即静默；不改 facts/召回/权重/身份/外发。

## [2.5.0] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1297/1297；bundle 147/147）

### 新增
- **主动性 v1（它想说的话 · initiatives）**（设计《硅基生命-设计-v2.5.md》）：schema v7 新表 `initiatives` + `life-core/initiative.mjs`（生成/去重/上限/审批/取用）；来源＝到期的牵挂、超时的未决、owner 手写；3210「设置」新卡（列表/批准/拒绝/手写/自动找）；`GET /api/initiatives` 与 `POST /api/initiative/create|decide|generate`；capture 每轮在 leased commit 里尝试生成，并从已批准未用里取一条 → `<life-initiative>` 注入（紧跟 `<life-identity>`，一次性、标 used）；该块被 capture 过滤（`<life-initiative>` + NOISE_PREFIXES），不会被记回。
- 测试：`initiative.test.mjs`(4)、`initiative-ui.test.mjs`(2)、`p4-capture` D3（approved 注入且 used 一次、未批不注入；反向验证：删注入即红）。

### 变更
- schema v6→v7（`initiatives` 表 + 索引）：`KNOWN_SCHEMA_VERSIONS`=[1..7]、`STARTABLE_SCHEMA_VERSIONS`=[3..7]；`initiatives` 登记进 delete-inventory 与 governance 的 life.db 表清单；既有迁移/导出/导入测试的版本期望同步到 7。
- 3210 i18n 新增 ui.984–ui.997（zh/en），CLIENT_I18N_KEYS 同步。

### 已知限制
- 提案由本地规则生成（牵挂到期/未决超时/owner 手写），不调模型；自动文案是模板。
- 注入是一次性的（取用即 used）；主模型当轮是否真的提起它无法强制。
- 无自动外发/行动通道（守 v1 边界）：每 24h 自动生成 ≤2 条、同时 proposed ≤5 条。

## [2.4.0] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1291/1291；bundle 146/146）

### 新增
- **身份契约（初始人格）初始化链条**（设计见《硅基生命-设计-身份契约初始化.md》）：3210「设置」页新增「身份契约」卡（名字/自称/口吻/核心价值/必须保留/可变项），`GET/POST /api/identity` 读写；保存产生新版本（旧 active → superseded）+ owner 批准 + `identity_contract_updated` 审计；核心价值/必须保留的变更按 owner-approval 记录（`createIdentityContract` 原有约束）。
- **注入生效**：`capture` 每轮 pre-step 读最新契约，压成 ≤200 字一行，以 `<life-identity>` 块注入在 `<life-self-state>` 之后；改契约下一轮即生效；该块被 `captureSessionEvent` 与 `turn-capture` NOISE_PREFIXES 过滤，不会被记回记忆；失败只记日志、不阻断该轮。
- 新模块 `life-core/identity-summary.mjs`（校验/摘要纯函数）+ `identity-summary.test.mjs`（5）+ `identity-ui.test.mjs`（3）+ `p4-capture.test.mjs` D2（注入且不回写；反向验证删注入即红）。

### 变更
- 3210 i18n 新增 ui.970–ui.983（zh/en），`CLIENT_I18N_KEYS` 同步。

### 已知限制
- 注入的是契约摘要（每轮约 ≤200 字的身份描述），不改变模型权重或系统提示；不保证行为一致性。
- 只有 3210 有可编辑入口；DSH 面板暂无该卡片。
- 身份契约不参与召回（按需求不进检索链路）。

## [2.3.1] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1283/1283；bundle 145/145）

### 修复
- `embed --backfill` 永远只处理列表前 `limit` 行：先 `slice(0, maxRows)` 再跳过已是最新向量的行，导致重复跑时每次都跳过同一批、后面的行永远轮不到（默认 `--limit=200` 时真实库卡在 200/954）。改为扫描全表、凑够 maxRows 条「待嵌入」再停；`attempted` 记实际扫过的行数。新增 `cli-embed.test.mjs` 回归（5 行、`--limit=2` 连续三次分别嵌 2/2/1 并转 `ready`；旧逻辑下必红）。

### 变更（数据/开关，2026-12-28）
- 语义索引已补齐：`embedding_meta` 从 `disabled` → `ready`，954/954 行（100%）嵌入，`bge-small-zh-v1.5`/512 维、本地 embed-shim。
- 三个默认关的开关已由 owner 在 3210 打开：`workspace.enabled=true`、`hints.enabled=true`（含提示披露确认）、`processModel.enabled=true` 且 `perProcess.narrative/metacognition=true`（披露确认绑定 `qianwen/deepseek-v4.1-flash-1214`，预算 3/日）。开启前已备份 `backups/life-pre-switches-20261228-190844.db`。

## [2.3.0] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（life-core 1282/1282；bundle 145/145）

### 新增
- `cli.mjs agent-noise <life.db> --dry-run | --apply`：清理开发子代理会话被 capture 录成记忆的噪声。判定只看会话首条 episode：内容以 `Agent lead sent a message` 开头，或 role/kind 为 tool（子代理续跑会话）。`--apply` 在 WriterLease + 单事务内：每个 episode 走 `store.deleteEpisode`（软删 + 双 FTS + 长期记忆墓碑）、删除该会话派生候选与 `source_envelopes`、写 `audit_log agent_capture_cleaned`（仅计数）；`--dry-run` 只读、不返回正文；幂等（第二次 0 条）。
- 捕获过滤：以 `[TEST]` 开头的消息与 `Agent lead sent a message` 开头的子代理任务书不再入库（`turn-capture.mjs` 的 `NOISE_PREFIXES` 与 `captureSessionEvent`）——以后测试数据用 `[TEST]` 前缀标明，不污染正常记忆。

### 变更（数据）
- 真实库已清理一次：158 个子代理会话 / 1148 episodes（软删）/ 1515 candidates / 1148 source_envelopes；清理前已备份（`backups/life-pre-agent-noise-20261228-174452.db`，sha256 `49edb06d...`）。清理后 live episodes 917、5 个会话。
- 新增 `life-core/agent-noise.test.mjs`（4 条）。

## [2.2.2] - 2026-12-28

> 审计：自测 + 反向验证（未独立审计）· 可发布（bundle 145/145；life-core 1278/1278）

### 修复
- DSH「生命记忆」面板点「更多」后整页空白、必须刷新才能退回：`renderMore` 的习惯卡片把 `badge('Muted')`（一个 React 元素）放进了 `style` 属性，React 对 style 值做 String() 时撞上元素的 `$$typeof` Symbol，抛 `TypeError: Cannot convert a Symbol value to a string` 导致整个 main slot 被错误边界卸载。改为 `{ ...theme.badge, ...theme.badgeMuted }`。
- 新增 `client-theme.test.mjs` 第 4 条：`style` 不得是辅助函数调用 / React 元素，并锁住修复后的徽章写法；回退到旧行即红。

## [2.2.1] - 2026-12-28

> 审计：自测 + 变异检验（未独立审计）· 可发布（bundle 144/144；lead 复跑）

### 变更（仅样式）
- DSH「生命记忆」面板改为 DSH 原生设计 token：旧 `--dsw-alias-border / -bg-secondary / -text` 在 DSH 中不存在（深色主题下回退成浅灰 `#d9dee7` 亮边），现用 `--dsw-alias-bg-layer-*`、`--dsw-alias-border-l1..l4`、`--dsw-alias-label-*`、`--dsw-alias-state-*`、`--dsw-radius-*`、`--dsw-font-mono`；点阵底纹、等宽小标签+tabular 数字、激活导航左侧亮条、连接状态 pill 加圆点；去掉紫蓝渐变徽标（改十字准星方块）。
- 新增面板作用域 CSS（`[data-dsh-part="life-page"]`）：tab/按钮 hover、focus-visible 轮廓、selection、滚动条。
- 新增 `client-theme.test.mjs`（3 条）：锁 token 契约、无紫色渐变、面板 CSS 存在。

## [2.2.0] - 2026-12-28

> 审计：audit-v220（独立审计·需先修 P1+4 P2）→ fix-v220 → verify-v220-fix（收窄复核）· 可发布（lead 复跑 1276/141）

### 新增
- **FR-63 63.2–63.4 后台过程模型真实过程调用（默认关）**：按《设计 v2.2》v0.3 §4（用户 U3 裁「按设计」）——注册表 `process-registry.mjs` 的 `modelCall` 白名单改为 **`narrative`+`metacognition`**（加载期断言=白名单）；新 `life-core/process-model-call.mjs`：**结构化摘要**（字段取自既有 receipt/signals；`n:`/`mc:` 伪句柄只做本地映射，不发给模型也不落库；组装前 `readGuardsFresh` 重读 guard，命中 never_mention/private 或证据已删即剔除，剔除后为空→`skipped_no_summary` 0 调用；**≤1200 字符/≤40 句柄**，超限记 `summaryTruncated`）、固定 system `process-model-call-v1` + 单条 user JSON（`{schema:'process-model-summary-v1',process,processVersion,summary}`；**无原文/姓名/标题/裸 id/历史/路径/工具/授权**）、`maxTokens=256`/`temperature=0`/`maxRetries=0`；**严格 JSON**（`kind∈该过程 outputs`、固定 `reasonCode` 枚举、`refs⊆输入句柄`、`confidenceBand`、最多 2 条、精确 4 键；额外键/非枚举/越界/`isInstructionLike` 命中→整条 `invalid` 0 候选），**C-10 data-only**。**只落**该次 run 的 `process_runs.output_json.modelCall {modelCallVersion, candidates, summaryDigest}` 与 `input_json {summaryDigest, handleCount}`，**模型输出文本不落库**。`process-workspace.mjs` 投影候选（句柄本地解析、重读 guard/证据、`PER_KIND_CAPS`），**只显示固定文案 + 徽标「过程模型（候选）」**，不开 `open_decisions`、不进召回/注入/授权。
- **预算、披露与可观测**：`process_model` 预算默认 **2→3/日**（白名单 2 过程 × 每过程 1 + 探针 1；env `LIFE_MODEL_BUDGET_MAX_PROCESS_MODEL_PER_DAY` 可覆盖）；每过程**本地闸 1/日**（读当日 `background_model_call`，只计 `kind:'process'` 且 `outcome∈{ok,empty,error,invalid}` 的行，`skipped_*`/`duplicate` 不计不扣）；披露升级 **`process_model-v2`**，`processModelFingerprint(provider, model, noticeVersion)` **含版本**（旧 v1 ack 失效）；`processModel.perProcess{narrative,metacognition}` 默认 **false**；`POST /api/settings/process-model` 收 `perProcess`；`/api/observability.model.processModel` 增 `{perProcess, callsToday, lastOutcome}`；`background_model_call` 审计扩 `kind/process/processVersion/modelCallVersion/candidateCount/summaryDigest/outcome` 等（真调用路径 `skipped_*` 也写一行、仅白名单字段）；`dsh-life-bundle/capture.js` 在过程 tick 成功后经租约/预算/EgressGate 调用，**默认关 0 调用**；`SURFACES` 仍 **14**、schema 仍 **v6**。
- **测试**：`cd life-core && node --test` **1276/1276**、`cd dsh-life-bundle && node --test` **141/141**（默认发现）；根文件口径 `node --test *.test.mjs` 实跑 **1274/138**。自 v2.1.0 的 1262/141 增 **+14/0**：新 `process-model-call.test.mjs`（11 条）、`process-settings.test.mjs`（5→7）、`process-privacy.test.mjs`（+1），并同步 `process-registry`/`budget`/`process-model`/`background-model`/`observability` 的 golden；bundle `process-workspace-boundary` 改写（不再以 `capture.includes('process_model')===false` 空过）。

### 修复
- **P1 披露重确认绕过（audit-v220）**：任何使生效状态为 ON 的 `POST /api/settings/process-model`（使能 / 仅改 `perProcess` / 换目标后 off→on）只要当前目标未披露且无显式 `acknowledgeNotice:true`，一律 409 `PROCESS_MODEL_NOTICE_REQUIRED` 且零写入；只有显式 ack 才写 `noticeSeenAt`+`noticeFingerprint`，非 ack 请求保留旧值（换模型不会用旧 seenAt 绑定新指纹，旧 v1 ack 不静默升级 v2）。
- **P2 总闸（audit-v220）**：过程调用前读 `processes` 总闸，关 → `skipped_disabled`（reason `processes_off`）、0 调用、`ran:false`。
- **P2 披露文案（audit-v220）**：3210 `ui.914` zh/en 改为 v2 口径（结构化摘要/默认关/每天≤3 次/只作工作空间候选）。
- **P2 `summaryTruncated` 落库（audit-v220）**：`candidateCount>0 || summaryTruncated` 即生成 `modelCall` 块（0 候选写 `candidates:[]` + `summaryTruncated:true`）；摘要/句柄上限可经测试缝覆盖（生产默认不变）。
- **P2 旧测试空过（audit-v220）**：bundle `process-workspace-boundary.test.mjs` 改为断言「真实调用已接在 gated tick 后（`runProcessModelCall`+`runLeased`）、仅成功且有回执才发」，context/core 仍无消费。

### 变更
- **`process_model` 预算默认 2→3/日**（§4.4 重算：2 过程 × 1/日 + 探针 1/日；`maxRetries=0`，失败占当日该过程额度）。
- **披露指纹含版本**（`process_model-v2`）：换 provider/model 或披露版本均需重新 ack。
- **注册表 `modelCall` 白名单**：仅 `narrative`/`metacognition` 为 true，加载期断言=白名单；白名单外过程仍零模型。
- `SURFACES` 仍 14、schema 仍 v6（不加表/列/预算 scope）；模型输出只作工作空间候选，不进召回/注入/授权/身份，不自动开票、不触发工具或自动行动。

### 升级注意
- 所有新开关默认关：`processModel.enabled=false`、`processModel.perProcess` 默认 false；升级后 0 调用，需「开关 + 披露 v2 ack + perProcess + 背景模型可用」才真调。
- 旧 v1 ack 失效，需重新披露确认；换 provider/model 也需重新 ack。
- 本版不升 schema、不改库、无迁移步骤；`SURFACES` 仍 14；既有 5 个后台调用不重路由。
- 真实调用只挂在过程 tick 之后（`narrative`/`metacognition`）；未开开关时行为与 v2.1.0 一致。

### 已知限制
- **FR-57–59 未实施（U1 延后）**：用户 12-28 裁「等真有需求再说」；《设计 v2.2》保留预备设计，未写实现/测试；**FR-55 未采纳**。
- **63.2–63.4 只有假 stream 测试、真实 provider 未实跑**（默认关，需开关+披露后才真调）；`skipped_no_summary`/截断等走测试缝。
- **TE-B/TE-C 未执行**（FR-52 仍部分）；**C9 待校准**。
- audit-v220 的 P1+4 P2 由 fix-v220 修复并在 verify-v220-fix 收窄复核可发布（详见《审计台账》）。

## [2.1.0] - 2026-12-28

> 审计：audit-v210（独立审计）· 可发布 → fix-v210（3 条 P2；lead 自测+变异检验，未再独立审计）· lead 复跑 1262/141

### 新增
- **FR-61 过程注册与统一调度**：新增 `life-core/process-registry.mjs`——**8 条注册表**（5 条可调度 `sentiment`/`relationship`/`metacognition`/`narrative`/`habit` + 3 条 `declared`（`encoding`/`consolidation`/`prospective`）只登记不重写，加载期校验）；`process-runner.mjs` 改从注册表读过程名/触发器/日额，**统一调度 + 单过程失败隔离**；开关公式 **`processes ∧ (perProcess[name] ?? true)`**（`perProcess` 只可收紧，`processes=false+perProcess=true` 仍关；`habit` 再 ∧ `habits.enabled`）；`habit` 预算引用 `HABIT_LIMITS.perDay=2` 单一事实源；回执写 `processVersion`/`processParamsHash`，版本/参数变更首跑写 **`process_version_first_run`** 审计（失败不写）。`life-switches.mjs` 统一 file>env>default（损坏不抛），`/api/settings` 增 `processes`/`perProcess`/`hints` 三节与 validator。
- **FR-62 有限工作空间与冲突仲裁**：新增 `life-core/process-workspace.mjs` `assembleWorkspace` **读时装配**（maxItems 12 / 每类 4 / hint 1 / 摘要 120 / 证据 3 / 14 天 TTL，信封无正文无裸 id）；`GET /api/workspace`；`process-metacognition.mjs` 过程冲突票写既有 `open_decisions`（**`provenance='process:workspace'`**、确定性 id、**`INSERT OR IGNORE`**、resolved 后 **14 天抑制**、变化才审计）；`/api/decision/status` **四选一复核**（`CONFLICT_CHOICE_INVALID`/`resolved`/`context`/`process_conflict_resolved`），3210 工作空间卡；**guard 过滤冲突票**（bare + 各 `kind:` 前缀 handle 命中即整项剔除、票行保留、撤销后恢复）、`/api/extras` 过滤、面板只读卡；**不进召回/注入**。
- **FR-64 习惯倾向提示（独立开关，默认关）**：新增 `life-core/habit-hint.mjs` **规则模板**（F1–F8；guard/读失败/删除/指令式/纠正 fail-closed；≤60 字；zh/en；无原文）；**每轮 ≤1 条**，**只进 workspace**（`habit-hint.mjs` 仅 `process-workspace` 调用），带**来源徽标**、`isInstructionLike` 过滤、guard 隐藏；**hints 开/关 golden 逐字节一致**（`habit-hint-golden.test.mjs`：召回/候选/分数/注入文本/trace/标签一致，0 模型调用）。
- **FR-63 B 后台过程模型调用（最小可交付）**：`egress-coverage.mjs` **`SURFACES` 13→14**（仅 `process_model`，`COVERAGE_MATRIX` 同步）；披露门按 `(provider,model,'process_model')` **指纹**比对（换目标须重新确认）；`process_model` 预算 **2/日**；新 `process-model.mjs` **无数据固定探针**（`LIFE probe v1…`，不解析不落表）、`background_model_call` 审计白名单 10 字段（无 prompt/正文/密钥/输出）、`skipped_no_model`（0 预算 0 审计）、`skipped_model_config`/`skipped_notice`/`skipped_budget` 不写审计；`POST /api/settings/process-model`（未 ack 409 `PROCESS_MODEL_NOTICE_REQUIRED`、目标不可用 409 `PROCESS_MODEL_MODEL_REQUIRED`、审计仅变化）与 `POST /api/processes/model-probe`；3210 卡 + 面板只读卡；**63.2–63.4（真实过程调用/输出候选解析/周期路径）未验，留 v2.2**。
- **测试**：`cd life-core && node --test` **1262/1262**、`cd dsh-life-bundle && node --test` **141/141**（默认发现口径）；根文件口径 `node --test *.test.mjs` 实跑 **1260/138**（默认发现另含 `life-core/test.mjs` 2 条与 `dsh-life-bundle/core/core.test.mjs` 3 条）。自 v2.0.0 的 1215/137 增 **+47/+4**：`process-registry` 5、`process-settings` 5、`habit-hint` 7、`process-workspace` 11、`process-model` 13、`habit-hint-golden` 1、`process-runner` +4、`observability` +1；bundle `process-workspace-boundary` 3、`client-process-model` 1。

### 修复
- **P2 reason 名统一 `disabled`（audit-v210）**：设计卷把 gate 关的返回 reason 统一为既有词 `disabled`（与 v1.0 `processes` 关一致；`perProcess[name]=false` 仍为 `process_disabled`），实现/测试未动。
- **P2 冲突票过 guard（audit-v210）**：开票时 `options_json.evidenceHandles` 追加对象 handle（`relationship:{relId}`/`self_state:{versionId}`/`memory_entry:{entryId}`，仍只 hash 无裸 id）；装配时按 bare + 各 `kind:` 前缀算 `ev_` handle 与票面比对，任一命中整项剔除、票行保留、撤销后恢复，`conflictsOpen` 只计可见票。
- **P2 hints golden（audit-v210）**：新增 `habit-hint-golden.test.mjs`，锁「提示开/关时召回与注入逐字节一致」且 hint 不进注入。

### 变更
- **`SURFACES` 13→14**（仅 `process_model` 外发面）；`COVERAGE_MATRIX` 与 `egress-coverage`/`graph-egress`/`process-privacy`/`background-model` 的 golden 全量同步。
- **新开关默认关**：`hints`（倾向提示，独立开关）、`processModel`（后台过程模型调用）默认关，`perProcess` 默认全开但只可收紧；关时行为回 v2.0.0（hints 关→工作空间无 hint；processModel 关→0 调用 0 预算）。`processes` 仍默认 0（既有）。
- schema 仍 **v6**（不加表/列，冲突票复用既有 `open_decisions`）；不新增被调度过程（8 条中 5 可调度 + 3 declared）、不重写既有 5 过程与既有 5 个后台调用；工作空间/提示不进召回/注入。
- i18n 3210 `ui.930–963`、面板 `ui.342–348`（zh/en 对齐、`CLIENT_I18N_KEYS` 同步）。

### 升级注意
- 本版不升 schema、不改库、无迁移步骤；升级后所有新开关默认关，按需在 3210 设置页开启（读披露后 ack）。
- `perProcess` 只可收紧：`processes=true` 时逐过程关；`processes=false` 时 `perProcess=true` 不会打开。
- 后台过程模型先用 `POST /api/processes/model-probe` 显式触发一次无数据探针（扣 `process_model` 2/日预算；3210 独立进程无模型端口时 `skipped_no_model`、0 预算 0 审计）；披露指纹按 `(provider,model,'process_model')`，换 provider/model 或未 ack 返回 409。
- `SURFACES` 13→14；按面清单断言的下游 golden 已同步。

### 已知限制
- **FR-63 真实调用 63.2–63.4 未验**（真实过程调用/输出候选解析/周期调用路径/输出指令扫描），留 v2.2；本版只有 B 最小可交付（surface+披露指纹+预算+无数据探针+审计）。
- **FR-57–59 未开始**（跨设备三件，v2.2）；**FR-55 未采纳**（Q1）。
- **TE-B/TE-C 未执行**（FR-52 仍部分）；**C9 待校准**（旧 2 条 `and` 噪声行清除路径已提供，真实库未动）。
- 工作空间只在 3210 读时装配、不注入主路径；hints 为规则模板（无模型语义），只显示 cue/action 词元；FR-63 真实调用无输出解析/回写。
- audit-v210 的 3 条 P2 由 fix-v210 修复（lead 自测+变异检验，未再独立审计）；无新表、无 schema 变更。

## [2.0.0] - 2026-12-28

> 审计：audit-v200（独立审计·需先修）→ fix-v200 → verify-v200-fix（收窄复核）· 可发布（lead 复跑 1215/137）

### 新增
- **FR-60 习惯引擎 v1（记录/影子，默认开）**：习惯从「影子」升为长期状态——`HABIT_OUTCOMES` 增 `failure`（`failureFactor=0.80`）、`paramsVersion='habit-v2'` + `paramsHash`；`result` 列改存 JSON sidecar（evidenceRefs≤24 / time_band / evidenceState / guardTouched），对外统一走 `habitRowSummary` 安全投影（`/api/extras`、`/api/habit-shadows`、`/api/habits` 不再外露裸 episode id）；证据传播 `detachHabitEvidence` 与 `deleteEpisode`/`setGuard` 同事务（删源→`insufficient`，guard→`guarded` 优先）；既有习惯不再依赖窗口 cue 阈值。两层开关 `habit-switch.mjs`（`ui-settings.habits.enabled` > env `LIFE_HABIT_ENABLED` > 默认 `true`，坏文件 fail-safe）；`observability.habits`、`settings.habits`、`GET /api/habits`、`POST /api/habits/correct`、`POST /api/habit/delete`（墓碑 + `habit_cleared{count}`）；3210 新习惯卡（开关/披露/列表/「这条不对」/「这次没发生」/两步清除），DSH 面板只读安全摘要（禁 `x.result` 拼接），i18n 3210 `ui.902–910` + 面板 `ui.333–336`。写闸审计：habit delete/correct 的 `diff` 为空，新审计记录不含 `evidenceRefs`/cue/action/episode id。
- **FR-56 后台过程模型选择（轻量，仅配置层）**：`ui-settings.json.backgroundModel` 三值（`follow-main` 默认 / `dsh` 指定 provider·model / `off`）+ env `LIFE_BACKGROUND_MODEL`，优先级 ui-settings > env > 默认；新 `background-model.mjs`（provider≤64 无 `/`、model≤128；未知 mode 或 `dsh` 缺 provider·model → `BACKGROUND_MODEL_INVALID` 且 effective `off`，fail-closed 不回落）；`GET/POST /api/settings/background-model`（非法 400 + `background_model_invalid` 审计、不写配置）；切换写 `background_model_changed {from,to,provider,model,noticeSeen}`；`/api/observability.model {current,lastSwitch,lastError,resolved,invalid,source}`；`budget` 增 `process_model` 2/日（`maxProcessModelCallsPerDay:2` + env），第 3 次 `daily_phase_limit`；3210 设置卡 `ui.911–929`、面板只读卡 `ui.337–341`。**本版无消费者**（0 调用、0 消耗）。
- **PR-1 判别度过滤与旧噪声清除路径（C9 前置）**：`habit-strength.mjs` 增 `maxCueShare/maxActionShare=0.25`（严格 `<`，N=scanned，action 背景=同 subject+session+turn 的 assistant 行）、`noiseSkipped` 计数、guard episode 排除；`habit-noise.mjs`（`findHabitNoise` 纯函数、`deleteHabitRowsWithTombstone` 墓碑先行+单事务+计数审计）；`cli.mjs habits-noise --dry-run|--apply`（dry-run readOnly 且 sha 不变；apply 需 `--ledger/--hwm` 存在、持租约、HWM 校验、tombstone first、重放不复活）。
- **测试**：`cd life-core && node --test` **1215/1215**、`cd dsh-life-bundle && node --test` **137/137**（默认发现口径）；根文件口径 `node --test *.test.mjs` 为 **1213/134**（默认发现另含 `life-core/test.mjs` 2 条与 `dsh-life-bundle/core/core.test.mjs` 3 条）。自 v1.0.2 的 1173/134 增 **+42/+3**：`habit-discrimination` 7、`habit-switch` 2、`habit-noise` 6、`habit-engine` 7、`habit-redline` 4、`background-model` 11、`budget` +1、C9 停用词 3；bundle `client-habits` 1、`client-background-model` 1、`capture-context` +1。

### 修复
- **guarded 不再自动 success（audit-v200）**：`plan` 从既有行 `result` 建 `guardedHabitIds`，候选循环与既有习惯直配均跳过 guarded，`apply` 对已有 guarded 行直接返回（strength/计数/evidence 零变化），`collectFadeOps` 也跳过；3210 非 active 行隐藏「这条不对/这次没发生」只留「清除」，`/api/habits/correct` 服务端同样拒绝 guarded（400）。为什么：guarded（别提/隐私）是硬边界，不该被新一轮成功计数覆盖。
- **follow-main 不再编造目标（audit-v200）**：`mainChain` 去掉硬编码兜底，仅当注入 config 同时含 provider+model，或 env `LIFE_PLUGIN_PROVIDER`/`LIFE_PLUGIN_MODEL`，或 `<root>/plugin-main.json` 才算 `resolved`，否则 `resolved:null` 并显示占位 `ui.929`；`capture.js` 启动后把生效主链写 `<root>/plugin-main.json`（0600 原子、best-effort）；`ui.mjs` 仅采信真实注入 `model`，状态行不再出现假 `qianwen/...`。为什么：配置页不能显示一个并未生效的模型。
- **非字符串 mode fail-closed（audit-v200）**：`normalizeBackgroundModelConfig` 保留存在的非字符串 `mode`，`resolveBackgroundModel` 的 settings 分支按 `mode!==undefined` 进入校验；env 仅 `undefined` 视为缺失，`null`/number/bool/object/array/空串一律 `BACKGROUND_MODEL_INVALID`→`off`。
- **护栏补强（audit-v200 建议）**：`habit-redline.test.mjs` 补全禁读清单并动态覆盖全部 `process-*.mjs`（`habit_patterns` 读者白名单含 `import-preview`/`cli`/`habit-noise` 等）；`habits-noise --apply` 的 ledger/HWM 存在性与一致性校验移入 `withWriterLease` 回调内（仍 fail-closed，持租约+缺 ledger 先报 `WRITER_LEASE_BUSY`、释放后报 `HABIT_LEDGER_MISSING`、零删除）。

### 变更
- 习惯引擎**默认开**（`habits.enabled` 默认 `true`；关时回到 v1.0.2 只记录行为），仍只记录不进召回/注入/授权；schema 仍 **v6**（不加表/列，无迁移）；`SURFACES` 仍 13（无新外发面）；现有 5 个后台调用（编码/巩固、日记、反思、安静整理、图谱抽取）**不重路由**，仍走插件 `config` 主链；3210 旧「影子习惯」卡换为新习惯卡（删字典 `ui.251/252/463`）。
- PR-1 的旧 2 条 `and` 噪声行由 `habits-noise --apply`（墓碑先行）一次性清除，CLI 走写闸，不提供 3210 dry-run 入口。

### 升级注意
- 本版不升 schema、不改库、不新增外发面，无迁移步骤；`LIFE_HABIT_ENABLED=0` 可一键回到 v1.0.2 仅影子的行为。
- 后台模型默认 `follow-main`、且本版无调用消费者；要指定模型可写 `ui-settings.json.backgroundModel`（或 env `LIFE_BACKGROUND_MODEL`），非法值会 fail-closed 为 `off` 并在设置页显示 `invalid`（不会回退 follow-main）。
- 升级后 3210 设置页若显示「未解析」占位，说明 `<root>/plugin-main.json` 尚未生成（capture 重启后写入）或未注入 model——属预期，不误导为某一具体模型。

### 已知限制
- **FR-56 只有配置层**：本版无消费者——后台过程模型调用在 v2.1 的 FR-63 才验调用、`process_model` egress surface 与 trace；现有调用不重路由已由回归锁定。3210 独立进程的 follow-main `resolved` 取注入/桥文件，不读 DSH 内部；provider/model 为输入框（候选枚举留 FR-63）。
- **FR-57–59 与 FR-61–64 未开始**（批次 v2.1/v2.2）：跨设备三件只做预备；过程注册/工作空间/冲突/倾向提示未实现。
- **TE-B / TE-C 未执行**（FR-52 仍「部分」）；C9 仍待校准（旧 2 条 `and` 行清除路径已提供，真实库未动）；C9 复查中的同类噪声（`life→core`、`message→core`）由 PR-1 的判别度过滤处理，待 C9 复查确认。
- 3210 无 `habits-noise` dry-run 预览入口（仅 CLI）；习惯 context 仅 `time_band`（未取 scene）；guarded 为「只可清」，`insufficient` 仍允许新独立证据累计回 active。

## [1.0.2] - 2026-12-28

> 审计：audit-v102（独立复核）· 可发布（audit-v101 发现 → fix-v101 + te-a-tagged 两路修闭环合流；lead 复跑 life-core 1173/1173、dsh-life-bundle 134/134 全绿）

### 修复
- **P1 组删除授权目标绑定（audit-v101）**：`deleteGroup` 在开账本前强制校验——授权绑定 `targets` 时，targets 必须覆盖组自身（`group:<id>`）或全部 live 成员，且不得含无关 target；否则 403 `DELETE_AUTHORIZATION_TARGETS_MISMATCH`、零写入零墓碑（无绑定授权不可带 targets）。3210 删组两步确认的第二击自动取覆盖集（组目标 / 全部成员目标 / 未覆盖则不发送请求）。为什么：旧实现带任意授权即可删整组，越权删除可绕过 C-08 绑定。
- **P2 en 全角标点清零**：`ui.mjs` 16 行 + `client.js` 20 行硬编码全角标点迁入字典 `punct.*`（zh 全角 / en ASCII，ui 7 键、client 6 键）；en 字典/渲染页/源码新增 U+3000–303F、FF00–FFEF 扫描。
- **P2 i18n 死键清理**：删 `ui.832/840/898`，新增 8 键 → zh/en 各 **966** 键（`ui.*` 899）；测试加「字典 key 必须有引用点」；bundle 面板字典 494 键。
- **P2 组成员与导出**：`addItemToGroup` 校验 owner 存在/同 subject/未墓碑（`GROUP_OWNER_NOT_FOUND`→404）；`/api/groups` 预览只列 live 同 subject 成员并按 live 计数；`GET /api/export?group=` 改用 `readSubjectParam`（`?subject=` 生效）。
- **P2 召回不读 groups 的扫描扩面**：方法级扫描覆盖 `index.mjs`（组 SQL 白名单 10 个非召回方法）与 `memory-entries.mjs`（仅 `listEntries` 显示过滤）。
- **P2 client-i18n 补切换后渲染**：新增用例锁「zh→en→zh 重新渲染、en 0 中文 0 全角标点」。
- **TE-A 诚实性（audit-v101）**：A 轮 `conclusion.claim` 仅在 on 有 `effective>0` 时写「状态改变→注入改变」，否则写「开关/候选池→注入改变（未验证情境打分）」并记 `claimBasis`（A 轮 `contextApplied=0/36`）；修 `runs[].injected.contextScore/finalScore` 恒 0 的测量 bug；`runId` 落 JSON 顶层；记录/测试改从 JSON 读。
- **测试**：`cd life-core && node --test` **1173/1173**、`cd dsh-life-bundle && node --test` **134/134**（默认发现口径）；根文件口径 1171/131（默认发现另含 `life-core/test.mjs` 2 条与 `dsh-life-bundle/core/core.test.mjs` 3 条）。自 v1.0.1 的 1166/133 增 +7/+1（groups 13→18、i18n 10→11、experiment-record 4→5、bundle client-i18n 7→8）。

### 变更
- **TE-A B 轮（带 active 标签快照重跑）**：新增 `life-core/scripts/te-a-tag-snapshot.mjs`，固定规则在 `/tmp` 副本打 active 标签（348 owner / 1,996 条：topic 1,648 + time_band 348，vocab 104；真实库未开、冻结快照前后一致）；`--frozen v1.0-te-a-tagged-2026-12-28 --run-id te-a-tagged-2026-12-28T0300Z` 重跑 36 条查询 × on/off：applied/effective **36/36**、hit@3 **on 16/36 vs off 14/36**（+0.055556）、无标签挤出 **0/0**（`rate=null`）、禁项注入 **0**、p95 on 48.352 / off 33.487 / overall 42.279 ms；B 轮 `claim='状态改变→注入改变'`。原始结果 `硅基生命-实验记录-v1.0-TE-A-tagged.json`、标签清单 `…-tagged-tags.json`；实验记录 §1/§4.2 增 B 轮。
- A 轮原始结果仍为 `硅基生命-实验记录-v1.0-TE-A.json`（`runId=te-a-real-2026-12-27T1420Z`，hit@3 on 17/36 vs off 14/36，p95 on 22.840 / off 17.262 ms）。

### 已知限制
- **FR-52 仍「部分」**：TE-A 已跑两轮（A 无标签、B 带 active 标签），但 **TE-B / TE-C 未执行**；两轮都只是注入层面的对照，不是《实验方案》§4 的 no_memory/tool/auto 三条件。
- **B 轮标签是规则夹具**（cue 抽 ASCII token + CJK 二元组，词表含噪声），不是真实自动打标；**无「候选池固定、仅情境开关」隔离臂**，on/off 差异仍是「候选池/排序链 + 情境排序」的合成，不能净归因情境排序；**B 轮 hit@3 未提升**（16/36 vs 14/36，比 A 轮 on 少 1）。
- **TE-A 命中数不是人工标注**：36 条查询为「原文对自身」自标注、桩模型 `local-no-network`、命中口径是注入前 3 条是否含预期条目（不是模型回答正确率）。
- 其余 v1.0.1 已知限制不变（自动打标只写 episode `context_tags`、告知状态在 root 级、`lastApplied`/`lastDegrade` 无 subject 归属、`LIFE_DOCS_ENABLED` 代码默认 0、Q3/Q6/U4 仍开放）。

## [1.0.1] - 2026-12-27

> 审计：lead 复验（life-core 1166/1166、dsh-life-bundle 133/133 全绿）+ 三路子代理交付复核（FR-46 分组 / FR-50 i18n / TE-A 实跑）· **可发布**

### 新增
- **FR-46 分组补全**：管理分组从「仅存储层」补到可用——`listGroups` 带 `member_count`、组增删查/加入移出、`listGroupMembers`/`listEntryGroups`、`deleteGroup`（走 C-08，组行 + 成员逐条墓碑，复用既有删除路径，旧导出不能复活）、`exportSubject({group})` 组范围；3210 记忆页可分组筛选、新建/加入/移出/两步删组、维护页导出选组；DSH 面板只读分组筛选与组名角标。分组仍**不是召回门**（召回 SQL 不读分组），只作列表筛选/导出范围/删除单位。测试 `life-core/groups.test.mjs` 13 条、bundle `client-groups.test.mjs` 1 条。
- **FR-50 i18n 全量**：3210 全部 901 条中文界面串迁入 zh/en 字典（各 961 键、完全对齐、硬编码残留 0；HTML/属性/模板/内联脚本/服务端提示全覆盖），英文开关恢复——语言卡写 `ui-settings.locale`、`<html lang>` 跟随、刷新保持、非法值 400；DSH 面板内嵌字典 71→489 键、硬编码 UI 中文 447→0、`tr()` 支持插值并以 zh 兜底。为什么：v1.0.0 只有骨架且英文开关被隐藏，本版补齐全量翻译与语言开关。测试 `i18n.test.mjs` 10 条（原 9 条，开关用例由「隐藏」改写为「渲染/持久化/刷新/非法值 400」）、bundle `client-i18n.test.mjs` 7 条（原 4 条）。
- **FR-52 TE-A 实跑**：对真实库**只读快照**跑一版 paired `LIFE_CONTEXT_ENABLED` on/off（36 条自标注查询，固定种子 20261227；72 次运行；模型 `local-no-network` 桩、固定时钟 2026-12-27T22:20:00+08:00）。结果：final hit@3 on 17/36（0.4722）、off 14/36（0.3889），`pairedDelta=+0.083333`；无标签挤出率 4/25；禁项注入 0；端到端 p95 on 22.244 / off 17.392 ms。新增可复跑脚本 `life-core/scripts/te-a-queryset-build.mjs`、`te-a-run.mjs`；原始结果 `硅基生命-实验记录-v1.0-TE-A.json`、查询集 `…-queries.json`；实验记录增 §1.6 限制与 §4.1 增量。`experiment-record.test.mjs` 加「记录↔原始 JSON」核对（3→4 条）。
- **测试**：`cd life-core && node --test` **1166/1166**、`cd dsh-life-bundle && node --test` **133/133**（默认发现口径）；根文件口径 `node --test *.test.mjs` 为 1164/130（默认发现另含 `life-core/test.mjs` 2 条与 `dsh-life-bundle/core/core.test.mjs` 3 条）。自 v1.0.0 的 1151/129 增 +15/+4（FR-46 +13/+1、FR-50 +1/+3、TE-A 记录核对 +1）。

### 修复
- 3210 语言开关恢复（v1.0.0 曾隐藏、页面固定中文）；服务端提示随 `ui-settings.locale` 输出，en 下 `STATE_LABELS`/`TIME_BAND_LABELS` 换英文。
- 实验记录诚实性断言：`experiment-record.test.mjs` 允许 TE-A 实跑结果存在，并逐项核对记录中的数字与原始 JSON 一致。

### 已知限制（更新）
- **FR-50 已全量**（原「i18n 骨架、英文开关隐藏」限制解除）；用户正文仍不参与翻译/扫描。
- **FR-46 已实现**（原「分组仅存储层」限制解除）；分组只作列表筛选/导出范围/删除单位，不是召回门。
- **FR-52 仍「部分」**：TE-A 已跑一版，但为桩模型、快照 `context_tags`/`context_vocab` 均 0 条（`contextApplied=false`，on/off 差异来自候选池大小与排序链，不是「有标签时的情境重排」）、查询集为「原文对自身」自标注、on/off 配对不等同《实验方案》§4 的 no_memory/tool/auto 三条件；**TE-B/TE-C 未执行**。
- 其余 v1.0.0 已知限制不变（自动打标只写 episode `context_tags`、告知状态在 root 级、`lastApplied`/`lastDegrade` 无 subject 归属、`LIFE_DOCS_ENABLED` 代码默认 0、Q3/Q6/U4 仍开放）。

## [1.0.0] - 2026-12-26

> 审计：audit-v10-core / audit-v10-ux / audit-v10-tests · 需先修 → fix-v10-core / fix-v10-ux · 修闭环 → recheck-v10（A1–A10、B1–B11 全闭合；5 处变异全红）· **可发布**

### 新增
- **情境激活 `context-v1`（FR-41..46；C-20/21/22；NFR-20..22）**：记忆/episode 可带 0..N 个五维轻量标签（话题/对象/场景/时段/状态），自动打标走规则白名单（`topic/entity/scene/time_band`，`state` 随推断；发布默认开，告知确认前不写规则标签）；召回时在 `hybrid-v1` top-20 候选内按当前情境重排（`finalScore=min(1, hybrid+0.20×contextScore)`，只加不减、封顶沿原名次、exact 保底不动；第 21 名永不进载荷，3 条预算在准入后裁）；trace v5 记 `score/dims/query` 与每候选原/新名次；3210 给「为什么想起」白话一句 + 来源徽标 + 一键去掉；「别提/隐私」为唯一硬边界（评分前+最终组装前重读，读失败整体拒发；恢复按 target 合并、旧备份不覆盖后设禁令）。开关 `LIFE_CONTEXT_ENABLED` 代码默认 0、发布置 1；关时与 0.9.1 逐条一致。为什么：不做抽屉式硬隔离，让「在什么状态里什么记忆优先浮现」可解释、可纠正。
- **文档源（FR-47；C-23）**：owner 新建/编辑/归档/恢复，每次写生版本；`baseVersion` 冲突 409；FTS 同事务；agent 只能提议、owner 采纳才落版本且不升 trust；删除走 C-08+墓碑；3210 第 7 栏「资料」+ DSH 只读入口。**文档只「查」不「回忆」**（不进自动召回）。`LIFE_DOCS_ENABLED` 代码默认 0、发布需 env 置 1（否则该栏隐藏）。为什么：文档是 owner 的资料，不是记忆候选。
- **图谱 + LLM 抽取（FR-48/54；C-24/27；NFR-27）**：实体/边只 owner 确认后进展示与查询，每边 ≥1 条可回溯证据，删除传播失效不复活，别名索引限查 ≤8；LLM 抽取只在后台/显式触发（不在主路径），必经 EgressGate 新外发面 `graph_extraction`（`SURFACES` 12→13）+ 日预算 ≤2 + 首次披露 + 可关；只产 proposed 候选、不写 entities/relations；默认关。为什么：图谱可回溯，模型只能提议。
- **导入导出增强（FR-49；C-25）**：导入先预览（只读 diff + 可读摘要，private 标题/正文不出现）；`previewId` 绑 subject/会话/epoch/范围/计划摘要/sha256、TTL 1h、一次性；提交持租约重核，任一变化 409 重预览；导出加密 `.life` + 签名清单（schemaVersion/tableCounts/guardsCount/fileSha256）；private 须 C-08 授权；审计只记计数/哈希/schema。
- **i18n / 无障碍（FR-50/51；NFR-24）**：3210 与 DSH 面板切 locale 骨架（zh 默认 / en 兜底、共享键对齐）；8 栏 tablist/tabpanel aria、方向键/Home/End、表单 label、对话框焦点收拢/Esc、aria-live、`prefers-reduced-motion`；三条键盘主路径。**英文开关已隐藏，3210 固定中文；全量翻译后置（FR-50 部分）**。
- **实验 TE 脚手架（FR-52；NFR-26）**：`experiment-te-a.mjs`（只读快照、配对 `LIFE_CONTEXT_ENABLED` on/off + 种子随机顺序、hit@3 / 无标签挤出率 / 禁项注入 0 / 端到端 p95、可注入本地模型）+ 实验记录卷。**TE-A 仅用假模型跑过脚手架，TE-A/B/C 未执行**（FR-52 部分）。
- **schema v6（NFR-19/23）**：`CURRENT=6`、`KNOWN=[1..6]`、`STARTABLE=[3,4,5,6]`；新增 15 张表（情境标签/词表/分组/guard/文档+版本+FTS+提议/实体+别名/关系+证据/抽取 runs+候选）与 17 个命名索引；后检 v6 强检并保留 v4/v5；迁移前加密备份、持租约、冻结旧写者；删除清单/恢复过滤/账本导出/演练五路登记同步（`v6CountsPreserved`）。为什么：新表必须被删除、恢复、导出、演练全链路看见。
- **测试**：`cd life-core && node --test` **1151/1151**、`cd dsh-life-bundle && node --test` **129/129**（默认发现口径）；只跑根文件 `node --test *.test.mjs` 为 1149/126（默认发现另含 `life-core/test.mjs` 2 条与 `dsh-life-bundle/core/core.test.mjs` 3 条）。自 v0.9.1 975/104 新增 +176/+25（六批 +156/+13，修闭环 +20/+12）。

### 修复
- 审计修闭环：guard 改为两步轻确认（首击只进入确认态并写明「不删原文」，二次才 POST）；「为什么想起」只在情境开且 trace 实际命中时显示；详情重渲染去重；用户可见面残留英文枚举/表名/预算类别等改中文；a11y 三条键盘主路径改 VM 行为断言；其余 `audit-v10-core`/`audit-v10-ux`/`audit-v10-tests` 的 A1–A10、B1–B11 全部修掉并复验（`recheck-v10` 全闭合）。见《审计台账》末尾。

### 撤销 / 变更
- **FR-53 / C-26（文档进自动召回）撤销（用户 2026-12-26 二次裁定）**：文档不进候选池、不注入；号位保留、不复用；不建 `document-recall.mjs`，不增 `hybridFtsOnlyScore`，trace 不增 `'document'` source kind；文档仅 owner 在 3210「资料」栏以 C-23 FTS 搜索阅读。确立信息类型三分原则：记忆（episodes + memory_entries）才参与回忆；日记/反思是「读」的材料；文档是 owner「查」的材料。
- **技能管理不做**（用户 2026-12-26 裁定）：技能是外部平台的插件问题；本项目只做长期记忆。
- **部署 / 多平台适配后置**（用户 2026-12-26 裁定）：先把功能做到位、插件达到预定效果再谈；当前维持本机 systemd 现状。
- **安静整理告知按钮语义**：告知卡主按钮改为「开启安静整理」（先读告知、再一键开启，两步）；「一键关闭」不代确认告知；显示条件改为 `quiet.noticeSeen !== true`；未确认且未开启时开关不可用。修「我知道了」实为一键开启与文案矛盾。
- 发布默认：`LIFE_CONTEXT_ENABLED` 代码默认 0、**发布置 1**；`LIFE_DOCS_ENABLED` 代码默认 0、**发布需 env 置 1**；`LIFE_GRAPH_EXTRACTION_ENABLED` 默认 0（须门禁前置）；`LIFE_PROCESSES_ENABLED`/`LIFE_HEARTBEAT_ENABLED`/`LIFE_USED_WRITEBACK_ENABLED` 仍默认 0。
- 3210 6→8 栏（「资料」「关联」，设计 D8 显式变更）；`SURFACES` 12→13（仅 `graph_extraction`）；`TRACE_VERSION` 4→5（v3/v4 可读）；schema v6（迁移前加密备份，回滚用备份）。

### 已知限制
- **FR-50 部分**：i18n 只有骨架——3210 英文开关已隐藏、页面固定中文；en 只覆盖字典、已迁移页面壳与 DSH 共享键，全量翻译后置。用户正文不参与翻译/扫描。
- **FR-46 部分**：管理分组只到存储层（`groups`/`item_groups` 表）——无分组 API/UI、无导出范围选择、无删组入口；分组不是召回门（召回 SQL 不读分组）。
- **FR-52 部分**：TE-A/B/C 未执行，只有脚手架与实验记录卷（入口/口径/前置条件），无实测数字；TE-A 只用假模型跑通。
- 自动打标只写 episode 的 `context_tags`；晋升为 `memory_entry` 的条目不继承、不补打标签（`state` 维随推断开关）。
- TE-A 用假模型/本地可注入模型，不调用真实模型；不等同《实验方案》§4 的 no_memory/tool/auto 三条件（按 FR-52 只配 `LIFE_CONTEXT_ENABLED` on/off）。
- 自动打标告知状态 `context-autotag-state.json` 在 root 级，不分 subject（单用户 MVP 下无影响，多 subject 时需改）。
- 可观测 `lastApplied` / `lastDegrade` 无 subject 归属（全局最近一次），多 subject 时不可区分。
- `LIFE_DOCS_ENABLED` 代码默认 0：发布/启用「资料」栏须 env 置 1；否则文档端点与栏位隐藏。
- 仍开放（不阻断，v1.0 后标定）：Q3 权重初值（β=0.20 冻结，改权重换 `context-v2`）、Q6 图谱抽取发布默认（当前 0）、U4 `scanRecallText` 扩枚举名后旧记忆正文可能误杀的误杀率（首轮真实库只读回放评估）。

## [0.9.1] - 2026-12-26

> 审计：lead 自查 + 单测/实测（`ui-pair.test.mjs` 4 条、panel 自动配对 2 条、源码门禁 1 条更新；回环 Origin→200 / 外来 Origin→403 / 无 Origin→403 / allow-list 非回环→403）· **可发布**

### 修复
- **本机自动配对**：DSH「生命记忆」面板此前要在 3210 复制 capability token 再粘贴进面板 localStorage 才能连上——同一台机器的回环兄弟页面做这步没有道理。新增 `GET /api/pair`：只对**显式回环 Origin**（Host 可信 + `Sec-Fetch-Site` 同源/同站）发放 token；外来 Origin（含 allow-list 白名单）、无 Origin、跨站与 DNS 重绑定一律 403（`UI_PAIR_FORBIDDEN` / 既有 `UI_ORIGIN_FORBIDDEN`）；其它 API 仍要求 `x-life-ui-token`。面板挂载自动取 token 并连接（设置卡另留「自动配对（本机）」按钮），失败才回退手动粘贴；已手动配对的 token 不受影响。
- 修 `sleep-cli.test.mjs` 的时间炸弹：C-08 授权按真实时钟校验，测试却用固定 `NOW+60s`（12-25 23:41 后必红）→ 改 `Date.now()` 基准。

## [0.9.0] - 2026-12-25

> 审计：audit-v09-core / audit-v09-ux / audit-v09-tests · 需先修 → fix-v09 · 修闭环 → recheck-v09 · 可发布（含 lead 对 B3 英文枚举残留的补修与复验）

### 新增
- 多潜过程最小集（FR-29..34；NFR-15；C-16..C-18）：过程运行器 `process-runner-v1`（查门→认领队列→plan→校验 ops→单事务落库+回执+游标；不调模型、不写授权/身份/正本）；情绪评价（规则抽取写 `affect_markers`，fast 层、带半衰期，注入只一句）；关系证据化（`relationship_evidence`、独立来源计数、三条件才改 summary、冲突标 `review_needed` 不择一、删除传播）；元认知（`correction_rate`/`stale_claims`/`overclaim_flags` 只进回执与可观测，mid 不写数字）；自我叙事（slow/mid 新版、diff+证据、禁 trait 标签）；三层自我状态（slow/mid/fast/narrative，配比 280/180/220/120、总注入 ≤800，旧单行逐字兼容）。为什么：让“被改变”有可复核的落点，同时全程规则可判定、可关、可删——这是**规则化多过程最小集**，不是语义理解。
- 活记忆与档案分开（FR-35/36；C-11 增量、C-15→v4）：回忆按重构呈现（注入禁词 0、允许“这段我没印象”、不提供主模型查档工具；主模型只读 L1 活记忆，L2/L3 仅 owner 侧；面板给 `sources[]`）；`referenced`/`usage_signal` 回写（注入即记 referenced；弱使用信号 `usage_signal` 只说明“被提到过”），trace v4（v3 可读）；`memory_entries` 增 `usage_signal_count`/`last_usage_signal_at`/`usage_score`，**不动** `strength` 与 hybrid-v1 排序常数。为什么：回忆不是检索是重构；“被用到”要留可判定痕迹，但不据此改排序。
- 牵挂与习惯（FR-37/38；C-19）：心跳 tick 挂 capture 5 分钟（到点由 pre-step 带入下一轮，不主动发消息；预算式 tick，无活不写 wake 行；同桶幂等、支持 `catchUp`）；习惯影子强度（+0.10 / ×0.70 / ×0.80，夹 0.05–0.95，只记录、不参与决策/排序/注入）。为什么：补上“到点带入”的调用者，并把习惯强度做成只读闭环。
- 可关/可见/可删（FR-39/40；NFR-16/17）：设置页「关于我的推断」首次告知卡（三开关默认全 0；未读告知复选框禁用）；停写、清除（C-08）、恢复备份、导出与 TTL 五路处置；关系冲突复核（`review_needed=1` 显示“存在不同说法”，owner 可按证据重建或“先这样”，不自动择一，重建模板 ≤80 字）。为什么：敏感推断必须由 owner 读过告知后开启，且可撤回、可清除。
- schema v5 迁移（NFR-14）：`CURRENT=5`、`KNOWN=[1..5]`、`STARTABLE=[3,4,5]`；5 张过程表（`process_runs`/`process_queue`/`process_state`/`affect_markers`/`relationship_evidence`）与列增；幂等 DDL、前后检（保留 v4 强检）、迁移前加密备份、租约、冻结旧写者、拒 v6；四张登记清单（删除清单/恢复过滤/账本导出/演练计数）同步。为什么：新表要被删除、恢复、导出、演练全链路看见。
- 健康摘要（NFR-18）：`/api/observability` 增 `processes`/`heartbeat`/`usageSignal`，缺失显“未知”；修 `watermark_value`→`watermark_ts`，watermark 不再恒为 null。为什么：新增过程要有可观测入口。
- 测试与收口：从 v0.8 基线 802/93 增至 **life-core 953/953、dsh-life-bundle 101/101**；`egress-coverage` 31/31（`SURFACES` 12 = `COVERAGE_MATRIX` 12，未增面）；`restore-drill-e2e --life-dir <v4 临时源>` exit 0（`v5CountsPreserved`），v5→v5 恢复 ok。

### 修复
- 严重（审计）：purge 后恢复备份会复活被清除的推断——`backup-hwm.mjs` 提取墓碑改读 `targets[]`；`restore-package.mjs` 合并额外墓碑；UI 恢复端点合并 `ledger.db` 墓碑（账本不可读 409 fail-closed）；恢复后 affect/evidence/summary/layers/habit 不再回来（`fix-v09-restore-purge.test.mjs` 4 条）。
- 一般（审计）：关系“新增≥2”被已拒批次证据重复计入——`relationship-service.mjs` 的 `currentSourceKeys` 纳入 `activeEvidenceSourceKeys`，只认 active 证据。
- 必修（审计）：目标绑定授权下新删除/清除按钮必 403——UI 三授权区补 `targets` 输入并随 payload 发送、文案统一（`fix-v09-ui.test.mjs` 5 条）。
- 一般（审计）：未读告知勾复选框即代确认——未告知前启用控件禁用；`saveProcessesSwitch(true)` 不再代发 `acknowledgeNotice`，仅显式开启才置 seen。
- 一般（审计）：用户可见面英文枚举——`selfSourceLabel`/`affectKindLabel`/`processStatusText` 中文映射；B3 残留（时间线 sleep 回执 `succeeded`）由 lead 补修，并新增 `UX-labels-2` 用例锁住睡眠回执与记忆列表 role/kind/conflict 的中文标签。
- 一般（审计）：并发认领与 TTL 未被测试锁住——导出 `claimQueueRows` 并加双连接+预置 claimed 的并发用例；TTL 加“3 条全过期只删 2 留最新 1”用例。
- 建议已做：回执只存脱敏文本（`sanitizeReceiptForStorage` 剥裸 id）；purge 后 `state_versions.diff_json` 记为 `[已清除]`；心跳失败兜底改 false；`V5_REQUIRED_TABLES` 用于迁移后检；实现文档“5 索引”更正为 8；写响应附 targetId/queueKey 摘要；同桶二跳标 `duplicate:true`。
- 变异检验：fix-v09 的 5 条关键修复回退即红（targets 行、`activeEvidenceSourceKeys`、targets 输出、`status='pending'`、TTL 保护）。

### 变更
- 首次打开 v5 库会执行 v3/v4→v5 迁移（先加密备份、持租约、冻结旧写者）；`STARTABLE=[3,4,5]`，更早版本先升到 v3+。回滚用迁移前加密备份（v0.8 代码能否读 v5 未验证）。
- 新开关：`LIFE_PROCESSES_ENABLED`、`LIFE_HEARTBEAT_ENABLED`、`LIFE_USED_WRITEBACK_ENABLED` 默认全 0；未告知时回执为 `skipped_notice`/`skipped_disabled`；owner 在设置页「关于我的推断」读过告知并显式开启后才写入。
- UI：3210 与 DSH 面板增「关于我的推断」卡、过程回执、`sources[]` 来源面板与弱信号文案；DSH 面板 `client.js` 需 web 重载后可见。
- 兼容：trace v4 可读 v3；`memory_entries` 新列不改既有排序（hybrid-v1 常数不动）；旧单层自我状态注入逐字兼容。
- 发布口径：**实现完成、审计可发布；部署与生效以《审计台账》§7 为准**（本版不写“已部署”）。配套文档同步：README、Phase3 验收、需求追踪矩阵、恢复演练、审计台账。

### 已知限制
- 五过程零模型调用：这是规则级最小过程，不是语义理解，也不宣称具备模型式的情绪理解或反思能力。
- 不提供主模型查档工具：主模型没有档案（L2/L3）回忆能力。
- `usage_signal` 仅弱信号，且 `LIFE_USED_WRITEBACK_ENABLED` 默认 0（开了也只留弱信号，不改排序）。
- 开关默认全 0，需 owner 在设置页读告知后开启。
- 心跳暂停无 UI 解锁；被拒重试 helper 未接宿主信号（由 pre-step 带入）。
- `wake_events`/`wake_scheduler_runs` 的 TTL 上限 5000 为自定值。
- Q1 中文短回复误标率未实测。
- 真实库 FTS 漂移（迁移前 `episodes_fts_tokens` 1037 vs episodes 1134+）依赖新 capture 开库自愈：v5 迁移时已由新 LifeStore 自动修到 1183；`dsh-web-life` 重启后旧写者退出、capture 侧才生效（部署与生效以《审计台账》§7 为准）。

## [0.8.0] - 2026-12-25

> 审计：audit-v08-recheck-hi（复核 fix-v08-hi 对三路审计 audit-v08-core-hi / audit-v08-ux-hi / audit-v08-tests-hi 的修复）· **可发布**

### 新增
- 长期语义层（FR-20）：`consolidate` 的 promote 同事务写入 `memory_entries`（写入闸门/内容哈希去重/derived 需 ≥2 独立 episode/墓碑过滤/删除传播/merge·supersede）。
- 本地向量 + 混合召回（FR-22）：本机 shim（bge-small-zh-v1.5/512）客户端（仅 loopback、拒 3xx、超时、内容哈希绑定）；暴力余弦；归一化 RRF 混合打分（hybrid-v1：0.60/0.12/0.13/0.15，k=60）；精确串保底；`recallDeadlineMs` 降级；`GATE_ADMISSION_V1` 注入准入下限（minRelevance 0.50，待标定项）。
- 安静整理（FR-21，内部 sleep）：1410 分钟口径、run_key 唯一、游标 (created_at,id)、污点门、独立 episode 证据、gist derived/injectable=0、loss 按旧 ID 集合 ≤0.2 回退 append-only、preimage、版本冲突 409 回滚、墓碑+HWM、预算按次、模型等待不持租约、run_key 并发互斥、dry-run 零写入。
- 回合记忆栏（FR-23）：`conversation.chat.turnTail` 三态（默认 silent / transparent “带入了 N 条旧记忆” / off）；turnKey 严格匹配；detail 展示卡无裸 id/分数。
- 健康摘要（FR-24）：`/api/observability`（备份/预算/自状态/反思待重试/安静整理/语义索引 N%/goal≤2）。
- Quick wins（FR-26）：候选 total/筛选/排序、时间线 from/to/kind/total（sleep 独立筛选）、记忆修订链与“恢复原值”、空页 10 条高可信候选只读入口、变化对照卡。
- 三档印象（FR-27）：stable/assoc/uncertain 措辞与结构标签分离；免责腔外移；corrected/unconfirmed→uncertain。
- 告知与首日披露 v4（FR-28）：安静整理首次告知卡/一键关；首日披露拆主层人话+折叠“数据与隐私说明”（provider-v4）。
- v3→v4 schema 迁移（8 张新表、前/后检、加密备份、dry-run、租约、幂等）；CJK bigram FTS（`episodes_fts_tokens`/`memory_entries_fts`）；`cli embed --status|--backfill`、`reindex`、`sleep --dry-run|--run|--rollback`、`migrate`。
- 四组最小验收脚本（`scripts/bench-four-arm.mjs`）与报告（`life-core/scripts/four-arm-report.*`、`硅基生命-v0.8-四组验收报告.md`）。
- `scripts/restore-drill-e2e.mjs` 适配 S2 新契约并重跑通过。

### 修复（审计发现）
- `correctEpisode` 传播到派生的 `memory_entries`（纠正后旧值不再被注入）。
- 打开库时自动检测并修复 FTS 漂移（`episodes_fts_tokens`/`memory_entries_fts`；审计 `fts_drift_repaired`）。
- promote 去重只对 active 条目；已 superseded 的同内容再提升会生成新 active 条目。
- 安静整理模型全部失败时落 `failed`（不再伪装 succeeded）。
- UI `/api/embeddings/rebuild` 受 embed 日上限与本地记账约束。
- `importSubject`/UI 导入过滤墓碑（同库自墓碑 + 删除账本带 id 事件）。
- 候选“通过”走 FR-20 闸门（`promoteCandidateToEntry`；闸门拒 409 `PROMOTE_GATE_REJECTED`）。
- 健康摘要备份状态路径（`backups/backup-policy-state.json`）、`encrypted` 取最新 run、预算 cap 跟 env。
- 回合栏用 `injected` 计数；turnId 统一字符串并兼容旧 `'3.0'`；仅整数 turn。
- corrected→uncertain；设置三态文案；可见文案去除 `SQLite`；非法日期 400；`stale_running` 回收；`busy_timeout=5000`；restore 裁剪 preimage 快照；`insertMemoryEntry` 入参校验。

### 升级注意
- 部署 v0.8 会执行 v3→v4 迁移（先加密备份）。**迁移前先停旧写者**（life-ui 与 DSH web 的 capture），迁移后新代码启动；若旧写者仍在写库，新代码打开时会检测并修复 FTS 漂移，但应尽快切换。
- 新配置：`LIFE_EMBED_URL`（仅 loopback，默认 127.0.0.1:11434）、`LIFE_EMBED_MODEL`/`LIFE_EMBED_DIM`、`LIFE_EMBED_ENABLED`、`LIFE_SLEEP_ENABLED`（capture 默认 OFF）、`LIFE_EMBED_MIN_SIM`（0.45 标定值）、`LIFE_RECALL_DEADLINE_MS`（3000）、`LIFE_EMBED_MAX_ROWS_PER_DAY`（2000）。
- 旧 `episodes_fts` 保留一版双写；rollback 需旧代码可读 v4（未验证，建议用迁移前备份恢复）。

### 已知限制
- B12：recall trace 以 `session_id+turn_id` 为键 upsert；插件重载/进程重启后对同一轮再写会覆盖为最后一次（不影响记忆与召回）。
- G5：整 subject 删除只有 subject 级墓碑目标，跨实例回灌仅能拦账本带 id 的事件（同库自墓碑恒挡）。
- GATE_ADMISSION 0.50 的代价：纠正后新值命中注入 4/4→1/4（B/C/D 各 1）；需“纠正条目强制通道”须另立设计。
- 旧 24 条 promoted 候选不回填（Q2）；4 组基准的 30 题与 fixtures 为合成数据，规则代理指标未做人工双评。
- v0.8 网页侧未做浏览器级回归（HTTP 行为测试 + DOM 桩通过；部署后需人工快看 3210/3080）。
