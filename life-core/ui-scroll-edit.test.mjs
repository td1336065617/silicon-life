/**
 * UI scroll / overflow / inline-edit fix (2026-12-25):
 *   1. DSH「生命记忆」整页 (dsh-life-bundle/client.js) must fit the fixed-height
 *      DSH main slot and scroll INSIDE its own <main> (never rely on the host):
 *      root height 100% + overflow hidden, pageBody overflow hidden, nav and
 *      main overflow-y auto with min-height 0, long ids / evidence lists wrap.
 *      The old code defined `content` twice in `theme`, so the text style
 *      shadowed the <main> layout style — that duplicate key must stay gone.
 *   2. 3210 maintenance page (life-core/ui.mjs) `.badge` must wrap long evidence
 *      / source refs instead of widening the page (scrollWidth blew up to 7657).
 *   3. No browser dialogs (`prompt` / `confirm` / `alert`) anywhere in the two
 *      UIs: memory editing is an inline textarea editor with 保存/取消, sandbox
 *      notes use an inline input, deletes are two-step inline confirmations.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'

const CLIENT_SOURCE = readFileSync(new URL('../dsh-life-bundle/client.js', import.meta.url), 'utf8')
const UI_SOURCE = readFileSync(new URL('./ui.mjs', import.meta.url), 'utf8')
const UI_BASE = 'http://127.0.0.1:3210'
const UI_TOKEN = 'ui-scroll-edit-test-token-2026'

/** Embedded life dictionary of the DSH panel (FR-50 batch 2: copy lives there). */
function clientZh() {
  const marker = 'const LIFE_MESSAGES = '
  const start = CLIENT_SOURCE.indexOf(marker)
  const end = CLIENT_SOURCE.indexOf(';\n    // Bound by apply', start)
  assert.ok(start >= 0 && end > start, 'client.js must embed LIFE_MESSAGES')
  return vm.runInNewContext('(' + CLIENT_SOURCE.slice(start + marker.length, end) + ')', {}).zh
}

/** The zh copy exists in the dictionary AND is rendered through its tr() key. */
function usesCopy(zh) {
  const dict = clientZh()
  const key = Object.keys(dict).find((k) => dict[k] === zh)
  assert.ok(key, 'client.js life dictionary must carry the zh copy: ' + zh)
  assert.ok(CLIENT_SOURCE.includes("tr('" + key + "')"), `client.js must render ${zh} through tr('${key}')`)
  return key
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.children)
}
function walk(node, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const item of node) walk(item, out); return out }
  if (node.type) out.push(node)
  walk(node.children, out)
  return out
}

/* ---------------------- client.js (DSH page) static ---------------------- */

