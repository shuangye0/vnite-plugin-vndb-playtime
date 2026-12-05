/**
 * 把 Vnite 的游戏元数据映射到 VNDB 条目。
 *
 * 优先级：
 *  1. metadata.vndbId —— 宿主原生字段，最可靠；
 *  2. relatedSites 里的 vndb.org/vXXXX 链接；
 *  3. 按标题搜索（metadata.name / originalName），取最匹配的一条。
 *
 * 名称匹配为什么要绕一圈：VNDB 上同名/近名条目非常多（本篇、移植、重制、外传），
 * 而搜索接口只按相关度返回一串候选。实测踩过的坑：
 *   - 只按「标题完全相同」取：v19373「Ever17」(2011 移植版, 11 票) 会压过
 *     v17「Ever17 -the out of infinity-」(2002 本篇, 207 票)；
 *   - 只按票数取：v2002「STEINS;GATE」(1041 票) 会压过查询
 *     「STEINS;GATE: Linear Bounded Phenogram」真正对应的 v11660。
 * 所以这里用「标题相似度（字符二元组 Dice 系数）为主 + 票数为辅」，
 * 并对过短的查询与低置信度结果做收紧，宁可不出结果也不写错数据。
 */

import type { VnLengthPayload } from './format'
import type { VndbClient } from './vndb'

export type MatchSource = 'vndbId' | 'relatedSite' | 'name'

/** 名称匹配的置信度，仅用于日志与排查 */
export type MatchConfidence = 'exact' | 'similar' | 'fallback'

export interface ResolveResult {
  vn: VnLengthPayload
  source: MatchSource
  confidence?: MatchConfidence
  /** 实际命中的 VNDB ID（v123 形式） */
  vndbId: string
}

/** 接受相似度匹配的最低 Dice 系数 */
const ACCEPT_DICE = 0.55
/** 查询很短时（如 "ISLAND"）要求几乎完全一致，避免被 "Galzoo Island" 这类题目骗过 */
const SHORT_QUERY_LEN = 6
const SHORT_QUERY_DICE = 0.9
/** 兜底（直接采用 VNDB 相关度首条）要求查询足够长，否则容易撞到同名词 */
const FALLBACK_MIN_LEN = 9

/** 接受 "v17" / "17" / "https://vndb.org/v17" 等写法，统一成 v17 */
export function normalizeVndbId(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null
  const text = String(raw).trim()
  if (!text) return null

  const fromUrl = text.match(/vndb\.org\/v(\d{1,7})/i)
  if (fromUrl) return `v${fromUrl[1]}`

  const plain = text.match(/^v?(\d{1,7})$/i)
  if (plain) return `v${plain[1]}`

  const embedded = text.match(/\bv(\d{1,7})\b/i)
  if (embedded) return `v${embedded[1]}`

  return null
}

/** 从 relatedSites 里找 VNDB 链接 */
export function extractVndbIdFromSites(
  sites: Array<{ label?: string; url?: string }> | undefined | null
): string | null {
  if (!Array.isArray(sites)) return null
  for (const site of sites) {
    const id = normalizeVndbId(site?.url)
    if (id && typeof site?.url === 'string' && /vndb\.org/i.test(site.url)) return id
  }
  return null
}

