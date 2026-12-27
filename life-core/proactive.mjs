import { randomUUID } from 'node:crypto'

export function createProactiveIntent({ subjectId, content, trigger = {}, dueAt = null, source = 'unknown', wakeId = null, createdAt = Date.now() }) {
  return {
    id: `intent:${randomUUID()}`,
    subjectId, content, trigger, dueAt, source, wakeId,
    status: dueAt !== null ? 'pending' : 'held',
    createdAt,
  }
}

export class NullDeliveryPort {
  async deliver(intent) {
    return { intentId: intent.id, status: 'no_channel', receipt: null, reason: 'H06_NOT_CONFIGURED' }
  }
}

export class DeliveryPort {
  async deliver() {
    throw new Error('DeliveryPort.deliver must be implemented by a configured IM/channel adapter')
  }
}