test('client.js: no browser dialogs (window.prompt / confirm / alert) anywhere', () => {
  assert.equal(/window\.\s*(prompt|confirm|alert)\b/.test(CLIENT_SOURCE), false, 'client.js must not use window.prompt/confirm/alert')
  assert.equal(/(^|[^a-zA-Z0-9_$.])(prompt|confirm|alert)\s*\(/m.test(CLIENT_SOURCE), false, 'client.js must not call prompt()/confirm()/alert()')
  // The delete-inventory confirmation input is a controlled React state named
  // `confirm`; it is a value, never a browser dialog.
  assert.match(CLIENT_SOURCE, /React\.useState\(''\)/)
  assert.equal(CLIENT_SOURCE.includes('输入 DELETE 才能删除'), true, 'delete-inventory still requires typing DELETE')
})

test('client.js: page fills 100% height and scrolls inside <main>, not via the host', () => {
  // Root: exactly 100% of the host slot, own overflow hidden, flex column.
  const page = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('      page: {'), CLIENT_SOURCE.indexOf('      pageHeader: {'))
  for (const token of ["height: '100%'", "maxHeight: '100%'", 'minHeight: 0', "overflow: 'hidden'", "boxSizing: 'border-box'", "flexDirection: 'column'"]) {
    assert.ok(page.includes(token), `theme.page must contain ${token}`)
  }
  // Header/footer are fixed-size rows; the body takes the remaining height.
  const header = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('      pageHeader: {'), CLIENT_SOURCE.indexOf('      pageBody: {'))
  assert.ok(header.includes("flex: '0 0 auto'"), 'pageHeader must be flex: 0 0 auto')
  const footer = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('      pageFooter: {'), CLIENT_SOURCE.indexOf('      detailsSummary: {'))
  assert.ok(footer.includes("flex: '0 0 auto'"), 'pageFooter must be flex: 0 0 auto')
  assert.ok(footer.includes("overflowY: 'auto'"), 'pageFooter must scroll when disclosures are opened')
  const body = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('      pageBody: {'), CLIENT_SOURCE.indexOf('      nav: {'))
  assert.ok(body.includes("flex: '1 1 auto'"), 'pageBody must grow')
  assert.ok(body.includes("overflow: 'hidden'"), 'pageBody must not leak overflow')
  assert.ok(body.includes('minHeight: 0'), 'pageBody needs min-height 0 for flex scrolling')
  // Nav scrolls its own hint on short viewports.
  const nav = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('      nav: {'), CLIENT_SOURCE.indexOf('      navHint:'))
  assert.ok(nav.includes("overflowY: 'auto'"), 'nav must scroll vertically')
  assert.ok(nav.includes('minHeight: 0'), 'nav needs min-height 0')
  // <main> is the single scroll area: overflowY auto, overflowX hidden, minHeight 0.
  const content = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('      content: {'), CLIENT_SOURCE.indexOf('      sectionTitle:'))
  for (const token of ["flex: '1 1 auto'", 'minWidth: 0', 'minHeight: 0', "overflowY: 'auto'", "overflowX: 'hidden'", "boxSizing: 'border-box'", "padding: '18px 22px 36px'"]) {
    assert.ok(content.includes(token), `theme.content (the <main> layout) must contain ${token}`)
  }
  // The duplicate `content` key that shadowed <main> must be gone: the text
  // style lives under `bodyText` and <main> uses theme.content.
  const themeBlock = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('const theme = {'), CLIENT_SOURCE.indexOf('const box = theme.panel'))
  assert.equal((themeBlock.match(/\n      content: \{/g) || []).length, 1, 'theme must define `content` exactly once (the <main> layout)')
  assert.equal(themeBlock.includes('      bodyText: {'), true, 'text block style must live under theme.bodyText')
  assert.match(CLIENT_SOURCE, /h\('main', \{ style: theme\.content, role: 'tabpanel'/)
  assert.equal((CLIENT_SOURCE.match(/style: theme\.bodyText/g) || []).length >= 10, true, 'memory / diary / reflection text uses bodyText')
})

test('client.js: long paths, ids, JSON and evidence lists wrap instead of widening the page', () => {
  for (const token of ["overflowWrap: 'anywhere'", "wordBreak: 'break-word'"]) {
    assert.ok(CLIENT_SOURCE.includes(token), `client.js must use ${token}`)
  }
  // Badges (source refs / evidence lists) must be allowed to wrap.
  const badge = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('      badge: {'), CLIENT_SOURCE.indexOf('      badgeOk:'))
  assert.equal(badge.includes("whiteSpace: 'nowrap'"), false, 'theme.badge must not be nowrap')
  assert.ok(badge.includes("whiteSpace: 'normal'"), 'theme.badge must wrap')
  assert.ok(badge.includes("maxWidth: '100%'"), 'theme.badge must stay inside the column')
  // <pre> blocks keep pre-wrap, break words and respect the container width.
  const pre = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('      pre: {'), CLIENT_SOURCE.indexOf('      editor: {'))
  for (const token of ["whiteSpace: 'pre-wrap'", "wordBreak: 'break-word'", "overflowWrap: 'anywhere'", "maxWidth: '100%'"]) {
    assert.ok(pre.includes(token), `theme.pre must contain ${token}`)
  }
  // Cards / rows / metadata are shrinkable and wrap.
  const wrapKeys = ['card', 'cardDanger', 'row', 'meta', 'cardHint', 'hint', 'notice', 'msg', 'correction', 'conflict']
  for (const key of wrapKeys) {
    const start = CLIENT_SOURCE.indexOf(`      ${key}: {`)
    assert.ok(start > 0, `theme.${key} must exist`)
    const slice = CLIENT_SOURCE.slice(start, CLIENT_SOURCE.indexOf('      },', start))
    // No exemption for card / cardDanger: every listed key must really declare
    // wrapping (the old `|| key === 'card' || key === 'cardDanger'` made both
    // assertions vacuously true).
    assert.ok(slice.includes('overflowWrap') || slice.includes('wordBreak'), `theme.${key} must wrap long text`)
  }
  // card and cardDanger declare both wrap properties.
  for (const key of ['card', 'cardDanger']) {
    const start = CLIENT_SOURCE.indexOf(`      ${key}: {`)
    const slice = CLIENT_SOURCE.slice(start, CLIENT_SOURCE.indexOf('      },', start))
    assert.ok(slice.includes("overflowWrap: 'anywhere'"), `theme.${key} must declare overflowWrap`)
    assert.ok(slice.includes("wordBreak: 'break-word'"), `theme.${key} must declare wordBreak`)
  }
})

