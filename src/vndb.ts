/**
 * VNDB API v2 客户端。
 *
 * 端点：POST https://api.vndb.org/kana/vn
 * 读接口无需认证；限流 200 次 / 5 分钟，由 RateLimiter 负责削峰与配额。
 * 只请求 id/title/length_minutes/length_votes/length 五个字段。
 */

import { DebouncedWriter, KeyValueStore, TtlCache } from './cache'
import { postJson, RateLimiter } from './http'
import { DB_KEYS, PERSISTED_CACHE_TTL_MS } from './config'
import { log, describeError } from './log'
import type { VnLengthPayload } from './format'

export const VNDB_ENDPOINT = 'https://api.vndb.org/kana/vn'
export const VNDB_FIELDS = 'id,title,length_minutes,length_votes,length'

interface KanaResponse {
  results?: VnLengthPayload[]
  more?: boolean
  error?: string
}

export interface VndbClientOptions {
  limiter: RateLimiter
  /** 内存缓存 TTL */
  cacheTtlMs: number
  /** 持久化缓存（可选，跨重启复用） */
  store?: KeyValueStore
}

type PersistedEntry = { p: VnLengthPayload | null; t: number }

export class VndbClient {
  private readonly mem: TtlCache<string, VnLengthPayload | null>
  private readonly linfo: TtlCache<string, VnLengthPayload[]>
  private persisted = new Map<string, PersistedEntry>()
  private loadedPersisted = false
  private readonly writer: DebouncedWriter | null

  constructor(private readonly options: VndbClientOptions) {
    this.mem = new TtlCache(cacheTtlMsSafe(options.cacheTtlMs))
    // 搜索结果也缓存，避免同一部作品反复搜索
    this.linfo = new TtlCache(cacheTtlMsSafe(options.cacheTtlMs))
    this.writer = options.store
      ? new DebouncedWriter(() => this.persist())
      : null
  }

  /** 惰性加载持久化缓存 */
  private async ensurePersistedLoaded(): Promise<void> {
    if (this.loadedPersisted || !this.options.store) return
    this.loadedPersisted = true
    try {
      const raw = await this.options.store.getValue(DB_KEYS.cache, {})
      if (raw && typeof raw === 'object') {
        const now = Date.now()
        for (const [id, entry] of Object.entries(raw as Record<string, PersistedEntry>)) {
          if (entry && typeof entry.t === 'number' && now - entry.t < PERSISTED_CACHE_TTL_MS) {
            this.persisted.set(id, entry)
          }
        }
      }
    } catch (error) {
      log.warn(`读取持久化缓存失败，忽略：${describeError(error)}`)
    }
  }

  private async persist(): Promise<void> {
    if (!this.options.store) return
    const now = Date.now()
    const payload: Record<string, PersistedEntry> = {}
    for (const [id, entry] of this.persisted) {
      if (now - entry.t < PERSISTED_CACHE_TTL_MS) payload[id] = entry
    }
    await this.options.store.setValue(DB_KEYS.cache, payload)
  }

  private remember(id: string, payload: VnLengthPayload | null): void {
    this.mem.set(id, payload)
    this.persisted.set(id, { p: payload, t: Date.now() })
    this.writer?.schedule()
  }

  async flush(): Promise<void> {
    await this.writer?.flush()
  }

  /** 按 VNDB ID 查询单个条目（id 形如 v17） */
  async byId(id: string): Promise<VnLengthPayload | null> {
    await this.ensurePersistedLoaded()

    const cached = this.mem.get(id)
    if (cached !== undefined) return cached

    const fromDisk = this.persisted.get(id)
    if (fromDisk && Date.now() - fromDisk.t < PERSISTED_CACHE_TTL_MS) {
      this.mem.set(id, fromDisk.p)
      return fromDisk.p
    }

    try {
      const res = await postJson(
        VNDB_ENDPOINT,
        { filters: ['id', '=', id], fields: VNDB_FIELDS, results: 1 },
        this.options.limiter
      )
      const parsed = parseKana(res.text)
      if (!parsed) return null
      const vn = parsed.results?.[0] ?? null
      this.remember(id, vn)
      return vn
    } catch (error) {
      log.warn(`查询 VNDB 条目 ${id} 失败：${describeError(error)}`)
      return null
    }
  }

  /** 按标题搜索，默认取前 8 条候选 */
  async search(title: string, limit = 8): Promise<VnLengthPayload[]> {
    const key = `${title.toLowerCase()}#${limit}`
    const cached = this.linfo.get(key)
    if (cached !== undefined) return cached

    try {
      const res = await postJson(
        VNDB_ENDPOINT,
        { filters: ['search', '=', title], fields: VNDB_FIELDS, results: limit },
        this.options.limiter
      )
      const parsed = parseKana(res.text)
      const list = parsed?.results ?? []
      this.linfo.set(key, list)
      return list
    } catch (error) {
      log.warn(`搜索 VNDB「${title}」失败：${describeError(error)}`)
      return []
    }
  }
}

function cacheTtlMsSafe(hours: number): number {
  const h = Number.isFinite(hours) && hours > 0 ? hours : 1
  return h * 60 * 60 * 1000
}

/** 解析 VNDB 响应；解析失败返回 null 并给出可读日志 */
function parseKana(text: string): KanaResponse | null {
  if (!text) return null
  try {
    return JSON.parse(text) as KanaResponse
  } catch (error) {
    log.warn(
      `VNDB 响应解析失败（前 120 字符：${text.slice(0, 120).replace(/\s+/g, ' ')}）：${describeError(error)}`
    )
    return null
  }
}
