/** 带 TTL 的内存缓存 */
export class TtlCache<K, V> {
  private readonly map = new Map<K, { value: V; expireAt: number }>()

  constructor(private readonly ttlMs: number) {}

  get(key: K): V | undefined {
    const hit = this.map.get(key)
    if (!hit) return undefined
    if (hit.expireAt <= Date.now()) {
      this.map.delete(key)
      return undefined
    }
    return hit.value
  }

  set(key: K, value: V): void {
    this.map.set(key, { value, expireAt: Date.now() + this.ttlMs })
  }

  has(key: K): boolean {
    return this.get(key) !== undefined
  }

  get size(): number {
    return this.map.size
  }

  clear(): void {
    this.map.clear()
  }
}

/** 与 api.PluginDB 同形的键值存储，用于跨重启缓存 */
export interface KeyValueStore {
  getValue(key: string, defaultValue?: unknown): Promise<unknown>
  setValue(key: string, value: unknown): Promise<void>
}

/** 防抖的持久化写入：连续变化只落一次盘 */
export class DebouncedWriter {
  private timer: NodeJS.Timeout | null = null
  private pending = false

  constructor(
    private readonly write: () => Promise<void>,
    private readonly delayMs = 1500
  ) {}

  schedule(): void {
    this.pending = true
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, this.delayMs)
    // 不要因为这个定时器把进程拖住
    this.timer.unref?.()
  }

  async flush(): Promise<void> {
    if (!this.pending) return
    this.pending = false
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    try {
      await this.write()
    } catch {
      /* 缓存写失败不影响主流程 */
    }
  }
}
