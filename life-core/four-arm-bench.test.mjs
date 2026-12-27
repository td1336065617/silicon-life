/**
 * v0.8 design §9.1 four-arm benchmark — regression test with a deterministic
 * fake embedder (no shim required). The real-shim run is manual:
 *   node life-core/scripts/bench-four-arm.mjs --repeat 3 --out <report.json>
 *
 * Asserts the benchmark script itself keeps the §9.1 shape:
 *   - A (no memory) is a zero floor (0 injected)
 *   - C (hybrid) never loses ground to B (FTS) on final injected hits
 *   - the 4 correction cases never inject the old value (0/4) in any variant
 *   - D runs one deterministic sweep, reports archived/loss/core honestly,
 *     and survives a close/reopen of the same DB file with embeddings ready
 *   - the false-promotion probe separates the gated sweep from a naive
 *     "promote every candidate" baseline
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { runBenchmark, HashEmbedder } from './scripts/bench-four-arm.mjs'
import { GATE_ADMISSION_V1 } from './trust-gate.mjs'

test('HashEmbedder: deterministic unit vectors, 512-d, no network', async () => {
  const embedder = new HashEmbedder()
  const a = await embedder.embedOne('我在云栖市租的房子漏水')
  const b = await embedder.embedOne('我在云栖市租的房子漏水')
  assert.equal(a.length, 512)
  assert.deepEqual(Array.from(a), Array.from(b))
  let norm = 0
  for (const value of a) norm += value * value
  assert.ok(Math.abs(Math.sqrt(norm) - 1) < 1e-5)
  const c = await embedder.embedOne('完全不同的另一段文字')
  assert.notDeepEqual(Array.from(a), Array.from(c))
})

test('four-arm benchmark (fake embedder): A=0 floor, C>=B, oldValueRecurrence=0/4, D persists', async () => {
  const report = await runBenchmark({ repeat: 1, embedder: new HashEmbedder() })

  // --- metadata / fake marking ---------------------------------------------
  assert.equal(report.meta.embedder.fakeEmbedder, true)
  assert.equal(report.meta.embedder.kind, 'fake-hash')
  assert.equal(report.meta.questions, 30)
  assert.equal(report.meta.repeat, 1)

  const A = report.arms.A.aggregate
  const B = report.arms.B.aggregate
  const C = report.arms.C.aggregate
  const D = report.arms.D.aggregate

  // --- A: noise floor -------------------------------------------------------
  assert.equal(A.finalInjectedHits.mean, 0)
  assert.equal(A.finalInjectedHitRate.mean, 0)
  assert.equal(A.injectedTotal.mean, 0)
  assert.equal(A.wrongInjections.mean, 0)

  // --- B/C: hit rate, C never worse than B on final injected hits -----------
  assert.ok(B.finalInjectedHits.mean > 0, 'FTS baseline must inject something')
  assert.ok(C.finalInjectedHits.mean >= B.finalInjectedHits.mean)
  assert.ok(C.recallAt3.mean >= B.recallAt3.mean)
  // the 30-question corpus has no expected-set membership for injected
  // non-expected items, so every arm's counters must be internally consistent
  for (const arm of [B, C, D]) {
    assert.ok(arm.injectedTotal.mean >= arm.finalInjectedHits.mean)
    assert.ok(arm.wrongInjections.mean <= arm.injectedTotal.mean)
    assert.ok(arm.wrongInjectionRate.mean >= 0 && arm.wrongInjectionRate.mean <= 1)
  }

  // --- corrections: old value never injected, in any variant ----------------
  for (const name of ['A-no-memory', 'B-fts', 'C-hybrid-no-reembed', 'C-hybrid-reembed', 'D-reembed-sleep-restart']) {
    const corr = report.corrections[name]
    assert.ok(corr, `missing correction variant ${name}`)
    assert.equal(corr.aggregate.cases, 4)
    assert.equal(corr.aggregate.oldValueRecurrence.mean, 0, `${name}: old value leaked into injection`)
    assert.equal(corr.aggregate.oldValueInRecallHits.mean, 0, `${name}: old value leaked into raw recall hits`)
  }
  // Post-admission-floor (v0.8 audit, GATE_ADMISSION_V1.minRelevance = 0.50):
  // the floor drops low-relevance recalls, so the corrected value now reaches
  // the injection layer in 1/4 cases under the fake embedder (it was 3/4
  // before the floor). The invariant kept here is "never worse than FTS";
  // old-value recurrence stays 0/4 (asserted above).
  assert.ok(report.corrections['B-fts'].aggregate.newValueHit.mean >= 1)
  assert.ok(report.corrections['C-hybrid-reembed'].aggregate.newValueHit.mean
    >= report.corrections['B-fts'].aggregate.newValueHit.mean)

  // --- D: one sweep + restart, honest receipt fields ------------------------
  const sleep = report.arms.D.details.sleep
  assert.equal(report.arms.D.details.sleep.status, 'succeeded')
  assert.equal(sleep.ok, true)
  assert.equal(sleep.fallbackUsed, false)
  assert.equal(sleep.lossFraction, 0)
  assert.equal(sleep.archived, 0)
  assert.equal(sleep.modelOpCounts.add, 5)
  assert.equal(sleep.writtenCount, 5)
  assert.equal(sleep.writtenFalse, 0)
  assert.equal(sleep.beforeCount, 25)
  assert.equal(sleep.afterCount, 30)
  assert.ok(typeof sleep.coreCount === 'number')
  if (sleep.coreCount > 0) {
    assert.ok(sleep.falsePromotionRate >= 0 && sleep.falsePromotionRate <= 1)
  } else {
    assert.equal(sleep.falsePromotionRate, null)
  }
  assert.ok(D.finalInjectedHits.mean > 0)

  // D reopens the SAME file: rows and embedding meta survive the restart
  const afterRestart = report.arms.D.details.embeddingAfterRestart
  assert.equal(afterRestart.status, 'ready')
  assert.equal(afterRestart.coverage, 1)
  assert.equal(afterRestart.fresh, afterRestart.total)
  assert.equal(report.arms.D.details.countsAfterRestart.memoryEntries, 30)
  assert.equal(report.arms.D.details.countsAfterRestart.episodes, 30)
  assert.ok(report.arms.D.details.backfillAfterSleep.embedded >= 1)

  // --- false-promotion probe: gates reject bad candidates, naive baseline doesn't
  assert.equal(report.probe.adversarialCandidates, 2)
  assert.ok(report.probe.d.gatedOut >= 2)
  assert.equal(report.probe.d.writtenFalseRate.mean, 0)
  assert.ok(report.probe.promoteAll.falseWriteRate.mean > 0)
  assert.ok(report.probe.promoteAll.entriesWritten.mean > report.probe.d.written.mean)

  // --- §9.1 gates are asserted, not just reported ---------------------------
  // The gate admission floor is one shared constant for capture and benchmark.
  assert.equal(report.meta.gateAdmission.minRelevance, GATE_ADMISSION_V1.minRelevance)
  assert.equal(GATE_ADMISSION_V1.minRelevance, 0.5, 'calibrated §9.1 floor (scan 0.40–0.55)')
  assert.ok(Array.isArray(report.gates) && report.gates.length >= 4)
  // Explicit §9.1 gate assertions: C must never inject more wrong items than
  // B (both 0 here) and must never hit fewer questions than B.
  assert.ok(C.wrongInjectionRate.mean <= B.wrongInjectionRate.mean,
    `C wrongInjectionRate ${C.wrongInjectionRate.mean} must be <= B ${B.wrongInjectionRate.mean}`)
  assert.ok(C.finalInjectedHits.mean >= B.finalInjectedHits.mean,
    `C finalInjectedHits ${C.finalInjectedHits.mean} must be >= B ${B.finalInjectedHits.mean}`)
  // ... and the benchmark's own verdict must be a pass (HashEmbedder run).
  assert.equal(report.verdict.pass, true, `§9.1 verdict failed: ${report.verdict.failures.join(', ')}`)
  assert.equal(report.verdict.evaluated >= 4, true)
  assert.ok(report.summaryMd.includes('四组最小验收'))
})
