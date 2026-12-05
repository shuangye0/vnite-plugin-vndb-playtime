/**
 * VNDB 时长字段 → 展示文案。
 *
 * 原则：与 VNDB 条目页「Play time」那一行保持一致，不做二次精度加工。
 * VNDB 原文形如：
 *   Long (33h from 207 votes)
 *   Very long (54h8m from 380 votes)
 *   Short (21m from 454 votes)
 * 也就是说 VNDB 自己只给到「小时 + 分钟」，没有小数小时。所以这里同样
 * 只用整数小时 / 小时+分钟，不再出现「约 28.4 小时」这类自造精度。
 *
 * 规则：
 *  - 有 length_minutes：`长（33h，207 票）`；分钟为 0 时省略 m；不足 1 小时用 `21m`。
 *  - 只有 length（1-5 粗档）：`长（30-50 小时）`，这是 VNDB 自己的档位定义。
 *  - 两者都缺失：返回 null，由调用方决定「不写入」。
 */

/** VNDB 的粗略时长等级（简短版，用于和具体时长并列） */
export const LENGTH_LEVEL_NAMES: Record<number, string> = {
  1: '极短',
  2: '短',
  3: '中等',
  4: '长',
  5: '极长'
}

/** 只有等级、没有平均分钟数时使用：带区间，等价于 VNDB 的档位定义 */
export const LENGTH_LEVEL_LABELS: Record<number, string> = {
  1: '极短（<2小时）',
  2: '短（2-10小时）',
  3: '中等（10-30小时）',
  4: '长（30-50小时）',
  5: '极长（>50小时）'
}

/** 票数低于该值时标记 lowVotes（只影响日志提示，不改文案） */
const LOW_VOTE_HINT = 5

export interface VnLengthPayload {
  id: string
  title?: string | null
  length_minutes?: number | null
  length_votes?: number | null
  length?: number | null
}

export interface PlayTimeDisplay {
  /** 最终写入字段的文案，例如「长（54h8m，380 票）」 */
  text: string
  /** 数据来源：VNDB 平均分钟数 / 粗略等级 */
  basis: 'minutes' | 'level'
  /** 小时数（仅 basis === 'minutes' 时有值） */
  hours?: number
  /** 分钟余数（仅 basis === 'minutes' 时有值） */
  minutes?: number
  /** VNDB 的票数 */
  votes?: number | null
  /** 票数是否偏少 */
  lowVotes: boolean
}

/**
 * VNDB 自己的时长写法：`33h` / `54h8m` / `21m`。
 * 注意这是 VNDB 的呈现方式，不是我们额外算出来的精度。
 */
export function formatVndbClock(totalMinutes: number): string {
  const total = Math.max(0, Math.round(totalMinutes))
  const hours = Math.floor(total / 60)
  const minutes = total % 60

  if (hours === 0) return `${minutes}m`
  return minutes === 0 ? `${hours}h` : `${hours}h${minutes}m`
}

/** 把 VNDB 条目格式化成可直接展示的文案 */
export function formatPlayTime(
  payload: Pick<VnLengthPayload, 'length_minutes' | 'length_votes' | 'length'>
): PlayTimeDisplay | null {
  const rawMinutes =
    typeof payload.length_minutes === 'number' && Number.isFinite(payload.length_minutes)
      ? payload.length_minutes
      : null
  const votes = typeof payload.length_votes === 'number' ? payload.length_votes : null
  const level = typeof payload.length === 'number' ? payload.length : null
  const levelName = level !== null ? LENGTH_LEVEL_NAMES[level] : undefined

  if (rawMinutes !== null && rawMinutes > 0) {
    const clock = formatVndbClock(rawMinutes)
    const voteText = votes !== null && votes > 0 ? `${votes} 票` : ''
    const inner = voteText ? `${clock}，${voteText}` : clock
    return {
      text: levelName ? `${levelName}（${inner}）` : voteText ? `${clock}（${voteText}）` : clock,
      basis: 'minutes',
      hours: Math.floor(rawMinutes / 60),
      minutes: Math.round(rawMinutes) % 60,
      votes,
      lowVotes: votes !== null && votes < LOW_VOTE_HINT
    }
  }

  if (level !== null && LENGTH_LEVEL_LABELS[level]) {
    return {
      text: LENGTH_LEVEL_LABELS[level],
      basis: 'level',
      votes,
      lowVotes: votes !== null && votes < LOW_VOTE_HINT
    }
  }

  return null
}

/** 是否是我们旧版（1.0.x）写下的「约 12.3 小时」格式，用于迁移判断 */
export function isLegacyValue(text: string): boolean {
  return /^约\s*\d+(\.\d+)?\s*小时/.test((text || '').trim())
}
