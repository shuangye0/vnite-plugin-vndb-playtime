/**
 * 插件入口。
 *
 * 关于「游戏详情页概况栏」的结论（已在 Vnite 4.15 实测）：
 *  - vnite-plugin-sdk 0.2.2 的 IPluginAPI 只有 pluginId / ConfigDB / GameDB /
 *    PluginDB / eventBus / ipc / scraper，**没有任何 UI 插槽（slot）能力**，
 *    宿主的插件管理器也只做 `activate(api)`，不存在渲染层注入点。
 *  - 但游戏概况页会渲染 metadata.extra（额外信息卡片）。因此本插件把时长写进
 *    自定义元数据字段，等价地显示在详情页上，不需要 slot key。
 *  - 手动刮削走 api.scraper.registerProvider：注册的数据源会出现在概况页
 *    「额外信息」卡片的放大镜搜索里，勾选即可写回（见 provider.ts）。
 */

import type { IPluginAPI } from 'vnite-plugin-sdk'
import { DATA_FORMAT_VERSION, DB_KEYS, DEFAULT_SETTINGS, PluginSettings } from './config'
import { RateLimiter } from './http'
import { VndbClient } from './vndb'
import { backfillLibrary, syncGame } from './sync'
import { createScraperProvider, GameHints, PROVIDER_ID } from './provider'
import { normalizeTitle } from './resolve'
import { log, describeError } from './log'

interface Runtime {
  api: IPluginAPI
  client: VndbClient
  settings: PluginSettings
  unsubscribers: Array<() => void>
  disposed: boolean
}

let runtime: Runtime | null = null

/** 库内「标题 → 元数据」索引，供手动刮削复用游戏已有的 VNDB ID */
let libraryIndex: { at: number; map: Map<string, GameHints> } | null = null
const LIBRARY_INDEX_TTL_MS = 60 * 1000

function invalidateLibraryIndex(): void {
  libraryIndex = null
}

/**
 * 按标题在本地库里找同名游戏。
 * 命中后就能复用它的 vndbId / VNDB 关联链接，比纯名称搜索稳得多。
 */
async function getGameHints(api: IPluginAPI, title: string): Promise<GameHints | null> {
  const key = normalizeTitle(title)
  if (!key) return null

  if (!libraryIndex || Date.now() - libraryIndex.at > LIBRARY_INDEX_TTL_MS) {
    const games = await api.GameDB.getAllGames()
    const map = new Map<string, GameHints>()
    for (const doc of Object.values(games ?? {})) {
      const metadata = (doc as { metadata?: GameHints } | null)?.metadata
      if (!metadata) continue
      for (const name of [metadata.name, metadata.originalName]) {
        const normalized = normalizeTitle(name ?? '')
        if (normalized && !map.has(normalized)) map.set(normalized, metadata)
      }
    }
    libraryIndex = { at: Date.now(), map }
  }

  return libraryIndex.map.get(key) ?? null
}

/** 读 PluginDB 中的设置并与默认值合并；类型不符的项回退默认值 */
async function loadSettings(api: IPluginAPI): Promise<PluginSettings> {
  let stored: Record<string, unknown> = {}
  try {
    const raw = await api.PluginDB.getValue(DB_KEYS.settings, {})
    if (raw && typeof raw === 'object') stored = raw as Record<string, unknown>
  } catch (error) {
    log.warn(`读取插件设置失败，使用默认值：${describeError(error)}`)
  }

  const merged = { ...DEFAULT_SETTINGS } as PluginSettings

  for (const key of Object.keys(DEFAULT_SETTINGS) as Array<keyof PluginSettings>) {
    const value = stored[key]
    const fallback = DEFAULT_SETTINGS[key]
    if (value === undefined || value === null) continue
    if (typeof value === typeof fallback) {
      // 数字类做一次合法性校验，避免 0 或负数把限流器弄坏
      if (typeof value === 'number' && (!Number.isFinite(value) || value <= 0)) continue
      merged[key] = value as never
    }
  }

  return merged
}

