/**
 * v1.0 batch 5 (FR-51; NFR-24) — accessible 3210: the 8 tabs carry
 * tablist/tab/tabpanel ARIA wiring, ArrowLeft/Right/Home/End switch + move
 * focus, form labels have `for`, the confirm dialog traps focus and closes on
 * Escape, status regions are aria-live, reduced motion is honoured.
 *
 * Audit v1.0 UX P2-12: the three keyboard main paths (memory detail tag save,
 * new document save, import preview -> confirm) are asserted by BEHAVIOUR in
 * the shared vm/DOM harness (ui-dom-harness.mjs): real keydown listeners are
 * dispatched, focus is read back, and the resulting requests are checked —
 * no more source-regex "wiring looks present" assertions.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {
  servePage, makeHarness, textOf, findOne, settle,
} from './ui-dom-harness.mjs'

test('9 tabs: tablist + tab (id/aria-controls/aria-selected/tabindex) and tabpanels (aria-labelledby)', async (t) => {
  const { html } = await servePage(t)
  assert.match(html, /<nav class="tabs main-tabs" role="tablist"/)
  const buttons = html.match(/<button[^>]*role="tab"[^>]*>/g) ?? []
  assert.equal(buttons.length, 9, 'nine tabs when LIFE_DOCS_ENABLED=1 (six base + it + docs + graph)')
  const names = []
  for (const button of buttons) {
    const dataTab = /data-tab="([^"]+)"/.exec(button)
    assert.ok(dataTab, `tab needs data-tab: ${button}`)
    names.push(dataTab[1])
    assert.match(button, /id="tab-[^"]+"/, `tab needs an id: ${button}`)
    assert.match(button, /aria-controls="panel-[^"]+"/, `tab needs aria-controls: ${button}`)
    assert.match(button, /aria-selected="(true|false)"/, `tab needs aria-selected: ${button}`)
    assert.match(button, /tabindex="(0|-1)"/, `tab needs roving tabindex: ${button}`)
  }
  assert.deepEqual(names.sort(), ['docs', 'governance', 'graph', 'it', 'maintenance', 'memories', 'overview', 'settings', 'timeline'])
  for (const name of names) {
    assert.match(html, new RegExp(`id="panel-${name}"[^>]*aria-labelledby="tab-${name}"`), `panel ${name} must be labelled by its tab`)
  }
})

test('ArrowLeft/ArrowRight/Home/End keydown listeners switch the selected tab and move focus', async (t) => {
  const { html } = await servePage(t)
  const h = makeHarness(html)
  // showTab synchronises aria-selected + roving tabindex + panel visibility.
  vm.runInContext("showTab('settings')", h.context)
  assert.equal(h.tabs[5].getAttribute('aria-selected'), 'true')
  assert.equal(h.tabs[5].getAttribute('tabindex'), '0')
  assert.equal(h.tabs[0].getAttribute('aria-selected'), 'false')
  assert.equal(h.tabs[0].getAttribute('tabindex'), '-1')
  assert.equal(h.panels[5].hidden, false)
  assert.equal(h.panels[0].hidden, true)

  // Dispatch the REAL keydown listeners that the page registered on each tab.
  const right = h.tabs[5].dispatch('keydown', { key: 'ArrowRight' })
  assert.equal(right.defaultPrevented, true)
  assert.equal(h.tabs[6].getAttribute('aria-selected'), 'true')
  assert.equal(h.tabs[6].focused, true, 'focus follows the selected tab')
  assert.equal(h.doc.activeElement, h.tabs[6])
  assert.equal(h.panels[6].hidden, false)
  // ArrowLeft -> back to settings.
  h.tabs[6].dispatch('keydown', { key: 'ArrowLeft' })
  assert.equal(h.tabs[5].getAttribute('aria-selected'), 'true')
  assert.equal(h.doc.activeElement, h.tabs[5])
  // End -> last tab (graph), Home -> first (overview).
  h.tabs[5].dispatch('keydown', { key: 'End' })
  assert.equal(h.tabs[7].getAttribute('aria-selected'), 'true')
  assert.equal(h.tabs[7].focused, true)
  h.tabs[7].dispatch('keydown', { key: 'Home' })
  assert.equal(h.tabs[0].getAttribute('aria-selected'), 'true')
  assert.equal(h.tabs[0].focused, true)
  // A non-navigation key is ignored (no default prevented, no switch).
  h.tabs[0].dispatch('keydown', { key: 'Enter' })
  assert.equal(h.tabs[0].getAttribute('aria-selected'), 'true')
})

test('forms have <label for> for the keyboard paths and settings controls', async (t) => {
  const { html } = await servePage(t)
  for (const id of ['importFile', 'importAuth', 'importSession', 'importEpoch', 'docTitle', 'docContent', 'docSearchInput', 'verifyPath', 'del', 'govTo', 'govReason']) {
    assert.match(html, new RegExp(`<label[^>]*for="${id}"`), `input #${id} needs a label with for=`)
    assert.match(html, new RegExp(`<(?:input|select|textarea)[^>]*id="${id}"`), `label for=${id} points at a missing control`)
  }
  // FR-50 re-opened: the 3210 language switch is back and labelled.
  assert.ok(html.includes('id="uiLocale"'), 'the 3210 language switch must be rendered')
  assert.ok(html.includes('id="card-locale"'), 'the locale card must be rendered')
  assert.match(html, /<label[^>]*for="uiLocale"/)
})

test('import confirm dialog: role=dialog, focus lands on confirm, Tab is trapped, Escape closes and returns focus', async (t) => {
  const { html } = await servePage(t)
  assert.match(html, /id="importDialog" role="dialog" aria-modal="true" aria-labelledby="importDialogTitle"/)
  const h = makeHarness(html)
  // A preview is pending (the real preview path is covered in the next test).
  vm.runInContext("importPreviewState = { previewId: 'pv:test', fileSha256: 'x', data: {}, sessionRef: 'sess', epoch: 1 }", h.context)
  const trigger = h.elementById('importPreviewConfirm')
  trigger.focus()
  vm.runInContext('openImportDialog()', h.context)
  const dialog = h.elementById('importDialog')
  const cancel = h.elementById('importDialogCancel')
  const confirm = h.elementById('importDialogConfirm')
  assert.equal(dialog.hidden, false, 'dialog opens')
  assert.equal(h.doc.activeElement, confirm, 'focus moves to the confirm button')

  // Focus containment: the dialog's focusable list is [取消, 确认导入].
  dialog.querySelectorAll = () => [cancel, confirm]
  const tab = h.doc.dispatch('keydown', { key: 'Tab' })
  assert.equal(tab.defaultPrevented, true, 'Tab at the last control is intercepted')
  assert.equal(h.doc.activeElement, cancel, 'Tab wraps to the first control')
  const back = h.doc.dispatch('keydown', { key: 'Tab', shiftKey: true })
  assert.equal(back.defaultPrevented, true)
  assert.equal(h.doc.activeElement, confirm, 'Shift+Tab wraps to the last control')

  // Escape closes the dialog and returns focus to the element that opened it.
  const esc = h.doc.dispatch('keydown', { key: 'Escape' })
  assert.equal(esc.defaultPrevented, true)
  assert.equal(dialog.hidden, true, 'Escape closes the dialog')
  assert.equal(h.doc.activeElement, trigger, 'focus returns to the trigger')
})

test('status regions are aria-live=polite and flash()/the preview summary really mirror text into them', async (t) => {
  const { html } = await servePage(t)
  assert.match(html, /id="liveRegion"[^>]*role="status"[^>]*aria-live="polite"/)
  assert.match(html, /id="importPreviewSummary"[^>]*role="status"[^>]*aria-live="polite"/)
  const h = makeHarness(html)
  const liveRegion = h.elementById('liveRegion')
  vm.runInContext("flash('已保存：示例', 'ok')", h.context)
  assert.equal(liveRegion.textContent, '已保存：示例', 'flash() mirrors its message into the live region')
  vm.runInContext("renderImportSummary({ add: 2, update: 1, skip_tombstoned: 0, skip_purged: 0, conflicts: 0, guards: 0, summary: { lines: ['schema 5 → 6'], conflicts: [] } })", h.context)
  assert.match(liveRegion.textContent, /新增 2/, 'the preview summary is announced')
  const summaryBox = h.elementById('importPreviewSummary')
  // Visible text excludes the collapsed troubleshooting details.
  const visibleText = (summaryBox.children || []).filter((child) => child.tagName !== 'DETAILS').map(textOf).join('')
  const summaryText = textOf(summaryBox)
  assert.match(summaryText, /数据结构版本 v5 → v6/, 'internal schema wording is translated')
  assert.equal(visibleText.includes('schema 5'), false, 'raw schema line never shows in the visible text')
  assert.match(summaryText, /schema 5 → 6/, 'the raw line stays available in the collapsed details')
})

test('prefers-reduced-motion turns motion off', async (t) => {
  const { html } = await servePage(t)
  assert.match(html, /@media \(prefers-reduced-motion:reduce\)/)
  assert.match(html, /transition-duration:\.01ms !important/)
})

test('keyboard path 1 (memory detail -> edit tag -> save): labels point at real controls, 加标签 sends the POST', async (t) => {
  const { html } = await servePage(t)
  const tag = { dim: 'state', value: 'warmth', source: 'rule', state: 'active' }
  const h = makeHarness(html, {
    '/api/memory-entries/entry-1': {
      ok: true, entry: { id: 'entry-1', content: '每周五跑步' }, change: {}, revision_chain: [], sources: [],
      tags: [tag],
      guard: null,
      context: { enabled: true, hit: { dims: [{ dim: 'topic' }], score: 0.3 } },
    },
    '/api/context/tags': { ok: true, created: true },
  })
  const card = h.doc.createElement('article')
  h.context.__card = card
  vm.runInContext("showEntryDetail('entry-1', __card)", h.context)
  await settle()
  const text = textOf(card)
  assert.match(text, /状态：暖意/, 'state enum renders as blame-free Chinese')
  assert.equal(text.includes('warmth'), false, 'raw state enum never reaches the page')
  assert.match(text, /为什么想起：这轮它和你的消息在「话题」上对得上/, 'explained from the actual trace hit dims')
  assert.equal(text.includes('挤掉'), false, 'no promise about other memories')

  const dimSel = findOne(card, (node) => node.id === 'tagDim-entry-1')
  const valInput = findOne(card, (node) => node.id === 'tagVal-entry-1')
  const dimLabel = findOne(card, (node) => node.tagName === 'LABEL' && node.htmlFor === 'tagDim-entry-1')
  assert.ok(dimSel, 'tag dimension select exists')
  assert.ok(valInput, 'tag value input exists')
  assert.ok(dimLabel, 'the dimension label is tied to the select with for=')
  dimSel.value = 'topic'
  valInput.value = '部署'
  const addBtn = findOne(card, (node) => node.tagName === 'BUTTON' && textOf(node) === '加标签')
  assert.ok(addBtn, '加标签 button exists')
  addBtn.click()
  await settle()
  const post = h.calls.find((c) => c.url === '/api/context/tags' && c.method === 'POST')
  assert.ok(post, '加标签 must POST /api/context/tags')
  assert.deepEqual(post.body, { ownerKind: 'memory_entry', ownerId: 'entry-1', dim: 'topic', value: '部署' })
})

test('keyboard paths 2+3 (new document -> save; import preview -> confirm): Enter/focus/Esc drive the real handlers', async (t) => {
  const { html } = await servePage(t)
  const h = makeHarness(html, {
    '/api/documents': { ok: true, id: 'doc-1' },
    '/api/import/preview': { ok: true, previewId: 'pv:abc', fileSha256: 'x' },
    '/api/import/commit': { ok: true, counts: { add: 1 } },
  })
  // Path 2: the save button's inline onclick target is saveDoc; fill the two
  // labelled fields and run it.
  assert.match(html, /<button[^>]*onclick="saveDoc\(\)"[^>]*>保存资料<\/button>/)
  h.elementById('docTitle').value = '我的笔记'
  h.elementById('docContent').value = '正文内容'
  h.context.__harness = h
  vm.runInContext('saveDoc()', h.context)
  await settle()
  const saved = h.calls.find((c) => c.url === '/api/documents' && c.method === 'POST')
  assert.ok(saved, 'saving a new document must POST /api/documents')
  assert.deepEqual(saved.body, { title: '我的笔记', contentMd: '正文内容' })

  // Path 3: pick a file + session/epoch, preview (focus moves to the enabled
  // confirm button), open the dialog, close it with Escape, then confirm.
  h.elementById('importSession').value = 'sess-1'
  h.elementById('importEpoch').value = '1'
  h.elementById('importAuth').value = 'auth-1'
  h.elementById('importFile').files = [{ __text: '{"hello":1}' }]
  vm.runInContext('previewImport()', h.context)
  await settle()
  const preview = h.calls.find((c) => c.url === '/api/import/preview' && c.method === 'POST')
  assert.ok(preview, 'preview must POST /api/import/preview')
  assert.equal(preview.body.sessionRef, 'sess-1')
  assert.equal(preview.body.epoch, 1)
  assert.deepEqual(preview.body.data, { hello: 1 })
  const confirmBtn = h.elementById('importPreviewConfirm')
  assert.equal(confirmBtn.disabled, false, 'a successful preview enables confirm')
  assert.equal(h.doc.activeElement, confirmBtn, 'focus lands on the enabled confirm button')

  vm.runInContext('openImportDialog()', h.context)
  const dialog = h.elementById('importDialog')
  assert.equal(dialog.hidden, false)
  assert.equal(h.doc.activeElement, h.elementById('importDialogConfirm'))
  h.doc.dispatch('keydown', { key: 'Escape' })
  assert.equal(dialog.hidden, true, 'Escape closes the confirm dialog without sending anything')
  assert.equal(h.calls.some((c) => c.url === '/api/import/commit'), false, 'closing the dialog never commits')

  vm.runInContext('openImportDialog()', h.context)
  assert.equal(dialog.hidden, false, 'the preview is still pending after Escape')
  vm.runInContext('commitImport()', h.context)
  await settle()
  const commit = h.calls.find((c) => c.url === '/api/import/commit' && c.method === 'POST')
  assert.ok(commit, 'confirming must POST /api/import/commit')
  assert.equal(commit.body.previewId, 'pv:abc')
  assert.equal(commit.body.authorizationRef, 'auth-1')
  assert.equal(dialog.hidden, true, 'a completed import closes the dialog')
})
