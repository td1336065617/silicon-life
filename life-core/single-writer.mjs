/** Minimal single-writer serialization + idempotency prototype for H10. */
export class SingleWriter {
  constructor() {
    this.tail = Promise.resolve()
    this.inflight = new Map()
  }

  submit(task) {
    const run = this.tail.then(task, task)
    this.tail = run.catch(() => {})
    return run
  }

  runOnce(key, task) {
    if (this.inflight.has(key)) return this.inflight.get(key)
    const promise = this.submit(task)
    this.inflight.set(key, promise)
    promise.finally(() => this.inflight.delete(key)).catch(() => {})
    return promise
  }
}