async function activate(api: IPluginAPI): Promise<void> {
  if (runtime && !runtime.disposed) {
    log.warn('插件已激活，跳过重复初始化')
    return
  }

  const settings = await loadSettings(api)
  const limiter = new RateLimiter(settings.maxRequestsPerWindow, settings.requestIntervalMs)
  const client = new VndbClient({
    limiter,
    cacheTtlMs: settings.cacheTtlHours * 60 * 60 * 1000,
    store: api.PluginDB
  })

  const unsubscribers: Array<() => void> = []
  runtime = { api, client, settings, unsubscribers, disposed: false }
  invalidateLibraryIndex()

  log.info(
    `已启用：字段「${settings.extraKey}」，新增自动抓取=${settings.autoSyncOnAdded}，` +
      `启用时补齐=${settings.backfillOnActivate}，名称搜索=${settings.searchFallback}`
  )

  // 注册刮削源：概况页「额外信息」的放大镜搜索里可以手动刮一次
  try {
    api.scraper.registerProvider(
      createScraperProvider({
        client,
        settings,
        findGameHints: (title) => getGameHints(api, title)
      })
    )
    log.info(`已注册刮削源「${PROVIDER_ID}」，可在游戏概况 → 额外信息 → 放大镜中手动检索`)
  } catch (error) {
    log.warn(`注册刮削源失败（不影响自动补齐）：${describeError(error)}`)
  }

  if (settings.autoSyncOnAdded) {
    unsubscribers.push(
      api.eventBus.on('game:added', async (event) => {
        try {
          if (!event?.gameId) return
          invalidateLibraryIndex()
          await syncGame(api, event.gameId, client, settings)
        } catch (error) {
          // 事件回调里绝不能抛出去，否则会污染宿主的事件总线
          log.error(`处理 game:added 失败：${describeError(error)}`)
        }
      })
    )
  }

  // 补齐历史游戏：放在后台跑，不阻塞宿主 UI
  if (settings.backfillOnActivate) {
    void (async () => {
      try {
        let storedVersion = 0
        try {
          storedVersion = Number(await api.PluginDB.getValue(DB_KEYS.dataVersion, 0)) || 0
        } catch {
          storedVersion = 0
        }
        const needsMigration = storedVersion !== DATA_FORMAT_VERSION
        if (needsMigration) {
          log.info('字段文案版本已更新：本次会把旧的「约 X.X 小时」原地替换为 VNDB 原样格式')
        }

        await backfillLibrary(api, client, settings, { force: needsMigration })
        await api.PluginDB.setValue(DB_KEYS.dataVersion, DATA_FORMAT_VERSION)
        invalidateLibraryIndex()
      } catch (error) {
        log.error(`补齐游戏库失败：${describeError(error)}`)
      }
    })()
  }
}

async function deactivate(api: IPluginAPI): Promise<void> {
  if (!runtime) return

  for (const off of runtime.unsubscribers) {
    try {
      off()
    } catch (error) {
      log.warn(`移除事件监听失败：${describeError(error)}`)
    }
  }
  runtime.unsubscribers = []

  try {
    api.scraper.unregisterProvider(PROVIDER_ID)
  } catch (error) {
    log.warn(`注销刮削源失败：${describeError(error)}`)
  }

  try {
    await runtime.client.flush()
  } catch (error) {
    log.warn(`保存缓存失败：${describeError(error)}`)
  }

  invalidateLibraryIndex()
  runtime.disposed = true
  runtime = null
  log.info('已停用')
}

/**
 * 用 export = 而不是 export default：
 * 宿主会先尝试动态 import()，失败再 require()。export = 直接产生
 * `module.exports = {...}`，两条加载路径都能拿到 activate/deactivate。
 */
export = {
  activate,
  deactivate
}
