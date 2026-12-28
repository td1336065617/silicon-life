/**
 * v2.6.0 情绪→决策窄通道：活情绪 → 一句 <life-tone> 语气提示；强情绪 → 一条「想说」的提案。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { AFFECT_CHANNEL_LIMITS, liveAffect, affectToneLine, TONE_LINES } from './affect-channel.mjs'
import { generateInitiatives } from './initiative.mjs'

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-affect-channel-'))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  try { return fn(store) } finally { try { store.close() } catch {}; rmSync(dir, { recursive: true, force: true }) }
}

test('liveAffect: strongest live marker wins; decay/age/threshold filter others out', () => {
  withStore((store) => {
    const now = 50_000_000_000
    store.addAffectMarker({ id: 'a-weak', subjectId: 'default', kind: 'warmth', intensity: 0.6, createdAt: now - 1000, expiresAt: now + 3600_000 })
    store.addAffectMarker({ id: 'a-strong', subjectId: 'default', kind: 'worry', intensity: 0.9, createdAt: now - 1000, expiresAt: now + 3600_000 })
    const live = liveAffect({ store, subjectId: 'default', now })
    assert.equal(live.kind, 'worry')
    assert.ok(live.intensity > 0.85)
    const tone = affectToneLine({ store, subjectId: 'default', now })
    assert.equal(tone.text, TONE_LINES.worry)
    assert.ok(tone.text.length <= AFFECT_CHANNEL_LIMITS.toneMaxChars)
  })
  withStore((store) => {
    const now = 50_000_000_000
    store.addAffectMarker({ id: 'a-old', subjectId: 'default', kind: 'worry', intensity: 1, createdAt: now - 48 * 3600_000, expiresAt: now + 3600_000 })
    assert.equal(liveAffect({ store, subjectId: 'default', now }), null, 'older than 24h is gone')
    store.addAffectMarker({ id: 'a-low', subjectId: 'default', kind: 'relief', intensity: 0.05, createdAt: now - 1000, expiresAt: now + 3600_000 })
    assert.equal(affectToneLine({ store, subjectId: 'default', now }), null, 'below minIntensity stays silent')
  })
})

test('strong live affect adds at most one 「想说」 proposal per day (source=affect, still needs owner approval)', () => {
  withStore((store) => {
    const now = 60_000_000_000
    const out = generateInitiatives(store.db, { subjectId: 'default', now })
    assert.equal(out.created.length, 0, 'no affect → no proposal')
    store.addAffectMarker({ id: 'a1', subjectId: 'default', kind: 'worry', intensity: 0.9, createdAt: now, expiresAt: now + 3600_000 })
    const one = generateInitiatives(store.db, { subjectId: 'default', now })
    assert.equal(one.created.length, 1)
    const row = store.db.prepare('SELECT * FROM initiatives WHERE id = ?').get(one.created[0])
    assert.equal(row.source, 'affect')
    assert.equal(row.kind, 'speak')
    assert.equal(row.status, 'proposed', 'owner still approves before anything is said')
    assert.ok(row.content.includes('惦记'))
    const two = generateInitiatives(store.db, { subjectId: 'default', now: now + 1000 })
    assert.equal(two.created.length, 0, 'one affect proposal per 24h')
  })
  withStore((store) => {
    const now = 70_000_000_000
    store.addAffectMarker({ id: 'a2', subjectId: 'default', kind: 'worry', intensity: 0.45, createdAt: now, expiresAt: now + 3600_000 })
    assert.equal(generateInitiatives(store.db, { subjectId: 'default', now }).created.length, 0, 'below affectIntensity stays silent')
  })
})
