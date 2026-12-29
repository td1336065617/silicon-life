window.__ModuleLoader__.load({
  id: '@local/dsh-life-bundle',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const DEFAULT_BASE = 'http://127.0.0.1:3210';
    const BASE_KEY = 'dsh-life-ui-base';
    const TOKEN_KEY = 'dsh-life-ui-token';
    const PANEL_ID = 'life-memory';
    // One-shot success notes (配对/保存/生成授权/回执…) fade out; failures and
    // "next step" hints stay until the user fixes the input or retries.
    const MSG_TTL_MS = 6000;
    // One-shot success messages: matched by the leading text of the dictionary
    // entries below (zh and en), never by a hard-coded Chinese regex.
    const ONE_SHOT_PREFIX_KEYS = [
      'ui.020', 'ui.018', 'ui.022', 'ui.023', 'ui.048', 'ui.073',
      'msg.baseSavedPrefix', 'msg.savedMemoryPrefix', 'msg.authCreatedPrefix', 'deleteReceipt.donePrefix',
    ];
    const ONE_SHOT_PREFIX_CACHE = [];
    function oneShotPrefixes() {
      if (ONE_SHOT_PREFIX_CACHE.length > 0) return ONE_SHOT_PREFIX_CACHE;
      for (const key of ONE_SHOT_PREFIX_KEYS) {
        for (const locale of ['zh', 'en']) {
          const dict = LIFE_MESSAGES[locale] || {};
          const raw = dict[key];
          if (typeof raw !== 'string' || !raw) continue;
          const cut = raw.indexOf('{');
          const prefix = cut >= 0 ? raw.slice(0, cut) : raw;
          if (prefix && ONE_SHOT_PREFIX_CACHE.indexOf(prefix) === -1) ONE_SHOT_PREFIX_CACHE.push(prefix);
        }
      }
      return ONE_SHOT_PREFIX_CACHE;
    }
    function isOneShotMessage(text) {
      const value = String(text || '');
      if (value.charAt(0) === '{') return true; // raw JSON receipt from run()
      return oneShotPrefixes().some((prefix) => value.indexOf(prefix) === 0);
    }
    function useOneShotMessage(msg, setMsg) {
      React.useEffect(() => {
        if (!isOneShotMessage(msg)) return undefined;
        const text = msg;
        const timer = setTimeout(() => { setMsg((current) => (current === text ? '' : current)); }, MSG_TTL_MS);
        // In node (tests) do not hold the process open for the toast.
        if (timer && typeof timer.unref === 'function') timer.unref();
        return () => { clearTimeout(timer); };
      }, [msg]);
    }
    // Navigation bridge filled by apply(): the settings card and the page both
    // open/close the sidebar page through the DSH layout service.
    let navigate = { open() {}, close() {} };
    const NAV = [
      { id: 'overview', key: 'tab.overview', icon: '◎' },
      { id: 'memories', key: 'tab.memories', icon: '≡' },
      { id: 'timeline', key: 'tab.timeline', icon: '◷' },
      { id: 'candidates', key: 'tab.candidates', icon: '✓' },
      { id: 'governance', key: 'tab.governance', icon: '⚖' },
      // FR-47 / audit v1.0 UX P2-7: read-only 资料 entry (documents never join
      // recall; this panel can list and FTS-search them, never edit them).
      { id: 'docs', key: 'tab.docs', icon: '▤' },
      { id: 'more', key: 'tab.more', icon: '…' },
      { id: 'backup', key: 'tab.backup', icon: '⇄' },
    ];
    // v1.0 batch 5 (FR-50; Q5): the DSH panel's own namespace `life`. The keys
    // are shared with life-core/i18n.mjs (SHARED_KEYS); both baseline locales
    // (zh, en) are required by ctx.locale.register. `en` carries no Chinese.
    const LIFE_MESSAGES = {
      zh: {
        'app.title': '生命记忆',
        'app.subtitle': '本地生命记忆的操作台',
        'app.tagline': '在左边选一栏，右边就是那一栏的内容和操作',
        'app.navLabel': '生命记忆导航',
        'tab.overview': '概览',
        'tab.memories': '记忆',
        'tab.timeline': '时间线',
        'tab.candidates': '候选审核',
        'tab.governance': '治理',
        'tab.more': '更多',
        'tab.backup': '备份与恢复',
        'tab.settings': '设置',
        'tab.docs': '资料',
        'tab.graph': '关联',
        'tab.maintenance': '维护',
        'common.refresh': '刷新',
        'common.save': '保存',
        'common.cancel': '取消',
        'common.delete': '删除',
        'common.close': '关闭',
        'common.confirm': '确认',
        'common.back': '返回',
        'common.search': '搜索',
        'common.clear': '清除',
        'status.connected': '已配对 · 已连接本地服务',
        'status.connecting': '已配对 · 等待连接',
        'status.notConnected': '未配对（请先配对本地服务）',
        'settings.locale.title': '界面语言',
        'settings.locale.label': '显示语言',
        'settings.locale.zh': '中文',
        'settings.locale.en': 'English',
        'settings.locale.hint': '语言跟随 DSH 设置页；本面板的语言由 DSH 统一管理。',
        'export.title': '导出',
        'export.button': '导出加密备份包',
        'export.done': '已导出加密包',
        'export.failed': '导出失败',
        'import.preview.title': '导入预览',
        'import.preview.button': '先预览（只读，不写入）',
        'import.preview.confirm': '确认导入',
        'import.preview.cancel': '取消预览',
        'import.preview.summary': '预览摘要',
        'import.preview.noPrivate': '隐私条目未授权，不会进入导出包',
        'import.preview.deleted': '已删除 {n} 条，不会恢复',
        'import.preview.conflicts': '有 {n} 条冲突需要先处理',
        'import.preview.guards': '包含 {n} 条不再提起标记',
        'import.preview.stale': '预览已过期：数据有变化，请重新预览后再确认',
        'import.preview.done': '导入完成',
        'groups.all': '全部分组',
        'groups.filter': '按分组筛选',
        'groups.badge': '分组',
        'a11y.tablistLabel': '生命记忆导航',
        'a11y.closeDialog': '关闭对话框',
        'ui.001': '未配对：请先在“连接”里完成本地配对（本机自动配对，或粘贴 3210 页面的 token）',
        'ui.002': '外部修订',
        'ui.003': '内部修订',
        'ui.004': '已完成',
        'ui.005': '上次未完成，下次会自动再试',
        'ui.006': '已完成（保守模式）',
        'ui.007': '正在整理',
        'ui.008': '还没有整理记录。今晚安静时会第一次整理。',
        'ui.009': '上次安静整理',
        'ui.010': '昨晚安静整理',
        'ui.011': '可用',
        'ui.012': '正在重建',
        'ui.013': '需要重建索引',
        'ui.014': '未启用',
        'ui.015': '未知',
        'ui.016': '回执未含 WAL/SHM 校验（unknown）',
        'ui.017': '不可控副本（DSH 会话、DSH telemetry、宿主产品 telemetry、provider 侧副本、错误栈与本地日志）不由本插件完全控制，可能仍留存；本插件不宣称已彻底删除。',
        'ui.018': '已连接本地 life 服务',
        'ui.019': '未知原因',
        'ui.020': '已自动配对并连接本地 life 服务',
        'ui.021': 'token 至少 16 个字符（从本地维护页复制完整 token）',
        'ui.022': '已配对并连接本地 life 服务',
        'ui.023': '已解除配对（已清除本浏览器保存的 token）',
        'ui.024': '有几条这次没想起：你说了别提。',
        'ui.025': '这次没找到相关的旧记忆。',
        'ui.026': '有些旧记忆这次排到后面了。',
        'ui.027': '有旧记忆没过门槛，所以没带进来。',
        'ui.028': '开关关着，走的是旧办法',
        'ui.029': '这轮没有可用的线索',
        'ui.030': '候选记忆都还没有标签',
        'ui.031': '标签暂时读不到',
        'ui.032': '这轮时间不够，跳过了',
        'ui.033': '未记录',
        'ui.034': '已归档',
        'ui.035': '草稿',
        'ui.036': '你写的',
        'ui.037': '来自提议（信任较低）',
        'ui.038': '导入（不可信）',
        'ui.039': '带入清单暂时不可用',
        'ui.041': '参与了排序',
        'ui.042': '没有参与',
        'ui.043': '情境：未记录',
        'ui.044': '加载失败：',
        'ui.045': '未配对，不能执行写操作',
        'ui.046': '未配对，不能保存；内容没有改动。',
        'ui.047': '请先在输入框里写下沙箱注记，再点「新增注记」；没有发送请求。',
        'ui.048': '已添加沙箱注记',
        'ui.049': '该转换需要 owner authorizationRef',
        'ui.050': '该转换需要显式 sessionRef（执行会话）',
        'ui.051': '该转换需要显式 epoch（非负整数）',
        'ui.052': '请填写授权动作 action',
        'ui.053': '请填写未来的 expiresAt（ISO 时间或毫秒时间戳）',
        'ui.054': '请填写 grantorSessionRef',
        'ui.055': '请填写非负整数 grantorEpoch',
        'ui.056': 'scope 必须是合法 JSON 对象',
        'ui.057': 'scope 必须是 JSON 对象',
        'ui.058': '未配对，不能生成授权',
        'ui.059': '恢复包需要 LifePackage 路径（package）',
        'ui.060': '恢复包需要新目标 db 路径（target）',
        'ui.061': '恢复包需要 owner authorizationRef（action=active 或 restore）',
        'ui.062': '恢复包需要治理账本 entries JSON 路径（ledger）',
        'ui.063': '恢复包需要 HWM anchor 路径（hwm）',
        'ui.064': '恢复包需要显式 sessionRef（执行会话）',
        'ui.065': '恢复包需要显式 epoch（非负整数）',
        'ui.066': '删除需要输入 DELETE 确认',
        'ui.067': '删除需要 owner authorizationRef（action=deleted）',
        'ui.068': '删除需要显式 sessionRef（执行会话）',
        'ui.069': '删除需要显式 epoch（非负整数）',
        'ui.070': '删除 scope 必须是合法 JSON 对象',
        'ui.071': '删除 scope 必须是 JSON 对象',
        'ui.072': '未配对，不能导出',
        'ui.073': '已导出 JSON',
        'ui.074': '未读取（未连接或服务未启动）',
        'ui.075': '生',
        'ui.077': '返回对话',
        'ui.078': '已配对本地 life 服务（token 仅保存在本浏览器 localStorage，每次请求带 x-life-ui-token）。',
        'ui.079': '解除配对',
        'ui.080': '本地能力 token（至少 16 字符）',
        'ui.081': '配对并连接',
        'ui.082': '执行绑定（C-08）：授权 id / sessionRef / epoch',
        'ui.083': '这三项由你手填，页面不会代填。恢复、退役、删除和恢复包都必须与授权完全一致：授权里的 grantorSessionRef 要等于这里的 sessionRef，grantorEpoch 要等于这里的 epoch。',
        'ui.084': 'owner 授权 id（恢复/退役/恢复包/删除需要）',
        'ui.085': 'sessionRef（退役/恢复/恢复包/删除需要，显式）',
        'ui.086': 'epoch（显式，如 1）',
        'ui.087': '请输入要搜索的关键词。',
        'ui.088': '未配对，不能搜索资料。',
        'ui.089': '资料搜索暂时不可用，请稍后重试。',
        'ui.090': ' · 无数据',
        'ui.091': '已确认实体',
        'ui.092': '已确认关系',
        'ui.093': '待确认候选',
        'ui.094': '图谱抽取',
        'ui.095': '已开启',
        'ui.096': '已关闭',
        'ui.097': '今日抽取预算',
        'ui.098': '上次抽取',
        'ui.099': '还没有',
        'ui.100': '暂无图谱数据（图谱抽取默认关闭；只在 3210「关联」栏由你确认候选）。',
        'ui.101': '健康摘要',
        'ui.102': '上次备份',
        'ui.103': '24h 预算余量',
        'ui.104': '自状态 token',
        'ui.105': '反思待重试',
        'ui.106': '安静整理',
        'ui.107': '上次安静整理未完成，下次会自动再试',
        'ui.108': '直接关',
        'ui.109': '安静整理偶尔会把最近的摘要交给云端模型；语义索引只在本机做；可随时一键关闭。',
        'ui.110': '开启安静整理',
        'ui.111': '一键关闭',
        'ui.112': '这里一眼看清本地生命记忆的状态：连没连上、数据库在哪、有多少条记忆、生命周期走到哪一版，以及后台反思有没有卡住。',
        'ui.113': '数据库',
        'ui.114': '经历 episodes',
        'ui.115': '候选 candidates',
        'ui.116': '日记 diary',
        'ui.117': '反思 reflections',
        'ui.118': '召回 recall',
        'ui.119': '生命周期',
        'ui.120': '后台整理',
        'ui.121': '还没有连接到本地服务，所以看不到统计。请先在上面的配对条里完成配对。',
        'ui.122': '连接与生命周期',
        'ui.123': '生命周期决定记忆能不能被写入：active 正常；paused 暂停；archived 归档；retired 退役不可再写。切换入口在「治理」栏，高风险切换需要 C-08 绑定。',
        'ui.124': '刷新状态',
        'ui.125': '去看记忆',
        'ui.126': '去看候选审核',
        'ui.127': '自状态摘要（AI 现在怎么看自己）',
        'ui.128': '慢层',
        'ui.129': '中层',
        'ui.130': '此刻',
        'ui.131': '还没有自状态摘要（selfState）。它会在后台完成第一轮整理后出现；也可以先点「刷新状态」再看。',
        'ui.132': ' 后台反思/整合上一轮没有完成，候选已保留；无需操作，下次会自动重试。',
        'ui.133': '这里是你和 AI 之间记住的具体条目（episodes）：可以搜索、编辑、删除。改过的内容会保留原值，方便你核对。',
        'ui.134': '搜索记忆（关键词）',
        'ui.135': '纠错显示为「原：… → 现：…（外部修订/内部修订，理由：…）」；「已隔离」来自 audit_log 的 legacy_diary_quarantined，表示历史遗留、不再信任的旧数据；「不确定」表示存在还没解决的冲突记录。分组只用来筛选列表：分组不是召回门，也不会「停用」任何记忆；按组删除在 3210「记忆」页的分组管理里做（需要 C-08 授权）。',
        'ui.136': '长期记忆',
        'ui.137': '全部',
        'ui.138': '原始片段',
        'ui.139': '核心记忆',
        'ui.140': '查看详情',
        'ui.141': '这里还没有长期记忆；候选审核通过后会出现在这里。',
        'ui.142': '先挑 10 条高可信候选看看',
        'ui.143': '正在加载长期记忆…',
        'ui.144': '只读浏览：点“通过”才会写入记忆；不点不会改动任何数据。',
        'ui.145': '没有待判候选。',
        'ui.146': '通过',
        'ui.147': '记忆详情',
        'ui.148': '前值已随来源删除',
        'ui.149': ' · 整理摘要（不自动带入）',
        'ui.150': '片段',
        'ui.151': '日期未知',
        'ui.152': ' · 已纠正',
        'ui.153': '原文已不可用',
        'ui.154': '已隔离',
        'ui.155': '正在加载记忆…',
        'ui.156': '无来源',
        'ui.157': '不确定（存在未解决冲突）',
        'ui.158': '恢复原值',
        'ui.159': '编辑',
        'ui.160': '确认删除？',
        'ui.161': '编辑记忆内容',
        'ui.162': '编辑这条记忆的内容',
        'ui.163': '保存中…',
        'ui.164': '保存会把原内容保留为纠错记录（原：… → 现：…）；按 Esc 或点「取消」不会改动数据。',
        'ui.165': '还没有记忆。和 AI 聊几句后，记忆会自动出现在这里；也可以先点「刷新」。',
        'ui.166': '加载更多',
        'ui.167': '这里按天回放 AI 的日记、反思和自状态：每条都显示来源和证据，方便你核对它“为什么这么想”。',
        'ui.168': '日记',
        'ui.169': '反思',
        'ui.170': '整理',
        'ui.171': '刷新时间线',
        'ui.172': '未知日期',
        'ui.173': '还没有日记或反思。',
        'ui.174': '还没有日记。等后台整理跑完一轮后会出现；也可以点「刷新时间线」。',
        'ui.175': '反思（含证据）',
        'ui.176': '无证据记录',
        'ui.177': '还没有反思。通常要等后台整理跑完一轮，这里才会有内容；可以点「刷新时间线」。',
        'ui.178': '自状态',
        'ui.179': '还没有自状态记录。',
        'ui.180': '正在加载时间线…',
        'ui.181': '候选是 AI 想写进长期记忆、但还没正式生效的内容。你接受后才会成为正式记忆；拒绝或删除都不会影响已有记忆。',
        'ui.182': '待判',
        'ui.183': '已通过',
        'ui.184': '已拒绝',
        'ui.185': '已衰减',
        'ui.186': '刷新候选',
        'ui.187': '正在加载候选…',
        'ui.188': '接受',
        'ui.189': '拒绝',
        'ui.190': '还没有待审核的候选（没有待判候选）。AI 在对话后可能提出候选，到时候会出现在这里，你可以接受或拒绝。',
        'ui.191': '这个筛选下没有候选。',
        'ui.192': '清除筛选',
        'ui.193': '这里管“谁说了算”和“能不能做”：生命周期切换、主体表达（AI 自己怎么说）与用户授权（你批准的许可，C-07/C-08）分开管理。高风险操作必须绑定 session 与 epoch，页面不会替你自动生成授权。',
        'ui.194': '暂停 / 归档一般可以直接切；从暂停、归档、退役恢复到 active 以及退役，都属于高风险切换，需要上面的 C-08 绑定。',
        'ui.195': '暂停',
        'ui.196': '归档',
        'ui.197': '恢复启用',
        'ui.198': '退役',
        'ui.199': '还没有读取到生命周期状态（未连接或服务未启动）。',
        'ui.200': '生成 owner 授权（C-08 显式绑定，UI 不代填）',
        'ui.201': 'action，如 active',
        'ui.202': 'decisionCode（空则 owner_request）',
        'ui.203': 'expiresAt（ISO 或毫秒时间戳，未来）',
        'ui.204': 'scope JSON，如 {"action":"active"}',
        'ui.205': 'targets，逗号分隔（可空）',
        'ui.206': '生成 owner 授权',
        'ui.207': 'action 可填 active / restore（恢复包）或 deleted（删除）；scope 必须覆盖执行动作（删除用 {"action":"deleted"}，恢复用 {"action":"restore"} 或 {"action":"active"}）；grantorSessionRef 与 grantorEpoch 必须与执行时的 sessionRef / epoch 完全一致。创建成功后授权 id 会自动回填到上方的 authorizationRef；下面的「主体表达 vs 用户授权」区只读列出 /api/expressions（含已撤销/已过期状态）。',
        'ui.208': '主体表达 vs 用户授权（C-07）',
        'ui.209': '主体表达≠用户授权：主体表达只记录主体自己的意愿（expressed_yes / expressed_no / undecided / unreachable / not_requested / skipped_by_owner），不是同意或授权；用户授权只能由 owner 显式授予并绑定执行 session/epoch 与 scope/targets。',
        'ui.210': '刷新主体表达/授权',
        'ui.211': '主体表达（subject_expressions · type: expression）',
        'ui.212': '正在加载主体表达与用户授权…',
        'ui.213': '原始记录 JSON',
        'ui.214': '还没有主体表达。AI 在需要表明自己意愿时才会记录。',
        'ui.215': '用户授权（owner_authorizations · type: authorization）',
        'ui.216': '还没有用户授权。需要恢复、删除或退役时，在上面的「生成 owner 授权」里创建。',
        'ui.217': '删除（delete-inventory）和从 LifePackage 恢复（restore-package）的入口在「备份与恢复」栏，它们共用上面的 C-08 字段；勾选人工离线确认和输入 DELETE 都在那一栏。',
        'ui.218': '这里放一些边角但重要的记录：牵挂/前瞻、未决事项、沙箱注记、习惯影子，以及最近的审计流水。',
        'ui.219': '安静整理与语义索引',
        'ui.220': '关闭安静整理',
        'ui.221': '试运行',
        'ui.222': '立即整理一次',
        'ui.223': '重建索引',
        'ui.224': '试运行不会改动任何数据。',
        'ui.225': '开启语义索引',
        'ui.226': '关闭语义索引',
        'ui.227': '回合记忆栏：',
        'ui.228': '静默',
        'ui.229': '显示条数',
        'ui.230': '情境激活与自动打标（只读状态）',
        'ui.231': '（首次告知尚未确认）',
        'ui.232': '情境激活状态暂时读不到（未连接或服务未启动）。',
        'ui.233': '关于自动打标的一次性告知：自动打标只在本地用规则给记忆加小标签（话题/对象/场景/时段），不调用模型、不联网；标签来源会标出来（你加的 / 自动标记），你随时可以一键去掉。你点「我知道了」之前，不会写任何自动标签。',
        'ui.234': '我知道了',
        'ui.235': '关闭自动打标',
        'ui.236': '这里只显示状态与首次告知；开启/关闭情境激活、清除自动标签等完整设置在本地维护页（127.0.0.1:3210）的「设置 → 情境激活」里。',
        'ui.237': '正在加载更多记录…',
        'ui.238': '牵挂 / 前瞻',
        'ui.239': '还没有牵挂 / 前瞻。需要提醒或以后想做的事出现时会记在这里。',
        'ui.240': '未决事项',
        'ui.241': '标记已解决',
        'ui.242': '还没有未决事项。有拿不准的问题时会出现在这里，你可以标记已解决。',
        'ui.243': '沙箱',
        'ui.244': '沙箱是临时想法/草稿区，不会自动进入正式记忆；你可以把它当作试验田。',
        'ui.245': '新沙箱注记',
        'ui.246': '新沙箱注记（临时想法/草稿）',
        'ui.247': '添加中…',
        'ui.248': '新增注记',
        'ui.249': '还没有沙箱注记。可以点「新增注记」随手记一条。',
        'ui.250': '习惯影子',
        'ui.252': '清除',
        'ui.253': '还没有习惯影子。观察到的固定模式（触发 → 做法 → 结果）会出现在这里。',
        'ui.254': '审计',
        'ui.255': '最近 10 条审计流水；原始 payload 收在可展开的 details 里，平时不打扰你。',
        'ui.256': '还没有审计流水。',
        'ui.257': '这里做加密备份、校验、导入导出，以及从 LifePackage 恢复或彻底删除。删除不可逆：需要输入 DELETE，并通过 C-08 授权绑定（授权 id / sessionRef / epoch 填在上面一栏）。',
        'ui.258': '备份与导出',
        'ui.259': '当前计数（审计用，点开看 JSON）',
        'ui.260': '加密备份',
        'ui.261': '导出 JSON',
        'ui.262': '「加密备份」是唯一的备份动作，生成加密包；「导出 JSON」只用于你主动导出查看，不会自动外发。',
        'ui.263': '备份文件路径',
        'ui.264': '校验',
        'ui.265': '从 LifePackage 恢复（restore-package，恢复到新路径）',
        'ui.266': 'LifePackage .life 路径',
        'ui.267': '新目标 db 路径（必须不存在）',
        'ui.268': '治理账本 entries JSON 路径',
        'ui.269': 'HWM anchor 路径',
        'ui.270': '恢复包',
        'ui.271': '恢复 targets，逗号分隔（可空；授权绑定 targets 时必填）',
        'ui.272': 'anchor guarantee（可空，默认 file）',
        'ui.273': ' 人工离线确认 HWM 锚点可信（ackManualAnchorAudit）',
        'ui.274': '恢复需要上方的 owner 授权 id / sessionRef / epoch（C-08）：授权 action=active 或 restore，grantorSessionRef 与 sessionRef 一致、grantorEpoch 与 epoch 一致；HWM guarantee=file（非可信锚点）时必须勾选人工离线确认，否则返回 RESTORE_ANCHOR_UNTRUSTED。',
        'ui.275': '删除（delete-inventory 全副本清单）',
        'ui.276': '要删除的 db 路径（空=服务默认库）',
        'ui.277': '输入 DELETE 才能删除',
        'ui.278': '执行删除',
        'ui.279': '删除 scope JSON（可空，默认 {"action":"deleted"}）',
        'ui.280': '删除 targets，逗号分隔（可空）',
        'ui.281': 'idempotencyKey（可空）',
        'ui.282': '删除需要上方的 owner 授权 id / sessionRef / epoch（C-08）：授权 action=deleted 且 scope 覆盖 {"action":"deleted"}，grantorSessionRef 与 sessionRef 一致、grantorEpoch 与 epoch 一致；否则返回 DELETE_AUTHORIZATION_REQUIRED / DELETE_AUTHORIZATION_*。成功回执原样展示 authorizationRef 与 authorization 字段。',
        'ui.283': '删除回执（三栏）',
        'ui.284': '1. 本地已删（removed）',
        'ui.285': '已删：（无本地副本被删除，或回执未提供）',
        'ui.286': '2. 物理清理状态（physical_cleanup）',
        'ui.287': '3. 不可控副本（uncontrolled / notControlled）',
        'ui.288': '回执未列出具体不可控项（unknown）。',
        'ui.289': '原始回执 JSON（审计用，含 authorizationRef / authorization）',
        'ui.290': '这里只读查看你自己写的资料：搜关键词、看标题和摘要。资料不会自动带进对话，也不参与「想起」；要新建、编辑、归档或删除，请到本地维护页（127.0.0.1:3210）的「资料」栏。',
        'ui.291': '搜索资料',
        'ui.292': '搜索资料（关键词）',
        'ui.293': '（无标题）',
        'ui.294': '时间未知',
        'ui.295': '（无摘要）',
        'ui.296': '没有找到匹配的资料。',
        'ui.297': '正在加载资料…',
        'ui.298': '还没有资料。资料只在这里给你查，不会自动带进对话。',
        'ui.299': '先完成本地配对',
        'ui.300': '配对后这里会显示概览、记忆、时间线、候选审核、治理、资料、更多和备份与恢复。token 只保存在这个浏览器里；没有免 token 模式。',
        'ui.301': '名词解释：候选 / 纠错 / 隔离 / epoch / C-08 授权（点开看白话版）',
        'ui.302': '候选',
        'ui.303': 'AI 觉得值得长期记住、但还没正式写进去的内容，需要你接受或拒绝。',
        'ui.304': '纠错',
        'ui.305': '把一条旧记忆改成新内容，同时保留旧值和修改理由，方便你核对。',
        'ui.306': '隔离',
        'ui.307': '被标为不可信、不再参与使用的旧日记或记忆（例如历史遗留、没有来源的条目）。',
        'ui.308': '生命周期版本号，每次状态切换会变化；高风险操作必须写明你看到的 epoch。',
        'ui.309': 'C-08 授权',
        'ui.310': '你本人显式签发的许可，写明动作、范围、有效时间，并与执行时的 sessionRef 和 epoch 绑定；页面不会替你自动生成。',
        'ui.311': '数据边界与首日披露（点开看）',
        'ui.312': '• 主对话与后台记忆处理（编码/日记/反思/唤醒）会经 qianwen 路由发给云端模型处理者 DeepSeek；记忆档案保存在本机 life.db。',
        'ui.313': '• 首日披露：这是被创建的 AI，没有虚构的过去，记忆从今天开始。',
        'ui.314': '• 独立审查者（6.3Astra / Gemini）只在用户主动导出并确认后看到样本，不会自动外发。',
        'ui.315': '• 不可控面（not_controlled）：主对话、DSH 会话日志、DSH telemetry、provider 侧副本、错误栈与本地日志；拦截/排除注册失败时按未受控记录，不宣称已接管。',
        'ui.316': '• no_record 不是防外发模式：本轮内容仍会发往云端，DSH 会话与 provider 侧副本仍可能留存。本插件不提供零出站（local_only）模式。',
        'ui.317': '• 供应商留存/训练条款：unknown（未核实）——对 DeepSeek / qianwen 路由方 / 6.3Astra / Gemini 等路由参与方，数据留存与训练条款尚未确认，一律按未知处理，不要假设发出去的内容会被删除；provider 侧副本仍属 not_controlled（与 capture.js FIRST_DAY_DISCLOSURE 口径一致）。',
        'ui.318': '• legacy bootstrap gap（历史遗留）：旧数据没有完整的来源链与 seed 备份，已在验收与审计中登记；本插件不为旧记录伪造来源，也不把它们当作可验证证据，时间线中来源/反思证据可能显示为不可用。',
        'ui.319': '这是「生命记忆」的紧凑设置卡：只负责本地服务地址、token 配对和入口。记忆浏览、候选审核、治理、备份与恢复都在左侧栏的「生命记忆」整页里，不再堆在设置页。',
        'ui.320': '本地服务地址',
        'ui.321': '保存地址',
        'ui.322': '配对本地服务',
        'ui.323': '已配对 · 已连接',
        'ui.324': '未配对',
        'ui.325': '已配对本地 life 服务（token 只保存在本浏览器）。',
        'ui.326': '未配对：本机会自动配对；失败时再从 3210 页面复制 token 粘贴。',
        'ui.327': '自动配对（本机）',
        'ui.328': '本地能力 token（至少 16 字符，手动回退）',
        'ui.329': '手动配对并连接',
        'ui.330': '显示方式',
        'ui.331': '显示方式：DSH 左侧栏页面「生命记忆」。点击左侧栏的「生命记忆」入口，或点下面的按钮直接打开整页界面。',
        'ui.332': '打开生命记忆',
        'ui.333': '结果：{outcome}（依据 {n} 条）',
        'ui.334': '结果未知',
        'ui.335': '仅记录',
        'ui.336': '依据不足或受 guard 限制',
        'ui.337': '后台过程模型（只读）',
        'ui.338': '当前：{current}',
        'ui.339': '（主链解析为 {provider}/{model}）',
        'ui.340': '配置无效，已按「关」处理',
        'ui.341': '在本地 3210 设置页的「后台过程模型」卡修改；仅预配置，当前不改变既有后台调用。',
        'ui.342': '后台过程模型（只读；本版仅无数据探针）',
        'ui.343': '状态：{state} · 披露：{notice} · 目标：{target}',
        'ui.344': '在本地 3210 设置页的「后台过程模型」卡切换与确认；本版只提供无数据探针（不含用户数据），真实过程调用尚未启用。',
        'ui.345': '已开启',
        'ui.346': '已关闭',
        'ui.347': '已确认',
        'ui.348': '未确认',
        'msg.nextStep': '\n下一步：',
        'correction.old': '原：',
        'correction.now': ' → 现：',
        'correction.reason': '，理由：',
        'quiet.lastRunAt': '上次安静整理：{at}',
        'delete.walMissing': 'WAL 缺失=',
        'delete.shmMissing': '，SHM 缺失=',
        'delete.journalMissing': '，journal 缺失=',
        'msg.notPaired.autoPrefix': '未配对：请先在“连接”里完成本地配对（本机自动配对，或粘贴 ',
        'msg.notPaired.autoSuffix': ' 页面的 token）。',
        'msg.connect.failedPrefix': '本地 life 服务未启动或未配对：',
        'msg.serviceDownPrefix': '本地 life 服务未启动：',
        'msg.autoPair.failedPrefix': '自动配对未成功（',
        'msg.autoPair.failedMid': '）；可在下面粘贴 ',
        'msg.autoPair.failedSuffix': ' 页面上的 token 手动配对。',
        'msg.autoPair.unreachablePrefix': '已自动配对，但暂时连不上本地服务：请确认 ',
        'msg.pair.unreachablePrefix': '已配对，但暂时连不上本地服务：请确认 ',
        'msg.unreachableSuffix': ' 已启动，稍后点「刷新」重试。',
        'msg.badBasePrefix': '本地服务地址只接受本机回环地址，例如 ',
        'msg.baseSavedPrefix': '已保存本地服务地址：',
        'turnTail.barLabel': '本回合记忆',
        'turnTail.recallMetric': '带入了 {count} 条旧记忆',
        'turnTail.writeMetric': '写入 {count}',
        'turnTail.suppressedMetric': '挡下 {count}',
        'turnTail.contextLabel': '情境：',
        'turnTail.contextScoresPrefix': '最靠前的一条情境分 ',
        'turnTail.contextScoresMid': '；最多加到原分上的增量 ',
        'turnTail.openMemoryPage': '打开记忆页',
        'turnTail.suppressedReasonsPrefix': '没带入：',
        'turnTail.listSeparator': '、',
        'turnTail.reason.cooldown': '最近带入过',
        'turnTail.reason.uncertain_tier': '把握不大',
        'turnTail.reason.near_duplicate': '和别的重复',
        'turnTail.reason.missing_envelope': '来源不明',
        'turnTail.reason.guard': '你说了别提',
        'turnTail.reason.unspecified': '其他',
        'msg.loadFailedRetrySuffix': '（切换分栏或点「刷新」重试）',
        'deleteReceipt.donePrefix': '删除回执已生成：status=',
        'deleteReceipt.doneSuffix': '（三栏：本地已删 / 物理清理状态 / 不可控副本；原始回执可在下方展开）。',
        'msg.missingFieldsPrefix': '；缺少字段: ',
        'msg.failedPrefix': '失败：',
        'msg.savedMemoryPrefix': '已保存记忆：',
        'msg.savedMemorySuffix': '（原值已保留为纠错记录）',
        'msg.saveFailedPrefix': '保存失败：',
        'msg.noteFailedPrefix': '添加沙箱注记失败：',
        'msg.authCreatedPrefix': '已生成授权：',
        'msg.authFailedPrefix': '授权失败：',
        'msg.exportFailedPrefix': '导出失败：',
        'pair.notPairedAutoPrefix': '未配对：本机会自动与本地服务配对（仅回环）；若自动失败，再打开 ',
        'pair.notPairedAutoSuffix': ' 复制页面上的 token 粘贴到下面。',
        'nav.addressPrefix': '本地服务地址：',
        'nav.addressHint': '\n地址可在「设置 → 生命记忆」里改。数据只存在本机；云端模型处理与 DSH 留存边界见页面底部披露。',
        'msg.detailLoadFailedPrefix': '详情加载失败：',
        'graph.readonly': '关联（只读）',
        'graph.budgetUsedPrefix': '已用 ',
        'quiet.semanticPrefix': '语义索引：',
        'quiet.goalsPrefix': '未完的愿望：',
        'quiet.receiptLine': '{at}：新留下 {kept} 条，归档 {archived} 条',
        'overview.retryPrefix': '反思待重试：',
        'overview.connectionStatusPrefix': '连接状态：',
        'overview.lifecyclePrefix': '当前生命周期：',
        'memory.sourcesPrefix': '来源 ',
        'memory.sourcesSuffix': ' 处',
        'msg.candidateLoadFailedPrefix': '候选加载失败：',
        'memory.confidencePrefix': '可信度 ',
        'memory.prevPrefix': '以前记作：',
        'memory.nowMid': ' → 现在改为：',
        'memory.basedOnPrefix': '（基于 ',
        'memory.basedOnSuffix': ' 条新对话）',
        'memory.mentionedPrefix': '被提到过（弱信号）· ',
        'memory.timesSuffix': ' 次',
        'memory.lastSuffix': ' · 最近 ',
        'quarantine.badgePrefix': ' 隔离标识（legacy_diary_quarantined）：',
        'memory.searchResultPrefix': '搜索结果：',
        'memory.searchResultSuffix': ' 条（最多显示 20 条）',
        'memory.totalLine': '共 {total} 条，已显示 {shown} 条',
        'conflict.prefix': '冲突 ',
        'conflict.statusMid': '：状态 ',
        'memory.editAriaPrefix': '编辑记忆 ',
        'timeline.byDatePrefix': '按日期（共 ',
        'timeline.byDateSuffix': ' 条）',
        'timeline.receiptPrefix': '整理回执 · ',
        'timeline.receiptLine': '新留下 {kept} 条，归档 {archived} 条',
        'timeline.sourcePrefix': '来源: ',
        'timeline.referencedPrefix': '被反思引用: ',
        'timeline.evidencePrefix': '证据: ',
        'gov.aiExpressedPrefix': 'AI 当时表达：',
        'gov.actionMid': ' · 动作：',
        'gov.statusMid': ' · 状态：',
        'gov.actionPrefix': '动作：',
        'gov.decisionMid': ' · 决定：',
        'gov.sessionMid': ' · 绑定会话：',
        'gov.epochMid': ' · epoch：',
        'more.semanticModelMid': ' · 模型 ',
        'more.semanticDimMid': ' · 维度 ',
        'more.contextActivationPrefix': '情境激活：',
        'more.autotagMid': ' · 自动打标：',
        'msg.importFailedPrefix': '导入失败：',
        'deleteReceipt.totalStatusPrefix': '总状态：',
        'deleteReceipt.deletedPrefix': '已删：',
        'deleteReceipt.absentPrefix': '本就不存在：',
        'deleteReceipt.failedPrefix': '未删/失败：',
        'deleteReceipt.keptPrefix': '按设计保留：',
        'deleteReceipt.physStatusPrefix': '状态：',
        'deleteReceipt.reclaimedMid': ' · 回收字节：',
        'deleteReceipt.remainingPrefix': '仍残留：',
        'deleteReceipt.failuresPrefix': '失败项：',
        'deleteReceipt.warningsPrefix': '警告：',
        'docs.list.title': '资料清单（只读）',
        'docs.list.items': ' 篇',
        'docs.origin.other': '资料',
        'settings.baseDefaultPrefix': '本地服务地址（默认 ',
        'settings.loopbackPrefix': '只接受本机回环地址（',
        'settings.loopbackSuffix': ' 或 http://localhost:端口）。地址只保存在本浏览器，不会发给任何外部服务。',
        'settings.autoPairHintPrefix': '通常无需手动：本机面板打开时会自动配对（服务端只对回环来源发放 token）；失败时再从本地维护页 ',
        'settings.autoPairHintSuffix': ' 复制 token 粘贴。每次请求带 x-life-ui-token，保存在本浏览器 localStorage，可随时解除配对。',
        'lifecycle.line': '生命周期：{state} · epoch {epoch}',
        'punct.semicolon': '；',
        'punct.colon': '：',
        'punct.parenOpen': '（',
        'punct.parenClose': '）',
        'punct.comma': '，',
        /* v2.60.0: session memory mode (composer model menu). */
        'memoryMode.optionLabel': '记忆注入',
        'memoryMode.optionAria': '记忆注入方式：{mode}',
        'memoryMode.paneTitle': '记忆注入档位',
        'memoryMode.paneHint': '这个会话窗口允许哪类记忆进入自动召回；只影响本窗口，默认「全部记忆」。',
        'memoryMode.mode.long': '长期记忆',
        'memoryMode.mode.work': '工作经验记忆',
        'memoryMode.mode.all': '全部记忆',
        'memoryMode.desc.long': '只回忆长期的事实、偏好、人物与对话原文；不使用整理出来的经验摘要。',
        'memoryMode.desc.work': '只回忆整理出来的经验/教训摘要；没有摘要的事件不会回退到原文。',
        'memoryMode.desc.all': '长期记忆和工作经验都可以注入（默认）。',
        'memoryMode.saveFailed': '切换失败：{message}',
        'memoryMode.unavailable': '未连接本地记忆服务，请先在生命记忆面板配对；也可以用 /life-memory 切换。',
      },
      en: {
        'app.title': 'Life Memory',
        'app.subtitle': 'Local life-memory console',
        'app.tagline': 'Choose a section on the left; its content and actions appear on the right',
        'app.navLabel': 'Life Memory navigation',
        'tab.overview': 'Overview',
        'tab.memories': 'Memories',
        'tab.timeline': 'Timeline',
        'tab.candidates': 'Candidates',
        'tab.governance': 'Governance',
        'tab.more': 'More',
        'tab.backup': 'Backup & Restore',
        'tab.settings': 'Settings',
        'tab.docs': 'Documents',
        'tab.graph': 'Relations',
        'tab.maintenance': 'Maintenance',
        'common.refresh': 'Refresh',
        'common.save': 'Save',
        'common.cancel': 'Cancel',
        'common.delete': 'Delete',
        'common.close': 'Close',
        'common.confirm': 'Confirm',
        'common.back': 'Back',
        'common.search': 'Search',
        'common.clear': 'Clear',
        'status.connected': 'Paired · connected to the local service',
        'status.connecting': 'Paired · waiting for connection',
        'status.notConnected': 'Not paired (pair with the local service first)',
        'settings.locale.title': 'Interface language',
        'settings.locale.label': 'Display language',
        'settings.locale.zh': '中文',
        'settings.locale.en': 'English',
        'settings.locale.hint': 'Language follows the DSH settings page; the panel language is managed by DSH.',
        'export.title': 'Export',
        'export.button': 'Export encrypted package',
        'export.done': 'Encrypted package exported',
        'export.failed': 'Export failed',
        'import.preview.title': 'Import preview',
        'import.preview.button': 'Preview first (read-only)',
        'import.preview.confirm': 'Confirm import',
        'import.preview.cancel': 'Cancel preview',
        'import.preview.summary': 'Preview summary',
        'import.preview.noPrivate': 'Private items are not authorized and stay out of the package',
        'import.preview.deleted': '{n} deleted item(s) will not be restored',
        'import.preview.conflicts': '{n} conflict(s) must be resolved first',
        'import.preview.guards': '{n} never-mention guard(s) included',
        'import.preview.stale': 'This preview is stale: data changed, preview again before confirming',
        'import.preview.done': 'Import complete',
        'groups.all': 'All groups',
        'groups.filter': 'Filter by group',
        'groups.badge': 'Group',
        'a11y.tablistLabel': 'Life Memory navigation',
        'a11y.closeDialog': 'Close dialog',
        'ui.001': 'Not paired: finish local pairing in “Connect” first (auto-pair on this machine, or paste the token from the 3210 page)',
        'ui.002': 'External edit',
        'ui.003': 'Internal edit',
        'ui.004': 'Done',
        'ui.005': 'Last run did not finish; it retries automatically next time',
        'ui.006': 'Done (conservative mode)',
        'ui.007': 'Organizing',
        'ui.008': 'No organizing record yet. The first run happens tonight when things are quiet.',
        'ui.009': 'Last quiet organizing',
        'ui.010': 'Quiet organizing last night',
        'ui.011': 'Available',
        'ui.012': 'Rebuilding',
        'ui.013': 'Index rebuild required',
        'ui.014': 'Disabled',
        'ui.015': 'Unknown',
        'ui.016': 'Receipt has no WAL/SHM verification (unknown)',
        'ui.017': 'Copies outside our control (DSH sessions, DSH telemetry, host-product telemetry, provider-side copies, error stacks and local logs) are not fully controlled by this plugin and may remain; this plugin does not claim they were erased.',
        'ui.018': 'Connected to the local life service',
        'ui.019': 'Unknown reason',
        'ui.020': 'Auto-paired and connected to the local life service',
        'ui.021': 'The token must be at least 16 characters (copy the full token from the local maintenance page)',
        'ui.022': 'Paired and connected to the local life service',
        'ui.023': 'Unpaired (the token saved in this browser was cleared)',
        'ui.024': 'A few were not recalled this time: you said not to bring them up.',
        'ui.025': 'No related old memories were found this time.',
        'ui.026': 'Some old memories were ranked too low this time.',
        'ui.027': 'Some old memories did not pass the threshold, so they were not brought in.',
        'ui.028': 'The switch is off; the old method was used',
        'ui.029': 'No usable cue in this turn',
        'ui.030': 'Candidate memories have no tags yet',
        'ui.031': 'Tags are temporarily unavailable',
        'ui.032': 'Not enough time this turn; skipped',
        'ui.033': 'Not recorded',
        'ui.034': 'Archived',
        'ui.035': 'Draft',
        'ui.036': 'Written by you',
        'ui.037': 'From a proposal (lower trust)',
        'ui.038': 'Imported (untrusted)',
        'ui.039': 'The injected list is temporarily unavailable',
        'ui.041': 'Participated in ranking',
        'ui.042': 'Did not participate',
        'ui.043': 'Context: not recorded',
        'ui.044': 'Load failed: ',
        'ui.045': 'Not paired; write actions are not available',
        'ui.046': 'Not paired; cannot save. The content was not changed.',
        'ui.047': 'Type the sandbox note in the box first, then click “Add note”; no request was sent.',
        'ui.048': 'Sandbox note added',
        'ui.049': 'This transition needs an owner authorizationRef',
        'ui.050': 'This transition needs an explicit sessionRef (execution session)',
        'ui.051': 'This transition needs an explicit epoch (non-negative integer)',
        'ui.052': 'Fill in the authorization action',
        'ui.053': 'Fill in a future expiresAt (ISO time or millisecond timestamp)',
        'ui.054': 'Fill in grantorSessionRef',
        'ui.055': 'Fill in a non-negative integer grantorEpoch',
        'ui.056': 'scope must be a valid JSON object',
        'ui.057': 'scope must be a JSON object',
        'ui.058': 'Not paired; cannot create an authorization',
        'ui.059': 'Restoring a package needs a LifePackage path (package)',
        'ui.060': 'Restoring a package needs a new target db path (target)',
        'ui.061': 'Restoring a package needs an owner authorizationRef (action=active or restore)',
        'ui.062': 'Restoring a package needs a governance ledger entries JSON path (ledger)',
        'ui.063': 'Restoring a package needs an HWM anchor path (hwm)',
        'ui.064': 'Restoring a package needs an explicit sessionRef (execution session)',
        'ui.065': 'Restoring a package needs an explicit epoch (non-negative integer)',
        'ui.066': 'Delete needs the word DELETE to confirm',
        'ui.067': 'Delete needs an owner authorizationRef (action=deleted)',
        'ui.068': 'Delete needs an explicit sessionRef (execution session)',
        'ui.069': 'Delete needs an explicit epoch (non-negative integer)',
        'ui.070': 'The delete scope must be a valid JSON object',
        'ui.071': 'The delete scope must be a JSON object',
        'ui.072': 'Not paired; cannot export',
        'ui.073': 'Exported JSON',
        'ui.074': 'Not read (not connected or the service is not running)',
        'ui.075': '生',
        'ui.077': 'Back to chat',
        'ui.078': 'Paired with the local life service (the token lives only in this browser localStorage and is sent as x-life-ui-token on every request).',
        'ui.079': 'Unpair',
        'ui.080': 'Local capability token (at least 16 characters)',
        'ui.081': 'Pair and connect',
        'ui.082': 'Execution binding (C-08): authorization id / sessionRef / epoch',
        'ui.083': 'These three are filled in by you; the page never fills them in for you. Restore, retire, delete and restore-package must match the authorization exactly: grantorSessionRef must equal the sessionRef here, and grantorEpoch must equal the epoch here.',
        'ui.084': 'owner authorization id (needed for restore/retire/restore-package/delete)',
        'ui.085': 'sessionRef (needed for retire/restore/restore-package/delete; explicit)',
        'ui.086': 'epoch (explicit, e.g. 1)',
        'ui.087': 'Enter a keyword to search.',
        'ui.088': 'Not paired; cannot search documents.',
        'ui.089': 'Document search is temporarily unavailable; try again later.',
        'ui.090': ' · no data',
        'ui.091': 'Confirmed entities',
        'ui.092': 'Confirmed relations',
        'ui.093': 'Pending candidates',
        'ui.094': 'Graph extraction',
        'ui.095': 'On',
        'ui.096': 'Off',
        'ui.097': 'Today\'s extraction budget',
        'ui.098': 'Last extraction',
        'ui.099': 'None yet',
        'ui.100': 'No graph data yet (graph extraction is off by default; candidates are only confirmed by you on the 3210 “Relations” tab).',
        'ui.101': 'Health summary',
        'ui.102': 'Last backup',
        'ui.103': '24h budget remaining',
        'ui.104': 'Self-state tokens',
        'ui.105': 'Reflections awaiting retry',
        'ui.106': 'Quiet organizing',
        'ui.107': 'The last quiet organizing run did not finish; it retries automatically next time',
        'ui.108': 'Turn off',
        'ui.109': 'Quiet organizing sometimes hands recent summaries to a cloud model; the semantic index stays on this machine; you can turn it off at any time.',
        'ui.110': 'Turn on quiet organizing',
        'ui.111': 'Turn off',
        'ui.112': 'See the local life-memory state at a glance: connected or not, where the database is, how many memories there are, which lifecycle version it is on, and whether background reflections are stuck.',
        'ui.113': 'Database',
        'ui.114': 'Episodes',
        'ui.115': 'Candidates',
        'ui.116': 'Diary',
        'ui.117': 'Reflections',
        'ui.118': 'Recall',
        'ui.119': 'Lifecycle',
        'ui.120': 'Background organizing',
        'ui.121': 'Not connected to the local service yet, so there are no statistics. Finish pairing in the pairing bar above first.',
        'ui.122': 'Connection and lifecycle',
        'ui.123': 'The lifecycle decides whether memories can be written: active is normal; paused is paused; archived is archived; retired is retired and no longer writable. The switch lives in the “Governance” tab; high-risk switches need the C-08 binding.',
        'ui.124': 'Refresh status',
        'ui.125': 'Go to memories',
        'ui.126': 'Go to candidate review',
        'ui.127': 'Self-state summary (how the AI sees itself now)',
        'ui.128': 'Slow layer',
        'ui.129': 'Middle layer',
        'ui.130': 'Right now',
        'ui.131': 'No self-state summary (selfState) yet. It appears after the first background organizing round finishes; or click “Refresh status” and look again.',
        'ui.132': ' The last background reflection/consolidation round did not finish; candidates are kept. Nothing to do; it retries automatically next time.',
        'ui.133': 'The concrete entries remembered between you and the AI (episodes): you can search, edit and delete them. Edited content keeps its original value so you can check it.',
        'ui.134': 'Search memories (keywords)',
        'ui.135': 'Corrections show as “was: … → now: … (external/internal edit, reason: …)”; “Quarantined” comes from audit_log\'s legacy_diary_quarantined and marks old data from before that is no longer trusted; “Uncertain” means there are unresolved conflict records. Groups only filter the list: a group is not a recall gate and never “disables” a memory; deleting by group is done in the group manager on the 3210 “Memories” page (needs C-08 authorization).',
        'ui.136': 'Long-term memories',
        'ui.137': 'All',
        'ui.138': 'Raw snippets',
        'ui.139': 'Core memories',
        'ui.140': 'View details',
        'ui.141': 'No long-term memories here yet; they appear here after candidate review approves them.',
        'ui.142': 'Peek at 10 high-confidence candidates first',
        'ui.143': 'Loading long-term memories…',
        'ui.144': 'Read-only browse: a memory is written only when you click “Approve”; clicking nothing changes nothing.',
        'ui.145': 'No candidates to judge.',
        'ui.146': 'Approve',
        'ui.147': 'Memory details',
        'ui.148': 'The previous value was deleted with its source',
        'ui.149': ' · derived summary (not auto-injected)',
        'ui.150': 'Snippet',
        'ui.151': 'Date unknown',
        'ui.152': ' · corrected',
        'ui.153': 'The original text is no longer available',
        'ui.154': 'Quarantined',
        'ui.155': 'Loading memories…',
        'ui.156': 'No source',
        'ui.157': 'Uncertain (unresolved conflicts)',
        'ui.158': 'Revert to original',
        'ui.159': 'Edit',
        'ui.160': 'Delete?',
        'ui.161': 'Edit memory content',
        'ui.162': 'Edit this memory\'s content',
        'ui.163': 'Saving…',
        'ui.164': 'Saving keeps the original content as a correction record (was: … → now: …); Esc or “Cancel” changes nothing.',
        'ui.165': 'No memories yet. Chat with the AI for a bit and memories appear here automatically; or click “Refresh”.',
        'ui.166': 'Load more',
        'ui.167': 'Replays the AI\'s diary, reflections and self-states by day: each one shows its source and evidence so you can check “why it thinks so”.',
        'ui.168': 'Diary',
        'ui.169': 'Reflections',
        'ui.170': 'Organizing',
        'ui.171': 'Refresh timeline',
        'ui.172': 'Unknown date',
        'ui.173': 'No diary entries or reflections yet.',
        'ui.174': 'No diary entries yet. They appear after a background organizing round finishes; or click “Refresh timeline”.',
        'ui.175': 'Reflections (with evidence)',
        'ui.176': 'No evidence recorded',
        'ui.177': 'No reflections yet. They normally appear after a background organizing round finishes; you can click “Refresh timeline”.',
        'ui.178': 'Self-state',
        'ui.179': 'No self-state records yet.',
        'ui.180': 'Loading timeline…',
        'ui.181': 'Candidates are things the AI wants to write into long-term memory but which are not active yet. They become memories only after you accept them; rejecting or deleting never affects existing memories.',
        'ui.182': 'Pending',
        'ui.183': 'Approved',
        'ui.184': 'Rejected',
        'ui.185': 'Decayed',
        'ui.186': 'Refresh candidates',
        'ui.187': 'Loading candidates…',
        'ui.188': 'Accept',
        'ui.189': 'Reject',
        'ui.190': 'No candidates awaiting review. The AI may propose candidates after a conversation; they will show up here and you can accept or reject them.',
        'ui.191': 'No candidates under this filter.',
        'ui.192': 'Clear filter',
        'ui.193': 'This is about “who has the final say” and “what may be done”: lifecycle switches, subject expressions (what the AI says itself) and user authorizations (permissions you grant, C-07/C-08) are managed separately. High-risk actions must be bound to a session and epoch; the page never creates an authorization for you.',
        'ui.194': 'Pause / archive can usually be switched directly; going back to active from paused, archived or retired, and retiring, are high-risk switches and need the C-08 binding above.',
        'ui.195': 'Pause',
        'ui.196': 'Archive',
        'ui.197': 'Reactivate',
        'ui.198': 'Retire',
        'ui.199': 'No lifecycle state has been read yet (not connected or the service is not running).',
        'ui.200': 'Create owner authorization (explicit C-08 binding; the UI does not fill it in)',
        'ui.201': 'action, e.g. active',
        'ui.202': 'decisionCode (owner_request when empty)',
        'ui.203': 'expiresAt (ISO or millisecond timestamp, in the future)',
        'ui.204': 'scope JSON, e.g. {"action":"active"}',
        'ui.205': 'targets, comma separated (optional)',
        'ui.206': 'Create owner authorization',
        'ui.207': 'action may be active / restore (restore a package) or deleted (delete); scope must cover the action (delete uses {"action":"deleted"}, restore uses {"action":"restore"} or {"action":"active"}); grantorSessionRef and grantorEpoch must exactly match the sessionRef / epoch used at execution. After it is created the authorization id is filled back into authorizationRef above; the “Subject expressions vs user authorizations” section below lists /api/expressions read-only (including revoked/expired states).',
        'ui.208': 'Subject expressions vs user authorizations (C-07)',
        'ui.209': 'Subject expression ≠ user authorization: a subject expression only records the subject\'s own wish (expressed_yes / expressed_no / undecided / unreachable / not_requested / skipped_by_owner); it is not consent or authorization. A user authorization can only be granted explicitly by the owner and is bound to the execution session/epoch and scope/targets.',
        'ui.210': 'Refresh subject expressions/authorizations',
        'ui.211': 'Subject expressions (subject_expressions · type: expression)',
        'ui.212': 'Loading subject expressions and user authorizations…',
        'ui.213': 'Raw record JSON',
        'ui.214': 'No subject expressions yet. The AI records one only when it needs to state its own wish.',
        'ui.215': 'User authorizations (owner_authorizations · type: authorization)',
        'ui.216': 'No user authorizations yet. Create one in “Create owner authorization” above when you need to restore, delete or retire.',
        'ui.217': 'Delete (delete-inventory) and restore from LifePackage (restore-package) live in the “Backup & Restore” tab; they share the C-08 fields above, and the manual offline confirmation checkbox and DELETE input are in that tab too.',
        'ui.218': 'This tab keeps the odd but important records: concerns/prospective items, open questions, sandbox notes, habit shadows and the recent audit trail.',
        'ui.219': 'Quiet organizing and semantic index',
        'ui.220': 'Turn off quiet organizing',
        'ui.221': 'Dry run',
        'ui.222': 'Organize once now',
        'ui.223': 'Rebuild index',
        'ui.224': 'A dry run changes no data.',
        'ui.225': 'Turn on semantic index',
        'ui.226': 'Turn off semantic index',
        'ui.227': 'Turn memory bar:',
        'ui.228': 'Silent',
        'ui.229': 'Show count',
        'ui.230': 'Context activation and auto-tagging (read-only status)',
        'ui.231': '(first-run notice not acknowledged yet)',
        'ui.232': 'Context activation status is temporarily unavailable (not connected or the service is not running).',
        'ui.233': 'One-time notice about auto-tagging: auto-tagging only adds small tags locally by rule (topic/object/scene/time of day); it calls no model and uses no network; tag origin is shown (added by you / auto-tagged), and you can remove them all with one click at any time. No auto-tags are written until you click “Got it”.',
        'ui.234': 'Got it',
        'ui.235': 'Turn off auto-tagging',
        'ui.236': 'This tab only shows status and the first-run notice; full settings such as turning context activation on/off or clearing auto-tags live on the local maintenance page (127.0.0.1:3210) under “Settings → Context activation”.',
        'ui.237': 'Loading more records…',
        'ui.238': 'Concerns / prospective',
        'ui.239': 'No concerns / prospective items yet. They are recorded here when a reminder or something you want to do later comes up.',
        'ui.240': 'Open questions',
        'ui.241': 'Mark resolved',
        'ui.242': 'No open questions yet. Unsure questions show up here and you can mark them resolved.',
        'ui.243': 'Sandbox',
        'ui.244': 'The sandbox is a scratch area for temporary thoughts/drafts; it never enters formal memory automatically. Treat it as an experimental plot.',
        'ui.245': 'New sandbox note',
        'ui.246': 'New sandbox note (temporary thought/draft)',
        'ui.247': 'Adding…',
        'ui.248': 'Add note',
        'ui.249': 'No sandbox notes yet. Click “Add note” to jot one down.',
        'ui.250': 'Habit shadows',
        'ui.252': 'Clear',
        'ui.253': 'No habit shadows yet. Observed fixed patterns (cue → action → result) show up here.',
        'ui.254': 'Audit',
        'ui.255': 'The last 10 audit records; the raw payload sits in an expandable details block so it does not get in your way.',
        'ui.256': 'No audit records yet.',
        'ui.257': 'Encrypted backup, verification, import/export, restore from LifePackage and permanent delete live here. Delete is irreversible: it needs the word DELETE and a C-08 authorization binding (authorization id / sessionRef / epoch go in the field above).',
        'ui.258': 'Backup and export',
        'ui.259': 'Current counts (for auditing; click to see JSON)',
        'ui.260': 'Encrypted backup',
        'ui.261': 'Export JSON',
        'ui.262': '“Encrypted backup” is the only backup action and produces an encrypted package; “Export JSON” is only for you to export and inspect, and is never sent out automatically.',
        'ui.263': 'Backup file path',
        'ui.264': 'Verify',
        'ui.265': 'Restore from LifePackage (restore-package, to a new path)',
        'ui.266': 'LifePackage .life path',
        'ui.267': 'New target db path (must not exist)',
        'ui.268': 'Governance ledger entries JSON path',
        'ui.269': 'HWM anchor path',
        'ui.270': 'Restore package',
        'ui.271': 'Restore targets, comma separated (optional; required when the authorization binds targets)',
        'ui.272': 'anchor guarantee (optional, default file)',
        'ui.273': ' Manual offline confirmation that the HWM anchor is trusted (ackManualAnchorAudit)',
        'ui.274': 'Restore needs the owner authorization id / sessionRef / epoch above (C-08): authorization action=active or restore, grantorSessionRef matching sessionRef and grantorEpoch matching epoch; when HWM guarantee=file (not a trusted anchor) you must tick the manual offline confirmation, otherwise RESTORE_ANCHOR_UNTRUSTED is returned.',
        'ui.275': 'Delete (delete-inventory full-copy inventory)',
        'ui.276': 'db path to delete (empty = the service\'s default database)',
        'ui.277': 'Type DELETE to delete',
        'ui.278': 'Delete now',
        'ui.279': 'Delete scope JSON (optional, default {"action":"deleted"})',
        'ui.280': 'Delete targets, comma separated (optional)',
        'ui.281': 'idempotencyKey (optional)',
        'ui.282': 'Delete needs the owner authorization id / sessionRef / epoch above (C-08): authorization action=deleted with scope covering {"action":"deleted"}, grantorSessionRef matching sessionRef and grantorEpoch matching epoch; otherwise DELETE_AUTHORIZATION_REQUIRED / DELETE_AUTHORIZATION_* is returned. A successful receipt shows the authorizationRef and authorization fields verbatim.',
        'ui.283': 'Delete receipt (three columns)',
        'ui.284': '1. Local deletions (removed)',
        'ui.285': 'Deleted: (no local copy was deleted, or the receipt did not provide it)',
        'ui.286': '2. Physical cleanup state (physical_cleanup)',
        'ui.287': '3. Copies outside our control (uncontrolled / notControlled)',
        'ui.288': 'The receipt lists no specific uncontrolled items (unknown).',
        'ui.289': 'Raw receipt JSON (for auditing; includes authorizationRef / authorization)',
        'ui.290': 'Read-only view of documents you wrote: search keywords and see titles and summaries. Documents are never brought into the conversation automatically and do not take part in “recall”; to create, edit, archive or delete one, go to the local maintenance page (127.0.0.1:3210) “Documents” tab.',
        'ui.291': 'Search documents',
        'ui.292': 'Search documents (keywords)',
        'ui.293': '(untitled)',
        'ui.294': 'Time unknown',
        'ui.295': '(no summary)',
        'ui.296': 'No matching documents found.',
        'ui.297': 'Loading documents…',
        'ui.298': 'No documents yet. Documents are only for you to look up here and are never brought into the conversation automatically.',
        'ui.299': 'Finish local pairing first',
        'ui.300': 'After pairing, this area shows overview, memories, timeline, candidate review, governance, documents, more, and backup & restore. The token is kept only in this browser; there is no tokenless mode.',
        'ui.301': 'Glossary: candidate / correction / quarantine / epoch / C-08 authorization (click for plain words)',
        'ui.302': 'Candidate',
        'ui.303': 'Content the AI thinks is worth remembering long-term but has not written in yet; it needs your accept or reject.',
        'ui.304': 'Correction',
        'ui.305': 'Changing an old memory to new content while keeping the old value and the reason, so you can check it.',
        'ui.306': 'Quarantine',
        'ui.307': 'Old diary entries or memories marked untrusted and no longer used (for example legacy data or entries without a source).',
        'ui.308': 'The lifecycle version number; it changes on every state switch. High-risk actions must state the epoch you saw.',
        'ui.309': 'C-08 authorization',
        'ui.310': 'A permission you explicitly issue yourself, stating the action, scope and validity period, bound to the sessionRef and epoch at execution; the page never creates one for you.',
        'ui.311': 'Data boundaries and first-day disclosure (click to open)',
        'ui.312': '• The main conversation and background memory processing (encoding/diary/reflection/wake) are sent through the qianwen route to the cloud model processor DeepSeek; the memory archive is stored locally in life.db.',
        'ui.313': '• First-day disclosure: this is a created AI. It has no invented past; its memory starts today.',
        'ui.314': '• Independent reviewers (6.3Astra / Gemini) see samples only after you export and confirm them yourself; nothing is sent out automatically.',
        'ui.315': '• Not under control (not_controlled): the main conversation, DSH session logs, DSH telemetry, provider-side copies, error stacks and local logs; when interception/exclusion registration fails this is recorded as uncontrolled, and we do not claim to have taken it over.',
        'ui.316': '• no_record is not an anti-egress mode: the content of this turn is still sent to the cloud, and DSH sessions and provider-side copies may still be kept. This plugin does not offer a zero-egress (local_only) mode.',
        'ui.317': '• Provider retention/training terms: unknown (unverified) — for DeepSeek / qianwen routers / 6.3Astra / Gemini and other parties in the route, data retention and training terms are unconfirmed and treated as unknown; do not assume what you send is deleted. Provider-side copies remain not_controlled (same wording as capture.js FIRST_DAY_DISCLOSURE).',
        'ui.318': '• legacy bootstrap gap: old data has no complete source chain or seed backup; this is registered in acceptance and audit. This plugin does not fabricate sources for old records and does not treat them as verifiable evidence; sources/reflection evidence in the timeline may show as unavailable.',
        'ui.319': 'This is the compact settings card for “Life Memory”: it only handles the local service address, token pairing and the entry point. Memory browsing, candidate review, governance, backup and restore all live in the “Life Memory” full page in the left sidebar, not piled into settings.',
        'ui.320': 'Local service address',
        'ui.321': 'Save address',
        'ui.322': 'Pair with local service',
        'ui.323': 'Paired · connected',
        'ui.324': 'Not paired',
        'ui.325': 'Paired with the local life service (the token is kept only in this browser).',
        'ui.326': 'Not paired: this machine auto-pairs; if that fails, copy the token from the 3210 page and paste it.',
        'ui.327': 'Auto-pair (this machine)',
        'ui.328': 'Local capability token (at least 16 characters, manual fallback)',
        'ui.329': 'Pair and connect manually',
        'ui.330': 'Display',
        'ui.331': 'Display: the “Life Memory” page in the DSH left sidebar. Click the “Life Memory” entry in the sidebar, or the button below to open the full page directly.',
        'ui.332': 'Open Life Memory',
        'ui.333': 'Result: {outcome} ({n} evidence)',
        'ui.334': 'Result unknown',
        'ui.335': 'Record only',
        'ui.336': 'Not enough evidence or limited by guard',
        'ui.337': 'Background process model (read-only)',
        'ui.338': 'Current: {current}',
        'ui.339': ' (main chain resolves to {provider}/{model})',
        'ui.340': 'Invalid configuration; treated as Off',
        'ui.341': 'Edit in the Background process model card on the local 3210 settings page; pre-configuration only, it does not change existing background calls today.',
        'ui.342': 'Background process model (read-only; this version runs a data-free probe only)',
        'ui.343': 'Status: {state} · disclosure: {notice} · target: {target}',
        'ui.344': 'Toggle and acknowledge in the Background process model card on the local 3210 settings page; this version only provides a data-free probe (no user data), and real process calls are not enabled yet.',
        'ui.345': 'On',
        'ui.346': 'Off',
        'ui.347': 'Acknowledged',
        'ui.348': 'Not acknowledged',
        'msg.nextStep': '\nNext step: ',
        'correction.old': 'Was: ',
        'correction.now': ' → now: ',
        'correction.reason': ', reason: ',
        'quiet.lastRunAt': 'Last quiet organizing: {at}',
        'delete.walMissing': 'WAL absent=',
        'delete.shmMissing': ', SHM absent=',
        'delete.journalMissing': ', journal absent=',
        'msg.notPaired.autoPrefix': 'Not paired: finish local pairing in “Connect” first (auto-pair on this machine, or paste the token from the ',
        'msg.notPaired.autoSuffix': ' page).',
        'msg.connect.failedPrefix': 'The local life service is not running or not paired: ',
        'msg.serviceDownPrefix': 'The local life service is not running: ',
        'msg.autoPair.failedPrefix': 'Auto-pair failed (',
        'msg.autoPair.failedMid': '); paste the token from the ',
        'msg.autoPair.failedSuffix': ' page below to pair manually.',
        'msg.autoPair.unreachablePrefix': 'Auto-paired, but the local service is unreachable for now: check that ',
        'msg.pair.unreachablePrefix': 'Paired, but the local service is unreachable for now: check that ',
        'msg.unreachableSuffix': ' is running, then click “Refresh” again.',
        'msg.badBasePrefix': 'The local service address only accepts loopback addresses, e.g. ',
        'msg.baseSavedPrefix': 'Local service address saved: ',
        'turnTail.barLabel': 'Turn memory',
        'turnTail.recallMetric': 'brought in {count} old memories',
        'turnTail.writeMetric': 'wrote {count}',
        'turnTail.suppressedMetric': 'held back {count}',
        'turnTail.contextLabel': 'Context: ',
        'turnTail.contextScoresPrefix': 'Top context score ',
        'turnTail.contextScoresMid': '; max added to the original score ',
        'turnTail.openMemoryPage': 'Open memories page',
        'turnTail.suppressedReasonsPrefix': 'Not brought in: ',
        'turnTail.listSeparator': ', ',
        'turnTail.reason.cooldown': 'brought in recently',
        'turnTail.reason.uncertain_tier': 'not sure enough',
        'turnTail.reason.near_duplicate': 'duplicate of another',
        'turnTail.reason.missing_envelope': 'unknown source',
        'turnTail.reason.guard': 'you said not to',
        'turnTail.reason.unspecified': 'other',
        'msg.loadFailedRetrySuffix': ' (switch tabs or click “Refresh” to retry)',
        'deleteReceipt.donePrefix': 'Delete receipt created: status=',
        'deleteReceipt.doneSuffix': ' (three columns: local deletions / physical cleanup state / copies outside our control; expand the raw receipt below).',
        'msg.missingFieldsPrefix': '; missing fields: ',
        'msg.failedPrefix': 'Failed: ',
        'msg.savedMemoryPrefix': 'Saved memory: ',
        'msg.savedMemorySuffix': ' (the original is kept as a correction record)',
        'msg.saveFailedPrefix': 'Save failed: ',
        'msg.noteFailedPrefix': 'Adding the sandbox note failed: ',
        'msg.authCreatedPrefix': 'Authorization created: ',
        'msg.authFailedPrefix': 'Authorization failed: ',
        'msg.exportFailedPrefix': 'Export failed: ',
        'pair.notPairedAutoPrefix': 'Not paired: this machine pairs automatically with the local service (loopback only); if that fails, open ',
        'pair.notPairedAutoSuffix': ' copy the token from the page and paste it below.',
        'nav.addressPrefix': 'Local service address: ',
        'nav.addressHint': '\nChange the address under “Settings → Life Memory”. Data stays on this machine; see the disclosure at the bottom for cloud-model processing and DSH retention boundaries.',
        'msg.detailLoadFailedPrefix': 'Loading details failed: ',
        'graph.readonly': 'Relations (read-only)',
        'graph.budgetUsedPrefix': 'Used ',
        'quiet.semanticPrefix': 'Semantic index: ',
        'quiet.goalsPrefix': 'Unfinished wishes: ',
        'quiet.receiptLine': '{at}: new kept {kept}, archived {archived}',
        'overview.retryPrefix': 'Reflections awaiting retry: ',
        'overview.connectionStatusPrefix': 'Connection status: ',
        'overview.lifecyclePrefix': 'Current lifecycle: ',
        'memory.sourcesPrefix': 'Sources: ',
        'memory.sourcesSuffix': ' source(s)',
        'msg.candidateLoadFailedPrefix': 'Loading candidates failed: ',
        'memory.confidencePrefix': 'Confidence ',
        'memory.prevPrefix': 'Previously: ',
        'memory.nowMid': ' → now: ',
        'memory.basedOnPrefix': ' (based on ',
        'memory.basedOnSuffix': ' new conversations)',
        'memory.mentionedPrefix': 'Mentioned (weak signal) · ',
        'memory.timesSuffix': ' times',
        'memory.lastSuffix': ' · last ',
        'quarantine.badgePrefix': ' Quarantine marker (legacy_diary_quarantined): ',
        'memory.searchResultPrefix': 'Search results: ',
        'memory.searchResultSuffix': ' item(s) (at most 20 shown)',
        'memory.totalLine': '{total} in total, {shown} shown',
        'conflict.prefix': 'Conflict ',
        'conflict.statusMid': ': status ',
        'memory.editAriaPrefix': 'Edit memory ',
        'timeline.byDatePrefix': 'By date (',
        'timeline.byDateSuffix': ' items)',
        'timeline.receiptPrefix': 'Organizing receipt · ',
        'timeline.receiptLine': 'new kept {kept}, archived {archived}',
        'timeline.sourcePrefix': 'Sources: ',
        'timeline.referencedPrefix': 'Referenced by reflections: ',
        'timeline.evidencePrefix': 'Evidence: ',
        'gov.aiExpressedPrefix': 'The AI expressed: ',
        'gov.actionMid': ' · action: ',
        'gov.statusMid': ' · status: ',
        'gov.actionPrefix': 'Action: ',
        'gov.decisionMid': ' · decision: ',
        'gov.sessionMid': ' · bound session: ',
        'gov.epochMid': ' · epoch: ',
        'more.semanticModelMid': ' · model ',
        'more.semanticDimMid': ' · dimension ',
        'more.contextActivationPrefix': 'Context activation: ',
        'more.autotagMid': ' · auto-tagging: ',
        'msg.importFailedPrefix': 'Import failed: ',
        'deleteReceipt.totalStatusPrefix': 'Overall status: ',
        'deleteReceipt.deletedPrefix': 'Deleted: ',
        'deleteReceipt.absentPrefix': 'Already absent: ',
        'deleteReceipt.failedPrefix': 'Not deleted/failed: ',
        'deleteReceipt.keptPrefix': 'Kept by design: ',
        'deleteReceipt.physStatusPrefix': 'State: ',
        'deleteReceipt.reclaimedMid': ' · bytes reclaimed: ',
        'deleteReceipt.remainingPrefix': 'Still remaining: ',
        'deleteReceipt.failuresPrefix': 'Failures: ',
        'deleteReceipt.warningsPrefix': 'Warnings: ',
        'docs.list.title': 'Documents list (read-only)',
        'docs.list.items': ' items',
        'docs.origin.other': 'Document',
        'settings.baseDefaultPrefix': 'Local service address (default ',
        'settings.loopbackPrefix': 'Only loopback addresses are accepted (',
        'settings.loopbackSuffix': ' or http://localhost:port). The address is kept only in this browser and never sent to any external service.',
        'settings.autoPairHintPrefix': 'Usually no manual step: this panel auto-pairs when it opens (the server only issues tokens to loopback origins); if that fails, copy the token from the local maintenance page ',
        'settings.autoPairHintSuffix': ' and paste it. Every request carries x-life-ui-token; it is kept in this browser localStorage and pairing can be removed at any time.',
        'lifecycle.line': 'Lifecycle: {state} · epoch {epoch}',
        'punct.semicolon': '; ',
        'punct.colon': ': ',
        'punct.parenOpen': ' (',
        'punct.parenClose': ')',
        'punct.comma': ', ',
        /* v2.60.0: session memory mode (composer model menu). */
        'memoryMode.optionLabel': 'Memory',
        'memoryMode.optionAria': 'Memory injection mode: {mode}',
        'memoryMode.paneTitle': 'Memory injection mode',
        'memoryMode.paneHint': 'Which kinds of memory may enter automatic recall in this session window only; default is All memory.',
        'memoryMode.mode.long': 'Long-term memory',
        'memoryMode.mode.work': 'Work experience',
        'memoryMode.mode.all': 'All memory',
        'memoryMode.desc.long': 'Only long-term facts, preferences, people and raw conversation excerpts; no distilled experience summaries.',
        'memoryMode.desc.work': 'Only distilled experience/lesson summaries; events without a summary are skipped rather than falling back to raw text.',
        'memoryMode.desc.all': 'Long-term memory and work experience may both be injected (default).',
        'memoryMode.saveFailed': 'Could not switch: {message}',
        'memoryMode.unavailable': 'The local memory service is not paired. Pair it in the Life Memory panel first, or use /life-memory to switch.',
      },
    };
    // Bound by apply() through ctx.locale.bind('life'); before mount or when
    // the host has no locale service, `tr` falls back to the embedded zh value.
    let lifeTranslate = null;
    function interpolate(text, params) {
      if (!params || typeof params !== 'object') return String(text);
      return String(text).replace(/\{(\w+)\}/g, (match, name) => (
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
      ));
    }
    function tr(key, params) {
      try {
        if (lifeTranslate) {
          const value = lifeTranslate(key, params);
          if (typeof value === 'string' && value.length > 0 && value !== key) return interpolate(value, params);
        }
      } catch (error) { /* fall back to the embedded zh dictionary */ }
      const zh = LIFE_MESSAGES.zh[key];
      if (typeof zh === 'string') return interpolate(zh, params);
      return key;
    }
    // Inline design tokens (no external CSS / fonts: the panel must work
    // offline and inherit the DSH theme through --dsw-alias-* variables).
    // ---- instrument theme: DSH native tokens (fall back to the loopback dark palette) ----
    // "Tech" here means telemetry: hairline rules, mono labels, tabular figures,
    // a quiet dot grid — not purple gradients or glow. All colors come from
    // --dsw-alias-* so the panel follows DSH light/dark themes.
    const MONO = 'var(--dsw-font-mono, "SF Mono", "JetBrains Mono", "Fira Code", Consolas, "Liberation Mono", ui-monospace, monospace)';
    const TOK = {
      bg1: 'var(--dsw-alias-bg-layer-1, rgba(8,26,60,.5))',
      bg2: 'var(--dsw-alias-bg-layer-2, rgba(18,42,85,.56))',
      bg3: 'var(--dsw-alias-bg-layer-3, rgba(24,54,100,.56))',
      line1: 'var(--dsw-alias-border-l1, rgba(31,76,142,.3))',
      line2: 'var(--dsw-alias-border-l2, rgba(31,76,142,.45))',
      line3: 'var(--dsw-alias-border-l3, rgba(31,76,142,.6))',
      line4: 'var(--dsw-alias-border-l4, rgba(31,76,142,.8))',
      tx: 'var(--dsw-alias-label-primary, #E9F2FB)',
      tx2: 'var(--dsw-alias-label-secondary, #9DB8D6)',
      tx3: 'var(--dsw-alias-label-tertiary, #7891b0)',
      txd: 'var(--dsw-alias-label-dimmed, #506686)',
      accent: 'var(--dsw-alias-state-business-primary, #4FA6E8)',
      accentSoft: 'var(--dsw-alias-state-business-tertiary, rgba(79,166,232,.16))',
      ok: 'var(--dsw-alias-state-success-primary, #4FE0B0)',
      okSoft: 'var(--dsw-alias-state-success-tertiary, rgba(79,224,176,.14))',
      warn: 'var(--dsw-alias-state-warn-primary, #FFA85C)',
      warnSoft: 'var(--dsw-alias-state-warn-tertiary, rgba(255,168,92,.14))',
      danger: 'var(--dsw-alias-state-danger-primary, #FF6E8A)',
      dangerSoft: 'var(--dsw-alias-state-danger-tertiary, rgba(255,110,138,.14))',
      onAccent: 'var(--dsw-alias-label-primary-foreground, #081A3C)',
      codeBg: 'var(--dsw-alias-markdown-code-block, rgba(18,42,85,.58))',
      font: 'var(--dsw-font-family, "Segoe UI Variable Text", "Microsoft YaHei UI", system-ui, sans-serif)',
    };

    // Panel-scoped CSS for states inline styles cannot express (hover / focus /
    // selection / scrollbar). Everything derives from DSH tokens so it follows
    // the host theme.
    const LIFE_PANEL_CSS = [
      '[data-dsh-part="life-page"] button[role="tab"]:hover{background:var(--dsw-alias-interactive-bg-hover, rgba(79,166,232,.14));color:var(--dsw-alias-label-primary,#E9F2FB);}',
      '[data-dsh-part="life-page"] button:not([role="tab"]):hover{background:var(--dsw-alias-interactive-bg-hover, rgba(79,166,232,.14));border-color:var(--dsw-alias-border-l4, rgba(31,76,142,.8));}',
      '[data-dsh-part="life-page"] button:focus-visible,[data-dsh-part="life-page"] input:focus-visible,[data-dsh-part="life-page"] textarea:focus-visible,[data-dsh-part="life-page"] select:focus-visible{outline:1px solid var(--dsw-alias-brand-primary,#4FA6E8);outline-offset:1px;}',
      '[data-dsh-part="life-page"] input,[data-dsh-part="life-page"] textarea{caret-color:var(--dsw-alias-brand-primary,#4FA6E8);}',
      '[data-dsh-part="life-page"] ::selection{background:var(--dsw-alias-bg-multi-select, rgba(79,166,232,.3));}',
      '[data-dsh-part="life-page"] ::-webkit-scrollbar{width:10px;height:10px;}',
      '[data-dsh-part="life-page"] ::-webkit-scrollbar-thumb{background:var(--dsw-alias-border-l3, rgba(31,76,142,.6));border-radius:6px;border:2px solid transparent;background-clip:padding-box;}',
      '[data-dsh-part="life-page"] ::-webkit-scrollbar-thumb:hover{background:var(--dsw-alias-border-l4, rgba(31,76,142,.8));background-clip:padding-box;}',
      '[data-dsh-part="life-page"] ::-webkit-scrollbar-track{background:transparent;}',
    ].join('');
    const theme = {
      panel: {
        border: '1px solid ' + TOK.line2, borderRadius: 'var(--dsw-radius-md, 12px)', padding: '16px 18px', margin: '8px 0',
        background: TOK.bg1,
        color: TOK.tx, fontSize: 13, lineHeight: 1.55, fontFamily: TOK.font,
      },
      // ---- full page shell (DSH main panel) ----
      // The DSH main slot is a fixed-height host with overflow:hidden. The page
      // must therefore fill exactly 100% height and never grow: it scrolls
      // INSIDE <main> (and inside <nav>/<footer> when those get long).
      page: {
        display: 'flex', flexDirection: 'column', height: '100%', maxHeight: '100%', minHeight: 0,
        width: '100%', maxWidth: '100%', overflow: 'hidden', boxSizing: 'border-box',
        background: 'transparent', color: TOK.tx, fontSize: 13, lineHeight: 1.55, fontFamily: TOK.font,
        backgroundImage: 'radial-gradient(rgba(79,166,232,.10) 1px, transparent 1.2px)',
        backgroundSize: '22px 22px',
      },
      pageHeader: {
        display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 12, padding: '12px 20px',
        flex: '0 0 auto', minWidth: 0, maxWidth: '100%', boxSizing: 'border-box',
        borderBottom: '1px solid ' + TOK.line1,
        background: 'linear-gradient(180deg, rgba(18,42,85,.42), rgba(18,42,85,0))',
      },
      pageBody: {
        display: 'flex', flex: '1 1 auto', alignItems: 'stretch', minHeight: 0,
        minWidth: 0, maxWidth: '100%', overflow: 'hidden', boxSizing: 'border-box',
      },
      nav: {
        width: 184, maxWidth: '100%', flex: '0 0 auto', padding: '14px 10px', boxSizing: 'border-box',
        borderRight: '1px solid ' + TOK.line1,
        display: 'flex', flexDirection: 'column', gap: 3,
        overflowY: 'auto', overflowX: 'hidden', minHeight: 0,
        background: 'linear-gradient(180deg, rgba(18,42,85,.28), rgba(18,42,85,0) 70%)',
      },
      navHint: { fontFamily: MONO, fontSize: 10, color: TOK.txd, lineHeight: 1.6, padding: '12px 8px 0', overflowWrap: 'anywhere', wordBreak: 'break-word' },
      // <main>: the single vertical scroll area of the page. Long ids / paths /
      // JSON / evidence lists wrap instead of pushing the page sideways.
      content: {
        flex: '1 1 auto', minWidth: 0, minHeight: 0,
        overflowY: 'auto', overflowX: 'hidden',
        padding: '20px 26px 40px', maxWidth: 1000, boxSizing: 'border-box',
        overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      sectionTitle: { margin: '0 0 4px', fontSize: 14.5, fontWeight: 700, letterSpacing: '.08em', color: TOK.tx },
      pageLead: { fontSize: 12, color: TOK.tx3, lineHeight: 1.7, margin: '0 0 14px', overflowWrap: 'anywhere', wordBreak: 'break-word' },
      pill: {
        display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 10.5, fontWeight: 600,
        fontFamily: MONO, letterSpacing: '.06em',
        padding: '3px 9px', borderRadius: 'var(--dsw-radius-xs, 4px)', maxWidth: '100%', whiteSpace: 'normal',
        overflowWrap: 'anywhere', wordBreak: 'break-word',
        border: '1px solid ' + TOK.line3, background: TOK.accentSoft, color: TOK.accent,
      },
      pillOn: { color: TOK.ok, borderColor: TOK.ok, background: TOK.okSoft },
      pillOff: { color: TOK.warn, borderColor: TOK.warn, background: TOK.warnSoft },
      pairBar: {
        border: '1px solid ' + TOK.line2, borderRadius: 'var(--dsw-radius-sm, 8px)', padding: '8px 12px',
        margin: '0 0 14px', background: TOK.bg1,
        minWidth: 0, maxWidth: '100%', boxSizing: 'border-box', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      pageFooter: {
        borderTop: '1px solid ' + TOK.line1, padding: '10px 20px 18px', color: TOK.tx3,
        display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12,
        flex: '0 0 auto', minWidth: 0, maxWidth: '100%', maxHeight: '50%', boxSizing: 'border-box',
        overflowY: 'auto', overflowX: 'hidden', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      detailsSummary: { cursor: 'pointer', fontSize: 12, fontWeight: 600, color: TOK.tx2, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      glossaryTerm: { fontWeight: 700, marginRight: 4, color: TOK.tx },
      header: { paddingBottom: 10, borderBottom: '1px solid ' + TOK.line1, marginBottom: 10 },
      brandRow: { display: 'flex', alignItems: 'center', gap: 10 },
      brandMark: {
        width: 34, height: 34, borderRadius: 8, flex: '0 0 auto',
        border: '1px solid ' + TOK.line4,
        background: 'radial-gradient(circle at 50% 50%, ' + TOK.accentSoft + ' 0 7px, transparent 7.5px), ' + TOK.bg2,
        color: TOK.accent, display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700, fontSize: 16,
        boxShadow: 'inset 0 0 0 1px rgba(79,166,232,.10)',
      },
      title: { margin: '0 0 2px', fontSize: 16, fontWeight: 700, letterSpacing: '.12em', color: TOK.tx, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      subtitle: { fontSize: 11.5, color: TOK.tx3, lineHeight: 1.5, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      summary: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 8, marginTop: 14 },
      stat: {
        border: '1px solid ' + TOK.line2, borderRadius: 'var(--dsw-radius-sm, 8px)', padding: '7px 10px',
        background: TOK.bg1, minWidth: 0,
      },
      statWarn: { borderColor: TOK.warn, background: TOK.warnSoft },
      statLabel: { fontSize: 10, fontFamily: MONO, color: TOK.tx3, letterSpacing: '.10em', textTransform: 'uppercase' },
      statValue: { fontSize: 13, fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: TOK.tx, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      card: {
        border: '1px solid ' + TOK.line2, borderRadius: 'var(--dsw-radius-md, 12px)', padding: '12px 14px',
        margin: '10px 0', background: TOK.bg1,
        minWidth: 0, maxWidth: '100%', boxSizing: 'border-box', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      cardDanger: {
        border: '1px solid ' + TOK.danger, borderRadius: 'var(--dsw-radius-md, 12px)', padding: '12px 14px',
        margin: '10px 0', background: TOK.dangerSoft,
        minWidth: 0, maxWidth: '100%', boxSizing: 'border-box', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      cardTitle: { fontWeight: 700, marginBottom: 6, fontSize: 12.5, letterSpacing: '.04em', color: TOK.tx },
      cardHint: { fontSize: 11.5, color: TOK.tx3, lineHeight: 1.65, marginTop: 4, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      row: {
        borderTop: '1px solid ' + TOK.line1, padding: '8px 0', fontSize: 12, lineHeight: 1.6,
        minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      meta: {
        color: TOK.tx3, fontSize: 11.5, display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center',
        marginBottom: 2, fontVariantNumeric: 'tabular-nums',
        minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      // Text block for one memory / diary / reflection value (formerly the
      // duplicate `content` key that shadowed the <main> style above).
      bodyText: { fontSize: 13, color: TOK.tx, whiteSpace: 'pre-wrap', maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word' },
      mono: {
        fontFamily: MONO, fontSize: 11.5, color: TOK.tx2,
        maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      badge: {
        display: 'inline-block', fontSize: 10, fontWeight: 600, padding: '1px 6px', borderRadius: 'var(--dsw-radius-xs, 4px)',
        border: '1px solid transparent', background: TOK.bg2, color: TOK.tx2, fontFamily: MONO, letterSpacing: '.02em',
        whiteSpace: 'normal', maxWidth: '100%', lineHeight: 1.45, overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      badgeOk: { color: TOK.ok, background: TOK.okSoft },
      badgeWarn: { color: TOK.warn, background: TOK.warnSoft },
      badgeDanger: { color: TOK.danger, background: TOK.dangerSoft },
      badgeInfo: { color: TOK.accent, background: TOK.accentSoft },
      badgeMuted: { color: TOK.tx3, background: TOK.bg2 },
      // Vertical navigation items (the sidebar of the page).
      tab: {
        appearance: 'none', display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left',
        padding: '7px 10px', borderRadius: 6, border: '1px solid transparent', background: 'transparent',
        color: TOK.tx2, font: 'inherit', fontSize: 12.5, fontWeight: 600, cursor: 'pointer',
      },
      tabActive: {
        appearance: 'none', display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left',
        padding: '7px 10px', borderRadius: 6,
        border: '1px solid ' + TOK.line4, background: TOK.accentSoft, color: TOK.tx, font: 'inherit',
        fontSize: 12.5, fontWeight: 700, cursor: 'pointer', boxShadow: 'inset 2px 0 0 ' + TOK.accent,
      },
      tabs: {
        display: 'flex', flexWrap: 'wrap', gap: 2, margin: '10px 0', padding: 3, borderRadius: 'var(--dsw-radius-sm, 8px)',
        border: '1px solid ' + TOK.line1, background: TOK.bg1,
      },
      btn: {
        appearance: 'none', padding: '6px 11px', marginRight: 4, marginTop: 4, borderRadius: 6,
        border: '1px solid ' + TOK.line3, background: TOK.bg2, color: TOK.tx, font: 'inherit',
        fontSize: 12, fontWeight: 600, cursor: 'pointer',
      },
      btnPrimary: {
        background: 'var(--dsw-alias-button-primary-fill, #4FA6E8)',
        borderColor: 'var(--dsw-alias-button-primary-fill, #4FA6E8)', color: TOK.onAccent,
      },
      btnDanger: {
        background: TOK.danger, borderColor: TOK.danger, color: TOK.onAccent,
      },
      input: {
        padding: '7px 9px', marginRight: 4, marginTop: 4, borderRadius: 6, maxWidth: '100%', boxSizing: 'border-box',
        border: '1px solid ' + TOK.line2, background: 'var(--dsw-alias-bg-base, transparent)', color: TOK.tx, font: 'inherit', fontSize: 12,
      },
      inline: { display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center', minWidth: 0, maxWidth: '100%' },
      toolbar: { display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center', marginBottom: 4, minWidth: 0, maxWidth: '100%' },
      correction: { fontSize: 12, color: TOK.warn, marginTop: 3, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      conflict: { fontSize: 11.5, color: TOK.tx3, marginTop: 2, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      notice: {
        fontSize: 12, padding: '7px 10px', borderRadius: 8, margin: '6px 0',
        border: '1px solid ' + TOK.line2, background: TOK.bg1,
        maxWidth: '100%', boxSizing: 'border-box', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      hint: { fontSize: 11.5, color: TOK.tx3, lineHeight: 1.65, margin: '4px 0', overflowWrap: 'anywhere', wordBreak: 'break-word' },
      empty: { fontSize: 12, color: TOK.tx3, padding: '10px 0', lineHeight: 1.65, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      msg: {
        fontSize: 12, marginTop: 10, padding: '8px 10px', borderRadius: 8, whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere', wordBreak: 'break-word', maxWidth: '100%', boxSizing: 'border-box',
        border: '1px solid ' + TOK.line2, background: TOK.bg1, minHeight: 18,
      },
      pre: {
        whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word', fontSize: 11, lineHeight: 1.55,
        maxWidth: '100%', boxSizing: 'border-box',
        fontFamily: MONO, border: '1px solid ' + TOK.line1,
        background: TOK.codeBg, color: TOK.tx, padding: 10, borderRadius: 8, overflow: 'auto', maxHeight: 280,
        margin: '6px 0 0',
      },
      // Inline memory editor (replaces the browser dialog) and its error line.
      editor: {
        marginTop: 8, padding: '8px 10px', borderRadius: 8, minWidth: 0, maxWidth: '100%', boxSizing: 'border-box',
        border: '1px solid ' + TOK.line2, background: TOK.bg1,
      },
      textarea: {
        display: 'block', width: '100%', maxWidth: '100%', minHeight: 96, boxSizing: 'border-box',
        resize: 'vertical', padding: '8px 10px', borderRadius: 6,
        border: '1px solid ' + TOK.line2,
        background: 'var(--dsw-alias-bg-base, transparent)', color: TOK.tx,
        font: 'inherit', fontSize: 12.5, lineHeight: 1.6, overflowWrap: 'anywhere',
      },
      editorError: {
        fontSize: 11.5, marginTop: 4, color: TOK.danger,
        whiteSpace: 'pre-wrap', maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      editorHint: { fontSize: 11, color: TOK.tx3, marginTop: 4, lineHeight: 1.5, overflowWrap: 'anywhere', wordBreak: 'break-word' },
    };
    const box = theme.panel;
    const btn = theme.btn;
    const row = theme.row;
    const input = theme.input;
    const badge = (text, tone) => h('span', { style: { ...theme.badge, ...(theme['badge' + (tone || 'Muted')] || {}) } }, text);
    function readToken() {
      try { return window.localStorage.getItem(TOKEN_KEY) || ''; } catch (error) { return ''; }
    }
    function saveToken(value) {
      try {
        if (value) window.localStorage.setItem(TOKEN_KEY, String(value));
        else window.localStorage.removeItem(TOKEN_KEY);
      } catch (error) { /* storage unavailable: pairing lasts for this page only */ }
    }
    // The service address is an operator setting, never an external endpoint:
    // only loopback addresses are accepted (the DSH page is a loopback sibling).
    function normalizeBase(raw) {
      const text = String(raw === null || raw === undefined ? '' : raw).trim().replace(/\/+$/, '');
      if (!text) return '';
      const match = /^http:\/\/(127\.0\.0\.1|localhost):(\d{1,5})$/.exec(text);
      if (!match) return '';
      const port = Number(match[2]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return '';
      return 'http://' + match[1] + ':' + port;
    }
    function readBase() {
      try {
        const saved = normalizeBase(window.localStorage.getItem(BASE_KEY));
        return saved || DEFAULT_BASE;
      } catch (error) { return DEFAULT_BASE; }
    }
    // Every call is token-authenticated. The browser sets Origin to this DSH
    // page (a loopback sibling of 127.0.0.1:3210); the UI server only accepts
    // loopback / same-origin / allow-listed origins and never hands out a token.
    async function api(token, path, method = 'GET', body) {
      if (!token) throw new Error(tr('ui.001'));
      const base = readBase();
      const response = await fetch(base + path, {
        method,
        mode: 'cors',
        cache: 'no-store',
        credentials: 'omit',
        headers: { 'content-type': 'application/json', 'x-life-ui-token': token },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let value = null;
      try { value = await response.json(); } catch (error) { value = null; }
      if (!response.ok) {
        const status = 'HTTP ' + response.status;
        const code = value && value.code ? String(value.code) : '';
        // Surface the machine code (e.g. DELETE_AUTHORIZATION_REQUIRED,
        // RESTORE_AUTHORIZATION_EPOCH_MISMATCH, RESTORE_ANCHOR_UNTRUSTED)
        // verbatim instead of collapsing every refusal into a generic failure.
        const message = (value && value.error ? String(value.error) : status)
          + (code ? ' [' + code + ']' : '') + ' (' + status + ')';
        const failure = new Error(message);
        failure.code = code || null;
        failure.status = response.status;
        failure.details = value && value.details ? value.details : null;
        // NFR-10 readable next step from the server (what to fill in / re-grant).
        failure.hint = value && value.hint ? String(value.hint) : null;
        // Delete receipts are attached to a failed response too (fail-closed
        // delete-inventory answers with { ok:false, code, receipt }).
        failure.receipt = value && value.receipt ? value.receipt : null;
        throw failure;
      }
      return value;
    }
    function describeError(error) {
      return (error && error.message ? error.message : String(error))
        + (error && error.hint ? tr('msg.nextStep') + error.hint : '');
    }
    function parseExpiresAt(text) {
      const raw = String(text || '').trim();
      if (!raw) return null;
      if (/^\d+$/.test(raw)) return Number(raw);
      const parsed = Date.parse(raw);
      return Number.isFinite(parsed) ? parsed : null;
    }
    // C-08 execution epoch must be an explicit non-negative integer; an empty
    // field is never silently coerced to 0.
    function parseExplicitEpochInput(value) {
      const raw = String(value ?? '').trim();
      if (!/^\d+$/.test(raw)) return null;
      const parsed = Number(raw);
      return Number.isSafeInteger(parsed) ? parsed : null;
    }
    function splitList(text) {
      return String(text || '').split(',').map((value) => value.trim()).filter(Boolean);
    }
    // FR-09: episode corrections keep the old assertion and the reason. The
    // server labels `source` external (owner/outside revision) or internal.
    function correctionLine(c) {
      const created = c && c.createdAt ? new Date(c.createdAt).toLocaleString() : '';
      return tr('correction.old') + c.oldContent + tr('correction.now') + c.newContent
        + tr('punct.parenOpen') + (c.source === 'external' ? tr('ui.002') : tr('ui.003'))
        + (c.reason ? tr('correction.reason') + c.reason : '')
        + (created ? tr('punct.comma') + created : '') + tr('punct.parenClose');
    }
    function quietText(status) {
      if (status === 'succeeded') return tr('ui.004');
      if (status === 'failed') return tr('ui.005');
      if (status === 'fallback') return tr('ui.006');
      if (status === 'running') return tr('ui.007');
      return status ? String(status) : tr('ui.008');
    }
    // B9: "昨晚" only when the last receipt finished on the local yesterday.
    function localDateKey(ts) {
      const d = new Date(Number(ts));
      if (!Number.isFinite(d.getTime())) return '';
      const p = function (n) { return String(n).padStart(2, '0'); };
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    }
    function quietRunLabel(ts) {
      const at = Number(ts);
      if (!Number.isFinite(at) || at <= 0) return tr('ui.009');
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
      return localDateKey(at) === localDateKey(yesterday.getTime()) ? tr('ui.010') : tr('quiet.lastRunAt', { at: localDateKey(at) });
    }
    function embedText(status) {
      if (status === 'ready') return tr('ui.011');
      if (status === 'rebuilding') return tr('ui.012');
      if (status === 'rebuild_required') return tr('ui.013');
      if (status === 'disabled') return tr('ui.014');
      return status ? String(status) : tr('ui.015');
    }
    // FR-10 delete receipt: three readable columns instead of a bare JSON line.
    // Every field is optional: an older/short receipt degrades to explicit
    // "unknown / not provided" wording instead of throwing.
    function deleteReceiptView(raw) {
      if (!raw || typeof raw !== 'object') return null;
      const inventoryItems = raw.inventory && Array.isArray(raw.inventory.items) ? raw.inventory.items : [];
      const pathOf = (id) => {
        const hit = inventoryItems.find((item) => item && item.id === id);
        return hit && hit.path ? ' (' + hit.path + ')' : '';
      };
      const local = raw.local && typeof raw.local === 'object' ? raw.local : null;
      const physical = raw.physical && typeof raw.physical === 'object' ? raw.physical : null;
      const removedIds = local && Array.isArray(local.deleted)
        ? local.deleted
        : (physical && Array.isArray(physical.removed) ? physical.removed : []);
      const failedIds = local && Array.isArray(local.failed) ? local.failed : [];
      const absentIds = local && Array.isArray(local.absent) ? local.absent : [];
      const kept = local && Array.isArray(local.kept) ? local.kept : [];
      const verification = raw.verification && typeof raw.verification === 'object' ? raw.verification : null;
      const walShm = verification
        ? tr('delete.walMissing') + String(verification.walAbsent) + tr('delete.shmMissing') + String(verification.shmAbsent) + tr('delete.journalMissing') + String(verification.journalAbsent)
        : tr('ui.016');
      const uncontrolledRaw = Array.isArray(raw.uncontrolled) ? raw.uncontrolled : [];
      const notControlledRaw = Array.isArray(raw.notControlled) ? raw.notControlled : [];
      const uncontrolled = [];
      for (const entry of [...uncontrolledRaw, ...notControlledRaw]) {
        if (!entry) continue;
        if (typeof entry === 'string') { uncontrolled.push({ id: entry, label: entry, reason: '' }); continue; }
        const id = entry.id ? String(entry.id) : 'unknown';
        uncontrolled.push({ id, label: entry.label ? String(entry.label) : id, reason: entry.reason ? String(entry.reason) : '' });
      }
      const claims = raw.claims && typeof raw.claims === 'object' ? raw.claims : null;
      return {
        status: raw.status ? String(raw.status) : 'unknown',
        ok: raw.ok === true,
        receiptId: raw.receiptId ? String(raw.receiptId) : null,
        local: {
          deleted: removedIds.map((id) => String(id) + pathOf(id)),
          absent: absentIds.map(String),
          failed: failedIds.map(String),
          kept: kept.map((item) => (item && item.path ? String(item.path) + (item.reason ? tr('punct.parenOpen') + item.reason + tr('punct.parenClose') : '') : String(item))),
        },
        physical: {
          state: physical && physical.state ? String(physical.state) : 'unknown',
          removed: physical && Array.isArray(physical.removed) ? physical.removed.map(String) : [],
          remaining: physical && Array.isArray(physical.remaining) ? physical.remaining.map(String) : [],
          bytesReclaimed: physical && physical.bytesReclaimed !== undefined ? physical.bytesReclaimed : null,
          walShm,
        },
        uncontrolled,
        claim: claims && claims.statement
          ? String(claims.statement)
          : tr('ui.017'),
        failures: Array.isArray(raw.failures) ? raw.failures : [],
        warnings: Array.isArray(raw.warnings) ? raw.warnings : [],
        raw,
      };
    }

    // Shared pairing/connection state for the page and the compact settings
    // card. Only the settings page owns the address; both own the token.
    // One shared auto-pair request across the page and the compact settings card.
    let autoPairInFlight = null;
    function useTokenPairing() {
      const [token, setToken] = React.useState(readToken);
      const [tokenInput, setTokenInput] = React.useState('');
      const [status, setStatus] = React.useState(null);
      const [lifecycle, setLifecycle] = React.useState(null);
      const [msg, setMsg] = React.useState('');
      const [baseInput, setBaseInput] = React.useState(readBase);
      const [baseSaved, setBaseSaved] = React.useState(readBase);
      React.useEffect(() => {
        if (typeof window.addEventListener !== 'function') return undefined;
        const onStorage = (event) => {
          if (!event) return;
          if (event.key === TOKEN_KEY) setToken(readToken());
          if (event.key === BASE_KEY) { const next = readBase(); setBaseInput(next); setBaseSaved(next); }
        };
        window.addEventListener('storage', onStorage);
        return () => { window.removeEventListener('storage', onStorage); };
      }, []);
      const connect = async (value, quiet) => {
        if (!value) {
          if (!quiet) setMsg(tr('msg.notPaired.autoPrefix') + DEFAULT_BASE + tr('msg.notPaired.autoSuffix'));
          return null;
        }
        try {
          const nextStatus = await api(value, '/api/status');
          setStatus(nextStatus);
          try { setLifecycle(await api(value, '/api/lifecycle')); } catch (error) { setLifecycle(null); }
          if (!quiet) setMsg(tr('ui.018'));
          return nextStatus;
        } catch (error) {
          setStatus(null);
          setLifecycle(null);
          if (!quiet) setMsg(tr('msg.connect.failedPrefix') + describeError(error));
          return null;
        }
      };
      // Local auto-pair: the DSH panel is a loopback sibling of the UI server,
      // so copy-pasting the token is needless friction. The server only hands
      // the token to an explicit loopback Origin (GET /api/pair); when that
      // fails, the UI falls back to the manual token input unchanged.
      const autoPair = async (quiet) => {
        if (!autoPairInFlight) {
          autoPairInFlight = (async () => {
            const base = readBase();
            let response = null;
            try {
              response = await fetch(base + '/api/pair', { method: 'GET', mode: 'cors', cache: 'no-store', credentials: 'omit' });
            } catch (error) {
              return { token: null, reason: tr('msg.serviceDownPrefix') + describeError(error) };
            }
            let value = null;
            try { value = await response.json(); } catch (error) { value = null; }
            const raw = value && typeof value.token === 'string' ? value.token.trim() : '';
            if (!response.ok || raw.length < 16) {
              return { token: null, reason: value && value.code ? String(value.code) : ('HTTP ' + response.status) };
            }
            return { token: raw, reason: null };
          })();
        }
        let result = null;
        try { result = await autoPairInFlight; } finally { autoPairInFlight = null; }
        const next = result && result.token ? result.token : null;
        if (!next) {
          if (!quiet) setMsg(tr('msg.autoPair.failedPrefix') + ((result && result.reason) || tr('ui.019')) + tr('msg.autoPair.failedMid') + readBase() + tr('msg.autoPair.failedSuffix'));
          return null;
        }
        saveToken(next);
        setToken(next);
        const ok = await connect(next, true);
        setMsg(ok ? tr('ui.020') : tr('msg.autoPair.unreachablePrefix') + readBase() + tr('msg.unreachableSuffix'));
        return next;
      };
      const pair = async () => {
        const next = String(tokenInput || '').trim();
        if (next.length < 16) { setMsg(tr('ui.021')); return null; }
        saveToken(next);
        setToken(next);
        setTokenInput('');
        const ok = await connect(next, true);
        setMsg(ok ? tr('ui.022') : tr('msg.pair.unreachablePrefix') + readBase() + tr('msg.unreachableSuffix'));
        return next;
      };
      const unpair = () => {
        saveToken('');
        setToken('');
        setStatus(null);
        setLifecycle(null);
        setMsg(tr('ui.023'));
      };
      const saveBase = () => {
        const normalized = normalizeBase(baseInput);
        if (!normalized) { setMsg(tr('msg.badBasePrefix') + DEFAULT_BASE); return; }
        try { window.localStorage.setItem(BASE_KEY, normalized); } catch (error) { /* storage unavailable */ }
        setBaseInput(normalized);
        setBaseSaved(normalized);
        setMsg(tr('msg.baseSavedPrefix') + normalized);
        if (token) connect(token, true);
      };
      return { token, tokenInput, setTokenInput, status, lifecycle, msg, setMsg, connect, autoPair, pair, unpair, baseInput, setBaseInput, baseSaved, saveBase };
    }

    // Sidebar entry: the DSH sidebar renders this tiny inline SVG as the page
    // icon (no external assets, inherits currentColor / theme).
    function LifeSidebarIcon({ size }) {
      const px = typeof size === 'number' && size > 0 ? size : 16;
      return h('span', { 'data-dsh-part': 'life-sidebar-icon', style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: px, height: px, color: 'inherit' } },
        h('svg', { width: px, height: px, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
          h('path', { d: 'M12 20s-6.5-4.1-8.6-7.4C1.7 9.8 3.2 6 6.7 6c2 0 3.4 1.1 4.3 2.4C11.9 7.1 13.3 6 15.3 6c3.5 0 5 3.8 3.3 6.6C18.5 15.9 12 20 12 20Z' }),
          h('path', { d: 'M9.2 12.4h2.1l1-1.9 1.5 3 1-1.1h1.4' })));
    }

    // FR-23 turn memory bar (conversation.chat.turnTail, list, session scope).
    // Default `silent` renders nothing; `transparent` shows only
    // "带入了 N 条旧记忆"; `off` renders nothing. The bar never shows an
    // encoded-count line.
    // No recall / turnKey mismatch / offline / any failure => renders nothing.
    // v1.0 batch 2 (FR-43): four plain ways of saying "没想起".
    function recallPlainLine(detail) {
      if (!detail || typeof detail !== 'object') return '';
      const suppressed = Array.isArray(detail.suppressed) ? detail.suppressed : [];
      if (suppressed.some((item) => item && item.reason === 'guard')) return tr('ui.024');
      if (Number(detail.total || 0) === 0) return tr('ui.025');
      if (detail.context && detail.context.applied === true) return tr('ui.026');
      return tr('ui.027');
    }
    function contextReasonText(reason) {
      const map = {
        disabled: tr('ui.028'), no_query: tr('ui.029'), no_tags: tr('ui.030'),
        store_unavailable: tr('ui.031'), deadline: tr('ui.032'),
      };
      return map[reason] || tr('ui.033');
    }
    // Read-only 资料 helpers: Chinese labels, never the stored enum words.
    function docStatusLabel(status) {
      return status === 'archived' ? tr('ui.034') : (status === 'draft' ? tr('ui.035') : tr('ui.011'));
    }
    function docOriginLabel(origin) {
      return origin === 'user_direct' ? tr('ui.036') : (origin === 'agent_derived' ? tr('ui.037') : (origin === 'external_untrusted' ? tr('ui.038') : tr('docs.origin.other')));
    }
    // v2.24: turn-tail suppression reasons (server aggregates by reason).
    function suppressedReasonLabel(reason) {
      const raw = String(reason === null || reason === undefined ? '' : reason);
      const known = {
        cooldown: tr('turnTail.reason.cooldown'),
        uncertain_tier: tr('turnTail.reason.uncertain_tier'),
        near_duplicate: tr('turnTail.reason.near_duplicate'),
        missing_envelope: tr('turnTail.reason.missing_envelope'),
        guard: tr('turnTail.reason.guard'),
        unspecified: tr('turnTail.reason.unspecified'),
      };
      return Object.prototype.hasOwnProperty.call(known, raw) ? known[raw] : raw;
    }
    function suppressedReasonsText(detail) {
      const counts = {};
      if (detail && detail.suppressedReasons && typeof detail.suppressedReasons === 'object') {
        Object.keys(detail.suppressedReasons).forEach(function (key) {
          const n = Number(detail.suppressedReasons[key]);
          if (n > 0) counts[key] = n;
        });
      } else if (detail && Array.isArray(detail.suppressed)) {
        detail.suppressed.forEach(function (entry) {
          const r = entry && entry.reason ? String(entry.reason) : 'unspecified';
          counts[r] = (counts[r] || 0) + 1;
        });
      }
      const keys = Object.keys(counts);
      if (keys.length === 0) return '';
      return tr('turnTail.suppressedReasonsPrefix')
        + keys.map(function (key) { return suppressedReasonLabel(key) + ' ' + counts[key]; }).join(tr('turnTail.listSeparator'));
    }
    // v2.32: the turn-tail bar now matches the DSH-native look (mnemon style):
    // the whole row is one button (mark + label + metrics + chevron) and a
    // click toggles the detail; the memory page link sits at the row tail.
    const TURN_TAIL_CSS = [
      '.dsh-life-tt{min-width:0;margin:2px 0}',
      '.dsh-life-tt-row{min-width:0;max-width:100%;height:24px;color:var(--dsw-alias-label-tertiary);display:flex;align-items:center;gap:6px;margin:2px 0;padding:0 6px;font-size:12px;line-height:18px}',
      '.dsh-life-tt-bar{border-radius:var(--dsw-radius-sm);cursor:pointer;min-width:0;max-width:100%;height:24px;color:inherit;font:inherit;background:0 0;border:0;display:flex;align-items:center;gap:6px;padding:0 6px;font-size:12px;line-height:18px;transition:background-color .12s,color .12s}',
      '.dsh-life-tt-bar:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}',
      '.dsh-life-tt-bar:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.dsh-life-tt-mark{flex:none;display:inline-flex}',
      '.dsh-life-tt-label{flex:none;font-weight:500}',
      '.dsh-life-tt-metrics{align-items:center;gap:8px;min-width:0;display:inline-flex;overflow:hidden}',
      '.dsh-life-tt-metrics span{white-space:nowrap}',
      '.dsh-life-tt-chevron{flex:none;margin-left:auto;transition:transform .12s}',
      '.dsh-life-tt-chevron-open{transform:rotate(180deg)}',
      '.dsh-life-tt-details{gap:4px;min-width:0;margin:2px 0 4px;padding:4px 6px;display:grid}',
      '.dsh-life-tt-item{border-radius:var(--dsw-radius-sm);min-width:0;max-width:100%;color:var(--dsw-alias-label-secondary);font:inherit;text-align:left;background:0 0;border:0;padding:0 4px;font-size:12px;line-height:19px}',
      '.dsh-life-tt-itemText{text-overflow:ellipsis;white-space:nowrap;min-width:0;overflow:hidden}',
      '.dsh-life-tt-itemMeta{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:19px;padding:0 4px}',
      '.dsh-life-tt-meta{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:19px;padding:0 4px}',
      '.dsh-life-tt-link{flex:none;margin-left:auto;color:var(--dsw-alias-label-tertiary);font-size:11px;white-space:nowrap;text-decoration:none}',
      '.dsh-life-tt-link:hover{color:var(--dsw-alias-label-primary);text-decoration:underline}',
      '.dsh-life-tt-context{min-width:0}',
      '.dsh-life-tt-context summary{cursor:pointer;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:19px;padding:0 4px}',
      '@media (prefers-reduced-motion:reduce){.dsh-life-tt-bar,.dsh-life-tt-chevron{transition:none}}',
    ].join('');
    function ensureTurnTailCss() {
      try {
        if (typeof document === 'undefined' || !document || !document.head) return;
        const marker = 'dsh-life-bundle/turn-tail';
        if (document.querySelector('style[data-plugin-css="' + marker + '"]')) return;
        const el = document.createElement('style');
        el.setAttribute('data-plugin-css', marker);
        el.textContent = TURN_TAIL_CSS;
        document.head.appendChild(el);
      } catch (error) { /* css is cosmetic only */ }
    }
    function LifeTurnTail(props) {
      const turn = props && props.turn;
      const sessionId = props && props.sessionId;
      const seq = props && props.seq;
      const turnNumber = turn && turn.turn !== undefined ? turn.turn : (props && props.turnNumber);
      const [mode, setMode] = React.useState(null);
      const [tail, setTail] = React.useState(null);
      const [detail, setDetail] = React.useState(null);
      const [detailError, setDetailError] = React.useState(null);
      const token = readToken();
      React.useEffect(() => {
        let alive = true;
        if (!token) return () => { alive = false; };
        (async () => {
          try {
            const settings = await api(token, '/api/settings');
            if (!alive) return;
            const nextMode = settings && settings.turnTail && settings.turnTail.mode ? settings.turnTail.mode : 'silent';
            setMode(nextMode);
            if (nextMode !== 'transparent') return;
            if (!sessionId || turnNumber === undefined || turnNumber === null) return;
            let query = '/api/turn-tail?sessionId=' + encodeURIComponent(String(sessionId)) + '&turn=' + encodeURIComponent(String(turnNumber));
            if (seq !== undefined && seq !== null) query += '&seq=' + encodeURIComponent(String(seq));
            const data = await api(token, query);
            // B6 (v0.8 audit): the bar shows what was actually injected, not
            // what was merely recalled/selected.
            if (alive && data && data.visible === true && Number(data.injected || 0) > 0) setTail(data);
          } catch (error) { /* offline / failure: hide silently, never raise */ }
        })();
        return () => { alive = false; };
      }, [sessionId, seq, turnNumber]);
      if (mode !== 'transparent' || !tail || !tail.visible || Number(tail.injected || 0) <= 0) return null;
      ensureTurnTailCss();
      const injected = Number(tail.injected || 0);
      const tailEncoded = Number(tail.encoded || 0);
      const tailSuppressed = Number(tail.suppressed || 0);
      const metricText = [tr('turnTail.recallMetric', { count: injected })];
      if (tailEncoded > 0) metricText.push(tr('turnTail.writeMetric', { count: tailEncoded }));
      if (tailSuppressed > 0) metricText.push(tr('turnTail.suppressedMetric', { count: tailSuppressed }));
      const open = !!detail;
      const barAria = tr('turnTail.barLabel') + ' ' + metricText.join(tr('turnTail.listSeparator'));
      const toggle = async () => {
        if (detail) { setDetail(null); setDetailError(null); return; }
        try {
          const data = await api(token, '/api/turn-tail/detail?traceId=' + encodeURIComponent(String(tail.traceId || '')));
          setDetail(data);
          setDetailError(null);
        } catch (error) { setDetailError(tr('ui.039')); }
      };
      return h('div', { className: 'dsh-life-tt', 'data-dsh-part': 'life-turn-tail' },
        h('div', { className: 'dsh-life-tt-row' },
          h('button', { type: 'button', className: 'dsh-life-tt-bar', 'aria-expanded': open, 'aria-label': barAria, onClick: toggle },
            h('span', { className: 'dsh-life-tt-mark' }, LifeSidebarIcon({ size: 14 })),
            h('span', { className: 'dsh-life-tt-label' }, tr('turnTail.barLabel')),
            h('span', { className: 'dsh-life-tt-metrics' }, metricText.map((item, index) => h('span', { key: 'tt-m-' + index }, item))),
            h('svg', {
              className: 'dsh-life-tt-chevron' + (open ? ' dsh-life-tt-chevron-open' : ''),
              viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none', stroke: 'currentColor',
              strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
            }, h('path', { d: 'M4 6l4 4 4-4' }))),
          h('a', { className: 'dsh-life-tt-link', href: readBase() + '/#memories', target: '_blank', rel: 'noopener noreferrer' }, tr('turnTail.openMemoryPage'))),
        detail ? h('div', { className: 'dsh-life-tt-details' },
          Array.isArray(detail.items) && detail.items.length > 0
            ? h('div', { className: 'dsh-life-tt-items' }, detail.items.map((card, index) => h('div', { key: 'tt-' + index, className: 'dsh-life-tt-item' },
              h('div', { className: 'dsh-life-tt-itemText' }, card.impression),
              h('div', { className: 'dsh-life-tt-itemMeta' }, card.tierLabel + ' · ' + card.sourceType))))
            : null,
          suppressedReasonsText(detail) ? h('div', { className: 'dsh-life-tt-meta' }, suppressedReasonsText(detail)) : null,
          h('div', { className: 'dsh-life-tt-meta' }, recallPlainLine(detail)),
          detail.context
            ? h('details', { className: 'dsh-life-tt-context' },
              h('summary', null, tr('turnTail.contextLabel') + (detail.context.applied === true ? tr('ui.041') : tr('ui.042'))
                + (detail.context.reason ? tr('punct.parenOpen') + contextReasonText(detail.context.reason) + tr('punct.parenClose') : '')),
              h('div', { className: 'dsh-life-tt-meta' },
                tr('turnTail.contextScoresPrefix') + Number(detail.context.score || 0).toFixed(2)
                + tr('turnTail.contextScoresMid') + (0.2 * Number(detail.context.score || 0)).toFixed(2)))
            : h('div', { className: 'dsh-life-tt-meta' }, tr('ui.043')))
        : null,
        detailError ? h('div', { className: 'dsh-life-tt-meta' }, detailError) : null);
    }

    // v2.60.0: session memory mode (long / work / all) in the composer's model
    // menu — the same row as the reasoning-effort and model options. It reads
    // and writes the session's mode through the existing local pairing channel
    // (`/api/session-memory-modes` on the 3210 service), like the turn-tail bar;
    // no extra host-side wiring is needed.
    const MEMORY_MODE_VALUES = ['long', 'work', 'all'];
    const MEMORY_MODE_CSS = [
      '.dsh-life-mm-opt{display:flex;align-items:center;gap:6px;box-sizing:border-box;width:100%;height:34px;padding:0 8px;border:1px solid var(--dsw-alias-border-l1,transparent);border-radius:var(--dsw-radius-md);background-color:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-2,Canvas));background-image:linear-gradient(var(--dsw-alias-bg-base,transparent),var(--dsw-alias-bg-base,transparent));color:var(--dsw-alias-label-primary,CanvasText);font-family:inherit;font-size:13px;line-height:20px;text-align:start;cursor:pointer}',
      '.dsh-life-mm-opt:disabled{opacity:.5;cursor:default}',
      '.dsh-life-mm-opt:hover:not(:disabled){background-color:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-interactive-bg-hover));background-image:none}',
      '.dsh-life-mm-opt:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px;background-color:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-interactive-bg-hover));background-image:none}',
      '.dsh-life-mm-label{flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}',
      '.dsh-life-mm-state{flex:none;color:var(--dsw-alias-label-secondary,CanvasText)}',
      '.dsh-life-mm-chevron{flex:none;width:12px;height:12px;color:var(--dsw-alias-label-secondary,CanvasText)}',
      '.dsh-life-mm-pane{display:flex;flex-direction:column;min-width:0;box-sizing:border-box;padding:4px 0;border:1px solid var(--dsw-alias-border-l1,transparent);border-radius:var(--dsw-radius-md);background-color:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-2,Canvas));background-image:linear-gradient(var(--dsw-alias-bg-base,transparent),var(--dsw-alias-bg-base,transparent));color:var(--dsw-alias-label-primary,CanvasText)}',
      '.dsh-life-mm-hint{margin:0;padding:4px 8px;color:var(--dsw-alias-label-secondary,CanvasText);font-size:12px;line-height:18px;overflow-wrap:anywhere}',
      '.dsh-life-mm-option{display:flex;align-items:flex-start;gap:8px;width:100%;box-sizing:border-box;padding:6px 8px;border:0;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary,CanvasText);font-family:inherit;font-size:13px;line-height:20px;text-align:start;cursor:pointer}',
      '.dsh-life-mm-option:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-interactive-bg-hover))}',
      '.dsh-life-mm-option:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px;background:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-interactive-bg-hover))}',
      '.dsh-life-mm-option:disabled{opacity:.5;cursor:default}',
      '.dsh-life-mm-radio{flex:none;margin-top:3px;width:14px;height:14px;box-sizing:border-box;border-radius:50%;border:1.5px solid var(--dsw-alias-label-secondary,CanvasText);color:var(--dsw-alias-state-business-primary,CanvasText);font-size:8px;line-height:11px;text-align:center}',
      '.dsh-life-mm-radio-on{border-color:var(--dsw-alias-state-business-primary,CanvasText)}',
      '.dsh-life-mm-optionText{display:flex;flex-direction:column;min-width:0;gap:2px}',
      '.dsh-life-mm-optionLabel{font-size:13px;line-height:20px}',
      '.dsh-life-mm-optionDesc{color:var(--dsw-alias-label-secondary,CanvasText);font-size:12px;line-height:18px;overflow-wrap:anywhere}',
      '.dsh-life-mm-error{color:var(--dsw-alias-state-error-primary,CanvasText);color:color-mix(in srgb,var(--dsw-alias-state-error-primary,CanvasText) 82%,var(--dsw-alias-label-primary,CanvasText));padding:4px 8px;font-size:12px;line-height:18px;overflow-wrap:anywhere}',
      '@media (prefers-reduced-motion:reduce){.dsh-life-mm-opt,.dsh-life-mm-option{transition:none}}',
    ].join('');
    function ensureMemoryModeCss() {
      try {
        if (typeof document === 'undefined' || !document || !document.head) return;
        const marker = 'dsh-life-bundle/memory-mode';
        if (document.querySelector('style[data-plugin-css="' + marker + '"]')) return;
        const el = document.createElement('style');
        el.setAttribute('data-plugin-css', marker);
        el.textContent = MEMORY_MODE_CSS;
        document.head.appendChild(el);
      } catch (error) { /* css is cosmetic only */ }
    }
    // Same local auto-pair as the panel: the server only issues tokens to an
    // explicit loopback Origin. Returns '' when the service is unreachable.
    async function ensureLifeToken() {
      const existing = readToken();
      if (existing) return existing;
      try {
        const response = await fetch(readBase() + '/api/pair', { method: 'GET', mode: 'cors', cache: 'no-store', credentials: 'omit' });
        let value = null;
        try { value = await response.json(); } catch (error) { value = null; }
        const raw = value && typeof value.token === 'string' ? value.token.trim() : '';
        if (response.ok && raw.length >= 16) { saveToken(raw); return raw; }
      } catch (error) { /* service offline or non-loopback: the caller hides */ }
      return '';
    }
    async function fetchMemoryMode(token, sessionId) {
      const data = await api(token, '/api/session-memory-modes?sessionId=' + encodeURIComponent(String(sessionId)));
      const mode = data && typeof data.mode === 'string' ? data.mode : '';
      return MEMORY_MODE_VALUES.indexOf(mode) === -1 ? 'all' : mode;
    }
    // Literal tr() keys (not composed strings) so the i18n dead-key test and
    // the zh/en parity check see every key.
    function memoryModeLabel(mode) {
      return mode === 'long' ? tr('memoryMode.mode.long')
        : (mode === 'work' ? tr('memoryMode.mode.work') : tr('memoryMode.mode.all'));
    }
    function memoryModeDesc(mode) {
      return mode === 'long' ? tr('memoryMode.desc.long')
        : (mode === 'work' ? tr('memoryMode.desc.work') : tr('memoryMode.desc.all'));
    }
    // Root-menu summary row: "Memory injection  全部记忆 >".
    function LifeMemoryModeOption(props) {
      const sessionId = props && props.sessionId;
      const locked = !!(props && props.locked);
      const openPane = props && props.openPane;
      const [mode, setMode] = React.useState(null);
      React.useEffect(() => {
        let alive = true;
        if (!sessionId) return () => { alive = false; };
        (async () => {
          const token = await ensureLifeToken();
          if (!token) return;
          try {
            const next = await fetchMemoryMode(token, sessionId);
            if (alive) setMode(next);
          } catch (error) { /* offline: hide silently, never raise */ }
        })();
        return () => { alive = false; };
      }, [sessionId]);
      if (!sessionId || !mode) return null;
      ensureMemoryModeCss();
      return h('button', {
        type: 'button', role: 'menuitem', className: 'dsh-life-mm-opt',
        'data-model-menu-pane': 'life-memory-mode',
        'data-dsh-part': 'life-memory-mode-option',
        'aria-label': tr('memoryMode.optionAria', { mode: memoryModeLabel(mode) }),
        disabled: locked,
        onClick: function () {
          if (typeof openPane === 'function') openPane({ key: 'life-memory-mode', title: tr('memoryMode.paneTitle') });
        },
      },
        h('span', { className: 'dsh-life-mm-label' }, tr('memoryMode.optionLabel')),
        h('span', { className: 'dsh-life-mm-state' }, memoryModeLabel(mode)),
        h('svg', {
          className: 'dsh-life-mm-chevron', viewBox: '0 0 16 16', width: 12, height: 12,
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
          'aria-hidden': 'true',
        }, h('path', { d: 'M6 3l5 5-5 5' })));
    }
    // Detail pane: three radio-style rows, each with its meaning.
    function LifeMemoryModePane(props) {
      const sessionId = props && props.sessionId;
      const locked = !!(props && props.locked);
      const reportFailure = props && props.reportFailure;
      const [mode, setMode] = React.useState(null);
      const [token, setToken] = React.useState('');
      const [pending, setPending] = React.useState('');
      const [error, setError] = React.useState('');
      React.useEffect(() => {
        let alive = true;
        if (!sessionId) return () => { alive = false; };
        (async () => {
          const nextToken = await ensureLifeToken();
          if (!alive) return;
          setToken(nextToken);
          if (!nextToken) { setError(tr('memoryMode.unavailable')); return; }
          try {
            const next = await fetchMemoryMode(nextToken, sessionId);
            if (alive) setMode(next);
          } catch (err) {
            if (alive) setError(tr('memoryMode.saveFailed', { message: err && err.message ? err.message : String(err) }));
          }
        })();
        return () => { alive = false; };
      }, [sessionId]);
      if (!sessionId) return null;
      ensureMemoryModeCss();
      const select = function (next) {
        if (pending || locked || next === mode) return;
        if (!token) { setError(tr('memoryMode.unavailable')); return; }
        setPending(next);
        setError('');
        Promise.resolve(api(token, '/api/session-memory-modes', 'POST', { sessionId: String(sessionId), mode: next }))
          .then(function (res) {
            if (res && res.ok) { setMode(next); return; }
            const message = tr('memoryMode.saveFailed', { message: (res && (res.error || res.code)) || 'unexpected response' });
            setError(message);
            if (typeof reportFailure === 'function') reportFailure(message);
          }, function (err) {
            const message = tr('memoryMode.saveFailed', { message: err && err.message ? err.message : String(err) });
            setError(message);
            if (typeof reportFailure === 'function') reportFailure(message);
          })
          .finally(function () { setPending(''); });
      };
      return h('div', { className: 'dsh-life-mm-pane', 'data-dsh-part': 'life-memory-mode-pane' },
        h('p', { className: 'dsh-life-mm-hint' }, tr('memoryMode.paneHint')),
        MEMORY_MODE_VALUES.map(function (value) {
          const checked = value === mode;
          return h('button', {
            key: 'mm-' + value, type: 'button', role: 'menuitemradio', 'aria-checked': checked ? 'true' : 'false',
            className: 'dsh-life-mm-option', disabled: !!locked || pending !== '' || mode === null,
            autoFocus: checked,
            onClick: function () { select(value); },
          },
            h('span', { className: 'dsh-life-mm-radio' + (checked ? ' dsh-life-mm-radio-on' : '') }, checked ? '●' : ''),
            h('span', { className: 'dsh-life-mm-optionText' },
              h('span', { className: 'dsh-life-mm-optionLabel' }, memoryModeLabel(value)),
              h('span', { className: 'dsh-life-mm-optionDesc' }, memoryModeDesc(value))));
        }),
        error ? h('div', { className: 'dsh-life-mm-error', role: 'alert' }, error) : null);
    }

    function LifePage() {
      const pairing = useTokenPairing();
      const { token, tokenInput, setTokenInput, status, lifecycle, msg, setMsg, connect, autoPair, unpair, baseInput, setBaseInput, saveBase, baseSaved } = pairing;
      const primary = { ...btn, ...theme.btnPrimary };
      const danger = { ...btn, ...theme.btnDanger };
      const [tab, setTab] = React.useState('overview');
      const [items, setItems] = React.useState([]);
      const [memoryView, setMemoryView] = React.useState(null);
      const [candidates, setCandidates] = React.useState(null);
      const [timeline, setTimeline] = React.useState(null);
      const [extras, setExtras] = React.useState(null);
      const [expressions, setExpressions] = React.useState(null);
      const [query, setQuery] = React.useState('');
      // FR-46: read-only group filter (list filter only; groups are never a
      // recall gate and have no active switch).
      const [groupFilter, setGroupFilter] = React.useState('');
      const [groupOptions, setGroupOptions] = React.useState([]);
      const [path, setPath] = React.useState('');
      const [verifyPath, setVerifyPath] = React.useState('');
      const [confirm, setConfirm] = React.useState('');
      const [authRef, setAuthRef] = React.useState('');
      const [sessionRef, setSessionRef] = React.useState('');
      const [epoch, setEpoch] = React.useState('');
      const [packagePath, setPackagePath] = React.useState('');
      const [targetPath, setTargetPath] = React.useState('');
      const [ledgerPath, setLedgerPath] = React.useState('');
      const [hwmPath, setHwmPath] = React.useState('');
      const [authAction, setAuthAction] = React.useState('');
      const [authDecision, setAuthDecision] = React.useState('');
      const [authExpires, setAuthExpires] = React.useState('');
      const [authSession, setAuthSession] = React.useState('');
      const [authEpoch, setAuthEpoch] = React.useState('');
      const [authScope, setAuthScope] = React.useState('');
      const [authTargets, setAuthTargets] = React.useState('');
      const [ackManualAnchorAudit, setAckManualAnchorAudit] = React.useState(false);
      const [restoreTargets, setRestoreTargets] = React.useState('');
      const [restoreGuarantee, setRestoreGuarantee] = React.useState('');
      const [deleteScope, setDeleteScope] = React.useState('');
      const [deleteTargets, setDeleteTargets] = React.useState('');
      const [deleteIdempotencyKey, setDeleteIdempotencyKey] = React.useState('');
      const [deleteReceipt, setDeleteReceipt] = React.useState(null);
      // Inline memory editor (replaces the browser dialog): one row at a time.
      const [editingId, setEditingId] = React.useState(null);
      const [editText, setEditText] = React.useState('');
      const [editSaving, setEditSaving] = React.useState(false);
      const [editError, setEditError] = React.useState('');
      // Two-step inline delete (memory / candidate / sandbox / habit): the
      // first click only arms the row (no request); "确认删除？" sends the
      // same request as before, "取消" or switching tabs disarms.
      const [confirmDelete, setConfirmDelete] = React.useState(null);
      // Inline sandbox note input (replaces the browser dialog).
      const [noteText, setNoteText] = React.useState('');
      const [noteSaving, setNoteSaving] = React.useState(false);
      const [observability, setObservability] = React.useState(null);
      const [entryItems, setEntryItems] = React.useState(null);
      const [entryFilter, setEntryFilter] = React.useState('all');
      const [entryDetail, setEntryDetail] = React.useState(null);
      const [peek, setPeek] = React.useState(null);
      const [candidateStatus, setCandidateStatus] = React.useState('candidate');
      const [candidateTotal, setCandidateTotal] = React.useState(null);
      const [timelineKind, setTimelineKind] = React.useState('all');
      const [settingsView, setSettingsView] = React.useState(null);
      // FR-47 / audit v1.0 UX P2-7: read-only documents (list + FTS search).
      const [docsView, setDocsView] = React.useState(null);
      const [docsQuery, setDocsQuery] = React.useState('');
      const [docsSearch, setDocsSearch] = React.useState(null);
      const [docsSearchNote, setDocsSearchNote] = React.useState('');
      // Last feed-load failure: replaces the "正在加载…" placeholder with the
      // error instead of leaving it on screen forever.
      const [loadError, setLoadError] = React.useState('');
      const loadingHint = (label) => (loadError ? tr('ui.044') + loadError + tr('msg.loadFailedRetrySuffix') : label);

      const load = async (which = tab, value = token, opts = {}) => {
        if (!value) return;
        // A previous read failure is stale as soon as a fresh read starts; a
        // failure of THIS read is set again in the catch below.
        setMsg((current) => (typeof current === 'string' && current.indexOf(tr('ui.044')) === 0 ? '' : current));
        setLoadError('');
        try {
          if (which === 'overview') {
            setTimeline(await api(value, '/api/timeline?limit=5'));
            try { setObservability(await api(value, '/api/observability')); } catch (error) { setObservability(null); }
          }
          if (which === 'memories') {
            const append = Boolean(opts && opts.append);
            const offset = append ? (items || []).length : 0;
            const group = opts && Object.prototype.hasOwnProperty.call(opts, 'group') ? opts.group : groupFilter;
            const groupParam = group ? '&group=' + encodeURIComponent(group) : '';
            const url = '/api/memories?limit=20&offset=' + offset + (query ? '&q=' + encodeURIComponent(query) : '') + groupParam;
            const data = await api(value, url);
            const pageItems = (data && data.items) || [];
            setMemoryView(data);
            setItems(append ? (items || []).concat(pageItems) : pageItems);
            try { setEntryItems(await api(value, '/api/memory-entries?limit=20' + groupParam)); } catch (error) { setEntryItems({ total: 0, items: [] }); }
            try { const groupsData = await api(value, '/api/groups'); setGroupOptions((groupsData && groupsData.items) || []); } catch (error) { setGroupOptions([]); }
          }
          if (which === 'candidates') {
            const data = await api(value, '/api/candidates?limit=50&status=' + encodeURIComponent(candidateStatus));
            setCandidates((data && data.items) || []);
            setCandidateTotal(data && data.total !== undefined ? data.total : null);
          }
          if (which === 'timeline') {
            const kindParam = timelineKind === 'all' ? '' : '&kind=' + encodeURIComponent(timelineKind);
            setTimeline(await api(value, '/api/timeline?limit=50' + kindParam));
          }
          if (which === 'governance') setExpressions(await api(value, '/api/expressions?limit=50'));
          if (which === 'docs') {
            const data = await api(value, '/api/documents');
            setDocsView(data);
            setDocsSearch(null);
            setDocsSearchNote('');
          }
          if (which === 'more') {
            const [extrasData, expressionData] = await Promise.all([
              api(value, '/api/extras'),
              api(value, '/api/expressions?limit=50'),
            ]);
            setExtras(extrasData);
            setExpressions(expressionData);
            try { setSettingsView(await api(value, '/api/settings')); } catch (error) { setSettingsView(null); }
            try { setObservability(await api(value, '/api/observability')); } catch (error) { /* health summary is best-effort */ }
          }
          if (which === 'backup') await connect(value, true);
        } catch (error) {
          setMsg(tr('ui.044') + describeError(error));
          setLoadError(describeError(error));
        }
      };
      const run = async (apiPath, body) => {
        if (!token) { setMsg(tr('ui.045')); return; }
        try {
          const result = await api(token, apiPath, 'POST', body);
          await connect(token, true);
          await load(tab);
          // Show the full receipt last so connect()/load() status text cannot
          // wipe authorizationRef / authorization fields from the response.
          if (apiPath === '/api/delete-inventory') {
            setDeleteReceipt(result && result.receipt ? result.receipt : result);
            setMsg(tr('deleteReceipt.donePrefix') + (result && result.status ? result.status : 'unknown') + tr('deleteReceipt.doneSuffix'));
          } else {
            setMsg(JSON.stringify(result));
          }
        } catch (error) {
          if (error && error.receipt) setDeleteReceipt(error.receipt);
          const missing = error && error.details && Array.isArray(error.details.missing) && error.details.missing.length > 0
            ? tr('msg.missingFieldsPrefix') + error.details.missing.join(', ') : '';
          const hint = error && error.hint ? tr('msg.nextStep') + error.hint : '';
          setMsg(tr('msg.failedPrefix') + (error && error.message ? error.message : String(error)) + missing + hint);
        }
      };
      const handlePair = async () => {
        const next = await pairing.pair();
        if (next) await load(tab, next);
      };
      const refreshOverview = async () => {
        if (!token) return;
        await connect(token, true);
        await load('overview', token);
      };
      // Open the inline editor under one memory row (no browser dialog).
      const startEdit = (item) => {
        setEditingId(String(item.id || ''));
        setEditText(String(item.content === null || item.content === undefined ? '' : item.content));
        setEditError('');
      };
      // Escape / 取消 never sends a request and never touches the data.
      const cancelEdit = () => {
        if (editSaving) return;
        setEditingId(null);
        setEditText('');
        setEditError('');
      };
      const saveEdit = async (item) => {
        if (editSaving) return;
        if (!token) { setEditError(tr('ui.046')); return; }
        const id = String(item.id || '');
        const next = String(editText === null || editText === undefined ? '' : editText);
        setEditSaving(true);
        setEditError('');
        try {
          await api(token, '/api/memory/update', 'POST', { id, content: next, reason: 'ui-edit' });
          setItems((list) => (list || []).map((x) => (x && String(x.id) === id ? { ...x, content: next } : x)));
          setEditingId(null);
          setEditText('');
          setMsg(tr('msg.savedMemoryPrefix') + id + tr('msg.savedMemorySuffix'));
          try { await connect(token, true); } catch (error) { /* status refresh is best-effort */ }
          await load('memories');
        } catch (error) {
          setEditError(tr('msg.saveFailedPrefix') + describeError(error));
        } finally {
          setEditSaving(false);
        }
      };
      const addNote = async () => {
        if (noteSaving) return;
        const content = String(noteText || '').trim();
        if (!content) { setMsg(tr('ui.047')); return; }
        if (!token) { setMsg(tr('ui.045')); return; }
        setNoteSaving(true);
        try {
          await api(token, '/api/sandbox/add', 'POST', { kind: 'note', content });
          setNoteText('');
          setMsg(tr('ui.048'));
          try { await connect(token, true); } catch (error) { /* status refresh is best-effort */ }
          await load('more');
        } catch (error) {
          setMsg(tr('msg.noteFailedPrefix') + describeError(error));
        } finally {
          setNoteSaving(false);
        }
      };
      const transition = (to) => {
        const payload = { to, reason: 'ui-transition' };
        const highRisk = to === 'retired' || (to === 'active' && lifecycle && lifecycle.state !== 'seed');
        if (highRisk) {
          if (!String(authRef || '').trim()) { setMsg(tr('ui.049')); return; }
          if (!String(sessionRef || '').trim()) { setMsg(tr('ui.050')); return; }
          const value = parseExplicitEpochInput(epoch);
          if (value === null) { setMsg(tr('ui.051')); return; }
          payload.authorizationRef = String(authRef).trim();
          payload.sessionRef = String(sessionRef).trim();
          payload.epoch = value;
        }
        run('/api/lifecycle/transition', payload);
      };
      const authorize = async () => {
        const action = String(authAction || '').trim();
        const expiresAt = parseExpiresAt(authExpires);
        const grantorSessionRef = String(authSession || '').trim();
        const grantorEpoch = parseExplicitEpochInput(authEpoch);
        const targets = splitList(authTargets);
        if (!action) { setMsg(tr('ui.052')); return; }
        if (expiresAt === null || expiresAt <= Date.now()) { setMsg(tr('ui.053')); return; }
        if (!grantorSessionRef) { setMsg(tr('ui.054')); return; }
        if (grantorEpoch === null) { setMsg(tr('ui.055')); return; }
        let scope = null;
        try { scope = JSON.parse(String(authScope || '').trim()); } catch (error) { setMsg(tr('ui.056')); return; }
        if (!scope || typeof scope !== 'object' || Array.isArray(scope)) { setMsg(tr('ui.057')); return; }
        if (!token) { setMsg(tr('ui.058')); return; }
        try {
          const result = await api(token, '/api/authorization', 'POST', {
            action,
            decisionCode: String(authDecision || '').trim() || 'owner_request',
            expiresAt, grantorSessionRef, grantorEpoch, scope, targets,
          });
          setAuthRef(result.authorizationId || '');
          setMsg(tr('msg.authCreatedPrefix') + result.authorizationId + tr('punct.parenOpen') + 'session=' + grantorSessionRef + ' epoch=' + grantorEpoch + tr('punct.parenClose'));
        } catch (error) { setMsg(tr('msg.authFailedPrefix') + describeError(error)); }
      };
      const restorePackage = () => {
        if (!String(packagePath || '').trim()) { setMsg(tr('ui.059')); return; }
        if (!String(targetPath || '').trim()) { setMsg(tr('ui.060')); return; }
        if (!String(authRef || '').trim()) { setMsg(tr('ui.061')); return; }
        if (!String(ledgerPath || '').trim()) { setMsg(tr('ui.062')); return; }
        if (!String(hwmPath || '').trim()) { setMsg(tr('ui.063')); return; }
        const restoreSessionRef = String(sessionRef || '').trim();
        if (!restoreSessionRef) { setMsg(tr('ui.064')); return; }
        const restoreEpoch = parseExplicitEpochInput(epoch);
        if (restoreEpoch === null) { setMsg(tr('ui.065')); return; }
        const payload = {
          package: String(packagePath).trim(), target: String(targetPath).trim(),
          ledger: String(ledgerPath).trim(), hwm: String(hwmPath).trim(),
          authorizationRef: String(authRef).trim(),
          sessionRef: restoreSessionRef, epoch: restoreEpoch,
          // Only true when the owner explicitly ticks the manual offline audit
          // box; the backend refuses an untrusted HWM guarantee otherwise.
          ackManualAnchorAudit: ackManualAnchorAudit === true,
          reason: 'ui-restore-package',
        };
        const targets = splitList(restoreTargets);
        if (targets.length > 0) payload.targets = targets;
        const guarantee = String(restoreGuarantee || '').trim();
        if (guarantee) payload.guarantee = guarantee;
        run('/api/restore-package', payload);
      };
      const deleteInventory = () => {
        const confirmation = String(confirm || '').trim();
        if (confirmation !== 'DELETE') { setMsg(tr('ui.066')); return; }
        const authorizationRef = String(authRef || '').trim();
        if (!authorizationRef) { setMsg(tr('ui.067')); return; }
        const deleteSessionRef = String(sessionRef || '').trim();
        if (!deleteSessionRef) { setMsg(tr('ui.068')); return; }
        const deleteEpoch = parseExplicitEpochInput(epoch);
        if (deleteEpoch === null) { setMsg(tr('ui.069')); return; }
        const payload = {
          db: String(path || '').trim() || (status && status.db) || '',
          confirm: confirmation, reason: 'ui-user-delete',
          authorizationRef, sessionRef: deleteSessionRef, epoch: deleteEpoch,
        };
        const scopeText = String(deleteScope || '').trim();
        if (scopeText) {
          let scope = null;
          try { scope = JSON.parse(scopeText); } catch (error) { setMsg(tr('ui.070')); return; }
          if (!scope || typeof scope !== 'object' || Array.isArray(scope)) { setMsg(tr('ui.071')); return; }
          payload.scope = scope;
        }
        const targets = splitList(deleteTargets);
        if (targets.length > 0) payload.targets = targets;
        const idempotencyKey = String(deleteIdempotencyKey || '').trim();
        if (idempotencyKey) payload.idempotencyKey = idempotencyKey;
        run('/api/delete-inventory', payload);
      };
      const exportJson = async () => {
        if (!token) { setMsg(tr('ui.072')); return; }
        try {
          const data = await api(token, '/api/export');
          const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url; link.download = 'life-export.json'; link.click();
          URL.revokeObjectURL(url);
          setMsg(tr('ui.073'));
        } catch (error) { setMsg(tr('msg.exportFailedPrefix') + describeError(error)); }
      };
      React.useEffect(() => {
        if (pairing.token) connect(pairing.token, true);
        else autoPair(false);
      }, []);
      React.useEffect(() => { if (pairing.token) load(tab, pairing.token); }, [tab]);
      useOneShotMessage(msg, setMsg);

      const counts = (status && status.counts) || {};
      const retryPending = status && status.retryPending
        ? (typeof status.retryPending === 'number' ? status.retryPending : Number(status.retryPending.count || 0) || 0)
        : 0;
      const receipt = deleteReceiptView(deleteReceipt);
      const connectionText = pairing.token
        ? (status ? tr('status.connected') : tr('status.connecting'))
        : tr('status.notConnected');
      const lifecycleText = lifecycle
        ? String(lifecycle.state) + ' · epoch ' + String(lifecycle.epoch)
        : tr('ui.074');
      const selfStates = (timeline && Array.isArray(timeline.selfStates)) ? timeline.selfStates : [];
      let latestSelf = null;
      for (const entry of selfStates) {
        if (!latestSelf || Number(entry.created_at || 0) >= Number(latestSelf.created_at || 0)) latestSelf = entry;
      }
      const canLoadMore = Boolean(memoryView) && memoryView.total !== null && memoryView.total !== undefined
        && (items || []).length < Number(memoryView.total);

      // Brand header shared by the page.
      const header = h('header', { style: theme.pageHeader },
        h('div', { style: theme.brandMark }, tr('ui.075')),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: theme.title }, tr('app.title')),
          h('div', { style: theme.subtitle }, tr('app.tagline'))),
        h('span', { style: { ...theme.pill, ...(pairing.token ? (status ? theme.pillOn : theme.pillOff) : theme.pillOff) } },
          h('span', { 'aria-hidden': 'true', style: { width: 6, height: 6, borderRadius: '50%', background: 'currentColor', display: 'inline-block', flex: '0 0 auto' } }),
          connectionText),
        h('button', { onClick: () => navigate.close(), style: btn }, tr('ui.077')));
      // Compact pairing bar: always reachable, but doesn't push content away.
      const pairBar = h('div', { style: theme.pairBar },
        token
          ? h('div', { style: theme.inline },
            h('span', { style: { flex: 1, minWidth: 'min(200px, 100%)', fontSize: 12 } }, tr('ui.078')),
            h('button', { onClick: unpair, style: btn }, tr('ui.079')))
          : h('div', null,
            h('div', { style: { fontSize: 12 } }, tr('pair.notPairedAutoPrefix') + DEFAULT_BASE + tr('pair.notPairedAutoSuffix')),
            h('div', { style: { ...theme.inline, marginTop: 6 } },
              h('input', { type: 'password', value: tokenInput, onChange: (e) => setTokenInput(e.target.value), placeholder: tr('ui.080'), style: { ...input, flex: 1, minWidth: 'min(180px, 100%)' } }),
              h('button', { onClick: handlePair, style: primary }, tr('ui.081')))));
      // FR-51: roving focus in the tablist; Left/Right/Home/End switch tabs and
      // move focus with the selection (aria-controls/aria-labelledby below).
      const onTabKeyDown = (event, index) => {
        const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
        if (keys.indexOf(event.key) === -1) return;
        let next = index;
        if (event.key === 'ArrowRight') next = (index + 1) % NAV.length;
        else if (event.key === 'ArrowLeft') next = (index - 1 + NAV.length) % NAV.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = NAV.length - 1;
        if (typeof event.preventDefault === 'function') event.preventDefault();
        const target = NAV[next];
        setConfirmDelete(null); setMsg(''); setTab(target.id);
        try {
          const node = document.getElementById('life-tab-' + target.id);
          if (node && typeof node.focus === 'function') node.focus();
        } catch (error) { /* focus is best effort outside a browser */ }
      };
      const nav = h('nav', { style: theme.nav, role: 'tablist', 'aria-label': tr('a11y.tablistLabel') },
        NAV.map((item, index) => h('button', {
          key: item.id, id: 'life-tab-' + item.id, role: 'tab', 'aria-controls': 'life-panel',
          'aria-selected': tab === item.id, tabIndex: tab === item.id ? 0 : -1,
          onKeyDown: (event) => onTabKeyDown(event, index),
          onClick: () => { setConfirmDelete(null); setMsg(''); setTab(item.id); },
          style: tab === item.id ? theme.tabActive : theme.tab,
        }, h('span', { 'aria-hidden': 'true', style: { width: 16, textAlign: 'center', fontFamily: MONO, fontSize: 11.5, opacity: tab === item.id ? 1 : 0.7, color: tab === item.id ? TOK.accent : 'inherit' } }, item.icon), tr(item.key))),
        h('div', { style: theme.navHint }, tr('nav.addressPrefix') + baseSaved + tr('nav.addressHint')));

      const c08Card = () => h('div', { style: theme.card },
        h('div', { style: theme.cardTitle }, tr('ui.082')),
        h('div', { style: theme.cardHint }, tr('ui.083')),
        h('div', { style: theme.inline },
          h('input', { value: authRef, onChange: (e) => setAuthRef(e.target.value), placeholder: tr('ui.084'), style: { ...input, flex: 1, minWidth: 'min(220px, 100%)' } }),
          h('input', { value: sessionRef, onChange: (e) => setSessionRef(e.target.value), placeholder: tr('ui.085'), style: { ...input, flex: 1, minWidth: 'min(200px, 100%)' } }),
          h('input', { value: epoch, onChange: (e) => setEpoch(e.target.value), placeholder: tr('ui.086'), style: { ...input, width: 110 } })));

      const loadTimelineKind = async (kind) => {
        setTimelineKind(kind);
        if (!token) return;
        try {
          const kindParam = kind === 'all' ? '' : '&kind=' + encodeURIComponent(kind);
          setTimeline(await api(token, '/api/timeline?limit=50' + kindParam));
        } catch (error) { setMsg(tr('ui.044') + describeError(error)); }
      };
      const loadCandidateStatus = async (status) => {
        setCandidateStatus(status);
        if (!token) return;
        try {
          const data = await api(token, '/api/candidates?limit=50&status=' + encodeURIComponent(status));
          setCandidates((data && data.items) || []);
          setCandidateTotal(data && data.total !== undefined ? data.total : null);
        } catch (error) { setMsg(tr('ui.044') + describeError(error)); }
      };
      const loadMoreCandidates = async () => {
        if (!token) return;
        try {
          const offset = (candidates || []).length;
          const data = await api(token, '/api/candidates?limit=50&offset=' + offset + '&status=' + encodeURIComponent(candidateStatus));
          setCandidates((candidates || []).concat((data && data.items) || []));
          setCandidateTotal(data && data.total !== undefined ? data.total : candidateTotal);
        } catch (error) { setMsg(tr('ui.044') + describeError(error)); }
      };
      const loadMoreTimeline = async () => {
        if (!token) return;
        try {
          const offset = timeline && Array.isArray(timeline.items) ? timeline.items.length : 0;
          const kindParam = timelineKind === 'all' ? '' : '&kind=' + encodeURIComponent(timelineKind);
          const data = await api(token, '/api/timeline?limit=50&offset=' + offset + kindParam);
          setTimeline(Object.assign({}, data, {
            items: ((timeline && timeline.items) || []).concat((data && data.items) || []),
            diary: ((timeline && timeline.diary) || []).concat((data && data.diary) || []),
            reflections: ((timeline && timeline.reflections) || []).concat((data && data.reflections) || []),
          }));
        } catch (error) { setMsg(tr('ui.044') + describeError(error)); }
      };
      const loadEntryDetail = async (id) => {
        if (!token) return;
        try { setEntryDetail(await api(token, '/api/memory-entries/' + encodeURIComponent(id))); }
        catch (error) { setEntryDetail(null); setMsg(tr('msg.detailLoadFailedPrefix') + describeError(error)); }
      };
      // Read-only documents: FTS search via the existing endpoint. A write
      // never happens from this panel (editing lives on the 3210 page).
      const searchDocs = async () => {
        const q = String(docsQuery || '').trim();
        if (!q) { setDocsSearch(null); setDocsSearchNote(tr('ui.087')); return; }
        if (!token) { setDocsSearchNote(tr('ui.088')); return; }
        try {
          setDocsSearch(await api(token, '/api/documents/search?q=' + encodeURIComponent(q)));
          setDocsSearchNote('');
        } catch (error) {
          setDocsSearch(null);
          setDocsSearchNote(tr('ui.089'));
        }
      };
      const renderObservability = () => {
        if (!observability) return null;
        const obs = observability;
        const embed = obs.embed || {};
        const coverage = embed.coverage === null || embed.coverage === undefined ? tr('ui.015') : Math.round(Number(embed.coverage) * 100) + '%';
        const quiet = obs.quietOrganize || {};
        // v1.0 batch 4 (FR-48/FR-54): read-only graph health. Collapsed when
        // there is no graph data; never carries candidate text or raw ids.
        const graph = obs.graph || {};
        const gx = graph.extraction || {};
        const graphHasData = (Number(graph.entities) || 0) > 0 || (Number(graph.confirmedEdges) || 0) > 0
          || (Number(gx.pending) || 0) > 0 || Boolean(gx.lastRun);
        const graphDetails = h('details', { style: theme.card, 'data-dsh-part': 'life-graph', open: graphHasData ? true : undefined },
          h('summary', { style: theme.cardTitle }, tr('graph.readonly') + (graphHasData ? '' : tr('ui.090'))),
          graphHasData
            ? h('div', { style: theme.summary },
              statCard(tr('ui.091'), graph.entities === null || graph.entities === undefined ? tr('ui.015') : String(graph.entities)),
              statCard(tr('ui.092'), graph.confirmedEdges === null || graph.confirmedEdges === undefined ? tr('ui.015') : String(graph.confirmedEdges)),
              statCard(tr('ui.093'), gx.pending === null || gx.pending === undefined ? tr('ui.015') : String(gx.pending)),
              statCard(tr('ui.094'), gx.enabled === true ? tr('ui.095') : tr('ui.096')),
              statCard(tr('ui.097'), gx.budget && gx.budget.used !== null && gx.budget.used !== undefined
                ? (tr('graph.budgetUsedPrefix') + gx.budget.used + ' / ' + (gx.budget.cap === null || gx.budget.cap === undefined ? tr('ui.015') : gx.budget.cap))
                : tr('ui.015')),
              statCard(tr('ui.098'), gx.lastRun ? (gx.lastRun.status || tr('ui.015')) : tr('ui.099')))
            : h('div', { style: theme.hint }, tr('ui.100')));
        return h('div', { style: theme.card, 'data-dsh-part': 'life-health' },
          h('div', { style: theme.cardTitle }, tr('ui.101')),
          h('div', { style: theme.summary },
            statCard(tr('ui.102'), obs.backup && obs.backup.lastAt ? new Date(obs.backup.lastAt).toLocaleString() : tr('ui.015')),
            statCard(tr('ui.103'), obs.budget && obs.budget.calls !== null && obs.budget.calls !== undefined ? (tr('graph.budgetUsedPrefix') + obs.budget.calls + ' / ' + (obs.budget.cap === null || obs.budget.cap === undefined ? tr('ui.015') : obs.budget.cap) + tr('memory.timesSuffix')) : tr('ui.015')),
            statCard(tr('ui.104'), obs.selfState && obs.selfState.tokens !== null && obs.selfState.tokens !== undefined ? (obs.selfState.tokens + ' / ' + obs.selfState.cap) : ('— / ' + ((obs.selfState && obs.selfState.cap) || tr('ui.015')))),
            statCard(tr('ui.105'), obs.traces && obs.traces.pendingAudit !== null && obs.traces.pendingAudit !== undefined ? String(obs.traces.pendingAudit) : tr('ui.015')),
            statCard(tr('ui.106'), quiet.lastStatus ? quietText(quiet.lastStatus) : tr('ui.008')),
            statCard(tr('quiet.semanticPrefix') + coverage, embedText(embed.status))),
          obs.goals && Array.isArray(obs.goals.items) && obs.goals.items.length > 0
            ? h('div', { style: theme.hint }, tr('quiet.goalsPrefix') + obs.goals.items.map(function (g) { return g.content; }).join(tr('punct.semicolon')))
            : null,
          quiet.lastStatus === 'failed' ? h('div', { style: theme.notice }, tr('ui.107')) : null,
          quiet.newKept !== null && quiet.newKept !== undefined && obs.sleep && obs.sleep.receipt
            ? h('div', { style: theme.notice },
              h('span', null, tr('quiet.receiptLine', { at: quietRunLabel(quiet.lastRunAt), kept: quiet.newKept, archived: Number(quiet.archived || 0) })),
              // B10 (FR-28): direct off switch on the overview quiet row.
              h('button', { onClick: () => run('/api/settings/quiet-organize', { enabled: false }), style: btn }, tr('ui.108')))
            : null,
          obs.sleep && obs.sleep.noticeSeen !== true
            ? h('div', { style: theme.notice },
              h('div', null, tr('ui.109')),
              h('div', { style: theme.inline },
                h('button', { onClick: () => run('/api/settings/quiet-organize', { enabled: true, acknowledgeNotice: true }), style: btn }, tr('ui.110')),
                h('button', { onClick: () => run('/api/settings/quiet-organize', { enabled: false }), style: btn }, tr('ui.111'))))
            : null,
          graphDetails);
      };

      const statCard = (label, value, title) => h('div', { style: theme.stat, title: title || undefined },
        h('div', { style: theme.statLabel }, label),
        h('div', { style: theme.statValue }, value));

      const renderOverview = () => h('section', null,
        h('h2', { style: theme.sectionTitle }, tr('tab.overview')),
        h('p', { style: theme.pageLead }, tr('ui.112')),
        status
          ? h('div', { style: theme.summary },
            statCard(tr('ui.113'), String(status.db || '—'), String(status.db || '')),
            statCard(tr('ui.114'), String(Number(counts.episodes || 0))),
            statCard(tr('ui.115'), String(Number(counts.encoding_candidates || 0))),
            statCard(tr('ui.116'), String(Number(counts.diary_entries || 0))),
            statCard(tr('ui.117'), String(Number(counts.reflections || 0))),
            statCard(tr('ui.118'), String(Number(counts.recall_traces || 0))),
            statCard(tr('ui.119'), lifecycleText),
            retryPending > 0
              ? h('div', { style: { ...theme.stat, ...theme.statWarn } },
                h('div', { style: theme.statLabel }, tr('ui.120')),
                h('div', { style: theme.statValue }, tr('overview.retryPrefix') + retryPending))
              : null)
          : h('div', { style: theme.card }, h('div', { style: theme.hint }, tr('ui.121'))),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, tr('ui.122')),
          h('div', { style: theme.bodyText }, tr('overview.connectionStatusPrefix') + connectionText),
          h('div', { style: theme.bodyText }, tr('overview.lifecyclePrefix') + lifecycleText),
          h('div', { style: theme.cardHint }, tr('ui.123')),
          h('div', { style: theme.toolbar },
            h('button', { onClick: refreshOverview, style: btn }, tr('ui.124')),
            h('button', { onClick: () => { setMsg(''); setTab('memories'); }, style: btn }, tr('ui.125')),
            h('button', { onClick: () => { setMsg(''); setTab('candidates'); }, style: btn }, tr('ui.126')))),
        renderObservability(),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, tr('ui.127')),
          latestSelf
            ? h('div', null,
              h('div', { style: theme.meta }, h('span', { style: theme.mono }, 'v' + latestSelf.version),
                h('span', null, new Date(latestSelf.created_at).toLocaleString()),
                latestSelf.layer && latestSelf.layer !== 'narrative'
                  ? badge(latestSelf.layer === 'slow' ? tr('ui.128') : (latestSelf.layer === 'mid' ? tr('ui.129') : (latestSelf.layer === 'fast' ? tr('ui.130') : String(latestSelf.layer))), 'Info')
                  : null),
              h('div', { style: theme.bodyText }, latestSelf.text))
            : h('div', { style: theme.empty }, tr('ui.131'))),
        retryPending > 0
          ? h('div', { style: theme.notice }, badge(tr('overview.retryPrefix') + retryPending, 'Warn'), tr('ui.132'))
          : null);

      const renderMemories = () => h('section', null,
        h('h2', { style: theme.sectionTitle }, tr('tab.memories')),
        h('p', { style: theme.pageLead }, tr('ui.133')),
        h('div', { style: theme.toolbar },
          h('input', { value: query, onChange: (e) => setQuery(e.target.value), placeholder: tr('ui.134'), style: { ...input, flex: 1, minWidth: 'min(180px, 100%)' } }),
          h('select', {
            value: groupFilter,
            'aria-label': tr('groups.filter'),
            onChange: (e) => {
              const next = e && e.target ? e.target.value : '';
              setGroupFilter(next);
              load('memories', token, { group: next });
            },
            style: input,
          },
            h('option', { value: '' }, tr('groups.all')),
            (groupOptions || []).map((group) => h('option', { key: group.id, value: group.id }, String(group.name || '') + ' · ' + Number(group.member_count || 0)))),
          h('button', { onClick: () => load('memories'), style: btn }, tr('common.search')),
          h('button', { onClick: () => load('memories'), style: btn }, tr('common.refresh'))),
        h('div', { style: theme.hint }, tr('ui.135')),
        h('div', { style: theme.card, 'data-dsh-part': 'life-entries' },
          h('div', { style: theme.cardTitle }, tr('ui.136')),
          h('div', { style: theme.inline },
            h('button', { onClick: () => setEntryFilter('all'), style: entryFilter === 'all' ? primary : btn }, tr('ui.137')),
            h('button', { onClick: () => setEntryFilter('memory_entry'), style: entryFilter === 'memory_entry' ? primary : btn }, tr('ui.136')),
            h('button', { onClick: () => setEntryFilter('episode'), style: entryFilter === 'episode' ? primary : btn }, tr('ui.138'))),
          entryItems && Array.isArray(entryItems.items)
            ? (entryItems.items.length > 0
              ? entryItems.items.map((entry) => h('div', { key: entry.id, style: row },
                h('div', { style: theme.meta },
                  h('span', null, (entry.tier === 'core' ? tr('ui.139') : tr('ui.136')) + ' · ' + (entry.kind || tr('tab.memories'))),
                  h('span', null, tr('memory.sourcesPrefix') + Number(entry.source_count || 0) + tr('memory.sourcesSuffix')),
                  (entry.groups || []).map((group) => badge(tr('groups.badge') + tr('punct.colon') + String(group.name || ''), 'Muted'))),
                h('div', { style: theme.bodyText }, entry.content),
                h('div', { style: theme.inline },
                  h('button', { onClick: () => loadEntryDetail(entry.id), style: btn }, tr('ui.140')))))
              : h('div', { style: theme.empty },
                h('div', null, tr('ui.141')),
                h('button', {
                  onClick: async () => { try { setPeek(await api(token, '/api/candidates?status=candidate&limit=10&sort=confidence')); } catch (error) { setMsg(tr('msg.candidateLoadFailedPrefix') + describeError(error)); } },
                  style: btn,
                }, tr('ui.142'))))
            : h('div', { style: theme.hint }, loadingHint(tr('ui.143'))),
          peek && Array.isArray(peek.items)
            ? h('div', { style: theme.card },
              h('div', { style: theme.cardHint }, tr('ui.144')),
              peek.items.length === 0 ? h('div', { style: theme.empty }, tr('ui.145')) : null,
              peek.items.map((c) => h('div', { key: c.id, style: row },
                h('div', { style: theme.bodyText }, c.content),
                h('div', { style: theme.meta }, h('span', null, tr('memory.confidencePrefix') + Number(c.confidence || 0).toFixed(2) + ' · ' + (c.kind || tr('tab.memories')))),
                h('button', { onClick: () => run('/api/candidate/status', { id: c.id, status: 'promoted' }), style: primary }, tr('ui.146')))))
            : null,
          entryDetail && entryDetail.entry
            ? h('div', { style: theme.card },
              h('div', { style: theme.cardTitle }, tr('ui.147')),
              h('div', { style: theme.bodyText }, entryDetail.entry.content),
              entryDetail.change && entryDetail.change.previous_redacted
                ? h('div', { style: theme.hint }, tr('ui.148'))
                : (entryDetail.change && entryDetail.change.previous
                  ? h('div', { style: theme.hint }, tr('memory.prevPrefix') + entryDetail.change.previous.content + tr('memory.nowMid') + entryDetail.change.current.content + tr('memory.basedOnPrefix') + Number(entryDetail.change.evidence_count || 0) + tr('memory.basedOnSuffix'))
                  : null),
              (entryDetail.revision_chain || []).map((rev, index) => h('div', { key: 'rev-' + index, style: theme.hint },
                tr('correction.old') + rev.content + tr('correction.now') + entryDetail.entry.content + tr('punct.parenOpen') + new Date(rev.superseded_at || rev.updated_at || 0).toLocaleString() + tr('punct.parenClose'))),
              (function () {
                const srcs = Array.isArray(entryDetail.sources) ? entryDetail.sources : [];
                const rows = [];
                rows.push(h('div', { key: 'src-count', style: theme.hint },
                  tr('memory.sourcesPrefix') + srcs.length + tr('memory.sourcesSuffix') + (entryDetail.derivation === 'derived_summary' ? tr('ui.149') : '')));
                for (let i = 0; i < srcs.length; i += 1) {
                  const src = srcs[i];
                  rows.push(h('details', { key: 'src-' + i, style: theme.hint },
                    h('summary', null, (src.kind || tr('ui.150')) + ' · ' + (src.date ? new Date(src.date).toLocaleString() : tr('ui.151')) + (src.corrected ? tr('ui.152') : '')),
                    h('div', null, src.content === null || src.content === undefined ? tr('ui.153') : String(src.content))));
                }
                const usageCount = Number(entryDetail.entry && entryDetail.entry.usage_signal_count || 0);
                if (usageCount > 0) {
                  rows.push(h('div', { key: 'usage-signal', style: theme.hint },
                    tr('memory.mentionedPrefix') + usageCount + tr('memory.timesSuffix')
                    + (entryDetail.entry.last_usage_signal_at ? tr('memory.lastSuffix') + new Date(entryDetail.entry.last_usage_signal_at).toLocaleString() : '')));
                }
                return rows;
              })())
            : null),
        memoryView && memoryView.quarantine && Array.isArray(memoryView.quarantine.diaryIds) && memoryView.quarantine.diaryIds.length > 0
          ? h('div', { style: theme.notice }, badge(tr('ui.154'), 'Warn'), tr('quarantine.badgePrefix') + memoryView.quarantine.diaryIds.join(', '))
          : null,
        memoryView
          ? h('div', { style: theme.cardHint },
            (memoryView.total === null || memoryView.total === undefined)
              ? tr('memory.searchResultPrefix') + (items || []).length + tr('memory.searchResultSuffix')
              : tr('memory.totalLine', { total: memoryView.total, shown: (items || []).length }))
          : h('div', { style: theme.hint }, loadingHint(tr('ui.155'))),
        (items || []).map((item) => h('div', { key: item.id, style: row },
          h('div', { style: theme.meta },
            h('span', { style: theme.mono }, String(item.id || '')),
            h('span', null, `${item.role || 'memory'} · ${item.kind || ''} · ${new Date(item.created_at).toLocaleString()}`),
            (item.groups || []).map((group) => badge(tr('groups.badge') + tr('punct.colon') + String(group.name || ''), 'Muted')),
            item.quarantined ? badge(tr('ui.154'), 'Warn') : null,
            !item.source_id ? badge(tr('ui.156'), 'Muted') : null,
            item.uncertain ? badge(tr('ui.157'), 'Warn') : null),
          h('div', { style: theme.bodyText }, item.content),
          (item.corrections || []).map((c, index) => h('div', { key: 'correction-' + (c.id || index), style: theme.correction },
            badge(c.source === 'external' ? tr('ui.002') : tr('ui.003'), c.source === 'external' ? 'Info' : 'Muted'),
            ' ' + correctionLine(c))),
          (item.corrections || []).length > 0
            ? h('div', { style: theme.inline },
              h('button', { onClick: () => run('/api/memory/correction/revert', { id: item.id }), style: btn }, tr('ui.158')))
            : null,
          (item.conflicts || []).map((c, index) => h('div', { key: 'conflict-' + (c.id || index), style: theme.conflict },
            tr('conflict.prefix') + c.id + tr('conflict.statusMid') + c.status + (c.reason ? tr('punct.parenOpen') + c.reason + tr('punct.parenClose') : ''))),
          h('div', { style: theme.inline },
            h('button', { onClick: () => startEdit(item), style: btn, disabled: editingId === String(item.id || '') }, tr('ui.159')),
            confirmDelete === 'memory:' + String(item.id || '')
              ? [
                h('button', { key: 'confirm', onClick: () => { setConfirmDelete(null); run('/api/memory/delete', { id: item.id }) }, style: danger }, tr('ui.160')),
                h('button', { key: 'cancel', onClick: () => setConfirmDelete(null), style: btn }, tr('common.cancel')),
              ]
              : h('button', { onClick: () => setConfirmDelete('memory:' + String(item.id || '')), style: btn }, tr('common.delete'))),
          editingId === String(item.id || '')
            ? h('div', { style: theme.editor, 'data-dsh-part': 'memory-editor', role: 'group', 'aria-label': tr('memory.editAriaPrefix') + String(item.id || '') },
              h('textarea', {
                value: editText, rows: 4, 'aria-label': tr('ui.161'), placeholder: tr('ui.162'),
                style: theme.textarea,
                onChange: (e) => setEditText(e && e.target ? e.target.value : ''),
                onKeyDown: (e) => { if (e && e.key === 'Escape') { if (e.preventDefault) e.preventDefault(); cancelEdit(); } },
              }),
              h('div', { style: theme.inline },
                h('button', { onClick: () => saveEdit(item), disabled: editSaving, style: editSaving ? { ...primary, opacity: 0.6 } : primary }, editSaving ? tr('ui.163') : tr('common.save')),
                h('button', { onClick: cancelEdit, disabled: editSaving, style: btn }, tr('common.cancel'))),
              editError ? h('div', { style: theme.editorError, role: 'alert' }, editError) : null,
              h('div', { style: theme.editorHint }, tr('ui.164')))
            : null)),
        memoryView && (items || []).length === 0
          ? h('div', { style: theme.empty }, tr('ui.165'))
          : null,
        canLoadMore
          ? h('div', { style: theme.toolbar }, h('button', { onClick: () => load('memories', token, { append: true }), style: btn }, tr('ui.166')))
          : null);

      const renderTimeline = () => h('section', null,
        h('h2', { style: theme.sectionTitle }, tr('tab.timeline')),
        h('p', { style: theme.pageLead }, tr('ui.167')),
        h('div', { style: theme.toolbar },
          ['all', 'diary', 'reflection', 'sleep'].map((kind) => h('button', {
            key: kind, onClick: () => loadTimelineKind(kind), style: timelineKind === kind ? primary : btn,
          }, kind === 'all' ? tr('ui.137') : (kind === 'diary' ? tr('ui.168') : (kind === 'reflection' ? tr('ui.169') : tr('ui.170'))))),
          h('button', { onClick: () => load('timeline'), style: btn }, tr('ui.171'))),
        timeline
          ? h('div', null,
            h('div', { style: theme.cardTitle }, tr('timeline.byDatePrefix') + (timeline.total === null || timeline.total === undefined ? ((timeline.items || []).length) : timeline.total) + tr('timeline.byDateSuffix')),
            (function () {
              const feed = timeline.items || [];
              const nodes = [];
              let lastDay = null;
              for (let i = 0; i < feed.length; i += 1) {
                const it = feed[i];
                const day = it.createdAt ? new Date(Number(it.createdAt)).toLocaleDateString() : (it.day || tr('ui.172'));
                if (day !== lastDay) { nodes.push(h('div', { key: 'day-' + i, style: theme.cardTitle }, day)); lastDay = day; }
                nodes.push(it.type === 'sleep'
                  ? h('div', { key: 'tl-' + i, style: row },
                    h('div', { style: theme.meta }, tr('timeline.receiptPrefix') + (it.status || '')),
                    h('div', { style: theme.bodyText }, tr('timeline.receiptLine', { kept: Number(it.newKept || 0), archived: Number(it.archived || 0) })))
                  : h('div', { key: 'tl-' + i, style: row },
                    h('div', { style: theme.meta }, (it.type === 'diary' ? tr('ui.168') : tr('ui.169')) + ' · ' + (it.day || '')),
                    h('div', { style: theme.bodyText }, it.text || '')));
              }
              if (nodes.length === 0) nodes.push(h('div', { key: 'tl-empty', style: theme.empty }, timelineKind === 'sleep' ? tr('ui.008') : tr('ui.173')));
              return nodes;
            })(),
            (timeline.items || []).length > 0
              ? h('div', { style: theme.toolbar }, h('button', { onClick: loadMoreTimeline, style: btn }, tr('ui.166')))
              : null,
            h('div', { style: theme.cardTitle }, tr('ui.168')),
            (timeline.diary || []).map((x) => h('div', { key: x.id, style: row },
              h('div', { style: theme.meta },
                h('span', { style: theme.mono }, String(x.id || '')),
                h('span', null, x.day),
                x.quarantined ? badge(tr('ui.154'), 'Warn') : null,
                (x.sourceRefs && x.sourceRefs.length) ? badge(tr('timeline.sourcePrefix') + x.sourceRefs.join(', '), 'Info') : badge(tr('ui.156'), 'Muted'),
                (x.referencedByReflections && x.referencedByReflections.length) ? badge(tr('timeline.referencedPrefix') + x.referencedByReflections.join(', '), 'Muted') : null),
              h('div', { style: theme.bodyText }, x.text))),
            (timeline.diary || []).length === 0 ? h('div', { style: theme.empty }, tr('ui.174')) : null,
            h('div', { style: theme.cardTitle }, tr('ui.175')),
            (timeline.reflections || []).map((x) => h('div', { key: x.id, style: row },
              h('div', { style: theme.meta },
                h('span', { style: theme.mono }, String(x.id || '')),
                h('span', null, x.day),
                badge(tr('timeline.evidencePrefix') + ((x.evidenceRefs && x.evidenceRefs.length) ? x.evidenceRefs.join(', ') : (x.evidenceSource === 'unavailable' ? tr('ui.176') : '—')),
                  x.evidenceSource === 'unavailable' ? 'Muted' : 'Info')),
              h('div', { style: theme.bodyText }, x.text))),
            (timeline.reflections || []).length === 0 ? h('div', { style: theme.empty }, tr('ui.177')) : null,
            h('div', { style: theme.cardTitle }, tr('ui.178')),
            (timeline.selfStates || []).map((x) => h('div', { key: x.id, style: row },
              h('div', { style: theme.meta }, h('span', { style: theme.mono }, 'v' + x.version),
                h('span', null, new Date(x.created_at).toLocaleString()),
                x.layer && x.layer !== 'narrative'
                  ? badge(x.layer === 'slow' ? tr('ui.128') : (x.layer === 'mid' ? tr('ui.129') : (x.layer === 'fast' ? tr('ui.130') : String(x.layer))), 'Info')
                  : null),
              h('div', { style: theme.bodyText }, x.text))),
            (timeline.selfStates || []).length === 0 ? h('div', { style: theme.empty }, tr('ui.179')) : null,
            timeline.retryPending && Number((typeof timeline.retryPending === 'number' ? timeline.retryPending : timeline.retryPending.count) || 0) > 0
              ? h('div', { style: theme.notice }, badge(tr('overview.retryPrefix') + Number(typeof timeline.retryPending === 'number' ? timeline.retryPending : timeline.retryPending.count), 'Warn'),
                tr('ui.132'))
              : null)
          : h('div', { style: theme.hint }, loadingHint(tr('ui.180'))));

      const renderCandidates = () => h('section', null,
        h('h2', { style: theme.sectionTitle }, tr('tab.candidates')),
        h('p', { style: theme.pageLead }, tr('ui.181')),
        h('div', { style: theme.toolbar },
          ['candidate', 'promoted', 'rejected', 'decayed'].map((status) => h('button', {
            key: status, onClick: () => loadCandidateStatus(status), style: candidateStatus === status ? primary : btn,
          }, status === 'candidate' ? tr('ui.182') : (status === 'promoted' ? tr('ui.183') : (status === 'rejected' ? tr('ui.184') : tr('ui.185'))))),
          h('button', { onClick: () => load('candidates'), style: btn }, tr('ui.186'))),
        candidateTotal !== null
          ? h('div', { style: theme.cardHint }, tr('memory.totalLine', { total: candidateTotal, shown: (candidates || []).length }))
          : null,
        candidates === null ? h('div', { style: theme.hint }, loadingHint(tr('ui.187'))) : null,
        (candidates || []).map((item) => h('div', { key: item.id, style: row },
          h('div', { style: theme.meta },
            h('span', { style: theme.mono }, String(item.id || '')),
            h('span', null, `${item.kind} · ${item.status} · confidence ${Number(item.confidence).toFixed(2)}`)),
          h('div', { style: theme.bodyText }, item.content),
          h('div', null,
            h('button', { onClick: () => run('/api/candidate/status', { id: item.id, status: 'promoted' }), style: primary }, tr('ui.188')),
            h('button', { onClick: () => run('/api/candidate/status', { id: item.id, status: 'rejected' }), style: btn }, tr('ui.189')),
            confirmDelete === 'candidate:' + String(item.id || '')
              ? [
                h('button', { key: 'confirm', onClick: () => { setConfirmDelete(null); run('/api/candidate/delete', { id: item.id }) }, style: danger }, tr('ui.160')),
                h('button', { key: 'cancel', onClick: () => setConfirmDelete(null), style: btn }, tr('common.cancel')),
              ]
              : h('button', { onClick: () => setConfirmDelete('candidate:' + String(item.id || '')), style: btn }, tr('common.delete'))))),
        candidates !== null && (candidates || []).length === 0
          ? h('div', { style: theme.empty },
            h('div', null, candidateStatus === 'candidate' ? tr('ui.190') : tr('ui.191')),
            candidateStatus !== 'candidate'
              ? h('button', { onClick: () => loadCandidateStatus('candidate'), style: btn }, tr('ui.192'))
              : null)
          : null,
        candidateTotal !== null && candidateTotal > (candidates || []).length
          ? h('div', { style: theme.toolbar }, h('button', { onClick: loadMoreCandidates, style: btn }, tr('ui.166')))
          : null);

      const renderGovernance = () => h('section', null,
        h('h2', { style: theme.sectionTitle }, tr('tab.governance')),
        h('p', { style: theme.pageLead }, tr('ui.193')),
        c08Card(),
        lifecycle
          ? h('div', { style: theme.card },
            h('div', { style: theme.cardTitle }, tr('ui.119')),
            h('div', { style: theme.hint }, tr('lifecycle.line', { state: lifecycle.state, epoch: lifecycle.epoch })),
            h('div', { style: theme.cardHint }, tr('ui.194')),
            h('div', null,
              h('button', { onClick: () => transition('paused'), style: btn }, tr('ui.195')),
              h('button', { onClick: () => transition('archived'), style: btn }, tr('ui.196')),
              h('button', { onClick: () => transition('active'), style: btn }, tr('ui.197')),
              h('button', { onClick: () => transition('retired'), style: btn }, tr('ui.198'))))
          : h('div', { style: theme.card }, h('div', { style: theme.hint }, tr('ui.199'))),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, tr('ui.200')),
          h('div', { style: theme.inline },
            h('input', { value: authAction, onChange: (e) => setAuthAction(e.target.value), placeholder: tr('ui.201'), style: { ...input, width: 120 } }),
            h('input', { value: authDecision, onChange: (e) => setAuthDecision(e.target.value), placeholder: tr('ui.202'), style: { ...input, width: 200 } }),
            h('input', { value: authExpires, onChange: (e) => setAuthExpires(e.target.value), placeholder: tr('ui.203'), style: { ...input, width: 260 } })),
          h('div', { style: theme.inline },
            h('input', { value: authSession, onChange: (e) => setAuthSession(e.target.value), placeholder: 'grantorSessionRef', style: { ...input, width: 170 } }),
            h('input', { value: authEpoch, onChange: (e) => setAuthEpoch(e.target.value), placeholder: 'grantorEpoch', style: { ...input, width: 100 } }),
            h('input', { value: authScope, onChange: (e) => setAuthScope(e.target.value), placeholder: tr('ui.204'), style: { ...input, width: 240 } })),
          h('div', { style: theme.inline },
            h('input', { value: authTargets, onChange: (e) => setAuthTargets(e.target.value), placeholder: tr('ui.205'), style: { ...input, width: 220 } }),
            h('button', { onClick: authorize, style: primary }, tr('ui.206'))),
          h('div', { style: theme.cardHint }, tr('ui.207'))),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, tr('ui.208')),
          h('div', { style: theme.cardHint }, tr('ui.209')),
          h('div', { style: theme.inline }, h('button', { onClick: () => load('governance'), style: btn }, tr('ui.210'))),
          h('div', { style: { ...theme.cardTitle, marginTop: 8 } }, tr('ui.211')),
          expressions === null ? h('div', { style: theme.hint }, loadingHint(tr('ui.212'))) : null,
          ((expressions && expressions.expressions) || []).map((x) => h('div', { key: 'expression-' + x.id, style: row },
            h('div', { style: theme.meta },
              h('span', { style: theme.mono }, String(x.id || '')),
              badge(x.subjectExpression || '—', 'Info'),
              badge(x.action || '', 'Muted'),
              badge(x.status || '', x.status === 'active' ? 'Ok' : 'Muted'),
              h('span', null, x.requestedAt ? new Date(x.requestedAt).toLocaleString() : '')),
            h('div', { style: theme.bodyText }, tr('gov.aiExpressedPrefix') + (x.subjectExpression || '—') + tr('gov.actionMid') + (x.action || '—') + tr('gov.statusMid') + (x.status || '—')),
            h('details', null,
              h('summary', { style: theme.detailsSummary }, tr('ui.213')),
              h('pre', { style: theme.pre }, JSON.stringify(x, null, 2))))),
          (expressions && (expressions.expressions || []).length === 0) ? h('div', { style: theme.empty }, tr('ui.214')) : null,
          h('div', { style: { ...theme.cardTitle, marginTop: 8 } }, tr('ui.215')),
          ((expressions && expressions.authorizations) || []).map((x) => h('div', { key: 'authorization-' + x.id, style: row },
            h('div', { style: theme.meta },
              h('span', { style: theme.mono }, String(x.id || '')),
              badge(x.decisionCode || '', 'Info'),
              badge(x.action || '', 'Muted'),
              badge(x.status || '', x.status === 'active' ? 'Ok' : 'Muted'),
              h('span', null, x.grantedAt ? new Date(x.grantedAt).toLocaleString() : '')),
            h('div', { style: theme.bodyText }, tr('gov.actionPrefix') + (x.action || '—') + tr('gov.decisionMid') + (x.decisionCode || '—') + tr('gov.statusMid') + (x.status || '—') + tr('gov.sessionMid') + (x.grantorSessionRef || '—') + tr('gov.epochMid') + (x.grantorEpoch !== null && x.grantorEpoch !== undefined ? x.grantorEpoch : '—')),
            h('details', null,
              h('summary', { style: theme.detailsSummary }, tr('ui.213')),
              h('pre', { style: theme.pre }, JSON.stringify(x, null, 2))))),
          (expressions && (expressions.authorizations || []).length === 0) ? h('div', { style: theme.empty }, tr('ui.216')) : null),
        h('div', { style: theme.card },
          h('div', { style: theme.cardHint }, tr('ui.217'))));

      const quietSettings = settingsView && settingsView.quietOrganize ? settingsView.quietOrganize : null;
      const quietOn = Boolean(quietSettings && quietSettings.enabled === true);
      const quietNoticeSeen = Boolean(quietSettings && quietSettings.noticeSeen === true);
      const renderMore = () => h('section', null,
        h('h2', { style: theme.sectionTitle }, tr('tab.more')),
        h('p', { style: theme.pageLead }, tr('ui.218')),
        h('div', { style: theme.card, 'data-dsh-part': 'life-quiet-organize' },
          h('div', { style: theme.cardTitle }, tr('ui.219')),
          quietSettings && quietNoticeSeen !== true
            ? h('div', { style: theme.notice },
              h('div', null, tr('ui.109')),
              h('div', { style: theme.inline },
                h('button', { onClick: () => run('/api/settings/quiet-organize', { enabled: true, acknowledgeNotice: true }), style: primary }, tr('ui.110')),
                h('button', { onClick: () => run('/api/settings/quiet-organize', { enabled: false }), style: btn }, tr('ui.111'))))
            : null,
          h('div', { style: theme.inline },
            // Only turning it ON is gated by the notice; a switch that is
            // already on stays operable so "可关" holds before acknowledgement.
            h('button', { onClick: () => run('/api/settings/quiet-organize', { enabled: !quietOn }), style: btn, disabled: Boolean(quietSettings) && !quietNoticeSeen && !quietOn }, quietOn ? tr('ui.220') : tr('ui.110')),
            h('button', { onClick: () => run('/api/settings/quiet-organize', { enabled: false }), style: btn }, tr('ui.111')),
            h('button', { onClick: () => run('/api/sleep/dry-run', {}), style: btn }, tr('ui.221')),
            h('button', { onClick: () => run('/api/sleep/run', {}), style: btn }, tr('ui.222')),
            h('button', { onClick: () => run('/api/embeddings/rebuild', {}), style: btn }, tr('ui.223'))),
          h('div', { style: theme.cardHint }, tr('ui.224')),
          h('div', { style: theme.hint }, tr('quiet.semanticPrefix') + (observability && observability.embed && observability.embed.coverage !== null && observability.embed.coverage !== undefined ? Math.round(Number(observability.embed.coverage) * 100) + '%' : tr('ui.015'))
            + (observability && observability.embed ? tr('more.semanticModelMid') + (observability.embed.model || tr('ui.015')) + tr('more.semanticDimMid') + (observability.embed.dim === null || observability.embed.dim === undefined ? tr('ui.015') : observability.embed.dim) + ' · ' + embedText(observability.embed.status) : '')),
          h('div', { style: theme.inline },
            h('button', { onClick: () => run('/api/settings/embed', { enabled: !(observability && observability.embed && observability.embed.enabled !== false) }), style: btn }, observability && observability.embed && observability.embed.enabled === false ? tr('ui.225') : tr('ui.226'))),
          h('div', { style: theme.inline },
            h('span', null, tr('ui.227')),
            h('button', { onClick: () => run('/api/settings/turn-tail', { mode: 'silent' }), style: btn }, tr('ui.228')),
            h('button', { onClick: () => run('/api/settings/turn-tail', { mode: 'transparent' }), style: btn }, tr('ui.229')),
            h('button', { onClick: () => run('/api/settings/turn-tail', { mode: 'off' }), style: btn }, tr('common.close')))),
        // FR-41 / audit v1.0 UX P2-7: show the context switches and the same
        // one-time auto-tag notice as 3210. Acknowledging uses the existing
        // endpoint; full editing stays on the 3210 page.
        (function () {
          const ctx = settingsView && settingsView.context ? settingsView.context : null;
          const on = Boolean(ctx && ctx.enabled === true);
          const autotagOn = Boolean(ctx && ctx.autotag === true);
          const noticeSeen = Boolean(ctx && ctx.noticeSeen === true);
          return h('div', { style: theme.card, 'data-dsh-part': 'life-context' },
            h('div', { style: theme.cardTitle }, tr('ui.230')),
            ctx
              ? h('div', { style: theme.hint },
                tr('more.contextActivationPrefix') + (on ? tr('ui.095') : tr('ui.096'))
                + tr('more.autotagMid') + (autotagOn ? tr('ui.095') : tr('ui.096'))
                + (noticeSeen ? '' : tr('ui.231')))
              : h('div', { style: theme.hint }, tr('ui.232')),
            autotagOn && noticeSeen !== true
              ? h('div', { style: theme.notice },
                h('div', null, tr('ui.233')),
                h('div', { style: theme.inline },
                  h('button', { onClick: () => run('/api/settings/context', { acknowledgeNotice: true }), style: primary }, tr('ui.234')),
                  h('button', { onClick: () => run('/api/settings/context', { autotag: false }), style: btn }, tr('ui.235'))))
              : null,
            h('div', { style: theme.cardHint }, tr('ui.236')));
        })(),
        // FR-56: read-only background process model selection. Editing stays
        // on the 3210 settings page; this panel never writes model config.
        (function () {
          const model = observability && observability.model ? observability.model : null;
          let line = tr('ui.015');
          if (model) {
            line = tr('ui.338', { current: model.current || tr('ui.015') });
            if (model.current === 'follow-main' && model.resolved) {
              line += tr('ui.339', { provider: model.resolved.provider, model: model.resolved.model });
            }
            if (model.invalid === true) line += ' · ' + tr('ui.340');
          }
          return h('div', { style: theme.card, 'data-dsh-part': 'life-background-model' },
            h('div', { style: theme.cardTitle }, tr('ui.337')),
            h('div', { style: theme.hint }, line),
            h('div', { style: theme.cardHint }, tr('ui.341')));
        })(),
        // v2.1.1 FR-63: process model switch + one-time disclosure state is
        // display-only in this panel. The data-free probe stays owner-explicit
        // on the local 3210 page; this panel never writes or calls.
        (function () {
          const pm = settingsView && settingsView.processModel ? settingsView.processModel : null;
          if (!pm) return null;
          const target = (pm.provider && pm.model) ? (pm.provider + '/' + pm.model) : tr('ui.015');
          return h('div', { style: theme.card, 'data-dsh-part': 'life-process-model' },
            h('div', { style: theme.cardTitle }, tr('ui.342')),
            h('div', { style: theme.hint }, tr('ui.343', {
              state: pm.enabled === true ? tr('ui.345') : tr('ui.346'),
              notice: pm.noticeSeen === true ? tr('ui.347') : tr('ui.348'),
              target: target,
            })),
            h('div', { style: theme.cardHint }, tr('ui.344')));
        })(),
        extras === null
          ? h('div', { style: theme.hint }, loadingHint(tr('ui.237')))
          : h('div', null,
            h('div', { style: theme.card },
              h('div', { style: theme.cardTitle }, tr('ui.238')),
              (extras.prospective || []).map((x) => h('div', { key: x.id, style: row },
                h('div', { style: theme.meta }, badge(x.status || '', 'Muted'), h('span', null, x.due_at ? new Date(x.due_at).toLocaleString() : '')),
                h('div', { style: theme.bodyText }, x.content))),
              (extras.prospective || []).length === 0 ? h('div', { style: theme.empty }, tr('ui.239')) : null),
            h('div', { style: theme.card },
              h('div', { style: theme.cardTitle }, tr('ui.240')),
              (extras.decisions || []).filter((x) => x && x.provenance !== 'process:workspace').map((x) => h('div', { key: x.id, style: row },
                h('div', { style: theme.meta }, badge(x.status || '', 'Muted'), h('span', null, new Date(x.created_at).toLocaleString())),
                h('div', { style: theme.bodyText }, x.question),
                h('button', { onClick: () => run('/api/decision/status', { id: x.id, status: 'resolved', context: 'resolved from panel' }), style: btn }, tr('ui.241')))),
              (extras.decisions || []).filter((x) => x && x.provenance !== 'process:workspace').length === 0 ? h('div', { style: theme.empty }, tr('ui.242')) : null),
            h('div', { style: theme.card },
              h('div', { style: theme.cardTitle }, tr('ui.243')),
              h('div', { style: theme.cardHint }, tr('ui.244')),
              h('div', { style: theme.inline },
                h('input', {
                  value: noteText, 'aria-label': tr('ui.245'), placeholder: tr('ui.246'),
                  style: { ...input, flex: 1, minWidth: 'min(200px, 100%)' },
                  onChange: (e) => setNoteText(e && e.target ? e.target.value : ''),
                  onKeyDown: (e) => { if (e && e.key === 'Enter') { if (e.preventDefault) e.preventDefault(); addNote(); } },
                }),
                h('button', { onClick: addNote, disabled: noteSaving, style: btn }, noteSaving ? tr('ui.247') : tr('ui.248'))),
              (extras.sandbox || []).map((x) => h('div', { key: x.id, style: row },
                h('div', { style: theme.meta }, badge(x.kind || '', 'Muted'), badge(x.status || '', 'Muted')),
                h('div', { style: theme.bodyText }, x.content),
                confirmDelete === 'sandbox:' + String(x.id || '')
                  ? [
                    h('button', { key: 'confirm', onClick: () => { setConfirmDelete(null); run('/api/sandbox/delete', { id: x.id }) }, style: danger }, tr('ui.160')),
                    h('button', { key: 'cancel', onClick: () => setConfirmDelete(null), style: btn }, tr('common.cancel')),
                  ]
                  : h('button', { onClick: () => setConfirmDelete('sandbox:' + String(x.id || '')), style: btn }, tr('common.delete')))),
              (extras.sandbox || []).length === 0 ? h('div', { style: theme.empty }, tr('ui.249')) : null),
            h('div', { style: theme.card },
              h('div', { style: theme.cardTitle }, tr('ui.250'), ' ', h('span', { style: { ...theme.badge, ...theme.badgeMuted } }, tr('ui.335'))),
              (extras.habits || []).map((x) => h('div', { key: x.id, style: row },
                h('div', { style: theme.meta },
                  h('span', null, x.evidenceState && x.evidenceState !== 'active'
                    ? tr('ui.336')
                    : `${x.cue ?? ''} → ${x.action ?? ''}`),
                  h('span', null, x.result
                    ? tr('ui.333', { outcome: x.result.outcome, n: x.result.evidenceCount })
                    : tr('ui.334'))))),
              (extras.habits || []).length === 0 ? h('div', { style: theme.empty }, tr('ui.253')) : null),
            h('div', { style: theme.card },
              h('div', { style: theme.cardTitle }, tr('ui.254')),
              h('div', { style: theme.cardHint }, tr('ui.255')),
              (extras.audit || []).slice(0, 10).map((x) => h('div', { key: x.id, style: row },
                h('div', { style: theme.meta }, h('span', { style: theme.mono }, x.event), h('span', null, new Date(x.created_at).toLocaleString())),
                h('details', null,
                  h('summary', { style: theme.detailsSummary }, tr('ui.213')),
                  h('pre', { style: theme.pre }, String(x.payload_json && typeof x.payload_json === 'object' ? JSON.stringify(x.payload_json, null, 2) : (x.payload_json || '')))))),
              (extras.audit || []).length === 0 ? h('div', { style: theme.empty }, tr('ui.256')) : null)));

      const renderBackup = () => h('section', null,
        h('h2', { style: theme.sectionTitle }, tr('tab.backup')),
        h('p', { style: theme.pageLead }, tr('ui.257')),
        c08Card(),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, tr('ui.258')),
          status
            ? h('details', null,
              h('summary', { style: theme.detailsSummary }, tr('ui.259')),
              h('pre', { style: theme.pre }, JSON.stringify(status.counts || {}, null, 2)))
            : null,
          h('div', { style: theme.inline },
            h('button', { onClick: () => run('/api/backup', {}), style: primary }, tr('ui.260')),
            h('button', { onClick: refreshOverview, style: btn }, tr('common.refresh')),
            h('button', { onClick: exportJson, style: btn }, tr('ui.261')),
            h('input', { type: 'file', accept: 'application/json', onChange: async (event) => { const file = event.target.files?.[0]; if (!file) return; try { await run('/api/import', JSON.parse(await file.text())); } catch (error) { setMsg(tr('msg.importFailedPrefix') + describeError(error)); } }, style: { ...input, marginTop: 4 } })),
          h('div', { style: theme.cardHint }, tr('ui.262')),
          h('div', { style: theme.inline },
            h('input', { value: verifyPath, onChange: (e) => setVerifyPath(e.target.value), placeholder: tr('ui.263'), style: { ...input, flex: 1, minWidth: 'min(200px, 100%)' } }),
            h('button', { onClick: () => run('/api/verify', { path: verifyPath }), style: btn }, tr('ui.264')))),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, tr('ui.265')),
          h('div', { style: theme.inline },
            h('input', { value: packagePath, onChange: (e) => setPackagePath(e.target.value), placeholder: tr('ui.266'), style: { ...input, width: 230 } }),
            h('input', { value: targetPath, onChange: (e) => setTargetPath(e.target.value), placeholder: tr('ui.267'), style: { ...input, width: 220 } })),
          h('div', { style: theme.inline },
            h('input', { value: ledgerPath, onChange: (e) => setLedgerPath(e.target.value), placeholder: tr('ui.268'), style: { ...input, width: 210 } }),
            h('input', { value: hwmPath, onChange: (e) => setHwmPath(e.target.value), placeholder: tr('ui.269'), style: { ...input, width: 170 } }),
            h('button', { onClick: restorePackage, style: primary }, tr('ui.270'))),
          h('div', { style: theme.inline },
            h('input', { value: restoreTargets, onChange: (e) => setRestoreTargets(e.target.value), placeholder: tr('ui.271'), style: { ...input, width: 230 } }),
            h('input', { value: restoreGuarantee, onChange: (e) => setRestoreGuarantee(e.target.value), placeholder: tr('ui.272'), style: { ...input, width: 190 } }),
            h('label', { style: { fontSize: 12, marginTop: 4, marginRight: 4, display: 'inline-flex', alignItems: 'center', gap: 4 } },
              h('input', { type: 'checkbox', checked: ackManualAnchorAudit === true, onChange: (e) => setAckManualAnchorAudit(Boolean(e.target.checked)) }),
              tr('ui.273'))),
          h('div', { style: theme.cardHint }, tr('ui.274'))),
        h('div', { style: theme.cardDanger },
          h('div', { style: theme.cardTitle }, tr('ui.275')),
          h('div', { style: theme.inline },
            h('input', { value: path, onChange: (e) => setPath(e.target.value), placeholder: tr('ui.276'), style: { ...input, width: 250 } }),
            h('input', { value: confirm, onChange: (e) => setConfirm(e.target.value), placeholder: tr('ui.277'), style: { ...input, width: 140 } }),
            h('button', { onClick: deleteInventory, style: danger }, tr('ui.278'))),
          h('div', { style: theme.inline },
            h('input', { value: deleteScope, onChange: (e) => setDeleteScope(e.target.value), placeholder: tr('ui.279'), style: { ...input, width: 250 } }),
            h('input', { value: deleteTargets, onChange: (e) => setDeleteTargets(e.target.value), placeholder: tr('ui.280'), style: { ...input, width: 190 } }),
            h('input', { value: deleteIdempotencyKey, onChange: (e) => setDeleteIdempotencyKey(e.target.value), placeholder: tr('ui.281'), style: { ...input, width: 150 } })),
          h('div', { style: theme.cardHint }, tr('ui.282'))),
        receipt ? h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, tr('ui.283')),
          h('div', { style: theme.hint }, tr('deleteReceipt.totalStatusPrefix') + receipt.status + tr('punct.parenOpen') + 'ok=' + String(receipt.ok) + tr('punct.parenClose') + (receipt.receiptId ? ' · ' + receipt.receiptId : '')),
          h('div', { style: { borderTop: '1px solid ' + TOK.line1, padding: '6px 0' } },
            h('div', { style: { fontWeight: 700, fontSize: 12 } }, tr('ui.284')),
            h('div', { style: { fontSize: 12 } }, receipt.local.deleted.length > 0 ? tr('deleteReceipt.deletedPrefix') + receipt.local.deleted.join(tr('punct.semicolon')) : tr('ui.285')),
            receipt.local.absent.length > 0 ? h('div', { style: { fontSize: 12 } }, tr('deleteReceipt.absentPrefix') + receipt.local.absent.join(tr('punct.semicolon'))) : null,
            receipt.local.failed.length > 0 ? h('div', { style: { fontSize: 12, color: TOK.warn } }, tr('deleteReceipt.failedPrefix') + receipt.local.failed.join(tr('punct.semicolon'))) : null,
            receipt.local.kept.length > 0 ? h('div', { style: { fontSize: 12 } }, tr('deleteReceipt.keptPrefix') + receipt.local.kept.join(tr('punct.semicolon'))) : null),
          h('div', { style: { borderTop: '1px solid ' + TOK.line1, padding: '6px 0' } },
            h('div', { style: { fontWeight: 700, fontSize: 12 } }, tr('ui.286')),
            h('div', { style: { fontSize: 12 } }, tr('deleteReceipt.physStatusPrefix') + receipt.physical.state + (receipt.physical.bytesReclaimed !== null ? tr('deleteReceipt.reclaimedMid') + receipt.physical.bytesReclaimed : '')),
            h('div', { style: { fontSize: 12 } }, receipt.physical.walShm),
            receipt.physical.remaining.length > 0 ? h('div', { style: { fontSize: 12 } }, tr('deleteReceipt.remainingPrefix') + receipt.physical.remaining.join(tr('punct.semicolon'))) : null),
          h('div', { style: { borderTop: '1px solid ' + TOK.line1, padding: '6px 0' } },
            h('div', { style: { fontWeight: 700, fontSize: 12 } }, tr('ui.287')),
            receipt.uncontrolled.length > 0
              ? h('div', { style: { fontSize: 12 } }, receipt.uncontrolled.map((x) => x.label + (x.reason ? tr('punct.parenOpen') + x.reason + tr('punct.parenClose') : '')).join(tr('punct.semicolon')))
              : h('div', { style: { fontSize: 12 } }, tr('ui.288')),
            h('div', { style: { fontSize: 12, opacity: 0.85 } }, receipt.claim)),
          receipt.failures.length > 0 ? h('div', { style: { fontSize: 12, color: TOK.warn } }, tr('deleteReceipt.failuresPrefix') + receipt.failures.map((x) => (x && (x.code || x.message)) ? String(x.code || x.message) : String(x)).join(tr('punct.semicolon'))) : null,
          receipt.warnings.length > 0 ? h('div', { style: { fontSize: 12, opacity: 0.8 } }, tr('deleteReceipt.warningsPrefix') + receipt.warnings.map((x) => (x && (x.code || x.message)) ? String(x.code || x.message) : String(x)).join(tr('punct.semicolon'))) : null,
          h('details', null,
            h('summary', { style: theme.detailsSummary }, tr('ui.289')),
            h('pre', { style: theme.pre }, JSON.stringify(receipt.raw, null, 2)))) : null);

      // FR-47 / audit v1.0 UX P2-7: 资料 panel — read-only list + FTS search.
      // Collapsed when there is no data; never offers edit/delete here (those
      // stay on the local 3210 page and need their own auth).
      const renderDocs = () => {
        const items = docsView && Array.isArray(docsView.items) ? docsView.items : [];
        const hasData = docsView !== null && items.length > 0;
        const searchItems = docsSearch && Array.isArray(docsSearch.items) ? docsSearch.items : [];
        return h('section', null,
          h('h2', { style: theme.sectionTitle }, tr('docs.origin.other')),
          h('p', { style: theme.pageLead }, tr('ui.290')),
          h('div', { style: theme.card, 'data-dsh-part': 'life-docs-search' },
            h('div', { style: theme.cardTitle }, tr('ui.291')),
            h('div', { style: theme.inline },
              h('input', {
                value: docsQuery, 'aria-label': tr('ui.291'), placeholder: tr('ui.292'),
                style: { ...input, flex: 1, minWidth: 'min(180px, 100%)' },
                onChange: (e) => setDocsQuery(e && e.target ? e.target.value : ''),
                onKeyDown: (e) => { if (e && e.key === 'Enter') { if (e.preventDefault) e.preventDefault(); searchDocs(); } },
              }),
              h('button', { onClick: searchDocs, style: btn }, tr('common.search')),
              h('button', { onClick: () => { setDocsQuery(''); setDocsSearch(null); setDocsSearchNote(''); }, style: btn }, tr('ui.252'))),
            docsSearchNote ? h('div', { style: theme.hint, role: 'status' }, docsSearchNote) : null,
            docsSearch
              ? (searchItems.length > 0
                ? searchItems.map((item) => h('div', { key: 'doc-hit-' + String(item.id || ''), style: row },
                  h('div', { style: theme.meta },
                    h('span', null, String(item.title || tr('ui.293'))),
                    h('span', null, 'v' + String(item.currentVersion !== undefined && item.currentVersion !== null ? item.currentVersion : '?')
                      + ' · ' + (item.updatedAt ? new Date(item.updatedAt).toLocaleString() : tr('ui.294'))
                      + ' · ' + docOriginLabel(item.originType))),
                  h('div', { style: theme.bodyText }, String(item.snippet || tr('ui.295')))))
                : h('div', { style: theme.empty }, tr('ui.296')))
              : null),
          h('details', { style: theme.card, 'data-dsh-part': 'life-docs', open: hasData ? true : undefined },
            h('summary', { style: theme.cardTitle }, tr('docs.list.title') + (docsView === null ? '' : (hasData ? ' · ' + items.length + tr('docs.list.items') : tr('ui.090')))),
            docsView === null
              ? h('div', { style: theme.hint }, loadingHint(tr('ui.297')))
              : (hasData
                ? items.map((item) => h('div', { key: 'doc-' + String(item.id || ''), style: row },
                  h('div', { style: theme.meta },
                    h('span', null, String(item.title || tr('ui.293'))),
                    badge(docStatusLabel(item.status), 'Muted')),
                  h('div', { style: theme.hint },
                    'v' + String(item.currentVersion !== undefined && item.currentVersion !== null ? item.currentVersion : '?')
                    + ' · ' + (item.updatedAt ? new Date(item.updatedAt).toLocaleString() : tr('ui.294'))
                    + ' · ' + docOriginLabel(item.originType))))
                : h('div', { style: theme.empty }, tr('ui.298')))));
      };

      const bodies = {
        overview: renderOverview,
        memories: renderMemories,
        timeline: renderTimeline,
        candidates: renderCandidates,
        governance: renderGovernance,
        docs: renderDocs,
        more: renderMore,
        backup: renderBackup,
      };
      const activeBody = token
        ? (bodies[tab] || renderOverview)()
        : h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, tr('ui.299')),
          h('div', { style: theme.hint }, tr('ui.300')));

      const footer = h('footer', { style: theme.pageFooter },
        h('details', null,
          h('summary', { style: theme.detailsSummary }, tr('ui.301')),
          h('div', { style: theme.hint },
            h('div', null, h('span', { style: theme.glossaryTerm }, tr('ui.302')), tr('ui.303')),
            h('div', null, h('span', { style: theme.glossaryTerm }, tr('ui.304')), tr('ui.305')),
            h('div', null, h('span', { style: theme.glossaryTerm }, tr('ui.306')), tr('ui.307')),
            h('div', null, h('span', { style: theme.glossaryTerm }, 'epoch'), tr('ui.308')),
            h('div', null, h('span', { style: theme.glossaryTerm }, tr('ui.309')), tr('ui.310')))),
        h('details', null,
          h('summary', { style: theme.detailsSummary }, tr('ui.311')),
          h('div', { style: theme.hint },
            h('div', null, tr('ui.312')),
            h('div', null, tr('ui.313')),
            h('div', null, tr('ui.314')),
            h('div', null, tr('ui.315')),
            h('div', null, tr('ui.316')),
            h('div', null, tr('ui.317')),
            h('div', null, tr('ui.318')))));

      return h('div', { style: theme.page, 'data-dsh-plugin': '@local/dsh-life-bundle', 'data-dsh-part': 'life-page' },
        h('style', { 'data-dsh-part': 'life-panel-css' }, LIFE_PANEL_CSS),
        header,
        h('div', { style: theme.pageBody },
          nav,
          h('main', { style: theme.content, role: 'tabpanel', id: 'life-panel', 'aria-labelledby': 'life-tab-' + tab, 'aria-label': tr('app.title') },
            pairBar,
            activeBody,
            h('div', { style: theme.msg }, msg))),
        footer);
    }

    // Compact settings card (DSH settings section + plugin bundle config):
    // pairing, address and the entry point only; no data panels live here.
    function LifeSettingsCard() {
      const pairing = useTokenPairing();
      const primary = { ...btn, ...theme.btnPrimary };
      React.useEffect(() => { if (pairing.token) pairing.connect(pairing.token, true); else pairing.autoPair(true); }, []);
      useOneShotMessage(pairing.msg, pairing.setMsg);
      return h('div', { style: box, 'data-dsh-part': 'life-settings' },
        h('div', { style: theme.brandRow },
          h('div', { style: theme.brandMark }, tr('ui.075')),
          h('div', null,
            h('div', { style: theme.cardTitle }, tr('app.title')),
            h('div', { style: theme.subtitle }, tr('ui.319')))),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, tr('ui.320')),
          h('div', { style: theme.inline },
            h('input', { value: pairing.baseInput, onChange: (e) => pairing.setBaseInput(e.target.value), placeholder: tr('settings.baseDefaultPrefix') + DEFAULT_BASE + tr('punct.parenClose'), style: { ...input, flex: 1, minWidth: 'min(220px, 100%)' } }),
            h('button', { onClick: pairing.saveBase, style: btn }, tr('ui.321'))),
          h('div', { style: theme.cardHint }, tr('settings.loopbackPrefix') + DEFAULT_BASE + tr('settings.loopbackSuffix'))),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, tr('ui.322')),
          h('div', { style: { ...theme.inline, marginBottom: 6 } },
            h('span', { style: { ...theme.pill, ...(pairing.token ? (pairing.status ? theme.pillOn : theme.pillOff) : theme.pillOff) } },
              h('span', { 'aria-hidden': 'true', style: { width: 6, height: 6, borderRadius: '50%', background: 'currentColor', display: 'inline-block', flex: '0 0 auto' } }),
              pairing.token ? (pairing.status ? tr('ui.323') : tr('status.connecting')) : tr('ui.324')),
            h('span', { style: { fontSize: 12, opacity: 0.8 } },
              pairing.token ? tr('ui.325') : tr('ui.326'))),
          pairing.token
            ? h('div', { style: theme.inline },
              h('span', { style: { flex: 1, minWidth: 'min(200px, 100%)', fontSize: 12 } }, tr('ui.078')),
              h('button', { onClick: pairing.unpair, style: btn }, tr('ui.079')))
            : h('div', null,
              h('div', { style: theme.inline },
                h('button', { onClick: () => pairing.autoPair(false), style: primary }, tr('ui.327')),
                h('input', { type: 'password', value: pairing.tokenInput, onChange: (e) => pairing.setTokenInput(e.target.value), placeholder: tr('ui.328'), style: { ...input, flex: 1, minWidth: 'min(180px, 100%)' } }),
                h('button', { onClick: pairing.pair, style: btn }, tr('ui.329')))),
          h('div', { style: theme.cardHint }, tr('settings.autoPairHintPrefix') + DEFAULT_BASE + tr('settings.autoPairHintSuffix'))),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, tr('ui.330')),
          h('div', { style: theme.cardHint }, tr('ui.331')),
          h('button', { onClick: () => navigate.open(), style: primary }, tr('ui.332'))),
        h('div', { style: theme.msg }, pairing.msg));
    }

    return {
      inject: ['slots', 'layout', 'locale'],
      apply(ctx) {
        // FR-50 / Q5: register the panel dictionary under the shared namespace
        // `life` and bind its translate function. A host without a locale
        // service keeps working with the embedded zh literals.
        let offLocale = null;
        try {
          if (ctx && ctx.locale && typeof ctx.locale.register === 'function') {
            offLocale = ctx.locale.register('life', LIFE_MESSAGES);
            if (typeof ctx.locale.bind === 'function') lifeTranslate = ctx.locale.bind('life');
          }
        } catch (error) { lifeTranslate = null; offLocale = null; }
        const selectPanel = (id) => {
          try {
            const layout = (ctx && ctx.layout) || (ctx && typeof ctx.get === 'function' ? ctx.get('layout') : null);
            if (layout && typeof layout.selectPanel === 'function') layout.selectPanel(id);
          } catch (error) { /* layout unavailable: the sidebar entry still opens the page */ }
        };
        navigate = { open: () => selectPanel(PANEL_ID), close: () => selectPanel(null) };
        // Full page: its own sidebar entry (main slot keyed by the panel id).
        const offPage = ctx.slots.inject('main', () => ctx.slots.inject('sidebar.panellist', () => {
          const disposeMain = ctx.slots.register({ name: 'main', key: PANEL_ID, order: 1 }, LifePage);
          let disposeSide;
          try {
            disposeSide = ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 32, label: tr('app.title') }, LifeSidebarIcon);
          } catch (error) {
            disposeMain();
            throw error;
          }
          return () => { disposeSide(); disposeMain(); };
        }));
        // Settings: compact card only (no data panels).
        const offSettings = ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: PANEL_ID, order: 90, label: tr('app.title'),
        }, LifeSettingsCard));
        // Plugin bundle config page keeps opening the same compact settings card.
        const offBundle = ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config', key: '@local/dsh-life-bundle', order: 1,
        }, LifeSettingsCard));
        // FR-23 turn memory bar. An older host without the slot must not break
        // the panel: registration is optional and failure is non-fatal.
        let offTurnTail = null;
        try {
          // session-scoped slot: the framework already hands the component
          // `sessionId` (SessionStandardProps) together with the owner props
          // { turn, seq, openFile }; no custom inject face is needed.
          offTurnTail = ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
            name: 'conversation.chat.turnTail', id: 'life-turn-tail', order: 30,
          }, LifeTurnTail));
        } catch (error) { offTurnTail = null; }
        // v2.60.0: session memory mode (long/work/all) in the composer's model
        // menu — right beside reasoning effort and the model options. An older
        // host without these slots must not break the panel.
        let offMemoryModeOption = null;
        let offMemoryModePane = null;
        try {
          offMemoryModeOption = ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
            name: 'conversation.input.model.options', id: 'life-memory-mode', order: 40,
          }, LifeMemoryModeOption));
        } catch (error) { offMemoryModeOption = null; }
        try {
          offMemoryModePane = ctx.slots.inject('conversation.input.model.pane', () => ctx.slots.register({
            name: 'conversation.input.model.pane', key: 'life-memory-mode',
          }, LifeMemoryModePane));
        } catch (error) { offMemoryModePane = null; }
        return () => {
          for (const dispose of [offBundle, offSettings, offPage, offTurnTail, offMemoryModeOption, offMemoryModePane]) {
            try { if (typeof dispose === 'function') dispose(); } catch (error) { /* already disposed */ }
          }
          try { if (typeof offLocale === 'function') offLocale(); } catch (error) { /* already disposed */ }
          lifeTranslate = null;
        };
      },
    };
  },
});