test('client.js: no fixed numeric minWidth (420px narrow viewport regression)', () => {
  // At 420px the DSH <main> is ~233px wide (content ~193px); fixed minWidth
  // 220 inputs overflowed it by 22px. Every positive minWidth must be
  // responsive (`min(Npx, 100%)`) so the flex containers can shrink.
  const fixed = [...CLIENT_SOURCE.matchAll(/\bminWidth:\s*(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1])).filter((n) => n > 0)
  assert.deepEqual(fixed, [], 'client.js must not use fixed numeric minWidth > 0')
  for (const token of ["minWidth: 'min(180px, 100%)'", "minWidth: 'min(200px, 100%)'", "minWidth: 'min(220px, 100%)'"]) {
    assert.ok(CLIENT_SOURCE.includes(token), `client.js must contain ${token}`)
  }
})

test('client.js: memory edit is an inline editor (textarea + 保存/取消), sandbox notes use an inline input', () => {
  // No prompt-based edit helper left behind.
  assert.equal(CLIENT_SOURCE.includes("window.prompt('编辑记忆内容'"), false)
  assert.equal(CLIENT_SOURCE.includes("window.prompt('新沙箱注记'"), false)
  // Inline editor markup and handlers.
  for (const token of [
    "'data-dsh-part': 'memory-editor'",
    "h('textarea'",
    'theme.textarea',
    'theme.editor',
    'theme.editorError',
    'onKeyDown',
    "e.key === 'Escape'",
    'saveEdit',
    'cancelEdit',
    'startEdit',
  ]) {
    assert.ok(CLIENT_SOURCE.includes(token), `client.js must contain ${token}`)
  }
  // Editor copy lives in the life dictionary and switches through tr(): the
  // save label flips between 保存中… and 保存, and the field labels are keyed.
  for (const copy of ['编辑记忆内容', '编辑这条记忆的内容', '保存中…', '保存', '取消', '确认删除？']) usesCopy(copy)
  assert.match(CLIENT_SOURCE, /editSaving \? tr\('ui\.163'\) : tr\('common\.save'\)/)
  assert.match(CLIENT_SOURCE, /'aria-label': tr\('ui\.161'\), placeholder: tr\('ui\.162'\)/)
  assert.match(CLIENT_SOURCE, /api\(token, '\/api\/memory\/update', 'POST', \{ id, content: next, reason: 'ui-edit' \}\)/)
  assert.match(CLIENT_SOURCE, /setEditingId\(null\)/)
  // Sandbox: inline input + add button, posting the same payload as before.
  usesCopy('新沙箱注记')
  usesCopy('新沙箱注记（临时想法/草稿）')
  assert.match(CLIENT_SOURCE, /'aria-label': tr\('ui\.245'\), placeholder: tr\('ui\.246'\)/)
  assert.match(CLIENT_SOURCE, /noteSaving \? tr\('ui\.247'\) : tr\('ui\.248'\)/)
  assert.match(CLIENT_SOURCE, /api\(token, '\/api\/sandbox\/add', 'POST', \{ kind: 'note', content \}\)/)
})

test('client.js: memory delete request payload unchanged (id only)', () => {
  assert.match(CLIENT_SOURCE, /run\('\/api\/memory\/delete', \{ id: item\.id \}\)/)
})

/* ------------------- client.js (DSH page) behaviour --------------------- */

