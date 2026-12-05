"use strict";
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
const config_1 = require("./config");
const http_1 = require("./http");
const vndb_1 = require("./vndb");
const sync_1 = require("./sync");
const provider_1 = require("./provider");
const resolve_1 = require("./resolve");
const log_1 = require("./log");
let runtime = null;
/** 库内「标题 → 元数据」索引，供手动刮削复用游戏已有的 VNDB ID */
let libraryIndex = null;
const LIBRARY_INDEX_TTL_MS = 60 * 1000;
function invalidateLibraryIndex() {
    libraryIndex = null;
}
/**
 * 按标题在本地库里找同名游戏。
 * 命中后就能复用它的 vndbId / VNDB 关联链接，比纯名称搜索稳得多。
 */
async function getGameHints(api, title) {
    const key = (0, resolve_1.normalizeTitle)(title);
    if (!key)
        return null;
    if (!libraryIndex || Date.now() - libraryIndex.at > LIBRARY_INDEX_TTL_MS) {
        const games = await api.GameDB.getAllGames();
        const map = new Map();
        for (const doc of Object.values(games ?? {})) {
            const metadata = doc?.metadata;
            if (!metadata)
                continue;
            for (const name of [metadata.name, metadata.originalName]) {
                const normalized = (0, resolve_1.normalizeTitle)(name ?? '');
                if (normalized && !map.has(normalized))
                    map.set(normalized, metadata);
            }
        }
        libraryIndex = { at: Date.now(), map };
    }
    return libraryIndex.map.get(key) ?? null;
}
/** 读 PluginDB 中的设置并与默认值合并；类型不符的项回退默认值 */
async function loadSettings(api) {
    let stored = {};
    try {
        const raw = await api.PluginDB.getValue(config_1.DB_KEYS.settings, {});
        if (raw && typeof raw === 'object')
            stored = raw;
    }
    catch (error) {
        log_1.log.warn(`读取插件设置失败，使用默认值：${(0, log_1.describeError)(error)}`);
    }
    const merged = { ...config_1.DEFAULT_SETTINGS };
    for (const key of Object.keys(config_1.DEFAULT_SETTINGS)) {
        const value = stored[key];
        const fallback = config_1.DEFAULT_SETTINGS[key];
        if (value === undefined || value === null)
            continue;
        if (typeof value === typeof fallback) {
            // 数字类做一次合法性校验，避免 0 或负数把限流器弄坏
            if (typeof value === 'number' && (!Number.isFinite(value) || value <= 0))
                continue;
            merged[key] = value;
        }
    }
    return merged;
}
async function activate(api) {
    if (runtime && !runtime.disposed) {
        log_1.log.warn('插件已激活，跳过重复初始化');
        return;
    }
    const settings = await loadSettings(api);
    const limiter = new http_1.RateLimiter(settings.maxRequestsPerWindow, settings.requestIntervalMs);
    const client = new vndb_1.VndbClient({
        limiter,
        cacheTtlMs: settings.cacheTtlHours * 60 * 60 * 1000,
        store: api.PluginDB
    });
    const unsubscribers = [];
    runtime = { api, client, settings, unsubscribers, disposed: false };
    invalidateLibraryIndex();
    log_1.log.info(`已启用：字段「${settings.extraKey}」，新增自动抓取=${settings.autoSyncOnAdded}，` +
        `启用时补齐=${settings.backfillOnActivate}，名称搜索=${settings.searchFallback}`);
    // 注册刮削源：概况页「额外信息」的放大镜搜索里可以手动刮一次
    try {
        api.scraper.registerProvider((0, provider_1.createScraperProvider)({
            client,
            settings,
            findGameHints: (title) => getGameHints(api, title)
        }));
        log_1.log.info(`已注册刮削源「${provider_1.PROVIDER_ID}」，可在游戏概况 → 额外信息 → 放大镜中手动检索`);
    }
    catch (error) {
        log_1.log.warn(`注册刮削源失败（不影响自动补齐）：${(0, log_1.describeError)(error)}`);
    }
    if (settings.autoSyncOnAdded) {
        unsubscribers.push(api.eventBus.on('game:added', async (event) => {
            try {
                if (!event?.gameId)
                    return;
                invalidateLibraryIndex();
                await (0, sync_1.syncGame)(api, event.gameId, client, settings);
            }
            catch (error) {
                // 事件回调里绝不能抛出去，否则会污染宿主的事件总线
                log_1.log.error(`处理 game:added 失败：${(0, log_1.describeError)(error)}`);
            }
        }));
    }
    // 补齐历史游戏：放在后台跑，不阻塞宿主 UI
    if (settings.backfillOnActivate) {
        void (async () => {
            try {
                let storedVersion = 0;
                try {
                    storedVersion = Number(await api.PluginDB.getValue(config_1.DB_KEYS.dataVersion, 0)) || 0;
                }
                catch {
                    storedVersion = 0;
                }
                const needsMigration = storedVersion !== config_1.DATA_FORMAT_VERSION;
                if (needsMigration) {
                    log_1.log.info('字段文案版本已更新：本次会把旧的「约 X.X 小时」原地替换为 VNDB 原样格式');
                }
                await (0, sync_1.backfillLibrary)(api, client, settings, { force: needsMigration });
                await api.PluginDB.setValue(config_1.DB_KEYS.dataVersion, config_1.DATA_FORMAT_VERSION);
                invalidateLibraryIndex();
            }
            catch (error) {
                log_1.log.error(`补齐游戏库失败：${(0, log_1.describeError)(error)}`);
            }
        })();
    }
}
async function deactivate(api) {
    if (!runtime)
        return;
    for (const off of runtime.unsubscribers) {
        try {
            off();
        }
        catch (error) {
            log_1.log.warn(`移除事件监听失败：${(0, log_1.describeError)(error)}`);
        }
    }
    runtime.unsubscribers = [];
    try {
        api.scraper.unregisterProvider(provider_1.PROVIDER_ID);
    }
    catch (error) {
        log_1.log.warn(`注销刮削源失败：${(0, log_1.describeError)(error)}`);
    }
    try {
        await runtime.client.flush();
    }
    catch (error) {
        log_1.log.warn(`保存缓存失败：${(0, log_1.describeError)(error)}`);
    }
    invalidateLibraryIndex();
    runtime.disposed = true;
    runtime = null;
    log_1.log.info('已停用');
}
module.exports = {
    activate,
    deactivate
};
