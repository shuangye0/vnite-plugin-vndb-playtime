/**
 * 统一日志前缀。Vnite 会把主进程的 console 输出收进应用日志，
 * 出问题时用「VNDB-Length」在日志里搜索即可。
 */
const PREFIX = '[VNDB-Length]'

export const log = {
  info(message: string, ...rest: unknown[]): void {
    console.info(`${PREFIX} ${message}`, ...rest)
  },
  warn(message: string, ...rest: unknown[]): void {
    console.warn(`${PREFIX} ${message}`, ...rest)
  },
  error(message: string, ...rest: unknown[]): void {
    console.error(`${PREFIX} ${message}`, ...rest)
  }
}

/** 把任意异常转成可读文案，避免把 undefined 打进日志 */
export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}