function makePanel({ fetchImpl, initialToken = 'panel-token-1234567890' }) {
  const storage = new Map()
  if (initialToken) storage.set('dsh-life-ui-token', initialToken)
  const windowStub = {
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
  }
  let entry = null
  windowStub.__ModuleLoader__ = { load: (value) => { entry = value } }
  const documentStub = { createElement: () => ({ click() {}, set href(_) {}, set download(_) {} }) }
  const sandbox = {
    window: windowStub, fetch: fetchImpl, document: documentStub, console,
    URL, Blob: globalThis.Blob, setTimeout, clearTimeout,
  }
  vm.runInNewContext(CLIENT_SOURCE, sandbox, { filename: 'dsh-life-bundle/client.js' })
  assert.equal(entry.id, '@local/dsh-life-bundle')

  const states = []
  const effects = []
  let cursor = 0
  const React = {
    createElement(type, props, ...children) {
      const node = { type, props: { ...(props ?? {}) } }
      if (children.length === 1) node.children = children[0]
      else if (children.length > 1) node.children = children
      return node
    },
    useState(initial) {
      const index = cursor++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      const set = (next) => { states[index] = typeof next === 'function' ? next(states[index]) : next }
      return [states[index], set]
    },
    useEffect(fn, deps) {
      const index = cursor++
      const previous = effects[index]
      const changed = !previous || !deps || !previous.deps
        || deps.length !== previous.deps.length || deps.some((dep, i) => dep !== previous.deps[i])
      if (changed) effects[index] = { deps, fn, run: true }
      else effects[index] = { deps, fn, run: false }
    },
  }
  let LifePage = null
  const panelModule = entry.factory((specifier) => {
    if (specifier === 'react') return React
    throw new Error(`unexpected require: ${specifier}`)
  })
  panelModule.apply({
    slots: {
      inject: (_name, callback) => callback(),
      register(meta, component) {
        if (meta.name === 'main' && meta.key === 'life-memory') LifePage = component
        return () => {}
      },
    },
    layout: { selectPanel() {} },
  })
  assert.ok(LifePage, 'main slot registration must yield the LifePage component')

  const flushEffects = async () => {
    for (const effect of effects) {
      if (effect && effect.run) { effect.run = false; await effect.fn() }
    }
  }
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve)) }
  let tree = null
  const render = () => { cursor = 0; return LifePage() }
  return {
    async mount() { return this.pump() },
    async pump() {
      for (let round = 0; round < 3; round++) {
        tree = render()
        await flushEffects()
        await settle()
      }
      tree = render()
      await flushEffects()
      await settle()
      tree = render()
      return tree
    },
    findTextarea() { return walk(tree).find((node) => node.type === 'textarea') },
    findInput(placeholderPart) {
      return walk(tree).find((node) => node.type === 'input' && String(node.props.placeholder ?? '').includes(placeholderPart))
    },
    findButton(label) { return walk(tree).find((node) => node.type === 'button' && textOf(node).includes(label)) },
    findButtonExact(label) { return walk(tree).find((node) => node.type === 'button' && textOf(node) === label) },
    text() { return textOf(tree) },
  }
}

function panelFetch(calls, extraBodies = {}) {
  const bodies = {
    '/api/status': { db: '/tmp/life.db', counts: { episodes: 1 } },
    '/api/lifecycle': { state: 'active', epoch: 1 },
    '/api/memories?limit=20&offset=0': {
      total: 1,
      items: [{
        id: 'episode:1', role: 'user', kind: 'message', content: '旧内容：养了一只猫',
        source_id: 'src-1', created_at: 1766000000000, corrections: [], conflicts: [],
      }],
      quarantine: { diaryIds: [], count: 0 },
    },
    '/api/timeline?limit=5': { diary: [], reflections: [], selfStates: [] },
    '/api/timeline?limit=50': { diary: [], reflections: [], selfStates: [] },
    '/api/candidates?limit=50': {
      items: [{ id: 'cand:1', kind: 'fact', status: 'pending', confidence: 0.9, content: '候选：周末去爬山' }],
    },
    '/api/candidates?limit=50&status=candidate': {
      items: [{ id: 'cand:1', kind: 'fact', status: 'pending', confidence: 0.9, content: '候选：周末去爬山' }],
    },
    '/api/extras': {
      prospective: [], decisions: [], audit: [],
      sandbox: [{ id: 'sandbox:1', kind: 'note', status: 'active', content: '沙箱草稿' }],
      habits: [{ id: 'habit:1', cue: '早上', action: '喝咖啡', result: '清醒' }],
    },
    '/api/expressions?limit=50': { expressions: [], authorizations: [], counts: { expressions: 0, authorizations: 0 } },
    '/api/memory/update': { ok: true, changed: true },
    '/api/sandbox/add': { ok: true, id: 'sandbox:1' },
    ...extraBodies,
  }
  return async (url, init = {}) => {
    const path = String(url).replace(UI_BASE, '')
    calls.push({ url, path, init, body: init.body ? JSON.parse(init.body) : undefined })
    const body = bodies[path] ?? { ok: true }
    return { ok: true, status: 200, async json() { return body } }
  }
}

