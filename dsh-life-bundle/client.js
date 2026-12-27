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
    function isOneShotMessage(text) {
      const value = String(text || '');
      if (value.charAt(0) === '{') return true; // raw JSON receipt from run()
      return /^(已(自动配对并连接|配对并连接|连接本地|保存本地服务地址|解除配对|保存记忆|添加沙箱注记|生成授权|导出|复制|开始重建|生成)|删除回执已生成)/.test(value);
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
      { id: 'overview', key: 'tab.overview', label: '概览', icon: '◎' },
      { id: 'memories', key: 'tab.memories', label: '记忆', icon: '≡' },
      { id: 'timeline', key: 'tab.timeline', label: '时间线', icon: '◷' },
      { id: 'candidates', key: 'tab.candidates', label: '候选审核', icon: '✓' },
      { id: 'governance', key: 'tab.governance', label: '治理', icon: '⚖' },
      // FR-47 / audit v1.0 UX P2-7: read-only 资料 entry (documents never join
      // recall; this panel can list and FTS-search them, never edit them).
      { id: 'docs', key: 'tab.docs', label: '资料', icon: '▤' },
      { id: 'more', key: 'tab.more', label: '更多', icon: '…' },
      { id: 'backup', key: 'tab.backup', label: '备份与恢复', icon: '⇄' },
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
        'a11y.tablistLabel': '生命记忆导航',
        'a11y.closeDialog': '关闭对话框',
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
        'a11y.tablistLabel': 'Life Memory navigation',
        'a11y.closeDialog': 'Close dialog',
      },
    };
    // Bound by apply() through ctx.locale.bind('life'); before mount or when
    // the host has no locale service, `tr` falls back to the zh literal.
    let lifeTranslate = null;
    function tr(key, fallback) {
      try {
        if (lifeTranslate) {
          const value = lifeTranslate(key);
          if (typeof value === 'string' && value.length > 0 && value !== key) return value;
        }
      } catch (error) { /* fall back to the literal */ }
      return fallback === undefined ? '' : fallback;
    }
    // Inline design tokens (no external CSS / fonts: the panel must work
    // offline and inherit the DSH theme through --dsw-alias-* variables).
    const theme = {
      panel: {
        border: '1px solid var(--dsw-alias-border, #d9dee7)', borderRadius: 14, padding: 16, margin: '8px 0',
        background: 'var(--dsw-alias-bg-secondary, transparent)',
        boxShadow: '0 1px 2px rgba(15,23,42,.05), 0 10px 28px rgba(15,23,42,.06)',
        color: 'var(--dsw-alias-text, inherit)', fontSize: 13, lineHeight: 1.55,
      },
      // ---- full page shell (DSH main panel) ----
      // The DSH main slot is a fixed-height host with overflow:hidden. The page
      // must therefore fill exactly 100% height and never grow: it scrolls
      // INSIDE <main> (and inside <nav>/<footer> when those get long).
      page: {
        display: 'flex', flexDirection: 'column', height: '100%', maxHeight: '100%', minHeight: 0,
        width: '100%', maxWidth: '100%', overflow: 'hidden', boxSizing: 'border-box',
        background: 'var(--dsw-alias-bg-primary, transparent)', color: 'var(--dsw-alias-text, inherit)',
        fontSize: 13, lineHeight: 1.55,
      },
      pageHeader: {
        display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10, padding: '12px 18px',
        flex: '0 0 auto', minWidth: 0, maxWidth: '100%', boxSizing: 'border-box',
        borderBottom: '1px solid var(--dsw-alias-border, #e2e8f0)',
      },
      pageBody: {
        display: 'flex', flex: '1 1 auto', alignItems: 'stretch', minHeight: 0,
        minWidth: 0, maxWidth: '100%', overflow: 'hidden', boxSizing: 'border-box',
      },
      nav: {
        width: 172, maxWidth: '100%', flex: '0 0 auto', padding: '12px 8px', boxSizing: 'border-box',
        borderRight: '1px solid var(--dsw-alias-border, #e2e8f0)',
        display: 'flex', flexDirection: 'column', gap: 2,
        overflowY: 'auto', overflowX: 'hidden', minHeight: 0,
      },
      navHint: { fontSize: 10.5, opacity: 0.62, lineHeight: 1.55, padding: '10px 10px 0', overflowWrap: 'anywhere', wordBreak: 'break-word' },
      // <main>: the single vertical scroll area of the page. Long ids / paths /
      // JSON / evidence lists wrap instead of pushing the page sideways.
      content: {
        flex: '1 1 auto', minWidth: 0, minHeight: 0,
        overflowY: 'auto', overflowX: 'hidden',
        padding: '18px 22px 36px', maxWidth: 1000, boxSizing: 'border-box',
        overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      sectionTitle: { margin: '0 0 4px', fontSize: 15, fontWeight: 700, letterSpacing: '.01em' },
      pageLead: { fontSize: 12.5, opacity: 0.8, lineHeight: 1.65, margin: '0 0 12px', overflowWrap: 'anywhere', wordBreak: 'break-word' },
      pill: {
        display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11, fontWeight: 600,
        padding: '2px 9px', borderRadius: 999, maxWidth: '100%', whiteSpace: 'normal',
        overflowWrap: 'anywhere', wordBreak: 'break-word',
        border: '1px solid var(--dsw-alias-border, #d9dee7)',
      },
      pillOn: { color: 'var(--dsw-alias-text-success, #15803d)', borderColor: 'var(--dsw-alias-text-success, #15803d)' },
      pillOff: { color: 'var(--dsw-alias-text-warning, #b45309)', borderColor: 'var(--dsw-alias-text-warning, #b45309)' },
      pairBar: {
        border: '1px solid var(--dsw-alias-border, #d9dee7)', borderRadius: 12, padding: '8px 12px',
        margin: '0 0 12px', background: 'var(--dsw-alias-bg-secondary, rgba(127,127,127,.04))',
        minWidth: 0, maxWidth: '100%', boxSizing: 'border-box', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      pageFooter: {
        borderTop: '1px solid var(--dsw-alias-border, #e2e8f0)', padding: '10px 18px 18px',
        display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12,
        flex: '0 0 auto', minWidth: 0, maxWidth: '100%', maxHeight: '50%', boxSizing: 'border-box',
        overflowY: 'auto', overflowX: 'hidden', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      detailsSummary: { cursor: 'pointer', fontSize: 12, fontWeight: 600, opacity: 0.88, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      glossaryTerm: { fontWeight: 700, marginRight: 4 },
      header: { paddingBottom: 10, borderBottom: '1px solid var(--dsw-alias-border, #e2e8f0)', marginBottom: 10 },
      brandRow: { display: 'flex', alignItems: 'center', gap: 10 },
      brandMark: {
        width: 34, height: 34, borderRadius: 10, flex: '0 0 auto',
        background: 'linear-gradient(135deg, var(--dsw-alias-brand-primary, #2563eb), #8b5cf6)',
        color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700, fontSize: 16,
      },
      title: { margin: '0 0 2px', fontSize: 16, fontWeight: 700, letterSpacing: '.01em', overflowWrap: 'anywhere', wordBreak: 'break-word' },
      subtitle: { fontSize: 11.5, opacity: 0.72, lineHeight: 1.5, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      summary: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 8, marginTop: 10 },
      stat: {
        border: '1px solid var(--dsw-alias-border, #e2e8f0)', borderRadius: 10, padding: '6px 9px',
        background: 'var(--dsw-alias-bg-primary, rgba(127,127,127,.05))', minWidth: 0,
      },
      statWarn: { borderColor: 'var(--dsw-alias-text-warning, #d97706)', background: 'rgba(217,119,6,.08)' },
      statLabel: { fontSize: 10.5, opacity: 0.65, letterSpacing: '.04em', textTransform: 'uppercase' },
      statValue: { fontSize: 12.5, fontWeight: 600, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      card: {
        border: '1px solid var(--dsw-alias-border, #d9dee7)', borderRadius: 12, padding: '10px 12px',
        margin: '10px 0', background: 'var(--dsw-alias-bg-primary, transparent)',
        minWidth: 0, maxWidth: '100%', boxSizing: 'border-box', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      cardDanger: {
        border: '1px solid var(--dsw-alias-text-danger, #dc2626)', borderRadius: 12, padding: '10px 12px',
        margin: '10px 0', background: 'var(--dsw-alias-bg-primary, transparent)',
        minWidth: 0, maxWidth: '100%', boxSizing: 'border-box', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      cardTitle: { fontWeight: 700, marginBottom: 6, fontSize: 13 },
      cardHint: { fontSize: 11.5, opacity: 0.78, lineHeight: 1.6, marginTop: 4, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      row: {
        borderTop: '1px solid var(--dsw-alias-border, #e5e9ef)', padding: '8px 0', fontSize: 12, lineHeight: 1.6,
        minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      meta: {
        opacity: 0.68, fontSize: 11.5, display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center',
        marginBottom: 2, minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      // Text block for one memory / diary / reflection value (formerly the
      // duplicate `content` key that shadowed the <main> style above).
      bodyText: { fontSize: 13, whiteSpace: 'pre-wrap', maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word' },
      mono: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 11.5,
        maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      badge: {
        display: 'inline-block', fontSize: 10.5, fontWeight: 700, padding: '1px 7px', borderRadius: 999,
        border: '1px solid transparent', background: 'rgba(127,127,127,.12)', whiteSpace: 'normal',
        maxWidth: '100%', lineHeight: 1.45, overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      badgeOk: { color: 'var(--dsw-alias-text-success, #15803d)', background: 'rgba(21,128,61,.12)' },
      badgeWarn: { color: 'var(--dsw-alias-text-warning, #b45309)', background: 'rgba(180,83,9,.12)' },
      badgeDanger: { color: 'var(--dsw-alias-text-danger, #b91c1c)', background: 'rgba(185,28,28,.12)' },
      badgeInfo: { color: 'var(--dsw-alias-text-info, #0369a1)', background: 'rgba(3,105,161,.12)' },
      badgeMuted: { color: 'inherit', opacity: 0.72, background: 'rgba(127,127,127,.1)' },
      // Vertical navigation items (the sidebar of the page).
      tab: {
        appearance: 'none', display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left',
        padding: '7px 10px', borderRadius: 9, border: '1px solid transparent', background: 'transparent',
        color: 'inherit', font: 'inherit', fontSize: 12.5, fontWeight: 600, cursor: 'pointer',
      },
      tabActive: {
        appearance: 'none', display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left',
        padding: '7px 10px', borderRadius: 9,
        border: '1px solid var(--dsw-alias-brand-primary, #2563eb)',
        background: 'var(--dsw-alias-brand-primary, #2563eb)', color: '#fff', font: 'inherit',
        fontSize: 12.5, fontWeight: 700, cursor: 'pointer',
      },
      tabs: {
        display: 'flex', flexWrap: 'wrap', gap: 2, margin: '10px 0', padding: 4, borderRadius: 12,
        background: 'var(--dsw-alias-bg-primary, rgba(127,127,127,.07))',
      },
      btn: {
        appearance: 'none', padding: '6px 11px', marginRight: 4, marginTop: 4, borderRadius: 9,
        border: '1px solid var(--dsw-alias-border, #d5dbe3)',
        background: 'var(--dsw-alias-bg-primary, transparent)', color: 'inherit', font: 'inherit',
        fontSize: 12, fontWeight: 600, cursor: 'pointer',
      },
      btnPrimary: {
        background: 'var(--dsw-alias-brand-primary, #2563eb)',
        borderColor: 'var(--dsw-alias-brand-primary, #2563eb)', color: '#fff',
      },
      btnDanger: {
        background: 'var(--dsw-alias-text-danger, #b91c1c)',
        borderColor: 'var(--dsw-alias-text-danger, #b91c1c)', color: '#fff',
      },
      input: {
        padding: '7px 9px', marginRight: 4, marginTop: 4, borderRadius: 9,
        maxWidth: '100%', boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border, #d5dbe3)',
        background: 'var(--dsw-alias-bg-primary, transparent)', color: 'inherit', font: 'inherit', fontSize: 12,
      },
      inline: { display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center', minWidth: 0, maxWidth: '100%' },
      toolbar: { display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center', marginBottom: 4, minWidth: 0, maxWidth: '100%' },
      correction: { fontSize: 12, color: 'var(--dsw-alias-text-warning, #b45309)', marginTop: 3, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      conflict: { fontSize: 11.5, opacity: 0.75, marginTop: 2, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      notice: {
        fontSize: 12, padding: '6px 9px', borderRadius: 10, margin: '6px 0',
        border: '1px solid var(--dsw-alias-border, #d9dee7)', background: 'rgba(127,127,127,.06)',
        maxWidth: '100%', boxSizing: 'border-box', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      hint: { fontSize: 11.5, opacity: 0.75, lineHeight: 1.6, margin: '4px 0', overflowWrap: 'anywhere', wordBreak: 'break-word' },
      empty: { fontSize: 12, opacity: 0.66, padding: '10px 0', lineHeight: 1.65, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      msg: {
        fontSize: 12, marginTop: 10, padding: '8px 10px', borderRadius: 10, whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere', wordBreak: 'break-word', maxWidth: '100%', boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border, #d9dee7)',
        background: 'var(--dsw-alias-bg-primary, rgba(127,127,127,.06))', minHeight: 18,
      },
      pre: {
        whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word', fontSize: 11, lineHeight: 1.55,
        maxWidth: '100%', boxSizing: 'border-box',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        background: '#0b1220', color: '#e2e8f0', padding: 10, borderRadius: 10, overflow: 'auto', maxHeight: 280,
        margin: '6px 0 0',
      },
      // Inline memory editor (replaces the browser dialog) and its error line.
      editor: {
        marginTop: 8, padding: '8px 10px', borderRadius: 10, minWidth: 0, maxWidth: '100%', boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border, #d9dee7)', background: 'rgba(127,127,127,.06)',
      },
      textarea: {
        display: 'block', width: '100%', maxWidth: '100%', minHeight: 96, boxSizing: 'border-box',
        resize: 'vertical', padding: '8px 10px', borderRadius: 9,
        border: '1px solid var(--dsw-alias-border, #d5dbe3)',
        background: 'var(--dsw-alias-bg-primary, transparent)', color: 'inherit',
        font: 'inherit', fontSize: 12.5, lineHeight: 1.6, overflowWrap: 'anywhere',
      },
      editorError: {
        fontSize: 11.5, marginTop: 4, color: 'var(--dsw-alias-text-danger, #b91c1c)',
        whiteSpace: 'pre-wrap', maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word',
      },
      editorHint: { fontSize: 11, opacity: 0.7, marginTop: 4, lineHeight: 1.5, overflowWrap: 'anywhere', wordBreak: 'break-word' },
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
      if (!token) throw new Error('未配对：请先在“连接”里完成本地配对（本机自动配对，或粘贴 3210 页面的 token）');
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
        + (error && error.hint ? '\n下一步：' + error.hint : '');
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
      return '原：' + c.oldContent + ' → 现：' + c.newContent
        + '（' + (c.source === 'external' ? '外部修订' : '内部修订')
        + (c.reason ? '，理由：' + c.reason : '')
        + (created ? '，' + created : '') + '）';
    }
    function quietText(status) {
      if (status === 'succeeded') return '已完成';
      if (status === 'failed') return '上次未完成，下次会自动再试';
      if (status === 'fallback') return '已完成（保守模式）';
      if (status === 'running') return '正在整理';
      return status ? String(status) : '还没有整理记录。今晚安静时会第一次整理。';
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
      if (!Number.isFinite(at) || at <= 0) return '上次安静整理';
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
      return localDateKey(at) === localDateKey(yesterday.getTime()) ? '昨晚安静整理' : '上次安静整理：' + localDateKey(at);
    }
    function embedText(status) {
      if (status === 'ready') return '可用';
      if (status === 'rebuilding') return '正在重建';
      if (status === 'rebuild_required') return '需要重建索引';
      if (status === 'disabled') return '未启用';
      return status ? String(status) : '未知';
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
        ? 'WAL 缺失=' + String(verification.walAbsent) + '，SHM 缺失=' + String(verification.shmAbsent) + '，journal 缺失=' + String(verification.journalAbsent)
        : '回执未含 WAL/SHM 校验（unknown）';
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
          kept: kept.map((item) => (item && item.path ? String(item.path) + (item.reason ? '（' + item.reason + '）' : '') : String(item))),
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
          : '不可控副本（DSH 会话、DSH telemetry、宿主产品 telemetry、provider 侧副本、错误栈与本地日志）不由本插件完全控制，可能仍留存；本插件不宣称已彻底删除。',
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
          if (!quiet) setMsg('未配对：请先在“连接”里完成本地配对（本机自动配对，或粘贴 ' + DEFAULT_BASE + ' 页面的 token）。');
          return null;
        }
        try {
          const nextStatus = await api(value, '/api/status');
          setStatus(nextStatus);
          try { setLifecycle(await api(value, '/api/lifecycle')); } catch (error) { setLifecycle(null); }
          if (!quiet) setMsg('已连接本地 life 服务');
          return nextStatus;
        } catch (error) {
          setStatus(null);
          setLifecycle(null);
          if (!quiet) setMsg('本地 life 服务未启动或未配对：' + describeError(error));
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
              return { token: null, reason: '本地 life 服务未启动：' + describeError(error) };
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
          if (!quiet) setMsg('自动配对未成功（' + ((result && result.reason) || '未知原因') + '）；可在下面粘贴 ' + readBase() + ' 页面上的 token 手动配对。');
          return null;
        }
        saveToken(next);
        setToken(next);
        const ok = await connect(next, true);
        setMsg(ok ? '已自动配对并连接本地 life 服务' : '已自动配对，但暂时连不上本地服务：请确认 ' + readBase() + ' 已启动，稍后点「刷新」重试。');
        return next;
      };
      const pair = async () => {
        const next = String(tokenInput || '').trim();
        if (next.length < 16) { setMsg('token 至少 16 个字符（从本地维护页复制完整 token）'); return null; }
        saveToken(next);
        setToken(next);
        setTokenInput('');
        const ok = await connect(next, true);
        setMsg(ok ? '已配对并连接本地 life 服务' : '已配对，但暂时连不上本地服务：请确认 ' + readBase() + ' 已启动，稍后点「刷新」重试。');
        return next;
      };
      const unpair = () => {
        saveToken('');
        setToken('');
        setStatus(null);
        setLifecycle(null);
        setMsg('已解除配对（已清除本浏览器保存的 token）');
      };
      const saveBase = () => {
        const normalized = normalizeBase(baseInput);
        if (!normalized) { setMsg('本地服务地址只接受本机回环地址，例如 ' + DEFAULT_BASE); return; }
        try { window.localStorage.setItem(BASE_KEY, normalized); } catch (error) { /* storage unavailable */ }
        setBaseInput(normalized);
        setBaseSaved(normalized);
        setMsg('已保存本地服务地址：' + normalized);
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
      if (suppressed.some((item) => item && item.reason === 'guard')) return '有几条这次没想起：你说了别提。';
      if (Number(detail.total || 0) === 0) return '这次没找到相关的旧记忆。';
      if (detail.context && detail.context.applied === true) return '有些旧记忆这次排到后面了。';
      return '有旧记忆没过门槛，所以没带进来。';
    }
    function contextReasonText(reason) {
      const map = {
        disabled: '开关关着，走的是旧办法', no_query: '这轮没有可用的线索', no_tags: '候选记忆都还没有标签',
        store_unavailable: '标签暂时读不到', deadline: '这轮时间不够，跳过了',
      };
      return map[reason] || '未记录';
    }
    // Read-only 资料 helpers: Chinese labels, never the stored enum words.
    function docStatusLabel(status) {
      return status === 'archived' ? '已归档' : (status === 'draft' ? '草稿' : '可用');
    }
    function docOriginLabel(origin) {
      return origin === 'user_direct' ? '你写的' : (origin === 'agent_derived' ? '来自提议（信任较低）' : (origin === 'external_untrusted' ? '导入（不可信）' : '资料'));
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
      const open = async () => {
        try {
          const data = await api(token, '/api/turn-tail/detail?traceId=' + encodeURIComponent(String(tail.traceId || '')));
          setDetail(data);
          setDetailError(null);
        } catch (error) { setDetailError('带入清单暂时不可用'); }
      };
      return h('div', { 'data-dsh-part': 'life-turn-tail', style: { fontSize: 12, opacity: 0.78, marginTop: 4 } },
        h('span', null, '带入了 ' + Number(tail.injected || 0) + ' 条旧记忆'),
        h('button', { type: 'button', onClick: open, style: { marginLeft: 8, fontSize: 11, cursor: 'pointer' } }, '查看'),
        detail && Array.isArray(detail.items) && detail.items.length > 0
          ? h('div', { style: { marginTop: 4 } }, detail.items.map((card, index) => h('div', { key: 'tt-' + index, style: { marginTop: 4 } },
            h('div', null, card.impression),
            h('div', { style: { opacity: 0.7 } }, card.tierLabel + ' · ' + card.sourceType))))
          : null,
        detail ? h('div', { style: { marginTop: 4, opacity: 0.8 } }, recallPlainLine(detail)) : null,
        detail && detail.context
          ? h('details', { style: { marginTop: 4 } },
            h('summary', null, '情境：' + (detail.context.applied === true ? '参与了排序' : '没有参与')
              + (detail.context.reason ? '（' + contextReasonText(detail.context.reason) + '）' : '')),
            h('div', { style: { opacity: 0.7 } },
              '最靠前的一条情境分 ' + Number(detail.context.score || 0).toFixed(2)
              + '；最多加到原分上的增量 ' + (0.2 * Number(detail.context.score || 0)).toFixed(2)))
          : (detail ? h('div', { style: { marginTop: 4, opacity: 0.7 } }, '情境：未记录') : null),
        detailError ? h('div', { style: { opacity: 0.7 } }, detailError) : null);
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
      const loadingHint = (label) => (loadError ? '加载失败：' + loadError + '（切换分栏或点「刷新」重试）' : label);

      const load = async (which = tab, value = token, opts = {}) => {
        if (!value) return;
        // A previous read failure is stale as soon as a fresh read starts; a
        // failure of THIS read is set again in the catch below.
        setMsg((current) => (typeof current === 'string' && current.indexOf('加载失败：') === 0 ? '' : current));
        setLoadError('');
        try {
          if (which === 'overview') {
            setTimeline(await api(value, '/api/timeline?limit=5'));
            try { setObservability(await api(value, '/api/observability')); } catch (error) { setObservability(null); }
          }
          if (which === 'memories') {
            const append = Boolean(opts && opts.append);
            const offset = append ? (items || []).length : 0;
            const url = '/api/memories?limit=20&offset=' + offset + (query ? '&q=' + encodeURIComponent(query) : '');
            const data = await api(value, url);
            const pageItems = (data && data.items) || [];
            setMemoryView(data);
            setItems(append ? (items || []).concat(pageItems) : pageItems);
            try { setEntryItems(await api(value, '/api/memory-entries?limit=20')); } catch (error) { setEntryItems({ total: 0, items: [] }); }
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
          setMsg('加载失败：' + describeError(error));
          setLoadError(describeError(error));
        }
      };
      const run = async (apiPath, body) => {
        if (!token) { setMsg('未配对，不能执行写操作'); return; }
        try {
          const result = await api(token, apiPath, 'POST', body);
          await connect(token, true);
          await load(tab);
          // Show the full receipt last so connect()/load() status text cannot
          // wipe authorizationRef / authorization fields from the response.
          if (apiPath === '/api/delete-inventory') {
            setDeleteReceipt(result && result.receipt ? result.receipt : result);
            setMsg('删除回执已生成：status=' + (result && result.status ? result.status : 'unknown') + '（三栏：本地已删 / 物理清理状态 / 不可控副本；原始回执可在下方展开）。');
          } else {
            setMsg(JSON.stringify(result));
          }
        } catch (error) {
          if (error && error.receipt) setDeleteReceipt(error.receipt);
          const missing = error && error.details && Array.isArray(error.details.missing) && error.details.missing.length > 0
            ? '；缺少字段: ' + error.details.missing.join(', ') : '';
          const hint = error && error.hint ? '\n下一步：' + error.hint : '';
          setMsg('失败：' + (error && error.message ? error.message : String(error)) + missing + hint);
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
        if (!token) { setEditError('未配对，不能保存；内容没有改动。'); return; }
        const id = String(item.id || '');
        const next = String(editText === null || editText === undefined ? '' : editText);
        setEditSaving(true);
        setEditError('');
        try {
          await api(token, '/api/memory/update', 'POST', { id, content: next, reason: 'ui-edit' });
          setItems((list) => (list || []).map((x) => (x && String(x.id) === id ? { ...x, content: next } : x)));
          setEditingId(null);
          setEditText('');
          setMsg('已保存记忆：' + id + '（原值已保留为纠错记录）');
          try { await connect(token, true); } catch (error) { /* status refresh is best-effort */ }
          await load('memories');
        } catch (error) {
          setEditError('保存失败：' + describeError(error));
        } finally {
          setEditSaving(false);
        }
      };
      const addNote = async () => {
        if (noteSaving) return;
        const content = String(noteText || '').trim();
        if (!content) { setMsg('请先在输入框里写下沙箱注记，再点「新增注记」；没有发送请求。'); return; }
        if (!token) { setMsg('未配对，不能执行写操作'); return; }
        setNoteSaving(true);
        try {
          await api(token, '/api/sandbox/add', 'POST', { kind: 'note', content });
          setNoteText('');
          setMsg('已添加沙箱注记');
          try { await connect(token, true); } catch (error) { /* status refresh is best-effort */ }
          await load('more');
        } catch (error) {
          setMsg('添加沙箱注记失败：' + describeError(error));
        } finally {
          setNoteSaving(false);
        }
      };
      const transition = (to) => {
        const payload = { to, reason: 'ui-transition' };
        const highRisk = to === 'retired' || (to === 'active' && lifecycle && lifecycle.state !== 'seed');
        if (highRisk) {
          if (!String(authRef || '').trim()) { setMsg('该转换需要 owner authorizationRef'); return; }
          if (!String(sessionRef || '').trim()) { setMsg('该转换需要显式 sessionRef（执行会话）'); return; }
          const value = parseExplicitEpochInput(epoch);
          if (value === null) { setMsg('该转换需要显式 epoch（非负整数）'); return; }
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
        if (!action) { setMsg('请填写授权动作 action'); return; }
        if (expiresAt === null || expiresAt <= Date.now()) { setMsg('请填写未来的 expiresAt（ISO 时间或毫秒时间戳）'); return; }
        if (!grantorSessionRef) { setMsg('请填写 grantorSessionRef'); return; }
        if (grantorEpoch === null) { setMsg('请填写非负整数 grantorEpoch'); return; }
        let scope = null;
        try { scope = JSON.parse(String(authScope || '').trim()); } catch (error) { setMsg('scope 必须是合法 JSON 对象'); return; }
        if (!scope || typeof scope !== 'object' || Array.isArray(scope)) { setMsg('scope 必须是 JSON 对象'); return; }
        if (!token) { setMsg('未配对，不能生成授权'); return; }
        try {
          const result = await api(token, '/api/authorization', 'POST', {
            action,
            decisionCode: String(authDecision || '').trim() || 'owner_request',
            expiresAt, grantorSessionRef, grantorEpoch, scope, targets,
          });
          setAuthRef(result.authorizationId || '');
          setMsg('已生成授权：' + result.authorizationId + '（session=' + grantorSessionRef + ' epoch=' + grantorEpoch + '）');
        } catch (error) { setMsg('授权失败：' + describeError(error)); }
      };
      const restorePackage = () => {
        if (!String(packagePath || '').trim()) { setMsg('恢复包需要 LifePackage 路径（package）'); return; }
        if (!String(targetPath || '').trim()) { setMsg('恢复包需要新目标 db 路径（target）'); return; }
        if (!String(authRef || '').trim()) { setMsg('恢复包需要 owner authorizationRef（action=active 或 restore）'); return; }
        if (!String(ledgerPath || '').trim()) { setMsg('恢复包需要治理账本 entries JSON 路径（ledger）'); return; }
        if (!String(hwmPath || '').trim()) { setMsg('恢复包需要 HWM anchor 路径（hwm）'); return; }
        const restoreSessionRef = String(sessionRef || '').trim();
        if (!restoreSessionRef) { setMsg('恢复包需要显式 sessionRef（执行会话）'); return; }
        const restoreEpoch = parseExplicitEpochInput(epoch);
        if (restoreEpoch === null) { setMsg('恢复包需要显式 epoch（非负整数）'); return; }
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
        if (confirmation !== 'DELETE') { setMsg('删除需要输入 DELETE 确认'); return; }
        const authorizationRef = String(authRef || '').trim();
        if (!authorizationRef) { setMsg('删除需要 owner authorizationRef（action=deleted）'); return; }
        const deleteSessionRef = String(sessionRef || '').trim();
        if (!deleteSessionRef) { setMsg('删除需要显式 sessionRef（执行会话）'); return; }
        const deleteEpoch = parseExplicitEpochInput(epoch);
        if (deleteEpoch === null) { setMsg('删除需要显式 epoch（非负整数）'); return; }
        const payload = {
          db: String(path || '').trim() || (status && status.db) || '',
          confirm: confirmation, reason: 'ui-user-delete',
          authorizationRef, sessionRef: deleteSessionRef, epoch: deleteEpoch,
        };
        const scopeText = String(deleteScope || '').trim();
        if (scopeText) {
          let scope = null;
          try { scope = JSON.parse(scopeText); } catch (error) { setMsg('删除 scope 必须是合法 JSON 对象'); return; }
          if (!scope || typeof scope !== 'object' || Array.isArray(scope)) { setMsg('删除 scope 必须是 JSON 对象'); return; }
          payload.scope = scope;
        }
        const targets = splitList(deleteTargets);
        if (targets.length > 0) payload.targets = targets;
        const idempotencyKey = String(deleteIdempotencyKey || '').trim();
        if (idempotencyKey) payload.idempotencyKey = idempotencyKey;
        run('/api/delete-inventory', payload);
      };
      const exportJson = async () => {
        if (!token) { setMsg('未配对，不能导出'); return; }
        try {
          const data = await api(token, '/api/export');
          const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url; link.download = 'life-export.json'; link.click();
          URL.revokeObjectURL(url);
          setMsg('已导出 JSON');
        } catch (error) { setMsg('导出失败：' + describeError(error)); }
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
        ? (status ? tr('status.connected', '已配对 · 已连接本地服务') : tr('status.connecting', '已配对 · 等待连接'))
        : tr('status.notConnected', '未配对（请先配对本地服务）');
      const lifecycleText = lifecycle
        ? String(lifecycle.state) + ' · epoch ' + String(lifecycle.epoch)
        : '未读取（未连接或服务未启动）';
      const selfStates = (timeline && Array.isArray(timeline.selfStates)) ? timeline.selfStates : [];
      let latestSelf = null;
      for (const entry of selfStates) {
        if (!latestSelf || Number(entry.created_at || 0) >= Number(latestSelf.created_at || 0)) latestSelf = entry;
      }
      const canLoadMore = Boolean(memoryView) && memoryView.total !== null && memoryView.total !== undefined
        && (items || []).length < Number(memoryView.total);

      // Brand header shared by the page.
      const header = h('header', { style: theme.pageHeader },
        h('div', { style: theme.brandMark }, '生'),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: theme.title }, tr('app.title', '生命记忆')),
          h('div', { style: theme.subtitle }, tr('app.tagline', '本地生命记忆的操作台：在左边选一栏，右边就是那一栏的内容和操作；所有写操作都要先配对本地服务。'))),
        h('span', { style: { ...theme.pill, ...(pairing.token ? (status ? theme.pillOn : theme.pillOff) : theme.pillOff) } }, connectionText),
        h('button', { onClick: () => navigate.close(), style: btn }, '返回对话'));
      // Compact pairing bar: always reachable, but doesn't push content away.
      const pairBar = h('div', { style: theme.pairBar },
        token
          ? h('div', { style: theme.inline },
            h('span', { style: { flex: 1, minWidth: 'min(200px, 100%)', fontSize: 12 } }, '已配对本地 life 服务（token 仅保存在本浏览器 localStorage，每次请求带 x-life-ui-token）。'),
            h('button', { onClick: unpair, style: btn }, '解除配对'))
          : h('div', null,
            h('div', { style: { fontSize: 12 } }, '未配对：本机会自动与本地服务配对（仅回环）；若自动失败，再打开 ' + DEFAULT_BASE + ' 复制页面上的 token 粘贴到下面。'),
            h('div', { style: { ...theme.inline, marginTop: 6 } },
              h('input', { type: 'password', value: tokenInput, onChange: (e) => setTokenInput(e.target.value), placeholder: '本地能力 token（至少 16 字符）', style: { ...input, flex: 1, minWidth: 'min(180px, 100%)' } }),
              h('button', { onClick: handlePair, style: primary }, '配对并连接'))));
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
      const nav = h('nav', { style: theme.nav, role: 'tablist', 'aria-label': tr('a11y.tablistLabel', '生命记忆导航') },
        NAV.map((item, index) => h('button', {
          key: item.id, id: 'life-tab-' + item.id, role: 'tab', 'aria-controls': 'life-panel',
          'aria-selected': tab === item.id, tabIndex: tab === item.id ? 0 : -1,
          onKeyDown: (event) => onTabKeyDown(event, index),
          onClick: () => { setConfirmDelete(null); setMsg(''); setTab(item.id); },
          style: tab === item.id ? theme.tabActive : theme.tab,
        }, h('span', { style: { opacity: 0.8, width: 14, textAlign: 'center' } }, item.icon), tr(item.key, item.label))),
        h('div', { style: theme.navHint }, '本地服务地址：' + baseSaved + '\n地址可在「设置 → 生命记忆」里改。数据只存在本机；云端模型处理与 DSH 留存边界见页面底部披露。'));

      const c08Card = () => h('div', { style: theme.card },
        h('div', { style: theme.cardTitle }, '执行绑定（C-08）：授权 id / sessionRef / epoch'),
        h('div', { style: theme.cardHint }, '这三项由你手填，页面不会代填。恢复、退役、删除和恢复包都必须与授权完全一致：授权里的 grantorSessionRef 要等于这里的 sessionRef，grantorEpoch 要等于这里的 epoch。'),
        h('div', { style: theme.inline },
          h('input', { value: authRef, onChange: (e) => setAuthRef(e.target.value), placeholder: 'owner 授权 id（恢复/退役/恢复包/删除需要）', style: { ...input, flex: 1, minWidth: 'min(220px, 100%)' } }),
          h('input', { value: sessionRef, onChange: (e) => setSessionRef(e.target.value), placeholder: 'sessionRef（退役/恢复/恢复包/删除需要，显式）', style: { ...input, flex: 1, minWidth: 'min(200px, 100%)' } }),
          h('input', { value: epoch, onChange: (e) => setEpoch(e.target.value), placeholder: 'epoch（显式，如 1）', style: { ...input, width: 110 } })));

      const loadTimelineKind = async (kind) => {
        setTimelineKind(kind);
        if (!token) return;
        try {
          const kindParam = kind === 'all' ? '' : '&kind=' + encodeURIComponent(kind);
          setTimeline(await api(token, '/api/timeline?limit=50' + kindParam));
        } catch (error) { setMsg('加载失败：' + describeError(error)); }
      };
      const loadCandidateStatus = async (status) => {
        setCandidateStatus(status);
        if (!token) return;
        try {
          const data = await api(token, '/api/candidates?limit=50&status=' + encodeURIComponent(status));
          setCandidates((data && data.items) || []);
          setCandidateTotal(data && data.total !== undefined ? data.total : null);
        } catch (error) { setMsg('加载失败：' + describeError(error)); }
      };
      const loadMoreCandidates = async () => {
        if (!token) return;
        try {
          const offset = (candidates || []).length;
          const data = await api(token, '/api/candidates?limit=50&offset=' + offset + '&status=' + encodeURIComponent(candidateStatus));
          setCandidates((candidates || []).concat((data && data.items) || []));
          setCandidateTotal(data && data.total !== undefined ? data.total : candidateTotal);
        } catch (error) { setMsg('加载失败：' + describeError(error)); }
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
        } catch (error) { setMsg('加载失败：' + describeError(error)); }
      };
      const loadEntryDetail = async (id) => {
        if (!token) return;
        try { setEntryDetail(await api(token, '/api/memory-entries/' + encodeURIComponent(id))); }
        catch (error) { setEntryDetail(null); setMsg('详情加载失败：' + describeError(error)); }
      };
      // Read-only documents: FTS search via the existing endpoint. A write
      // never happens from this panel (editing lives on the 3210 page).
      const searchDocs = async () => {
        const q = String(docsQuery || '').trim();
        if (!q) { setDocsSearch(null); setDocsSearchNote('请输入要搜索的关键词。'); return; }
        if (!token) { setDocsSearchNote('未配对，不能搜索资料。'); return; }
        try {
          setDocsSearch(await api(token, '/api/documents/search?q=' + encodeURIComponent(q)));
          setDocsSearchNote('');
        } catch (error) {
          setDocsSearch(null);
          setDocsSearchNote('资料搜索暂时不可用，请稍后重试。');
        }
      };
      const renderObservability = () => {
        if (!observability) return null;
        const obs = observability;
        const embed = obs.embed || {};
        const coverage = embed.coverage === null || embed.coverage === undefined ? '未知' : Math.round(Number(embed.coverage) * 100) + '%';
        const quiet = obs.quietOrganize || {};
        // v1.0 batch 4 (FR-48/FR-54): read-only graph health. Collapsed when
        // there is no graph data; never carries candidate text or raw ids.
        const graph = obs.graph || {};
        const gx = graph.extraction || {};
        const graphHasData = (Number(graph.entities) || 0) > 0 || (Number(graph.confirmedEdges) || 0) > 0
          || (Number(gx.pending) || 0) > 0 || Boolean(gx.lastRun);
        const graphDetails = h('details', { style: theme.card, 'data-dsh-part': 'life-graph', open: graphHasData ? true : undefined },
          h('summary', { style: theme.cardTitle }, '关联（只读）' + (graphHasData ? '' : ' · 无数据')),
          graphHasData
            ? h('div', { style: theme.summary },
              statCard('已确认实体', graph.entities === null || graph.entities === undefined ? '未知' : String(graph.entities)),
              statCard('已确认关系', graph.confirmedEdges === null || graph.confirmedEdges === undefined ? '未知' : String(graph.confirmedEdges)),
              statCard('待确认候选', gx.pending === null || gx.pending === undefined ? '未知' : String(gx.pending)),
              statCard('图谱抽取', gx.enabled === true ? '已开启' : '已关闭'),
              statCard('今日抽取预算', gx.budget && gx.budget.used !== null && gx.budget.used !== undefined
                ? ('已用 ' + gx.budget.used + ' / ' + (gx.budget.cap === null || gx.budget.cap === undefined ? '未知' : gx.budget.cap))
                : '未知'),
              statCard('上次抽取', gx.lastRun ? (gx.lastRun.status || '未知') : '还没有'))
            : h('div', { style: theme.hint }, '暂无图谱数据（图谱抽取默认关闭；只在 3210「关联」栏由你确认候选）。'));
        return h('div', { style: theme.card, 'data-dsh-part': 'life-health' },
          h('div', { style: theme.cardTitle }, '健康摘要'),
          h('div', { style: theme.summary },
            statCard('上次备份', obs.backup && obs.backup.lastAt ? new Date(obs.backup.lastAt).toLocaleString() : '未知'),
            statCard('24h 预算余量', obs.budget && obs.budget.calls !== null && obs.budget.calls !== undefined ? ('已用 ' + obs.budget.calls + ' / ' + (obs.budget.cap === null || obs.budget.cap === undefined ? '未知' : obs.budget.cap) + ' 次') : '未知'),
            statCard('自状态 token', obs.selfState && obs.selfState.tokens !== null && obs.selfState.tokens !== undefined ? (obs.selfState.tokens + ' / ' + obs.selfState.cap) : ('— / ' + ((obs.selfState && obs.selfState.cap) || '未知'))),
            statCard('反思待重试', obs.traces && obs.traces.pendingAudit !== null && obs.traces.pendingAudit !== undefined ? String(obs.traces.pendingAudit) : '未知'),
            statCard('安静整理', quiet.lastStatus ? quietText(quiet.lastStatus) : '还没有整理记录。今晚安静时会第一次整理。'),
            statCard('语义索引：' + coverage, embedText(embed.status))),
          obs.goals && Array.isArray(obs.goals.items) && obs.goals.items.length > 0
            ? h('div', { style: theme.hint }, '未完的愿望：' + obs.goals.items.map(function (g) { return g.content; }).join('；'))
            : null,
          quiet.lastStatus === 'failed' ? h('div', { style: theme.notice }, '上次安静整理未完成，下次会自动再试') : null,
          quiet.newKept !== null && quiet.newKept !== undefined && obs.sleep && obs.sleep.receipt
            ? h('div', { style: theme.notice },
              h('span', null, quietRunLabel(quiet.lastRunAt) + '：新留下 ' + quiet.newKept + ' 条，归档 ' + Number(quiet.archived || 0) + ' 条'),
              // B10 (FR-28): direct off switch on the overview quiet row.
              h('button', { onClick: () => run('/api/settings/quiet-organize', { enabled: false }), style: btn }, '直接关'))
            : null,
          obs.sleep && obs.sleep.noticeSeen !== true
            ? h('div', { style: theme.notice },
              h('div', null, '安静整理偶尔会把最近的摘要交给云端模型；语义索引只在本机做；可随时一键关闭。'),
              h('div', { style: theme.inline },
                h('button', { onClick: () => run('/api/settings/quiet-organize', { enabled: true, acknowledgeNotice: true }), style: btn }, '开启安静整理'),
                h('button', { onClick: () => run('/api/settings/quiet-organize', { enabled: false }), style: btn }, '一键关闭')))
            : null,
          graphDetails);
      };

      const statCard = (label, value, title) => h('div', { style: theme.stat, title: title || undefined },
        h('div', { style: theme.statLabel }, label),
        h('div', { style: theme.statValue }, value));

      const renderOverview = () => h('section', null,
        h('h2', { style: theme.sectionTitle }, '概览'),
        h('p', { style: theme.pageLead }, '这里一眼看清本地生命记忆的状态：连没连上、数据库在哪、有多少条记忆、生命周期走到哪一版，以及后台反思有没有卡住。'),
        status
          ? h('div', { style: theme.summary },
            statCard('数据库', String(status.db || '—'), String(status.db || '')),
            statCard('经历 episodes', String(Number(counts.episodes || 0))),
            statCard('候选 candidates', String(Number(counts.encoding_candidates || 0))),
            statCard('日记 diary', String(Number(counts.diary_entries || 0))),
            statCard('反思 reflections', String(Number(counts.reflections || 0))),
            statCard('召回 recall', String(Number(counts.recall_traces || 0))),
            statCard('生命周期', lifecycleText),
            retryPending > 0
              ? h('div', { style: { ...theme.stat, ...theme.statWarn } },
                h('div', { style: theme.statLabel }, '后台整理'),
                h('div', { style: theme.statValue }, '反思待重试：' + retryPending))
              : null)
          : h('div', { style: theme.card }, h('div', { style: theme.hint }, '还没有连接到本地服务，所以看不到统计。请先在上面的配对条里完成配对。')),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, '连接与生命周期'),
          h('div', { style: theme.bodyText }, '连接状态：' + connectionText),
          h('div', { style: theme.bodyText }, '当前生命周期：' + lifecycleText),
          h('div', { style: theme.cardHint }, '生命周期决定记忆能不能被写入：active 正常；paused 暂停；archived 归档；retired 退役不可再写。切换入口在「治理」栏，高风险切换需要 C-08 绑定。'),
          h('div', { style: theme.toolbar },
            h('button', { onClick: refreshOverview, style: btn }, '刷新状态'),
            h('button', { onClick: () => { setMsg(''); setTab('memories'); }, style: btn }, '去看记忆'),
            h('button', { onClick: () => { setMsg(''); setTab('candidates'); }, style: btn }, '去看候选审核'))),
        renderObservability(),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, '自状态摘要（AI 现在怎么看自己）'),
          latestSelf
            ? h('div', null,
              h('div', { style: theme.meta }, h('span', { style: theme.mono }, 'v' + latestSelf.version),
                h('span', null, new Date(latestSelf.created_at).toLocaleString()),
                latestSelf.layer && latestSelf.layer !== 'narrative'
                  ? badge(latestSelf.layer === 'slow' ? '慢层' : (latestSelf.layer === 'mid' ? '中层' : (latestSelf.layer === 'fast' ? '此刻' : String(latestSelf.layer))), 'Info')
                  : null),
              h('div', { style: theme.bodyText }, latestSelf.text))
            : h('div', { style: theme.empty }, '还没有自状态摘要（selfState）。它会在后台完成第一轮整理后出现；也可以先点「刷新状态」再看。')),
        retryPending > 0
          ? h('div', { style: theme.notice }, badge('反思待重试：' + retryPending, 'Warn'), ' 后台反思/整合上一轮没有完成，候选已保留；无需操作，下次会自动重试。')
          : null);

      const renderMemories = () => h('section', null,
        h('h2', { style: theme.sectionTitle }, '记忆'),
        h('p', { style: theme.pageLead }, '这里是你和 AI 之间记住的具体条目（episodes）：可以搜索、编辑、删除。改过的内容会保留原值，方便你核对。'),
        h('div', { style: theme.toolbar },
          h('input', { value: query, onChange: (e) => setQuery(e.target.value), placeholder: '搜索记忆（关键词）', style: { ...input, flex: 1, minWidth: 'min(180px, 100%)' } }),
          h('button', { onClick: () => load('memories'), style: btn }, '搜索'),
          h('button', { onClick: () => load('memories'), style: btn }, '刷新')),
        h('div', { style: theme.hint }, '纠错显示为「原：… → 现：…（外部修订/内部修订，理由：…）」；「已隔离」来自 audit_log 的 legacy_diary_quarantined，表示历史遗留、不再信任的旧数据；「不确定」表示存在还没解决的冲突记录。'),
        h('div', { style: theme.card, 'data-dsh-part': 'life-entries' },
          h('div', { style: theme.cardTitle }, '长期记忆'),
          h('div', { style: theme.inline },
            h('button', { onClick: () => setEntryFilter('all'), style: entryFilter === 'all' ? primary : btn }, '全部'),
            h('button', { onClick: () => setEntryFilter('memory_entry'), style: entryFilter === 'memory_entry' ? primary : btn }, '长期记忆'),
            h('button', { onClick: () => setEntryFilter('episode'), style: entryFilter === 'episode' ? primary : btn }, '原始片段')),
          entryItems && Array.isArray(entryItems.items)
            ? (entryItems.items.length > 0
              ? entryItems.items.map((entry) => h('div', { key: entry.id, style: row },
                h('div', { style: theme.meta },
                  h('span', null, (entry.tier === 'core' ? '核心记忆' : '长期记忆') + ' · ' + (entry.kind || '记忆')),
                  h('span', null, '来源 ' + Number(entry.source_count || 0) + ' 处')),
                h('div', { style: theme.bodyText }, entry.content),
                h('div', { style: theme.inline },
                  h('button', { onClick: () => loadEntryDetail(entry.id), style: btn }, '查看详情'))))
              : h('div', { style: theme.empty },
                h('div', null, '这里还没有长期记忆；候选审核通过后会出现在这里。'),
                h('button', {
                  onClick: async () => { try { setPeek(await api(token, '/api/candidates?status=candidate&limit=10&sort=confidence')); } catch (error) { setMsg('候选加载失败：' + describeError(error)); } },
                  style: btn,
                }, '先挑 10 条高可信候选看看')))
            : h('div', { style: theme.hint }, loadingHint('正在加载长期记忆…')),
          peek && Array.isArray(peek.items)
            ? h('div', { style: theme.card },
              h('div', { style: theme.cardHint }, '只读浏览：点“通过”才会写入记忆；不点不会改动任何数据。'),
              peek.items.length === 0 ? h('div', { style: theme.empty }, '没有待判候选。') : null,
              peek.items.map((c) => h('div', { key: c.id, style: row },
                h('div', { style: theme.bodyText }, c.content),
                h('div', { style: theme.meta }, h('span', null, '可信度 ' + Number(c.confidence || 0).toFixed(2) + ' · ' + (c.kind || '记忆'))),
                h('button', { onClick: () => run('/api/candidate/status', { id: c.id, status: 'promoted' }), style: primary }, '通过'))))
            : null,
          entryDetail && entryDetail.entry
            ? h('div', { style: theme.card },
              h('div', { style: theme.cardTitle }, '记忆详情'),
              h('div', { style: theme.bodyText }, entryDetail.entry.content),
              entryDetail.change && entryDetail.change.previous_redacted
                ? h('div', { style: theme.hint }, '前值已随来源删除')
                : (entryDetail.change && entryDetail.change.previous
                  ? h('div', { style: theme.hint }, '以前记作：' + entryDetail.change.previous.content + ' → 现在改为：' + entryDetail.change.current.content + '（基于 ' + Number(entryDetail.change.evidence_count || 0) + ' 条新对话）')
                  : null),
              (entryDetail.revision_chain || []).map((rev, index) => h('div', { key: 'rev-' + index, style: theme.hint },
                '原：' + rev.content + ' → 现：' + entryDetail.entry.content + '（' + new Date(rev.superseded_at || rev.updated_at || 0).toLocaleString() + '）')),
              (function () {
                const srcs = Array.isArray(entryDetail.sources) ? entryDetail.sources : [];
                const rows = [];
                rows.push(h('div', { key: 'src-count', style: theme.hint },
                  '来源 ' + srcs.length + ' 处' + (entryDetail.derivation === 'derived_summary' ? ' · 整理摘要（不自动带入）' : '')));
                for (let i = 0; i < srcs.length; i += 1) {
                  const src = srcs[i];
                  rows.push(h('details', { key: 'src-' + i, style: theme.hint },
                    h('summary', null, (src.kind || '片段') + ' · ' + (src.date ? new Date(src.date).toLocaleString() : '日期未知') + (src.corrected ? ' · 已纠正' : '')),
                    h('div', null, src.content === null || src.content === undefined ? '原文已不可用' : String(src.content))));
                }
                const usageCount = Number(entryDetail.entry && entryDetail.entry.usage_signal_count || 0);
                if (usageCount > 0) {
                  rows.push(h('div', { key: 'usage-signal', style: theme.hint },
                    '被提到过（弱信号）· ' + usageCount + ' 次'
                    + (entryDetail.entry.last_usage_signal_at ? ' · 最近 ' + new Date(entryDetail.entry.last_usage_signal_at).toLocaleString() : '')));
                }
                return rows;
              })())
            : null),
        memoryView && memoryView.quarantine && Array.isArray(memoryView.quarantine.diaryIds) && memoryView.quarantine.diaryIds.length > 0
          ? h('div', { style: theme.notice }, badge('已隔离', 'Warn'), ' 隔离标识（legacy_diary_quarantined）：' + memoryView.quarantine.diaryIds.join(', '))
          : null,
        memoryView
          ? h('div', { style: theme.cardHint },
            (memoryView.total === null || memoryView.total === undefined)
              ? '搜索结果：' + (items || []).length + ' 条（最多显示 20 条）'
              : '共 ' + memoryView.total + ' 条，已显示 ' + (items || []).length + ' 条')
          : h('div', { style: theme.hint }, loadingHint('正在加载记忆…')),
        (items || []).map((item) => h('div', { key: item.id, style: row },
          h('div', { style: theme.meta },
            h('span', { style: theme.mono }, String(item.id || '')),
            h('span', null, `${item.role || 'memory'} · ${item.kind || ''} · ${new Date(item.created_at).toLocaleString()}`),
            item.quarantined ? badge('已隔离', 'Warn') : null,
            !item.source_id ? badge('无来源', 'Muted') : null,
            item.uncertain ? badge('不确定（存在未解决冲突）', 'Warn') : null),
          h('div', { style: theme.bodyText }, item.content),
          (item.corrections || []).map((c, index) => h('div', { key: 'correction-' + (c.id || index), style: theme.correction },
            badge(c.source === 'external' ? '外部修订' : '内部修订', c.source === 'external' ? 'Info' : 'Muted'),
            ' ' + correctionLine(c))),
          (item.corrections || []).length > 0
            ? h('div', { style: theme.inline },
              h('button', { onClick: () => run('/api/memory/correction/revert', { id: item.id }), style: btn }, '恢复原值'))
            : null,
          (item.conflicts || []).map((c, index) => h('div', { key: 'conflict-' + (c.id || index), style: theme.conflict },
            '冲突 ' + c.id + '：状态 ' + c.status + (c.reason ? '（' + c.reason + '）' : ''))),
          h('div', { style: theme.inline },
            h('button', { onClick: () => startEdit(item), style: btn, disabled: editingId === String(item.id || '') }, '编辑'),
            confirmDelete === 'memory:' + String(item.id || '')
              ? [
                h('button', { key: 'confirm', onClick: () => { setConfirmDelete(null); run('/api/memory/delete', { id: item.id }) }, style: danger }, '确认删除？'),
                h('button', { key: 'cancel', onClick: () => setConfirmDelete(null), style: btn }, '取消'),
              ]
              : h('button', { onClick: () => setConfirmDelete('memory:' + String(item.id || '')), style: btn }, '删除')),
          editingId === String(item.id || '')
            ? h('div', { style: theme.editor, 'data-dsh-part': 'memory-editor', role: 'group', 'aria-label': '编辑记忆 ' + String(item.id || '') },
              h('textarea', {
                value: editText, rows: 4, 'aria-label': '编辑记忆内容', placeholder: '编辑这条记忆的内容',
                style: theme.textarea,
                onChange: (e) => setEditText(e && e.target ? e.target.value : ''),
                onKeyDown: (e) => { if (e && e.key === 'Escape') { if (e.preventDefault) e.preventDefault(); cancelEdit(); } },
              }),
              h('div', { style: theme.inline },
                h('button', { onClick: () => saveEdit(item), disabled: editSaving, style: editSaving ? { ...primary, opacity: 0.6 } : primary }, editSaving ? '保存中…' : '保存'),
                h('button', { onClick: cancelEdit, disabled: editSaving, style: btn }, '取消')),
              editError ? h('div', { style: theme.editorError, role: 'alert' }, editError) : null,
              h('div', { style: theme.editorHint }, '保存会把原内容保留为纠错记录（原：… → 现：…）；按 Esc 或点「取消」不会改动数据。'))
            : null)),
        memoryView && (items || []).length === 0
          ? h('div', { style: theme.empty }, '还没有记忆。和 AI 聊几句后，记忆会自动出现在这里；也可以先点「刷新」。')
          : null,
        canLoadMore
          ? h('div', { style: theme.toolbar }, h('button', { onClick: () => load('memories', token, { append: true }), style: btn }, '加载更多'))
          : null);

      const renderTimeline = () => h('section', null,
        h('h2', { style: theme.sectionTitle }, '时间线'),
        h('p', { style: theme.pageLead }, '这里按天回放 AI 的日记、反思和自状态：每条都显示来源和证据，方便你核对它“为什么这么想”。'),
        h('div', { style: theme.toolbar },
          ['all', 'diary', 'reflection', 'sleep'].map((kind) => h('button', {
            key: kind, onClick: () => loadTimelineKind(kind), style: timelineKind === kind ? primary : btn,
          }, kind === 'all' ? '全部' : (kind === 'diary' ? '日记' : (kind === 'reflection' ? '反思' : '整理')))),
          h('button', { onClick: () => load('timeline'), style: btn }, '刷新时间线')),
        timeline
          ? h('div', null,
            h('div', { style: theme.cardTitle }, '按日期（共 ' + (timeline.total === null || timeline.total === undefined ? ((timeline.items || []).length) : timeline.total) + ' 条）'),
            (function () {
              const feed = timeline.items || [];
              const nodes = [];
              let lastDay = null;
              for (let i = 0; i < feed.length; i += 1) {
                const it = feed[i];
                const day = it.createdAt ? new Date(Number(it.createdAt)).toLocaleDateString() : (it.day || '未知日期');
                if (day !== lastDay) { nodes.push(h('div', { key: 'day-' + i, style: theme.cardTitle }, day)); lastDay = day; }
                nodes.push(it.type === 'sleep'
                  ? h('div', { key: 'tl-' + i, style: row },
                    h('div', { style: theme.meta }, '整理回执 · ' + (it.status || '')),
                    h('div', { style: theme.bodyText }, '新留下 ' + Number(it.newKept || 0) + ' 条，归档 ' + Number(it.archived || 0) + ' 条'))
                  : h('div', { key: 'tl-' + i, style: row },
                    h('div', { style: theme.meta }, (it.type === 'diary' ? '日记' : '反思') + ' · ' + (it.day || '')),
                    h('div', { style: theme.bodyText }, it.text || '')));
              }
              if (nodes.length === 0) nodes.push(h('div', { key: 'tl-empty', style: theme.empty }, timelineKind === 'sleep' ? '还没有整理记录。今晚安静时会第一次整理。' : '还没有日记或反思。'));
              return nodes;
            })(),
            (timeline.items || []).length > 0
              ? h('div', { style: theme.toolbar }, h('button', { onClick: loadMoreTimeline, style: btn }, '加载更多'))
              : null,
            h('div', { style: theme.cardTitle }, '日记'),
            (timeline.diary || []).map((x) => h('div', { key: x.id, style: row },
              h('div', { style: theme.meta },
                h('span', { style: theme.mono }, String(x.id || '')),
                h('span', null, x.day),
                x.quarantined ? badge('已隔离', 'Warn') : null,
                (x.sourceRefs && x.sourceRefs.length) ? badge('来源: ' + x.sourceRefs.join(', '), 'Info') : badge('无来源', 'Muted'),
                (x.referencedByReflections && x.referencedByReflections.length) ? badge('被反思引用: ' + x.referencedByReflections.join(', '), 'Muted') : null),
              h('div', { style: theme.bodyText }, x.text))),
            (timeline.diary || []).length === 0 ? h('div', { style: theme.empty }, '还没有日记。等后台整理跑完一轮后会出现；也可以点「刷新时间线」。') : null,
            h('div', { style: theme.cardTitle }, '反思（含证据）'),
            (timeline.reflections || []).map((x) => h('div', { key: x.id, style: row },
              h('div', { style: theme.meta },
                h('span', { style: theme.mono }, String(x.id || '')),
                h('span', null, x.day),
                badge('证据: ' + ((x.evidenceRefs && x.evidenceRefs.length) ? x.evidenceRefs.join(', ') : (x.evidenceSource === 'unavailable' ? '无证据记录' : '—')),
                  x.evidenceSource === 'unavailable' ? 'Muted' : 'Info')),
              h('div', { style: theme.bodyText }, x.text))),
            (timeline.reflections || []).length === 0 ? h('div', { style: theme.empty }, '还没有反思。通常要等后台整理跑完一轮，这里才会有内容；可以点「刷新时间线」。') : null,
            h('div', { style: theme.cardTitle }, '自状态'),
            (timeline.selfStates || []).map((x) => h('div', { key: x.id, style: row },
              h('div', { style: theme.meta }, h('span', { style: theme.mono }, 'v' + x.version),
                h('span', null, new Date(x.created_at).toLocaleString()),
                x.layer && x.layer !== 'narrative'
                  ? badge(x.layer === 'slow' ? '慢层' : (x.layer === 'mid' ? '中层' : (x.layer === 'fast' ? '此刻' : String(x.layer))), 'Info')
                  : null),
              h('div', { style: theme.bodyText }, x.text))),
            (timeline.selfStates || []).length === 0 ? h('div', { style: theme.empty }, '还没有自状态记录。') : null,
            timeline.retryPending && Number((typeof timeline.retryPending === 'number' ? timeline.retryPending : timeline.retryPending.count) || 0) > 0
              ? h('div', { style: theme.notice }, badge('反思待重试：' + Number(typeof timeline.retryPending === 'number' ? timeline.retryPending : timeline.retryPending.count), 'Warn'),
                ' 后台反思/整合上一轮没有完成，候选已保留；无需操作，下次会自动重试。')
              : null)
          : h('div', { style: theme.hint }, loadingHint('正在加载时间线…')));

      const renderCandidates = () => h('section', null,
        h('h2', { style: theme.sectionTitle }, '候选审核'),
        h('p', { style: theme.pageLead }, '候选是 AI 想写进长期记忆、但还没正式生效的内容。你接受后才会成为正式记忆；拒绝或删除都不会影响已有记忆。'),
        h('div', { style: theme.toolbar },
          ['candidate', 'promoted', 'rejected', 'decayed'].map((status) => h('button', {
            key: status, onClick: () => loadCandidateStatus(status), style: candidateStatus === status ? primary : btn,
          }, status === 'candidate' ? '待判' : (status === 'promoted' ? '已通过' : (status === 'rejected' ? '已拒绝' : '已衰减')))),
          h('button', { onClick: () => load('candidates'), style: btn }, '刷新候选')),
        candidateTotal !== null
          ? h('div', { style: theme.cardHint }, '共 ' + candidateTotal + ' 条，已显示 ' + (candidates || []).length + ' 条')
          : null,
        candidates === null ? h('div', { style: theme.hint }, loadingHint('正在加载候选…')) : null,
        (candidates || []).map((item) => h('div', { key: item.id, style: row },
          h('div', { style: theme.meta },
            h('span', { style: theme.mono }, String(item.id || '')),
            h('span', null, `${item.kind} · ${item.status} · confidence ${Number(item.confidence).toFixed(2)}`)),
          h('div', { style: theme.bodyText }, item.content),
          h('div', null,
            h('button', { onClick: () => run('/api/candidate/status', { id: item.id, status: 'promoted' }), style: primary }, '接受'),
            h('button', { onClick: () => run('/api/candidate/status', { id: item.id, status: 'rejected' }), style: btn }, '拒绝'),
            confirmDelete === 'candidate:' + String(item.id || '')
              ? [
                h('button', { key: 'confirm', onClick: () => { setConfirmDelete(null); run('/api/candidate/delete', { id: item.id }) }, style: danger }, '确认删除？'),
                h('button', { key: 'cancel', onClick: () => setConfirmDelete(null), style: btn }, '取消'),
              ]
              : h('button', { onClick: () => setConfirmDelete('candidate:' + String(item.id || '')), style: btn }, '删除')))),
        candidates !== null && (candidates || []).length === 0
          ? h('div', { style: theme.empty },
            h('div', null, candidateStatus === 'candidate' ? '还没有待审核的候选（没有待判候选）。AI 在对话后可能提出候选，到时候会出现在这里，你可以接受或拒绝。' : '这个筛选下没有候选。'),
            candidateStatus !== 'candidate'
              ? h('button', { onClick: () => loadCandidateStatus('candidate'), style: btn }, '清除筛选')
              : null)
          : null,
        candidateTotal !== null && candidateTotal > (candidates || []).length
          ? h('div', { style: theme.toolbar }, h('button', { onClick: loadMoreCandidates, style: btn }, '加载更多'))
          : null);

      const renderGovernance = () => h('section', null,
        h('h2', { style: theme.sectionTitle }, '治理'),
        h('p', { style: theme.pageLead }, '这里管“谁说了算”和“能不能做”：生命周期切换、主体表达（AI 自己怎么说）与用户授权（你批准的许可，C-07/C-08）分开管理。高风险操作必须绑定 session 与 epoch，页面不会替你自动生成授权。'),
        c08Card(),
        lifecycle
          ? h('div', { style: theme.card },
            h('div', { style: theme.cardTitle }, '生命周期'),
            h('div', { style: theme.hint }, `生命周期：${lifecycle.state} · epoch ${lifecycle.epoch}`),
            h('div', { style: theme.cardHint }, '暂停 / 归档一般可以直接切；从暂停、归档、退役恢复到 active 以及退役，都属于高风险切换，需要上面的 C-08 绑定。'),
            h('div', null,
              h('button', { onClick: () => transition('paused'), style: btn }, '暂停'),
              h('button', { onClick: () => transition('archived'), style: btn }, '归档'),
              h('button', { onClick: () => transition('active'), style: btn }, '恢复启用'),
              h('button', { onClick: () => transition('retired'), style: btn }, '退役')))
          : h('div', { style: theme.card }, h('div', { style: theme.hint }, '还没有读取到生命周期状态（未连接或服务未启动）。')),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, '生成 owner 授权（C-08 显式绑定，UI 不代填）'),
          h('div', { style: theme.inline },
            h('input', { value: authAction, onChange: (e) => setAuthAction(e.target.value), placeholder: 'action，如 active', style: { ...input, width: 120 } }),
            h('input', { value: authDecision, onChange: (e) => setAuthDecision(e.target.value), placeholder: 'decisionCode（空则 owner_request）', style: { ...input, width: 200 } }),
            h('input', { value: authExpires, onChange: (e) => setAuthExpires(e.target.value), placeholder: 'expiresAt（ISO 或毫秒时间戳，未来）', style: { ...input, width: 260 } })),
          h('div', { style: theme.inline },
            h('input', { value: authSession, onChange: (e) => setAuthSession(e.target.value), placeholder: 'grantorSessionRef', style: { ...input, width: 170 } }),
            h('input', { value: authEpoch, onChange: (e) => setAuthEpoch(e.target.value), placeholder: 'grantorEpoch', style: { ...input, width: 100 } }),
            h('input', { value: authScope, onChange: (e) => setAuthScope(e.target.value), placeholder: 'scope JSON，如 {"action":"active"}', style: { ...input, width: 240 } })),
          h('div', { style: theme.inline },
            h('input', { value: authTargets, onChange: (e) => setAuthTargets(e.target.value), placeholder: 'targets，逗号分隔（可空）', style: { ...input, width: 220 } }),
            h('button', { onClick: authorize, style: primary }, '生成 owner 授权')),
          h('div', { style: theme.cardHint }, 'action 可填 active / restore（恢复包）或 deleted（删除）；scope 必须覆盖执行动作（删除用 {"action":"deleted"}，恢复用 {"action":"restore"} 或 {"action":"active"}）；grantorSessionRef 与 grantorEpoch 必须与执行时的 sessionRef / epoch 完全一致。创建成功后授权 id 会自动回填到上方的 authorizationRef；下面的「主体表达 vs 用户授权」区只读列出 /api/expressions（含已撤销/已过期状态）。')),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, '主体表达 vs 用户授权（C-07）'),
          h('div', { style: theme.cardHint }, '主体表达≠用户授权：主体表达只记录主体自己的意愿（expressed_yes / expressed_no / undecided / unreachable / not_requested / skipped_by_owner），不是同意或授权；用户授权只能由 owner 显式授予并绑定执行 session/epoch 与 scope/targets。'),
          h('div', { style: theme.inline }, h('button', { onClick: () => load('governance'), style: btn }, '刷新主体表达/授权')),
          h('div', { style: { ...theme.cardTitle, marginTop: 8 } }, '主体表达（subject_expressions · type: expression）'),
          expressions === null ? h('div', { style: theme.hint }, loadingHint('正在加载主体表达与用户授权…')) : null,
          ((expressions && expressions.expressions) || []).map((x) => h('div', { key: 'expression-' + x.id, style: row },
            h('div', { style: theme.meta },
              h('span', { style: theme.mono }, String(x.id || '')),
              badge(x.subjectExpression || '—', 'Info'),
              badge(x.action || '', 'Muted'),
              badge(x.status || '', x.status === 'active' ? 'Ok' : 'Muted'),
              h('span', null, x.requestedAt ? new Date(x.requestedAt).toLocaleString() : '')),
            h('div', { style: theme.bodyText }, 'AI 当时表达：' + (x.subjectExpression || '—') + ' · 动作：' + (x.action || '—') + ' · 状态：' + (x.status || '—')),
            h('details', null,
              h('summary', { style: theme.detailsSummary }, '原始记录 JSON'),
              h('pre', { style: theme.pre }, JSON.stringify(x, null, 2))))),
          (expressions && (expressions.expressions || []).length === 0) ? h('div', { style: theme.empty }, '还没有主体表达。AI 在需要表明自己意愿时才会记录。') : null,
          h('div', { style: { ...theme.cardTitle, marginTop: 8 } }, '用户授权（owner_authorizations · type: authorization）'),
          ((expressions && expressions.authorizations) || []).map((x) => h('div', { key: 'authorization-' + x.id, style: row },
            h('div', { style: theme.meta },
              h('span', { style: theme.mono }, String(x.id || '')),
              badge(x.decisionCode || '', 'Info'),
              badge(x.action || '', 'Muted'),
              badge(x.status || '', x.status === 'active' ? 'Ok' : 'Muted'),
              h('span', null, x.grantedAt ? new Date(x.grantedAt).toLocaleString() : '')),
            h('div', { style: theme.bodyText }, '动作：' + (x.action || '—') + ' · 决定：' + (x.decisionCode || '—') + ' · 状态：' + (x.status || '—') + ' · 绑定会话：' + (x.grantorSessionRef || '—') + ' · epoch：' + (x.grantorEpoch !== null && x.grantorEpoch !== undefined ? x.grantorEpoch : '—')),
            h('details', null,
              h('summary', { style: theme.detailsSummary }, '原始记录 JSON'),
              h('pre', { style: theme.pre }, JSON.stringify(x, null, 2))))),
          (expressions && (expressions.authorizations || []).length === 0) ? h('div', { style: theme.empty }, '还没有用户授权。需要恢复、删除或退役时，在上面的「生成 owner 授权」里创建。') : null),
        h('div', { style: theme.card },
          h('div', { style: theme.cardHint }, '删除（delete-inventory）和从 LifePackage 恢复（restore-package）的入口在「备份与恢复」栏，它们共用上面的 C-08 字段；勾选人工离线确认和输入 DELETE 都在那一栏。')));

      const quietSettings = settingsView && settingsView.quietOrganize ? settingsView.quietOrganize : null;
      const quietOn = Boolean(quietSettings && quietSettings.enabled === true);
      const quietNoticeSeen = Boolean(quietSettings && quietSettings.noticeSeen === true);
      const renderMore = () => h('section', null,
        h('h2', { style: theme.sectionTitle }, '更多'),
        h('p', { style: theme.pageLead }, '这里放一些边角但重要的记录：牵挂/前瞻、未决事项、沙箱注记、习惯影子，以及最近的审计流水。'),
        h('div', { style: theme.card, 'data-dsh-part': 'life-quiet-organize' },
          h('div', { style: theme.cardTitle }, '安静整理与语义索引'),
          quietSettings && quietNoticeSeen !== true
            ? h('div', { style: theme.notice },
              h('div', null, '安静整理偶尔会把最近的摘要交给云端模型；语义索引只在本机做；可随时一键关闭。'),
              h('div', { style: theme.inline },
                h('button', { onClick: () => run('/api/settings/quiet-organize', { enabled: true, acknowledgeNotice: true }), style: primary }, '开启安静整理'),
                h('button', { onClick: () => run('/api/settings/quiet-organize', { enabled: false }), style: btn }, '一键关闭')))
            : null,
          h('div', { style: theme.inline },
            // Only turning it ON is gated by the notice; a switch that is
            // already on stays operable so "可关" holds before acknowledgement.
            h('button', { onClick: () => run('/api/settings/quiet-organize', { enabled: !quietOn }), style: btn, disabled: Boolean(quietSettings) && !quietNoticeSeen && !quietOn }, quietOn ? '关闭安静整理' : '开启安静整理'),
            h('button', { onClick: () => run('/api/settings/quiet-organize', { enabled: false }), style: btn }, '一键关闭'),
            h('button', { onClick: () => run('/api/sleep/dry-run', {}), style: btn }, '试运行'),
            h('button', { onClick: () => run('/api/sleep/run', {}), style: btn }, '立即整理一次'),
            h('button', { onClick: () => run('/api/embeddings/rebuild', {}), style: btn }, '重建索引')),
          h('div', { style: theme.cardHint }, '试运行不会改动任何数据。'),
          h('div', { style: theme.hint }, '语义索引：' + (observability && observability.embed && observability.embed.coverage !== null && observability.embed.coverage !== undefined ? Math.round(Number(observability.embed.coverage) * 100) + '%' : '未知')
            + (observability && observability.embed ? ' · 模型 ' + (observability.embed.model || '未知') + ' · 维度 ' + (observability.embed.dim === null || observability.embed.dim === undefined ? '未知' : observability.embed.dim) + ' · ' + embedText(observability.embed.status) : '')),
          h('div', { style: theme.inline },
            h('button', { onClick: () => run('/api/settings/embed', { enabled: !(observability && observability.embed && observability.embed.enabled !== false) }), style: btn }, observability && observability.embed && observability.embed.enabled === false ? '开启语义索引' : '关闭语义索引')),
          h('div', { style: theme.inline },
            h('span', null, '回合记忆栏：'),
            h('button', { onClick: () => run('/api/settings/turn-tail', { mode: 'silent' }), style: btn }, '静默'),
            h('button', { onClick: () => run('/api/settings/turn-tail', { mode: 'transparent' }), style: btn }, '显示条数'),
            h('button', { onClick: () => run('/api/settings/turn-tail', { mode: 'off' }), style: btn }, '关闭'))),
        // FR-41 / audit v1.0 UX P2-7: show the context switches and the same
        // one-time auto-tag notice as 3210. Acknowledging uses the existing
        // endpoint; full editing stays on the 3210 page.
        (function () {
          const ctx = settingsView && settingsView.context ? settingsView.context : null;
          const on = Boolean(ctx && ctx.enabled === true);
          const autotagOn = Boolean(ctx && ctx.autotag === true);
          const noticeSeen = Boolean(ctx && ctx.noticeSeen === true);
          return h('div', { style: theme.card, 'data-dsh-part': 'life-context' },
            h('div', { style: theme.cardTitle }, '情境激活与自动打标（只读状态）'),
            ctx
              ? h('div', { style: theme.hint },
                '情境激活：' + (on ? '已开启' : '已关闭')
                + ' · 自动打标：' + (autotagOn ? '已开启' : '已关闭')
                + (noticeSeen ? '' : '（首次告知尚未确认）'))
              : h('div', { style: theme.hint }, '情境激活状态暂时读不到（未连接或服务未启动）。'),
            autotagOn && noticeSeen !== true
              ? h('div', { style: theme.notice },
                h('div', null, '关于自动打标的一次性告知：自动打标只在本地用规则给记忆加小标签（话题/对象/场景/时段），不调用模型、不联网；标签来源会标出来（你加的 / 自动标记），你随时可以一键去掉。你点「我知道了」之前，不会写任何自动标签。'),
                h('div', { style: theme.inline },
                  h('button', { onClick: () => run('/api/settings/context', { acknowledgeNotice: true }), style: primary }, '我知道了'),
                  h('button', { onClick: () => run('/api/settings/context', { autotag: false }), style: btn }, '关闭自动打标')))
              : null,
            h('div', { style: theme.cardHint }, '这里只显示状态与首次告知；开启/关闭情境激活、清除自动标签等完整设置在本地维护页（127.0.0.1:3210）的「设置 → 情境激活」里。'));
        })(),
        extras === null
          ? h('div', { style: theme.hint }, loadingHint('正在加载更多记录…'))
          : h('div', null,
            h('div', { style: theme.card },
              h('div', { style: theme.cardTitle }, '牵挂 / 前瞻'),
              (extras.prospective || []).map((x) => h('div', { key: x.id, style: row },
                h('div', { style: theme.meta }, badge(x.status || '', 'Muted'), h('span', null, x.due_at ? new Date(x.due_at).toLocaleString() : '')),
                h('div', { style: theme.bodyText }, x.content))),
              (extras.prospective || []).length === 0 ? h('div', { style: theme.empty }, '还没有牵挂 / 前瞻。需要提醒或以后想做的事出现时会记在这里。') : null),
            h('div', { style: theme.card },
              h('div', { style: theme.cardTitle }, '未决事项'),
              (extras.decisions || []).map((x) => h('div', { key: x.id, style: row },
                h('div', { style: theme.meta }, badge(x.status || '', 'Muted'), h('span', null, new Date(x.created_at).toLocaleString())),
                h('div', { style: theme.bodyText }, x.question),
                h('button', { onClick: () => run('/api/decision/status', { id: x.id, status: 'resolved', context: 'resolved from panel' }), style: btn }, '标记已解决'))),
              (extras.decisions || []).length === 0 ? h('div', { style: theme.empty }, '还没有未决事项。有拿不准的问题时会出现在这里，你可以标记已解决。') : null),
            h('div', { style: theme.card },
              h('div', { style: theme.cardTitle }, '沙箱'),
              h('div', { style: theme.cardHint }, '沙箱是临时想法/草稿区，不会自动进入正式记忆；你可以把它当作试验田。'),
              h('div', { style: theme.inline },
                h('input', {
                  value: noteText, 'aria-label': '新沙箱注记', placeholder: '新沙箱注记（临时想法/草稿）',
                  style: { ...input, flex: 1, minWidth: 'min(200px, 100%)' },
                  onChange: (e) => setNoteText(e && e.target ? e.target.value : ''),
                  onKeyDown: (e) => { if (e && e.key === 'Enter') { if (e.preventDefault) e.preventDefault(); addNote(); } },
                }),
                h('button', { onClick: addNote, disabled: noteSaving, style: btn }, noteSaving ? '添加中…' : '新增注记')),
              (extras.sandbox || []).map((x) => h('div', { key: x.id, style: row },
                h('div', { style: theme.meta }, badge(x.kind || '', 'Muted'), badge(x.status || '', 'Muted')),
                h('div', { style: theme.bodyText }, x.content),
                confirmDelete === 'sandbox:' + String(x.id || '')
                  ? [
                    h('button', { key: 'confirm', onClick: () => { setConfirmDelete(null); run('/api/sandbox/delete', { id: x.id }) }, style: danger }, '确认删除？'),
                    h('button', { key: 'cancel', onClick: () => setConfirmDelete(null), style: btn }, '取消'),
                  ]
                  : h('button', { onClick: () => setConfirmDelete('sandbox:' + String(x.id || '')), style: btn }, '删除'))),
              (extras.sandbox || []).length === 0 ? h('div', { style: theme.empty }, '还没有沙箱注记。可以点「新增注记」随手记一条。') : null),
            h('div', { style: theme.card },
              h('div', { style: theme.cardTitle }, '习惯影子'),
              (extras.habits || []).map((x) => h('div', { key: x.id, style: row },
                h('div', { style: theme.meta }, h('span', null, `${x.cue} → ${x.action}${x.result ? ' → ' + x.result : ''}`)),
                confirmDelete === 'habit:' + String(x.id || '')
                  ? [
                    h('button', { key: 'confirm', onClick: () => { setConfirmDelete(null); run('/api/habit/delete', { id: x.id }) }, style: danger }, '确认清除？'),
                    h('button', { key: 'cancel', onClick: () => setConfirmDelete(null), style: btn }, '取消'),
                  ]
                  : h('button', { onClick: () => setConfirmDelete('habit:' + String(x.id || '')), style: btn }, '清除'))),
              (extras.habits || []).length === 0 ? h('div', { style: theme.empty }, '还没有习惯影子。观察到的固定模式（触发 → 做法 → 结果）会出现在这里。') : null),
            h('div', { style: theme.card },
              h('div', { style: theme.cardTitle }, '审计'),
              h('div', { style: theme.cardHint }, '最近 10 条审计流水；原始 payload 收在可展开的 details 里，平时不打扰你。'),
              (extras.audit || []).slice(0, 10).map((x) => h('div', { key: x.id, style: row },
                h('div', { style: theme.meta }, h('span', { style: theme.mono }, x.event), h('span', null, new Date(x.created_at).toLocaleString())),
                h('details', null,
                  h('summary', { style: theme.detailsSummary }, '原始记录 JSON'),
                  h('pre', { style: theme.pre }, String(x.payload_json && typeof x.payload_json === 'object' ? JSON.stringify(x.payload_json, null, 2) : (x.payload_json || '')))))),
              (extras.audit || []).length === 0 ? h('div', { style: theme.empty }, '还没有审计流水。') : null)));

      const renderBackup = () => h('section', null,
        h('h2', { style: theme.sectionTitle }, '备份与恢复'),
        h('p', { style: theme.pageLead }, '这里做加密备份、校验、导入导出，以及从 LifePackage 恢复或彻底删除。删除不可逆：需要输入 DELETE，并通过 C-08 授权绑定（授权 id / sessionRef / epoch 填在上面一栏）。'),
        c08Card(),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, '备份与导出'),
          status
            ? h('details', null,
              h('summary', { style: theme.detailsSummary }, '当前计数（审计用，点开看 JSON）'),
              h('pre', { style: theme.pre }, JSON.stringify(status.counts || {}, null, 2)))
            : null,
          h('div', { style: theme.inline },
            h('button', { onClick: () => run('/api/backup', {}), style: primary }, '加密备份'),
            h('button', { onClick: refreshOverview, style: btn }, '刷新'),
            h('button', { onClick: exportJson, style: btn }, '导出 JSON'),
            h('input', { type: 'file', accept: 'application/json', onChange: async (event) => { const file = event.target.files?.[0]; if (!file) return; try { await run('/api/import', JSON.parse(await file.text())); } catch (error) { setMsg('导入失败：' + describeError(error)); } }, style: { ...input, marginTop: 4 } })),
          h('div', { style: theme.cardHint }, '「加密备份」是唯一的备份动作，生成加密包；「导出 JSON」只用于你主动导出查看，不会自动外发。'),
          h('div', { style: theme.inline },
            h('input', { value: verifyPath, onChange: (e) => setVerifyPath(e.target.value), placeholder: '备份文件路径', style: { ...input, flex: 1, minWidth: 'min(200px, 100%)' } }),
            h('button', { onClick: () => run('/api/verify', { path: verifyPath }), style: btn }, '校验'))),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, '从 LifePackage 恢复（restore-package，恢复到新路径）'),
          h('div', { style: theme.inline },
            h('input', { value: packagePath, onChange: (e) => setPackagePath(e.target.value), placeholder: 'LifePackage .life 路径', style: { ...input, width: 230 } }),
            h('input', { value: targetPath, onChange: (e) => setTargetPath(e.target.value), placeholder: '新目标 db 路径（必须不存在）', style: { ...input, width: 220 } })),
          h('div', { style: theme.inline },
            h('input', { value: ledgerPath, onChange: (e) => setLedgerPath(e.target.value), placeholder: '治理账本 entries JSON 路径', style: { ...input, width: 210 } }),
            h('input', { value: hwmPath, onChange: (e) => setHwmPath(e.target.value), placeholder: 'HWM anchor 路径', style: { ...input, width: 170 } }),
            h('button', { onClick: restorePackage, style: primary }, '恢复包')),
          h('div', { style: theme.inline },
            h('input', { value: restoreTargets, onChange: (e) => setRestoreTargets(e.target.value), placeholder: '恢复 targets，逗号分隔（可空；授权绑定 targets 时必填）', style: { ...input, width: 230 } }),
            h('input', { value: restoreGuarantee, onChange: (e) => setRestoreGuarantee(e.target.value), placeholder: 'anchor guarantee（可空，默认 file）', style: { ...input, width: 190 } }),
            h('label', { style: { fontSize: 12, marginTop: 4, marginRight: 4, display: 'inline-flex', alignItems: 'center', gap: 4 } },
              h('input', { type: 'checkbox', checked: ackManualAnchorAudit === true, onChange: (e) => setAckManualAnchorAudit(Boolean(e.target.checked)) }),
              ' 人工离线确认 HWM 锚点可信（ackManualAnchorAudit）')),
          h('div', { style: theme.cardHint }, '恢复需要上方的 owner 授权 id / sessionRef / epoch（C-08）：授权 action=active 或 restore，grantorSessionRef 与 sessionRef 一致、grantorEpoch 与 epoch 一致；HWM guarantee=file（非可信锚点）时必须勾选人工离线确认，否则返回 RESTORE_ANCHOR_UNTRUSTED。')),
        h('div', { style: theme.cardDanger },
          h('div', { style: theme.cardTitle }, '删除（delete-inventory 全副本清单）'),
          h('div', { style: theme.inline },
            h('input', { value: path, onChange: (e) => setPath(e.target.value), placeholder: '要删除的 db 路径（空=服务默认库）', style: { ...input, width: 250 } }),
            h('input', { value: confirm, onChange: (e) => setConfirm(e.target.value), placeholder: '输入 DELETE 才能删除', style: { ...input, width: 140 } }),
            h('button', { onClick: deleteInventory, style: danger }, '执行删除')),
          h('div', { style: theme.inline },
            h('input', { value: deleteScope, onChange: (e) => setDeleteScope(e.target.value), placeholder: '删除 scope JSON（可空，默认 {"action":"deleted"}）', style: { ...input, width: 250 } }),
            h('input', { value: deleteTargets, onChange: (e) => setDeleteTargets(e.target.value), placeholder: '删除 targets，逗号分隔（可空）', style: { ...input, width: 190 } }),
            h('input', { value: deleteIdempotencyKey, onChange: (e) => setDeleteIdempotencyKey(e.target.value), placeholder: 'idempotencyKey（可空）', style: { ...input, width: 150 } })),
          h('div', { style: theme.cardHint }, '删除需要上方的 owner 授权 id / sessionRef / epoch（C-08）：授权 action=deleted 且 scope 覆盖 {"action":"deleted"}，grantorSessionRef 与 sessionRef 一致、grantorEpoch 与 epoch 一致；否则返回 DELETE_AUTHORIZATION_REQUIRED / DELETE_AUTHORIZATION_*。成功回执原样展示 authorizationRef 与 authorization 字段。')),
        receipt ? h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, '删除回执（三栏）'),
          h('div', { style: theme.hint }, '总状态：' + receipt.status + '（ok=' + String(receipt.ok) + '）' + (receipt.receiptId ? ' · ' + receipt.receiptId : '')),
          h('div', { style: { borderTop: '1px solid var(--dsw-alias-border, #d9dee7)', padding: '6px 0' } },
            h('div', { style: { fontWeight: 700, fontSize: 12 } }, '1. 本地已删（removed）'),
            h('div', { style: { fontSize: 12 } }, receipt.local.deleted.length > 0 ? '已删：' + receipt.local.deleted.join('；') : '已删：（无本地副本被删除，或回执未提供）'),
            receipt.local.absent.length > 0 ? h('div', { style: { fontSize: 12 } }, '本就不存在：' + receipt.local.absent.join('；')) : null,
            receipt.local.failed.length > 0 ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-text-warning, #b45309)' } }, '未删/失败：' + receipt.local.failed.join('；')) : null,
            receipt.local.kept.length > 0 ? h('div', { style: { fontSize: 12 } }, '按设计保留：' + receipt.local.kept.join('；')) : null),
          h('div', { style: { borderTop: '1px solid var(--dsw-alias-border, #d9dee7)', padding: '6px 0' } },
            h('div', { style: { fontWeight: 700, fontSize: 12 } }, '2. 物理清理状态（physical_cleanup）'),
            h('div', { style: { fontSize: 12 } }, '状态：' + receipt.physical.state + (receipt.physical.bytesReclaimed !== null ? ' · 回收字节：' + receipt.physical.bytesReclaimed : '')),
            h('div', { style: { fontSize: 12 } }, receipt.physical.walShm),
            receipt.physical.remaining.length > 0 ? h('div', { style: { fontSize: 12 } }, '仍残留：' + receipt.physical.remaining.join('；')) : null),
          h('div', { style: { borderTop: '1px solid var(--dsw-alias-border, #d9dee7)', padding: '6px 0' } },
            h('div', { style: { fontWeight: 700, fontSize: 12 } }, '3. 不可控副本（uncontrolled / notControlled）'),
            receipt.uncontrolled.length > 0
              ? h('div', { style: { fontSize: 12 } }, receipt.uncontrolled.map((x) => x.label + (x.reason ? '（' + x.reason + '）' : '')).join('；'))
              : h('div', { style: { fontSize: 12 } }, '回执未列出具体不可控项（unknown）。'),
            h('div', { style: { fontSize: 12, opacity: 0.85 } }, receipt.claim)),
          receipt.failures.length > 0 ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-text-warning, #b45309)' } }, '失败项：' + receipt.failures.map((x) => (x && (x.code || x.message)) ? String(x.code || x.message) : String(x)).join('；')) : null,
          receipt.warnings.length > 0 ? h('div', { style: { fontSize: 12, opacity: 0.8 } }, '警告：' + receipt.warnings.map((x) => (x && (x.code || x.message)) ? String(x.code || x.message) : String(x)).join('；')) : null,
          h('details', null,
            h('summary', { style: theme.detailsSummary }, '原始回执 JSON（审计用，含 authorizationRef / authorization）'),
            h('pre', { style: theme.pre }, JSON.stringify(receipt.raw, null, 2)))) : null);

      // FR-47 / audit v1.0 UX P2-7: 资料 panel — read-only list + FTS search.
      // Collapsed when there is no data; never offers edit/delete here (those
      // stay on the local 3210 page and need their own auth).
      const renderDocs = () => {
        const items = docsView && Array.isArray(docsView.items) ? docsView.items : [];
        const hasData = docsView !== null && items.length > 0;
        const searchItems = docsSearch && Array.isArray(docsSearch.items) ? docsSearch.items : [];
        return h('section', null,
          h('h2', { style: theme.sectionTitle }, '资料'),
          h('p', { style: theme.pageLead }, '这里只读查看你自己写的资料：搜关键词、看标题和摘要。资料不会自动带进对话，也不参与「想起」；要新建、编辑、归档或删除，请到本地维护页（127.0.0.1:3210）的「资料」栏。'),
          h('div', { style: theme.card, 'data-dsh-part': 'life-docs-search' },
            h('div', { style: theme.cardTitle }, '搜索资料'),
            h('div', { style: theme.inline },
              h('input', {
                value: docsQuery, 'aria-label': '搜索资料', placeholder: '搜索资料（关键词）',
                style: { ...input, flex: 1, minWidth: 'min(180px, 100%)' },
                onChange: (e) => setDocsQuery(e && e.target ? e.target.value : ''),
                onKeyDown: (e) => { if (e && e.key === 'Enter') { if (e.preventDefault) e.preventDefault(); searchDocs(); } },
              }),
              h('button', { onClick: searchDocs, style: btn }, '搜索'),
              h('button', { onClick: () => { setDocsQuery(''); setDocsSearch(null); setDocsSearchNote(''); }, style: btn }, '清除')),
            docsSearchNote ? h('div', { style: theme.hint, role: 'status' }, docsSearchNote) : null,
            docsSearch
              ? (searchItems.length > 0
                ? searchItems.map((item) => h('div', { key: 'doc-hit-' + String(item.id || ''), style: row },
                  h('div', { style: theme.meta },
                    h('span', null, String(item.title || '（无标题）')),
                    h('span', null, 'v' + String(item.currentVersion !== undefined && item.currentVersion !== null ? item.currentVersion : '?')
                      + ' · ' + (item.updatedAt ? new Date(item.updatedAt).toLocaleString() : '时间未知')
                      + ' · ' + docOriginLabel(item.originType))),
                  h('div', { style: theme.bodyText }, String(item.snippet || '（无摘要）'))))
                : h('div', { style: theme.empty }, '没有找到匹配的资料。'))
              : null),
          h('details', { style: theme.card, 'data-dsh-part': 'life-docs', open: hasData ? true : undefined },
            h('summary', { style: theme.cardTitle }, '资料清单（只读）' + (docsView === null ? '' : (hasData ? ' · ' + items.length + ' 篇' : ' · 无数据'))),
            docsView === null
              ? h('div', { style: theme.hint }, loadingHint('正在加载资料…'))
              : (hasData
                ? items.map((item) => h('div', { key: 'doc-' + String(item.id || ''), style: row },
                  h('div', { style: theme.meta },
                    h('span', null, String(item.title || '（无标题）')),
                    badge(docStatusLabel(item.status), 'Muted')),
                  h('div', { style: theme.hint },
                    'v' + String(item.currentVersion !== undefined && item.currentVersion !== null ? item.currentVersion : '?')
                    + ' · ' + (item.updatedAt ? new Date(item.updatedAt).toLocaleString() : '时间未知')
                    + ' · ' + docOriginLabel(item.originType))))
                : h('div', { style: theme.empty }, '还没有资料。资料只在这里给你查，不会自动带进对话。'))));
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
          h('div', { style: theme.cardTitle }, '先完成本地配对'),
          h('div', { style: theme.hint }, '配对后这里会显示概览、记忆、时间线、候选审核、治理、资料、更多和备份与恢复。token 只保存在这个浏览器里；没有免 token 模式。'));

      const footer = h('footer', { style: theme.pageFooter },
        h('details', null,
          h('summary', { style: theme.detailsSummary }, '名词解释：候选 / 纠错 / 隔离 / epoch / C-08 授权（点开看白话版）'),
          h('div', { style: theme.hint },
            h('div', null, h('span', { style: theme.glossaryTerm }, '候选'), 'AI 觉得值得长期记住、但还没正式写进去的内容，需要你接受或拒绝。'),
            h('div', null, h('span', { style: theme.glossaryTerm }, '纠错'), '把一条旧记忆改成新内容，同时保留旧值和修改理由，方便你核对。'),
            h('div', null, h('span', { style: theme.glossaryTerm }, '隔离'), '被标为不可信、不再参与使用的旧日记或记忆（例如历史遗留、没有来源的条目）。'),
            h('div', null, h('span', { style: theme.glossaryTerm }, 'epoch'), '生命周期版本号，每次状态切换会变化；高风险操作必须写明你看到的 epoch。'),
            h('div', null, h('span', { style: theme.glossaryTerm }, 'C-08 授权'), '你本人显式签发的许可，写明动作、范围、有效时间，并与执行时的 sessionRef 和 epoch 绑定；页面不会替你自动生成。'))),
        h('details', null,
          h('summary', { style: theme.detailsSummary }, '数据边界与首日披露（点开看）'),
          h('div', { style: theme.hint },
            h('div', null, '• 主对话与后台记忆处理（编码/日记/反思/唤醒）会经 qianwen 路由发给云端模型处理者 DeepSeek；记忆档案保存在本机 life.db。'),
            h('div', null, '• 首日披露：这是被创建的 AI，没有虚构的过去，记忆从今天开始。'),
            h('div', null, '• 独立审查者（6.3Astra / Gemini）只在用户主动导出并确认后看到样本，不会自动外发。'),
            h('div', null, '• 不可控面（not_controlled）：主对话、DSH 会话日志、DSH telemetry、provider 侧副本、错误栈与本地日志；拦截/排除注册失败时按未受控记录，不宣称已接管。'),
            h('div', null, '• no_record 不是防外发模式：本轮内容仍会发往云端，DSH 会话与 provider 侧副本仍可能留存。本插件不提供零出站（local_only）模式。'),
            h('div', null, '• 供应商留存/训练条款：unknown（未核实）——对 DeepSeek / qianwen 路由方 / 6.3Astra / Gemini 等路由参与方，数据留存与训练条款尚未确认，一律按未知处理，不要假设发出去的内容会被删除；provider 侧副本仍属 not_controlled（与 capture.js FIRST_DAY_DISCLOSURE 口径一致）。'),
            h('div', null, '• legacy bootstrap gap（历史遗留）：旧数据没有完整的来源链与 seed 备份，已在验收与审计中登记；本插件不为旧记录伪造来源，也不把它们当作可验证证据，时间线中来源/反思证据可能显示为不可用。'))));

      return h('div', { style: theme.page, 'data-dsh-plugin': '@local/dsh-life-bundle', 'data-dsh-part': 'life-page' },
        header,
        h('div', { style: theme.pageBody },
          nav,
          h('main', { style: theme.content, role: 'tabpanel', id: 'life-panel', 'aria-labelledby': 'life-tab-' + tab, 'aria-label': tr('app.title', '生命记忆') },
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
          h('div', { style: theme.brandMark }, '生'),
          h('div', null,
            h('div', { style: theme.cardTitle }, '生命记忆'),
            h('div', { style: theme.subtitle }, '这是「生命记忆」的紧凑设置卡：只负责本地服务地址、token 配对和入口。记忆浏览、候选审核、治理、备份与恢复都在左侧栏的「生命记忆」整页里，不再堆在设置页。'))),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, '本地服务地址'),
          h('div', { style: theme.inline },
            h('input', { value: pairing.baseInput, onChange: (e) => pairing.setBaseInput(e.target.value), placeholder: '本地服务地址（默认 ' + DEFAULT_BASE + '）', style: { ...input, flex: 1, minWidth: 'min(220px, 100%)' } }),
            h('button', { onClick: pairing.saveBase, style: btn }, '保存地址')),
          h('div', { style: theme.cardHint }, '只接受本机回环地址（' + DEFAULT_BASE + ' 或 http://localhost:端口）。地址只保存在本浏览器，不会发给任何外部服务。')),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, '配对本地服务'),
          h('div', { style: { ...theme.inline, marginBottom: 6 } },
            h('span', { style: { ...theme.pill, ...(pairing.token ? (pairing.status ? theme.pillOn : theme.pillOff) : theme.pillOff) } },
              pairing.token ? (pairing.status ? '已配对 · 已连接' : '已配对 · 等待连接') : '未配对'),
            h('span', { style: { fontSize: 12, opacity: 0.8 } },
              pairing.token ? '已配对本地 life 服务（token 只保存在本浏览器）。' : '未配对：本机会自动配对；失败时再从 3210 页面复制 token 粘贴。')),
          pairing.token
            ? h('div', { style: theme.inline },
              h('span', { style: { flex: 1, minWidth: 'min(200px, 100%)', fontSize: 12 } }, '已配对本地 life 服务（token 仅保存在本浏览器 localStorage，每次请求带 x-life-ui-token）。'),
              h('button', { onClick: pairing.unpair, style: btn }, '解除配对'))
            : h('div', null,
              h('div', { style: theme.inline },
                h('button', { onClick: () => pairing.autoPair(false), style: primary }, '自动配对（本机）'),
                h('input', { type: 'password', value: pairing.tokenInput, onChange: (e) => pairing.setTokenInput(e.target.value), placeholder: '本地能力 token（至少 16 字符，手动回退）', style: { ...input, flex: 1, minWidth: 'min(180px, 100%)' } }),
                h('button', { onClick: pairing.pair, style: btn }, '手动配对并连接'))),
          h('div', { style: theme.cardHint }, '通常无需手动：本机面板打开时会自动配对（服务端只对回环来源发放 token）；失败时再从本地维护页 ' + DEFAULT_BASE + ' 复制 token 粘贴。每次请求带 x-life-ui-token，保存在本浏览器 localStorage，可随时解除配对。')),
        h('div', { style: theme.card },
          h('div', { style: theme.cardTitle }, '显示方式'),
          h('div', { style: theme.cardHint }, '显示方式：DSH 左侧栏页面「生命记忆」。点击左侧栏的「生命记忆」入口，或点下面的按钮直接打开整页界面。'),
          h('button', { onClick: () => navigate.open(), style: primary }, '打开生命记忆')),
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
            disposeSide = ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 32, label: '生命记忆' }, LifeSidebarIcon);
          } catch (error) {
            disposeMain();
            throw error;
          }
          return () => { disposeSide(); disposeMain(); };
        }));
        // Settings: compact card only (no data panels).
        const offSettings = ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: PANEL_ID, order: 90, label: '生命记忆',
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
        return () => {
          for (const dispose of [offBundle, offSettings, offPage, offTurnTail]) {
            try { if (typeof dispose === 'function') dispose(); } catch (error) { /* already disposed */ }
          }
          try { if (typeof offLocale === 'function') offLocale(); } catch (error) { /* already disposed */ }
          lifeTranslate = null;
        };
      },
    };
  },
});
