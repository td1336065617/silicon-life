/** Minimal epoch/subject guard prototype for H14. */
export class EpochGuard {
  constructor({ currentEpoch = 1, subject = 'default' } = {}) {
    this.currentEpoch = currentEpoch
    this.subject = subject
  }

  accept(write) {
    if (write?.subject !== this.subject) return { ok: false, reason: 'CROSS_SUBJECT' }
    if (!Number.isInteger(write?.epoch) || write.epoch < this.currentEpoch) return { ok: false, reason: 'OLD_EPOCH' }
    return { ok: true }
  }

  advance(epoch) {
    if (!Number.isInteger(epoch) || epoch <= this.currentEpoch) throw new Error('epoch must advance')
    this.currentEpoch = epoch
  }
}