test('DSH page: 编辑 opens an inline textarea; Escape/取消 send no request; 保存 POSTs /api/memory/update', async () => {
  const calls = []
  const panel = makePanel({ fetchImpl: panelFetch(calls) })
  await panel.mount()
  await panel.findButton('记忆').props.onClick()
  await panel.pump()
  assert.match(panel.text(), /旧内容：养了一只猫/)

  // Open the editor: it renders under the row, pre-filled, with 保存 / 取消.
  const editBtn = panel.findButton('编辑')
  assert.ok(editBtn, 'each memory row has an 编辑 button')
  editBtn.props.onClick()
  await panel.pump()
  const textarea = panel.findTextarea()
  assert.ok(textarea, 'clicking 编辑 must open an inline textarea (no window.prompt)')
  assert.equal(textarea.props.value, '旧内容：养了一只猫', 'textarea is pre-filled with the current content')
  assert.ok(panel.findButton('保存'), 'editor has a 保存 button')
  assert.ok(panel.findButton('取消'), 'editor has a 取消 button')

  // Escape closes the editor and never calls the API.
  const callsBeforeEscape = calls.length
  textarea.props.onKeyDown({ key: 'Escape', preventDefault() {} })
  await panel.pump()
  assert.equal(panel.findTextarea(), undefined, 'Escape closes the editor')
  assert.equal(calls.length, callsBeforeEscape, 'Escape must not send any request')

  // 取消 also closes without a request.
  panel.findButton('编辑').props.onClick()
  await panel.pump()
  assert.ok(panel.findTextarea())
  panel.findButton('取消').props.onClick()
  await panel.pump()
  assert.equal(panel.findTextarea(), undefined, '取消 closes the editor')
  assert.equal(calls.length, callsBeforeEscape, '取消 must not send any request')

  // Edit + 保存: POST /api/memory/update {id, content, reason:'ui-edit'}, then close.
  panel.findButton('编辑').props.onClick()
  await panel.pump()
  panel.findTextarea().props.onChange({ target: { value: '新内容：养了一只狗' } })
  await panel.pump()
  panel.findButton('保存').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await panel.pump()
  const update = calls.find((call) => call.path === '/api/memory/update')
  assert.ok(update, '保存 must call /api/memory/update')
  assert.equal(update.init.method, 'POST')
  assert.deepEqual(update.body, { id: 'episode:1', content: '新内容：养了一只狗', reason: 'ui-edit' })
  assert.equal(panel.findTextarea(), undefined, 'editor closes after a successful save')
  assert.match(panel.text(), /已保存记忆：episode:1/)
})

