/**
 * 把结果写回 Vnite：metadata.extra（自定义元数据字段）。
 *
 * 这是插件唯一能触达「游戏详情页」的通道：宿主 4.x 的插件 SDK 没有 UI 插槽，
 * 但游戏概况页会渲染 metadata.extra 里的键值对（额外信息卡片），
 * 写进去就等于显示在详情页上。
 */

import type { IPluginAPI } from 'vnite-plugin-sdk'
import type { PluginSettings } from './config'
import { formatPlayTime, PlayTimeDisplay, VnLengthPayload } from './format'
import { resolveVn } from './resolve'
import { VndbClient } from './vndb'
import { log, describeError } from './log'

export interface ExtraEntry {
  key: string
  value: string[]
}

export type SyncStatus =
  | 'updated'
  | 'unchanged'
  | 'no-data'
  | 'not-matched'
  | 'skipped'
  | 'error'

export interface SyncOutcome {
  gameId: string
  gameName: string
  status: SyncStatus
  /** 面向日志/摘要的一句话 */
  message: string
  vndbId?: string
  source?: string
  confidence?: string
  display?: PlayTimeDisplay
}

/** 大小写与首尾空白不敏感地查找字段 */
export function findExtraValue(extra: ExtraEntry[] | undefined, key: string): string[] | null {
  if (!Array.isArray(extra)) return null
  const target = key.trim().toLowerCase()
  const hit = extra.find((entry) => (entry?.key ?? '').trim().toLowerCase() === target)
  return hit && Array.isArray(hit.value) ? hit.value : null
}

/**
 * 幂等地写入一个自定义字段：
 *  - 已存在同名字段 → 原地替换，保留其它字段与顺序；
 *  - 不存在 → 追加到末尾；
 *  - 内容完全一致 → changed = false，调用方就不用写库了。
 */
export function upsertExtra(
  extra: ExtraEntry[] | undefined,
  key: string,
  value: string[]
): { extra: ExtraEntry[]; changed: boolean } {
  const list = Array.isArray(extra) ? extra.map((e) => ({ key: e.key, value: [...(e.value ?? [])] })) : []
  const target = key.trim().toLowerCase()
  const index = list.findIndex((entry) => (entry.key ?? '').trim().toLowerCase() === target)

  if (index >= 0) {
    const current = list[index]
    const same =
      current.value.length === value.length && current.value.every((v, i) => v === value[i])
    if (same) return { extra: list, changed: false }
    list[index] = { ...current, value }
    return { extra: list, changed: true }
  }

  list.push({ key, value })
  return { extra: list, changed: true }
}

