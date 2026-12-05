"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DB_KEYS = exports.PERSISTED_CACHE_TTL_MS = exports.DATA_FORMAT_VERSION = exports.DEFAULT_SETTINGS = void 0;
exports.DEFAULT_SETTINGS = {
    extraKey: 'VNDB 参考时长',
    autoSyncOnAdded: true,
    backfillOnActivate: true,
    searchFallback: true,
    cacheTtlHours: 1,
    requestIntervalMs: 400,
    maxRequestsPerWindow: 180
};
/**
 * 写入字段的文案格式版本。
 * 1 = 旧版「约 12.3 小时」（带自造的小数精度）
 * 2 = 与 VNDB 一致「长（12h18m，207 票）」
 * 升级时版本号不等 → 强制重跑一遍全库，把旧文案原地替换掉。
 */
exports.DATA_FORMAT_VERSION = 2;
/** 抓取到但暂时无法写入时的持久化缓存保留时长 */
exports.PERSISTED_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** PluginDB 中的键名 */
exports.DB_KEYS = {
    settings: 'settings',
    cache: 'cache.v1',
    dataVersion: 'dataFormatVersion'
};