test('DSH page: deletes are two-step inline confirmations (memory / candidate / sandbox / habit)', async () => {
  const calls = []
  const panel = makePanel({ fetchImpl: panelFetch(calls) })
  await panel.mount()
  const posts = (path) => calls.filter((call) => call.path === path && call.init.method === 'POST')
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    await panel.pump()
  }

  // ---- memory ----
  await panel.findButton('记忆').props.onClick()
  await panel.pump()
  assert.ok(panel.findButtonExact('删除'), 'memory row starts with a 删除 button')
  panel.findButtonExact('删除').props.onClick()
  await panel.pump()
  assert.equal(posts('/api/memory/delete').length, 0, 'first click must only arm, not delete')
  assert.ok(panel.findButtonExact('确认删除？'), 'first click turns the button into 确认删除？')
  assert.ok(panel.findButtonExact('取消'), 'first click also shows 取消')

  // 取消 resets and never sends a request.
  panel.findButtonExact('取消').props.onClick()
  await panel.pump()
  assert.equal(panel.findButtonExact('确认删除？'), undefined, '取消 removes the armed button')
  assert.ok(panel.findButtonExact('删除'), '取消 restores the 删除 button')
  assert.equal(posts('/api/memory/delete').length, 0, '取消 must not delete')

  // Switching tabs resets the armed state.
  panel.findButtonExact('删除').props.onClick()
  await panel.pump()
  assert.ok(panel.findButtonExact('确认删除？'))
  await panel.findButton('更多').props.onClick()
  await panel.pump()
  assert.equal(panel.findButtonExact('确认删除？'), undefined, 'switching tabs disarms the delete button')
  await panel.findButton('记忆').props.onClick()
  await panel.pump()
  assert.equal(panel.findButtonExact('确认删除？'), undefined, 'armed state must not survive a tab round-trip')
  assert.equal(posts('/api/memory/delete').length, 0)

  // Arm then confirm: exactly one POST with the unchanged payload { id }.
  panel.findButtonExact('删除').props.onClick()
  await panel.pump()
  panel.findButtonExact('确认删除？').props.onClick()
  await settle()
  assert.equal(posts('/api/memory/delete').length, 1, '确认删除？ sends exactly one POST')
  assert.deepEqual(posts('/api/memory/delete')[0].body, { id: 'episode:1' }, 'memory delete payload is unchanged')
  assert.equal(panel.findButtonExact('确认删除？'), undefined, 'confirmation closes after sending')

  // ---- candidate ----
  await panel.findButton('候选审核').props.onClick()
  await panel.pump()
  assert.ok(panel.text().includes('候选：周末去爬山'))
  assert.equal(posts('/api/candidate/delete').length, 0)
  panel.findButtonExact('删除').props.onClick()
  await panel.pump()
  assert.equal(posts('/api/candidate/delete').length, 0, 'candidate: first click must only arm')
  assert.ok(panel.findButtonExact('确认删除？'))
  panel.findButtonExact('确认删除？').props.onClick()
  await settle()
  assert.equal(posts('/api/candidate/delete').length, 1)
  assert.deepEqual(posts('/api/candidate/delete')[0].body, { id: 'cand:1' }, 'candidate delete payload is unchanged')

  // ---- sandbox + habit (both live in 更多) ----
  await panel.findButton('更多').props.onClick()
  await panel.pump()
  assert.ok(panel.text().includes('沙箱草稿'))
  assert.ok(panel.text().includes('早上 → 喝咖啡 → 清醒'))

  panel.findButtonExact('删除').props.onClick()
  await panel.pump()
  assert.equal(posts('/api/sandbox/delete').length, 0, 'sandbox: first click must only arm')
  assert.ok(panel.findButtonExact('确认删除？'))
  panel.findButtonExact('确认删除？').props.onClick()
  await settle()
  assert.equal(posts('/api/sandbox/delete').length, 1)
  assert.deepEqual(posts('/api/sandbox/delete')[0].body, { id: 'sandbox:1' }, 'sandbox delete payload is unchanged')

  panel.findButtonExact('清除').props.onClick()
  await panel.pump()
  assert.equal(posts('/api/habit/delete').length, 0, 'habit: first click must only arm')
  assert.ok(panel.findButtonExact('确认清除？'), 'habit arming shows 确认清除？')
  assert.ok(panel.findButtonExact('取消'), 'habit arming shows 取消')
  panel.findButtonExact('确认清除？').props.onClick()
  await settle()
  assert.equal(posts('/api/habit/delete').length, 1)
  assert.deepEqual(posts('/api/habit/delete')[0].body, { id: 'habit:1' }, 'habit delete payload is unchanged')
})

test('DSH page: sandbox 新增注记 uses an inline input and posts {kind:"note", content}', async () => {
  const calls = []
  const panel = makePanel({ fetchImpl: panelFetch(calls) })
  await panel.mount()
  await panel.findButton('更多').props.onClick()
  await panel.pump()
  const noteInput = panel.findInput('新沙箱注记')
  assert.ok(noteInput, 'sandbox renders an inline input instead of window.prompt')
  assert.ok(panel.findButton('新增注记'), 'sandbox has an inline 新增注记 button')
  noteInput.props.onChange({ target: { value: '  一个临时想法  ' } })
  await panel.pump()
  panel.findButton('新增注记').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await panel.pump()
  const add = calls.find((call) => call.path === '/api/sandbox/add')
  assert.ok(add, '新增注记 must call /api/sandbox/add')
  assert.equal(add.init.method, 'POST')
  assert.deepEqual(add.body, { kind: 'note', content: '一个临时想法' })
})

