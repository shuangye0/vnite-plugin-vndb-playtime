"use strict";
/**
 * 注册给 Vnite 的刮削源（ScraperProvider）。
 *
 * 为什么需要它：宿主 SDK 没有 UI 插槽，但 `api.scraper.registerProvider()`
 * 注册的数据源会出现在「游戏详情 → 概况 → 额外信息」卡片的放大镜搜索框里
 * （渲染层调用 `scraper:get-game-extra-info-list`，聚合所有注册源的 extra）。
 * 于是玩家在添加/换库新游戏后，可以主动点放大镜搜一次、勾选结果写回游戏，
 * 不必等插件自动补齐。
 *
 * 只实现 getGameMetadata（并且只填 extra），不实现 searchGames /
 * getGameCovers 等，因此：
 *  - 不会出现在「添加游戏」与「设置 → 刮削」的数据源下拉里（那里要求
 *    同时具备 searchGames/checkGameExists/getGameMetadata/covers/backgrounds）；
 *  - 也不会参与简介、标签、封面的聚合，只贡献「参考时长」这一个字段。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.PROVIDER_NAME = exports.PROVIDER_ID = void 0;
exports.createScraperProvider = createScraperProvider;
const format_1 = require("./format");
const resolve_1 = require("./resolve");
const log_1 = require("./log");
/** 刮削源 id：会作为额外信息对话框里的来源标签展示 */
exports.PROVIDER_ID = 'vndb-playtime';
exports.PROVIDER_NAME = 'VNDB 参考时长';
/** 聚合调用里没有数据时返回 null，宿主会把这个源直接过滤掉 */
function noMetadata() {
    return null;
}
/**
 * 解析刮削请求：
 *  - type=id 且是 vN 形式 → 直接按 ID 查；
 *  - 其余情况 → 先看库里同名游戏的 vndbId/关联链接，再退回名称搜索。
 */
async function resolveIdentifier(identifier, deps) {
    const raw = typeof identifier?.value === 'string' ? identifier.value.trim() : '';
    if (!raw)
        return null;
    const asId = (0, resolve_1.normalizeVndbId)(raw);
    if (identifier.type === 'id' && asId) {
        const vn = await deps.client.byId(asId);
        if (vn)
            return { vn, source: 'vndbId', vndbId: asId };
    }
    let hints = null;
    if (deps.findGameHints) {
        try {
            hints = await deps.findGameHints(raw);
        }
        catch (error) {
            log_1.log.warn(`刮削时读取游戏库提示失败（忽略）：${(0, log_1.describeError)(error)}`);
        }
    }
    if (hints) {
        const resolved = await (0, resolve_1.resolveVn)({ metadata: hints }, deps.client, { searchFallback: deps.settings.searchFallback });
        if (resolved)
            return resolved;
    }
    if (identifier.type === 'id') {
        // id 但不像 VNDB ID（例如别的站点的 id），不做名称猜测
        return null;
    }
    return (0, resolve_1.resolveVn)({ metadata: { name: raw } }, deps.client, { searchFallback: deps.settings.searchFallback });
}
function createScraperProvider(deps) {
    return {
        id: exports.PROVIDER_ID,
        name: exports.PROVIDER_NAME,
        async getGameMetadata(identifier) {
            try {
                const resolved = await resolveIdentifier(identifier, deps);
                if (!resolved) {
                    log_1.log.info(`手动刮削「${identifier.value}」：VNDB 未匹配到条目`);
                    return noMetadata();
                }
                const display = (0, format_1.formatPlayTime)(resolved.vn);
                if (!display) {
                    log_1.log.info(`手动刮削「${identifier.value}」：VNDB ${resolved.vndbId} 没有时长数据`);
                    return noMetadata();
                }
                log_1.log.info(`手动刮削「${identifier.value}」→ ${display.text}` +
                    `（VNDB ${resolved.vndbId}，匹配方式 ${resolved.source}/${resolved.confidence ?? '-'}）`);
                return {
                    // 这里只贡献 extra；name 回填原查询值，避免误把所有字段一起应用时改名
                    name: identifier.value,
                    originalName: null,
                    releaseDate: '',
                    description: '',
                    developers: [],
                    relatedSites: [],
                    tags: [],
                    extra: [{ key: deps.settings.extraKey, value: [display.text] }]
                };
            }
            catch (error) {
                log_1.log.warn(`手动刮削「${identifier?.value ?? '?'}」失败：${(0, log_1.describeError)(error)}`);
                return noMetadata();
            }
        }
    };
}
