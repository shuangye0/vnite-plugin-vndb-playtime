/**
 * 插件运行期设置。
 *
 * 说明：宿主在 4.15 的插件配置对话框里，`onSave` 是空实现（只是弹了个
 * “已保存”提示，并不会把值写进数据库），所以设置真正生效的来源是
 * PluginDB 里的 `settings` 键。下面这份 DEFAULT_SETTINGS 是兜底默认值，
 * 也是用户在没有可写入 UI 时实际得到的配置。
 */
export interface PluginSettings {
  /** 写入 metadata.extra 的键名 */
  extraKey: string
  /** 监听 game:added，入库后自动抓取 */
  autoSyncOnAdded: boolean
  /** 激活时补齐库中缺少字段的游戏 */
  backfillOnActivate: boolean
  /** 没有 VNDB ID 时是否按名称搜索 */
  searchFallback: boolean
  /** 内存缓存 TTL（小时） */
  cacheTtlHours: number
  /** 两次请求最小间隔（毫秒），用于削峰 */
  requestIntervalMs: number
  /** 5 分钟窗口内最大请求数（VNDB 上限 200，留出余量） */
  maxRequestsPerWindow: number
}

export const DEFAULT_SETTINGS: PluginSettings = {
  extraKey: 'VNDB 参考时长',
  autoSyncOnAdded: true,
  backfillOnActivate: true,
  searchFallback: true,
  cacheTtlHours: 1,
  requestIntervalMs: 400,
  maxRequestsPerWindow: 180
}

/**
 * 写入字段的文案格式版本。
 * 1 = 旧版「约 12.3 小时」（带自造的小数精度）
 * 2 = 与 VNDB 一致「长（12h18m，207 票）」
 * 升级时版本号不等 → 强制重跑一遍全库，把旧文案原地替换掉。
 */
export const DATA_FORMAT_VERSION = 2

/** 抓取到但暂时无法写入时的持久化缓存保留时长 */
export const PERSISTED_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** PluginDB 中的键名 */
export const DB_KEYS = {
  settings: 'settings',
  cache: 'cache.v1',
  dataVersion: 'dataFormatVersion'
} as const
