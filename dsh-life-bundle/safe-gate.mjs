/**
 * H11 safe-gate prototype.
 *
 * The gate looks only at the current outbound request units. It never scans
 * durable history: a canary left in earlier history must not wedge the session.
 * This is a pure module so it can be tested without installing a DSH plugin.
 */
export const CANARY = 'LIFE-SPIKE-CANARY'
export const TEST_PURPOSE = 'life-spike-test'

/**
 * Decide whether one outbound request may leave.
 * @param {{purpose?: string, units?: Array<{text?: string, sensitivity?: string}>}} request
 * @returns {{blocked: boolean, reason?: string, blockedUnits: number[]}}
 */
export function evaluateEgress(request) {
  const units = Array.isArray(request?.units) ? request.units : []
  if (request?.purpose !== TEST_PURPOSE) return { blocked: false, blockedUnits: [] }
  const blockedUnits = []
  for (const [index, unit] of units.entries()) {
    if (unit?.sensitivity === 'local_only' || String(unit?.text ?? '').includes(CANARY)) blockedUnits.push(index)
  }
  if (blockedUnits.length > 0) return { blocked: true, reason: 'LOCAL_ONLY_OR_CANARY', blockedUnits }
  return { blocked: false, blockedUnits: [] }
}

/**
 * A blocked unit must not be retained in the model-visible history.
 * The caller keeps the audit record separately and can reset the session.
 * @param {Array<{text?: string, sensitivity?: string}>} currentUnits
 * @param {{blocked: boolean, blockedUnits: number[]}} decision
 */
export function modelHistoryAfter(requestUnits, decision) {
  const units = Array.isArray(requestUnits) ? requestUnits : []
  if (!decision.blocked) return units
  return units.filter((_, index) => !decision.blockedUnits.includes(index))
}
