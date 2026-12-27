import { evaluateEgress } from './h11-safe-gate.mjs'

/**
 * Core admission prototype: decide and quarantine BEFORE the model-visible
 * history receives the content. A rejected unit never joins `history`.
 */
export class QuarantineStore {
  constructor() {
    this.history = []
    this.quarantine = []
  }

  admit({ purpose = 'life-spike-test', units = [], messageId = 'unknown' }) {
    const decision = evaluateEgress({ purpose, units })
    if (decision.blocked) {
      this.quarantine.push({
        messageId,
        reason: decision.reason,
        blockedUnits: [...decision.blockedUnits],
        units: units.filter((_, index) => decision.blockedUnits.includes(index)),
        at: Date.now(),
      })
      return { admitted: false, quarantined: true, reason: decision.reason }
    }
    this.history.push({ messageId, units: units.map((unit) => ({ ...unit })) })
    return { admitted: true, quarantined: false }
  }

  modelHistory() {
    return this.history
  }
}
