"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DebouncedWriter = exports.TtlCache = void 0;
/** 带 TTL 的内存缓存 */
class TtlCache {
    constructor(ttlMs) {
        this.ttlMs = ttlMs;
        this.map = new Map();
    }
    get(key) {
        const hit = this.map.get(key);
        if (!hit)
            return undefined;
        if (hit.expireAt <= Date.now()) {
            this.map.delete(key);
            return undefined;
        }
        return hit.value;
    }
    set(key, value) {
        this.map.set(key, { value, expireAt: Date.now() + this.ttlMs });
    }
    has(key) {
        return this.get(key) !== undefined;
    }
    get size() {
        return this.map.size;
    }
    clear() {
        this.map.clear();
    }
}
exports.TtlCache = TtlCache;
/** 防抖的持久化写入：连续变化只落一次盘 */
class DebouncedWriter {
    constructor(write, delayMs = 1500) {
        this.write = write;
        this.delayMs = delayMs;
        this.timer = null;
        this.pending = false;
    }
    schedule() {
        this.pending = true;
        if (this.timer)
            return;
        this.timer = setTimeout(() => {
            this.timer = null;
            void this.flush();
        }, this.delayMs);
        // 不要因为这个定时器把进程拖住
        this.timer.unref?.();
    }
    async flush() {
        if (!this.pending)
            return;
        this.pending = false;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        try {
            await this.write();
        }
        catch {
            /* 缓存写失败不影响主流程 */
        }
    }
}
exports.DebouncedWriter = DebouncedWriter;
