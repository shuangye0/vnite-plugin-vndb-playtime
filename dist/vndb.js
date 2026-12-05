"use strict";
/**
 * VNDB API v2 客户端。
 *
 * 端点：POST https://api.vndb.org/kana/vn
 * 读接口无需认证；限流 200 次 / 5 分钟，由 RateLimiter 负责削峰与配额。
 * 只请求 id/title/length_minutes/length_votes/length 五个字段。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.VndbClient = exports.VNDB_FIELDS = exports.VNDB_ENDPOINT = void 0;
const cache_1 = require("./cache");
const http_1 = require("./http");
const config_1 = require("./config");
const log_1 = require("./log");
exports.VNDB_ENDPOINT = 'https://api.vndb.org/kana/vn';
exports.VNDB_FIELDS = 'id,title,length_minutes,length_votes,length';
class VndbClient {
    constructor(options) {
        this.options = options;
        this.persisted = new Map();
        this.loadedPersisted = false;
        this.mem = new cache_1.TtlCache(cacheTtlMsSafe(options.cacheTtlMs));
        // 搜索结果也缓存，避免同一部作品反复搜索
        this.linfo = new cache_1.TtlCache(cacheTtlMsSafe(options.cacheTtlMs));
        this.writer = options.store
            ? new cache_1.DebouncedWriter(() => this.persist())
            : null;
    }
    /** 惰性加载持久化缓存 */
    async ensurePersistedLoaded() {
        if (this.loadedPersisted || !this.options.store)
            return;
        this.loadedPersisted = true;
        try {
            const raw = await this.options.store.getValue(config_1.DB_KEYS.cache, {});
            if (raw && typeof raw === 'object') {
                const now = Date.now();
                for (const [id, entry] of Object.entries(raw)) {
                    if (entry && typeof entry.t === 'number' && now - entry.t < config_1.PERSISTED_CACHE_TTL_MS) {
                        this.persisted.set(id, entry);
                    }
                }
            }
        }
        catch (error) {
            log_1.log.warn(`读取持久化缓存失败，忽略：${(0, log_1.describeError)(error)}`);
        }
    }
    async persist() {
        if (!this.options.store)
            return;
        const now = Date.now();
        const payload = {};
        for (const [id, entry] of this.persisted) {
            if (now - entry.t < config_1.PERSISTED_CACHE_TTL_MS)
                payload[id] = entry;
        }
        await this.options.store.setValue(config_1.DB_KEYS.cache, payload);
    }
    remember(id, payload) {
        this.mem.set(id, payload);
        this.persisted.set(id, { p: payload, t: Date.now() });
        this.writer?.schedule();
    }
    async flush() {
        await this.writer?.flush();
    }
    /** 按 VNDB ID 查询单个条目（id 形如 v17） */
    async byId(id) {
        await this.ensurePersistedLoaded();
        const cached = this.mem.get(id);
        if (cached !== undefined)
            return cached;
        const fromDisk = this.persisted.get(id);
        if (fromDisk && Date.now() - fromDisk.t < config_1.PERSISTED_CACHE_TTL_MS) {
            this.mem.set(id, fromDisk.p);
            return fromDisk.p;
        }
        try {
            const res = await (0, http_1.postJson)(exports.VNDB_ENDPOINT, { filters: ['id', '=', id], fields: exports.VNDB_FIELDS, results: 1 }, this.options.limiter);
            const parsed = parseKana(res.text);
            if (!parsed)
                return null;
            const vn = parsed.results?.[0] ?? null;
            this.remember(id, vn);
            return vn;
        }
        catch (error) {
            log_1.log.warn(`查询 VNDB 条目 ${id} 失败：${(0, log_1.describeError)(error)}`);
            return null;
        }
    }
    /** 按标题搜索，默认取前 8 条候选 */
    async search(title, limit = 8) {
        const key = `${title.toLowerCase()}#${limit}`;
        const cached = this.linfo.get(key);
        if (cached !== undefined)
            return cached;
        try {
            const res = await (0, http_1.postJson)(exports.VNDB_ENDPOINT, { filters: ['search', '=', title], fields: exports.VNDB_FIELDS, results: limit }, this.options.limiter);
            const parsed = parseKana(res.text);
            const list = parsed?.results ?? [];
            this.linfo.set(key, list);
            return list;
        }
        catch (error) {
            log_1.log.warn(`搜索 VNDB「${title}」失败：${(0, log_1.describeError)(error)}`);
            return [];
        }
    }
}
exports.VndbClient = VndbClient;
function cacheTtlMsSafe(hours) {
    const h = Number.isFinite(hours) && hours > 0 ? hours : 1;
    return h * 60 * 60 * 1000;
}
/** 解析 VNDB 响应；解析失败返回 null 并给出可读日志 */
function parseKana(text) {
    if (!text)
        return null;
    try {
        return JSON.parse(text);
    }
    catch (error) {
        log_1.log.warn(`VNDB 响应解析失败（前 120 字符：${text.slice(0, 120).replace(/\s+/g, ' ')}）：${(0, log_1.describeError)(error)}`);
        return null;
    }
}