/** 同步单个游戏 */
export async function syncGame(
  api: IPluginAPI,
  gameId: string,
  client: VndbClient,
  settings: PluginSettings,
  options: { force?: boolean } = {}
): Promise<SyncOutcome> {
  const base = { gameId, gameName: gameId } as SyncOutcome

  let game: Awaited<ReturnType<IPluginAPI['GameDB']['getGame']>>
  try {
    game = await api.GameDB.getGame(gameId)
  } catch (error) {
    log.error(`读取游戏 ${gameId} 失败：${describeError(error)}`)
    return { ...base, status: 'error', message: '读取游戏数据失败' }
  }

  const gameName = game?.metadata?.name || gameId
  const named = { ...base, gameName }

  // 已经有值且不强制刷新 → 直接跳过，避免重复请求
  if (!options.force) {
    const existing = findExtraValue(game?.metadata?.extra, settings.extraKey)
    if (existing && existing.length > 0) {
      return { ...named, status: 'skipped', message: '已有该字段，跳过' }
    }
  }

  const resolved = await resolveVn(game ?? {}, client, {
    searchFallback: settings.searchFallback
  })
  if (!resolved) {
    return { ...named, status: 'not-matched', message: 'VNDB 未匹配到条目' }
  }

  const display = formatPlayTime(resolved.vn)
  if (!display) {
    return {
      ...named,
      status: 'no-data',
      message: `VNDB ${resolved.vndbId} 没有时长数据`,
      vndbId: resolved.vndbId,
      source: resolved.source,
      confidence: resolved.confidence
    }
  }

  const { extra, changed } = upsertExtra(game?.metadata?.extra, settings.extraKey, [display.text])
  if (!changed) {
    return {
      ...named,
      status: 'unchanged',
      message: `字段已是最新：${display.text}`,
      vndbId: resolved.vndbId,
      source: resolved.source,
      confidence: resolved.confidence,
      display
    }
  }

  try {
    await api.GameDB.setGameValue(gameId, 'metadata.extra', extra)
  } catch (error) {
    log.error(`写入游戏 ${gameName} 的自定义字段失败：${describeError(error)}`)
    return {
      ...named,
      status: 'error',
      message: '写入数据库失败',
      vndbId: resolved.vndbId,
      source: resolved.source,
      confidence: resolved.confidence
    }
  }

  // 回读校验：路径写入正常情况下一次就生效，这里做一次防御性检查
  try {
    const after = await api.GameDB.getGame(gameId)
    const written = findExtraValue(after?.metadata?.extra, settings.extraKey)
    if (!written || written[0] !== display.text) {
      await api.GameDB.setGame(gameId, {
        metadata: {
          ...(after?.metadata ?? game.metadata),
          extra
        }
      })
    }
  } catch (error) {
    log.warn(`回读校验失败（不影响结果）：${describeError(error)}`)
  }

  log.info(
    `「${gameName}」→ ${display.text}（VNDB ${resolved.vndbId}，匹配方式 ` +
      `${resolved.source}/${resolved.confidence ?? '-'}${display.lowVotes ? '，票数偏少' : ''}）`
  )
  return {
    ...named,
    status: 'updated',
    message: display.text,
    vndbId: resolved.vndbId,
    source: resolved.source,
      confidence: resolved.confidence,
    display
  }
}

export interface BackfillSummary {
  total: number
  updated: number
  unchanged: number
  noData: number
  notMatched: number
  errors: number
  skipped: number
}

/**
 * 遍历库中缺少该字段的游戏。
 *
 * 串行执行：VNDB 额度是 200 次 / 5 分钟，并发只会更容易触发 429。
 * 已填充的游戏不产生任何网络请求，所以重复运行几乎零开销。
 */
export async function backfillLibrary(
  api: IPluginAPI,
  client: VndbClient,
  settings: PluginSettings,
  options: { force?: boolean } = {}
): Promise<BackfillSummary> {
  const summary: BackfillSummary = {
    total: 0,
    updated: 0,
    unchanged: 0,
    noData: 0,
    notMatched: 0,
    errors: 0,
    skipped: 0
  }

  let games: Record<string, { metadata?: { name?: string } }>
  try {
    games = await api.GameDB.getAllGames()
  } catch (error) {
    log.error(`读取游戏库失败：${describeError(error)}`)
    return summary
  }

  const ids = Object.keys(games ?? {})
  summary.total = ids.length
  if (ids.length === 0) return summary

  log.info(`开始补齐 ${ids.length} 部游戏的参考时长…`)

  for (const id of ids) {
    const outcome = await syncGame(api, id, client, settings, options)
    switch (outcome.status) {
      case 'updated':
        summary.updated++
        break
      case 'unchanged':
        summary.unchanged++
        break
      case 'no-data':
        summary.noData++
        break
      case 'not-matched':
        summary.notMatched++
        break
      case 'error':
        summary.errors++
        break
      default:
        summary.skipped++
    }
  }

  log.info(
    `补齐完成：更新 ${summary.updated}，已最新 ${summary.unchanged}，` +
      `无数据 ${summary.noData}，未匹配 ${summary.notMatched}，失败 ${summary.errors}，跳过 ${summary.skipped}`
  )
  await client.flush()
  return summary
}

/** 供 smoke 测试复用：给定 VNDB 条目，算出应写入的字段内容 */
export function buildFieldValue(payload: VnLengthPayload): string | null {
  const display = formatPlayTime(payload)
  return display ? display.text : null
}
