/**
 * 极简 HTTP 客户端 + 速率限制。
 *
 * 为什么不用全局 fetch：
 *  - 插件跑在 Electron 主进程，Node 版本随宿主变化，`fetch` 可用性不保证；
 *  - 优先复用宿主的 `electron.net.fetch`（会走 Vnite 自己的代理配置），
 *    取不到时退回 `node:https`。
 *
 * 限流：VNDB 的额度是 200 次 / 5 分钟。这里做两件事：
 *  1. 两次请求之间保持最小间隔（削峰，避免瞬时打满）；
 *  2. 滚动窗口内计数，达到上限就等待窗口滑出。
 * 命中 429 时按 Retry-After 退避重试，仍失败才向上抛。
 */

import * as http from 'node:http'
import * as https from 'node:https'
import { log, describeError } from './log'

export interface RawResponse {
  status: number
  text: string
}

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

type ElectronFetch = (url: string, init: RequestInit) => Promise<Response>

/** 尝试拿到 electron.net.fetch；拿不到返回 null（例如在纯 Node 里跑 smoke 测试） */
function getElectronFetch(): ElectronFetch | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = require('electron') as { net?: { fetch?: unknown } }
    const netFetch = electron?.net?.fetch
    if (typeof netFetch === 'function') {
      return netFetch.bind(electron.net) as ElectronFetch
    }
  } catch {
    /* 不在 Electron 环境，正常降级 */
  }
  return null
}

const electronFetch = getElectronFetch()

function postViaNode(url: string, body: string, timeoutMs: number): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const transport = target.protocol === 'http:' ? http : https
    const req = transport.request(
      {
        hostname: target.hostname,
        port: target.port || undefined,
        path: `${target.pathname}${target.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Accept: 'application/json'
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
        )
      }
    )
    req.on('error', reject)
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`请求超时（${timeoutMs}ms）`)))
    req.write(body)
    req.end()
  })
}

async function postViaElectron(
  fn: ElectronFetch,
  url: string,
  body: string,
  timeoutMs: number
): Promise<RawResponse> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body,
      signal: controller.signal
    })
    return { status: res.status, text: await res.text() }
  } finally {
    clearTimeout(timer)
  }
}

/** 滚动窗口限流器：串行化 acquire，保证多并发调用也不会突破额度 */
export class RateLimiter {
  private stamps: number[] = []
  private chain: Promise<void> = Promise.resolve()
  private lastAt = 0

  constructor(
    private readonly maxInWindow: number,
    private readonly minIntervalMs: number,
    private readonly windowMs = 5 * 60 * 1000
  ) {}

  acquire(): Promise<void> {
    this.chain = this.chain.then(() => this.waitTurn())
    return this.chain
  }

  private async waitTurn(): Promise<void> {
    for (;;) {
      const now = Date.now()
      // 丢掉窗口外的记录
      while (this.stamps.length > 0 && now - this.stamps[0] >= this.windowMs) {
        this.stamps.shift()
      }
      const gapWait = Math.max(0, this.lastAt + this.minIntervalMs - now)
      const quotaWait =
        this.stamps.length >= this.maxInWindow
          ? Math.max(0, this.stamps[0] + this.windowMs - now)
          : 0
      const wait = Math.max(gapWait, quotaWait)
      if (wait <= 0) {
        this.stamps.push(now)
        this.lastAt = now
        return
      }
      await sleep(wait)
    }
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * POST JSON，带 429/5xx 重试。
 * 只返回原始文本，由调用方决定怎么解析（便于把解析失败和网络失败区分开）。
 */
export async function postJson(
  url: string,
  payload: unknown,
  limiter: RateLimiter,
  options: { timeoutMs?: number; retries?: number } = {}
): Promise<RawResponse> {
  const timeoutMs = options.timeoutMs ?? 15000
  const maxRetries = options.retries ?? 2
  const body = JSON.stringify(payload)

  let lastError: unknown = null

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    await limiter.acquire()
    try {
      const res = electronFetch
        ? await postViaElectron(electronFetch, url, body, timeoutMs)
        : await postViaNode(url, body, timeoutMs)

      if (res.status === 429) {
        // 命中限流：退避后重试
        const backoff = 3000 * (attempt + 1)
        log.warn(`VNDB 返回 429（请求过多），${backoff / 1000}s 后重试 (${attempt + 1}/${maxRetries})`)
        lastError = new HttpError('VNDB 限流 (429)', 429)
        await sleep(backoff)
        continue
      }
      if (res.status >= 500) {
        const backoff = 1500 * (attempt + 1)
        log.warn(`VNDB 返回 ${res.status}，${backoff / 1000}s 后重试 (${attempt + 1}/${maxRetries})`)
        lastError = new HttpError(`VNDB 服务异常 (${res.status})`, res.status)
        await sleep(backoff)
        continue
      }
      return res
    } catch (error) {
      lastError = error
      const backoff = 1200 * (attempt + 1)
      log.warn(`请求 VNDB 失败：${describeError(error)}，${backoff / 1000}s 后重试`)
      await sleep(backoff)
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new HttpError(`请求 VNDB 失败：${describeError(lastError)}`)
}
