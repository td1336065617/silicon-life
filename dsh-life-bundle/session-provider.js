import { rmSync } from 'node:fs'
import { dirname, sep } from 'node:path'
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'

export const name = 'life-session-provider'

class MemoryHandle {
  constructor(record, access) {
    this.record = record
    this.id = record.header.id
    this.header = record.header
    this.access = access
    this.inheritedEventCount = record.inheritedEventCount ?? 0
    this.closed = false
  }

  assertOpen() {
    if (this.closed) throw new Error(`handle ${this.id} is closed`)
  }

  async read(offset = 0, length) {
    this.assertOpen()
    const end = length === undefined ? undefined : offset + length
    return { eventState: 'detached', events: this.record.events.slice(offset, end) }
  }

  async append(events) {
    this.assertOpen()
    if (this.access !== 'write') throw new Error(`handle ${this.id} is read-only`)
    this.record.events.push(...structuredClone(events))
  }

  async flush() {
    this.assertOpen()
  }

  async close() {
    this.closed = true
  }

  [Symbol.asyncDispose]() {
    return this.close()
  }
}

export class LifeSessionPersistence extends JsonlSessionPersistence {
  constructor(ctx, config, tracker) {
    super(ctx, config, tracker)
    this.memory = new Map()
    this.memoryOnly = config?.memoryOnly === true
  }

  isMemoryHeader(header) {
    return this.memoryOnly || header?.agentPreset === 'life-local'
  }

  async create(header, options) {
    if (!this.isMemoryHeader(header)) return super.create(header, options)
    if (this.memory.has(header.id)) throw new Error(`session "${header.id}" already exists`)
    const events = Array.isArray(options?.source?.events) ? structuredClone(options.source.events) : []
    const record = {
      header,
      events,
      inheritedEventCount: options?.inheritedEventCount ?? 0,
    }
    this.memory.set(header.id, record)
    return new MemoryHandle(record, 'write')
  }

  async open(id, mode = 'read', options) {
    if (this.memory.has(id)) return new MemoryHandle(this.memory.get(id), mode)
    return super.open(id, mode, options)
  }

  async stat(id, options) {
    const record = this.memory.get(id)
    if (record) {
      return {
        header: record.header,
        revision: `memory:${record.events.length}`,
        sizeBytes: Buffer.byteLength(JSON.stringify(record.events)),
      }
    }
    return super.stat(id, options)
  }

  async list(options) {
    const disk = await super.list(options)
    const diskIds = new Set(disk.map((row) => row.header.id))
    const memory = [...this.memory.values()]
      .filter((record) => !diskIds.has(record.header.id))
      .map((record) => ({
        header: record.header,
        revision: `memory:${record.events.length}`,
        sizeBytes: Buffer.byteLength(JSON.stringify(record.events)),
      }))
    return [...disk, ...memory]
  }

  async deleteSession(id) {
    if (this.memory.delete(id)) return true
    const snapshot = await super.stat(id)
    const path = snapshot?.location?.path
    if (!path) return false
    const root = this.root?.endsWith(sep) ? this.root : `${this.root}${sep}`
    if (!path.startsWith(root)) throw new Error(`refusing to delete outside persistence root: ${path}`)
    rmSync(dirname(path), { recursive: true, force: true })
    this.coldLogMemo?.clear()
    this.listedHeaders?.clear()
    return true
  }
}

export async function apply(ctx, config = {}) {
  let service
  ctx.effect(function* () {
    service = ctx.plugin({
      name: 'life-session-provider-service',
      apply(serviceCtx) {
        new LifeSessionPersistence(serviceCtx, config)
      },
    })
    yield service.dispose
  }, 'life-session-provider resources')
  await service.await()
}
