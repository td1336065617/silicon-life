const MODES = new Set(['record', 'no_record'])
export class EgressGate {
  constructor({ now = () => Date.now() } = {}) { this.now = now }
  decide({ mode = 'record', sessionId = null, target = 'qianwen/deepseek-v4.1-flash-1214' } = {}) {
    if (!MODES.has(mode)) return { allowed: false, record: false, reason: 'UNSUPPORTED_MODE', sessionId, target, at: this.now() }
    if (mode === 'no_record') return { allowed: true, record: false, reason: 'NO_RECORD_CLOUD_ONLY', sessionId, target, at: this.now() }
    return { allowed: true, record: true, reason: 'RECORD_ALLOWED', sessionId, target, at: this.now() }
  }
}
