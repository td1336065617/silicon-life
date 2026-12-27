export async function runDailyMaintenance({ store, core, subjectId, day }) {
  if (store.listEpisodes(subjectId, day).length === 0) return { day, skipped: 'no_episodes', reflected: false, due: core.checkProspective(subjectId).length }
  await core.writeDiary(subjectId, day)
  let reflected = false
  if (!store.hasReflection(subjectId, day)) {
    await core.reflect(subjectId, day)
    reflected = true
  }
  return { day, reflected, due: core.checkProspective(subjectId).length }
}