/* ------------------------- ui.mjs (3210 page) ---------------------------- */

test('ui.mjs: badge CSS wraps long evidence/source refs and no browser dialog remains', () => {
  // `.badge` must be allowed to wrap; the old white-space:nowrap widened the
  // timeline to scrollWidth 7657 vs clientWidth 1839.
  assert.match(UI_SOURCE, /\.badge\{display:inline-block;max-width:100%;[^}]*line-height:1\.45;white-space:normal;overflow-wrap:anywhere;word-break:break-word\}/)
  assert.equal(/\.badge\{[^}]*white-space:nowrap/.test(UI_SOURCE), false, '.badge must not be nowrap')
  // Parent containers shrink and wrap.
  assert.ok(UI_SOURCE.includes('.viz-cards,.item,.item-meta,.card,.card-head,.notice,.correction,.conflict,.item-content,.lead,.hint{min-width:0;max-width:100%;overflow-wrap:anywhere}'))
  // Inline editor styles for the 3210 memories list.
  for (const token of ['.item-editor{', '.item-editor textarea{', '.item-editor-actions{', '.item-editor-error{']) {
    assert.ok(UI_SOURCE.includes(token), `ui.mjs CSS must contain ${token}`)
  }
  // No browser dialogs left in the embedded maintenance page script.
  assert.equal(/[^a-zA-Z0-9_$](window\.)?(prompt|confirm|alert)\s*\(/.test(UI_SOURCE), false, 'ui.mjs must not call prompt()/confirm()/alert()')
  assert.match(UI_SOURCE, /function openMemoryEditor\(card, id, current\)/)
  assert.ok(UI_SOURCE.includes("document.createElement('textarea')"))
  assert.ok(UI_SOURCE.includes("call('/api/memory/update', 'POST', { id: id, content: next, reason: 'ui-edit' })"))
  assert.ok(UI_SOURCE.includes('function cancelDelete()'))
  assert.ok(UI_SOURCE.includes('data-armed'))
})

test('ui.mjs: served page keeps the inline editor / two-step delete hooks and compiles', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-scroll-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test-default')
  store.ensureLifecycle('default')
  const server = createLifeUiServer({
    store, dbPath: join(dir, 'life.db'), backupDir: join(dir, 'backups'), token: UI_TOKEN,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const { port } = server.address()
  const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { host: `127.0.0.1:${port}` } })
  assert.equal(res.status, 200)
  const html = await res.text()

  // CSS hooks are shipped.
  assert.ok(html.includes('.badge{display:inline-block;max-width:100%;'))
  assert.ok(html.includes('white-space:normal;overflow-wrap:anywhere;word-break:break-word}'))
  assert.ok(html.includes('.item-editor textarea{'))

  // Delete: explicit DELETE text input + two-step button, no prompt/confirm.
  for (const id of ['delConfirm', 'delBtn']) assert.ok(html.includes(`id="${id}"`), `delete form must keep id="${id}"`)
  assert.ok(html.includes('id="delConfirm" placeholder="输入 DELETE 确认"'))
  assert.ok(html.includes('function cancelDelete()'))
  assert.ok(html.includes('再点一次「确认删除（不可撤销）」才会执行'))

  // Memory edit: inline textarea editor, two-step delete, same endpoints.
  assert.ok(html.includes('function openMemoryEditor(card, id, current)'))
  assert.ok(html.includes("document.createElement('textarea')"))
  assert.ok(html.includes('aria-label'))
  assert.ok(html.includes("T('ui.742')") && html.includes('编辑记忆内容'), 'inline memory editor label must be i18n-backed')
  assert.ok(html.includes("call('/api/memory/update', 'POST', { id: id, content: next, reason: 'ui-edit' })"))
  assert.ok(html.includes('function deleteMemory(id, card, button)'))
  assert.ok(html.includes('确认删除'))
  assert.ok(html.includes('取消'))

  // The embedded script must still compile and contain no browser dialogs.
  const script = html.slice(html.indexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'))
  assert.doesNotThrow(() => new Function(script), 'embedded maintenance page script must compile')
  assert.equal(/[^a-zA-Z0-9_$](window\.)?(prompt|confirm|alert)\s*\(/.test(script), false, 'embedded script must not call prompt()/confirm()/alert()')
})