/** 标题归一化：小写、去空白与标点，便于比较「Ever17」与「Ever17 -the out of infinity-」 */
export function normalizeTitle(title: string): string {
  return (title || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

/** 字符串的字符二元组 */
function bigrams(text: string): Map<string, number> {
  const map = new Map<string, number>()
  for (let i = 0; i < text.length - 1; i++) {
    const gram = text.slice(i, i + 2)
    map.set(gram, (map.get(gram) ?? 0) + 1)
  }
  return map
}

/**
 * Dice 系数（0~1）。对「steinsgatelinearboundedphenogram」与
 * 「steinsgatesenkeikousokunophenogram」这类换语言的同作品，比简单包含判断有效得多。
 */
export function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0
  const A = bigrams(a)
  const B = bigrams(b)
  if (A.size === 0 || B.size === 0) return 0
  let shared = 0
  for (const [gram, count] of A) {
    const other = B.get(gram)
    if (other) shared += Math.min(count, other)
  }
  const total = a.length - 1 + (b.length - 1)
  return total > 0 ? (2 * shared) / total : 0
}

function votesOf(item: VnLengthPayload): number {
  return typeof item.length_votes === 'number' && item.length_votes > 0 ? item.length_votes : 0
}

export interface RankedMatch {
  item: VnLengthPayload
  confidence: MatchConfidence
  /** 命中的归一化查询 */
  query: string
  similarity: number
}

/**
 * 阶段一：在候选里找「有证据」的匹配（标题完全相同或相似度达标）。
 * 多个查询会一起参与比较，按 完全相同 > 相似度 > 票数 > VNDB 原顺序 排序。
 */
function findEvidencedMatch(
  candidates: VnLengthPayload[],
  queries: string[]
): RankedMatch | null {
  const normalizedQueries = queries.map(normalizeTitle).filter((q) => q.length > 0)
  if (normalizedQueries.length === 0) return null

  let best: (RankedMatch & { exact: boolean }) | null = null

  candidates.forEach((item, index) => {
    const title = normalizeTitle(item.title ?? '')
    if (!title) return

    for (const query of normalizedQueries) {
      const exact = title === query
      const similarity = exact ? 1 : diceSimilarity(title, query)
      if (!exact && similarity < ACCEPT_DICE) continue
      // 过短查询只认近似完全一致
      if (query.length <= SHORT_QUERY_LEN && !exact && similarity < SHORT_QUERY_DICE) continue

      const better =
        !best ||
        (exact && !best.exact) ||
        (exact === best.exact &&
          (similarity > best.similarity ||
            (similarity === best.similarity && votesOf(item) > votesOf(best.item))))

      if (better) {
        best = {
          item,
          exact,
          confidence: exact ? 'exact' : 'similar',
          query,
          similarity
        }
      }
      void index
    }
  })

  if (!best) return null
  const { item, confidence, query, similarity } = best
  return { item, confidence, query, similarity }
}

/**
 * 兼容旧签名的便捷方法：给定候选与若干查询，返回最匹配的一条。
 * 无证据匹配时返回票数最高的一条（调用方若需要更严格的语义请用 resolveVn）。
 */
export function pickBestMatch(
  candidates: VnLengthPayload[],
  queries: string[]
): VnLengthPayload | null {
  if (candidates.length === 0) return null
  const evidenced = findEvidencedMatch(candidates, queries)
  if (evidenced) return evidenced.item
  return [...candidates].sort((a, b) => votesOf(b) - votesOf(a))[0] ?? null
}

export interface ResolveOptions {
  /** 没有 ID 时是否允许按名称搜索 */
  searchFallback: boolean
}

/**
 * 解析一部游戏对应的 VNDB 条目。
 * 任何一步失败都只返回 null，不抛异常——调用方据此决定「不渲染」。
 */
export async function resolveVn(
  game: {
    metadata?: {
      name?: string
      originalName?: string
      vndbId?: string
      relatedSites?: Array<{ label?: string; url?: string }>
    }
  },
  client: VndbClient,
  options: ResolveOptions
): Promise<ResolveResult | null> {
  const metadata = game?.metadata ?? {}

  // 1. 原生字段
  const directId = normalizeVndbId(metadata.vndbId)
  if (directId) {
    const vn = await client.byId(directId)
    if (vn) return { vn, source: 'vndbId', vndbId: directId }
  }

  // 2. 关联网站
  const siteId = extractVndbIdFromSites(metadata.relatedSites)
  if (siteId && siteId !== directId) {
    const vn = await client.byId(siteId)
    if (vn) return { vn, source: 'relatedSite', vndbId: siteId }
  }

  // 3. 名称搜索
  if (!options.searchFallback) return null

  const queries = [metadata.name, metadata.originalName]
    .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    .map((x) => x.trim())
    .filter((x, i, arr) => arr.indexOf(x) === i)

  if (queries.length === 0) return null

  const perQuery: Array<{ query: string; list: VnLengthPayload[] }> = []
  for (const query of queries) {
    perQuery.push({ query, list: await client.search(query) })
  }

  // 阶段一：跨查询找有证据的匹配
  const evidenced = findEvidencedMatch(
    perQuery.flatMap((x) => x.list),
    queries
  )
  if (evidenced) {
    return {
      vn: evidenced.item,
      source: 'name',
      confidence: evidenced.confidence,
      vndbId: evidenced.item.id
    }
  }

  // 阶段二：没有证据时，按查询顺序退回 VNDB 相关度最高的候选。
  // 只对「非 ASCII（中日文名）或足够长」的查询放开，避免 "ISLAND" 这类短词误配。
  for (const { query, list } of perQuery) {
    const normalized = normalizeTitle(query)
    if (!normalized || list.length === 0) continue
    const nonAscii = /[^\x00-\x7f]/.test(normalized)
    if (!nonAscii && normalized.length < FALLBACK_MIN_LEN) continue

    const top = [...list].sort((a, b) => votesOf(b) - votesOf(a))[0]
    if (top) {
      return { vn: top, source: 'name', confidence: 'fallback', vndbId: top.id }
    }
  }

  return null
}
