import { DatabaseSync } from 'node:sqlite'
import { LifeStore } from './index.mjs'

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, arg, i, all) => {
  if (arg.startsWith('--')) acc.push([arg.slice(2), all[i + 1]])
  return acc
}, []))
const mnemonDb = args['mnemon-db']
const lifeDb = args['life-db']
const space = args.space ?? 'legacy'
const subject = args.subject ?? 'default'
const apply = args.apply === 'true'
if (!mnemonDb || !lifeDb) throw new Error('usage: --mnemon-db <db> --life-db <db> [--space id] [--subject default] --apply true')

const old = new DatabaseSync(mnemonDb, { readOnly: true })
const rows = old.prepare('SELECT id, content, category, importance, tags, entities, source, effective_importance, created_at, updated_at FROM insights WHERE deleted_at IS NULL ORDER BY created_at').all()
const edges = old.prepare('SELECT source_id, target_id, edge_type, weight, metadata, created_at FROM edges').all()
old.close()

const byId = new Map(rows.map((row) => [row.id, { ...row, edges: edges.filter((e) => e.source_id === row.id || e.target_id === row.id) }]))
const report = { mnemonDb, lifeDb, space, subject, apply, insights: rows.length, edges: edges.length, insertedEpisodes: 0, insertedCandidates: 0, items: [] }
if (!apply) {
  console.log(JSON.stringify({ ...report, dryRun: rows.map((row) => ({ id: row.id, content: row.content.slice(0, 80), category: row.category })) }, null, 2))
  process.exit(0)
}

const store = new LifeStore(lifeDb)
store.addSubject(subject, 'legacy-mnemon-import')
for (const row of rows) {
  const created = Date.parse(row.created_at) || Date.now()
  const episodeId = `mnemon:${row.id}`
  const episode = store.appendEpisode({
    id: episodeId, subjectId: subject, sessionId: `mnemon:${space}`, role: 'legacy',
    kind: 'legacy_insight', content: row.content, sourceId: `mnemon:${space}:${row.id}`, createdAt: created,
  })
  if (episode.inserted) report.insertedEpisodes += 1
  const candidate = {
    id: `mnemon:${row.id}`, subjectId: subject, kind: 'legacy_insight', content: row.content,
    sourceRef: `mnemon:${space}:${row.id}`, status: 'promoted',
    confidence: Number(row.effective_importance ?? 0), createdAt: created,
    payload: {
      legacy: 'mnemon', legacySpace: space, legacyId: row.id, category: row.category,
      importance: row.importance, tags: JSON.parse(row.tags ?? '[]'), entities: JSON.parse(row.entities ?? '[]'),
      source: row.source, updatedAt: row.updated_at, edges: byId.get(row.id).edges,
    },
  }
  store.addCandidate(candidate)
  report.insertedCandidates += 1
  report.items.push({ id: row.id, episodeId, content: row.content.slice(0, 80) })
}
store.db.prepare(`INSERT OR IGNORE INTO audit_log (id, subject_id, event, payload_json, created_at) VALUES (?, ?, ?, ?, ?)`)
  .run(`import:mnemon:${space}:${Date.now()}`, subject, 'import_mnemon', JSON.stringify(report), Date.now())
store.close()
console.log(JSON.stringify(report, null, 2))
