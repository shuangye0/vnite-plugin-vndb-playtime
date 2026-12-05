#!/usr/bin/env node
/**
 * 冒烟测试：不启动 Vnite，用内存版 IPluginAPI 模拟宿主。
 * 覆盖：ID 归一化、文案格式化、字段幂等写入、真实 VNDB 请求与写库全链路。
 *
 * 运行：npm run smoke
 */

const assert = require('node:assert')
const path = require('node:path')

const dist = path.join(__dirname, '..', 'dist')
const { normalizeVndbId, extractVndbIdFromSites, pickBestMatch, resolveVn, diceSimilarity } = require(path.join(dist, 'resolve.js'))
const { formatPlayTime, LENGTH_LEVEL_LABELS, isLegacyValue } = require(path.join(dist, 'format.js'))
const { upsertExtra, findExtraValue, syncGame } = require(path.join(dist, 'sync.js'))
const { createScraperProvider, PROVIDER_ID } = require(path.join(dist, 'provider.js'))
const { RateLimiter } = require(path.join(dist, 'http.js'))
const { VndbClient } = require(path.join(dist, 'vndb.js'))

let passed = 0
let failed = 0

function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL ${name}\n       ${error.message}`)
  }
}

async function checkAsync(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL ${name}\n       ${error.message}`)
  }
}

console.log('\n[1] VNDB ID 归一化')
check('v17', () => assert.equal(normalizeVndbId('v17'), 'v17'))
check('V17 大写', () => assert.equal(normalizeVndbId('V17'), 'v17'))
check('纯数字 17', () => assert.equal(normalizeVndbId('17'), 'v17'))
check('URL', () => assert.equal(normalizeVndbId('https://vndb.org/v17'), 'v17'))
check('空字符串 -> null', () => assert.equal(normalizeVndbId(''), null))
check('垃圾输入 -> null', () => assert.equal(normalizeVndbId('not-an-id'), null))
check('relatedSites 提取', () =>
  assert.equal(
    extractVndbIdFromSites([
      { label: 'Steam', url: 'https://store.steampowered.com/app/1/' },
      { label: 'VNDB', url: 'https://vndb.org/v4392' }
    ]),
    'v4392'
  )
)

console.log('\n[2] 时长格式化（与 VNDB 原样一致）')
check('1980 分钟 / 207 票 -> 长（33h，207 票）', () => {
  const r = formatPlayTime({ length_minutes: 1980, length_votes: 207, length: 4 })
  assert.equal(r.text, '长（33h，207 票）')
  assert.equal(r.basis, 'minutes')
  assert.equal(r.hours, 33)
  assert.equal(r.lowVotes, false)
})
check('3248 分钟 -> 极长（54h8m，380 票）', () => {
  const r = formatPlayTime({ length_minutes: 3248, length_votes: 380, length: 5 })
  assert.equal(r.text, '极长（54h8m，380 票）')
  assert.equal(r.minutes, 8)
})
check('不足 1 小时 -> 短（21m，454 票）', () => {
  assert.equal(
    formatPlayTime({ length_minutes: 21, length_votes: 454, length: 2 }).text,
    '短（21m，454 票）'
  )
})
check('票数为 0 时只写时长', () => {
  assert.equal(formatPlayTime({ length_minutes: 120, length_votes: 0, length: 2 }).text, '短（2h）')
})
check('票数偏少 -> lowVotes 标记（文案不变）', () => {
  const r = formatPlayTime({ length_minutes: 240, length_votes: 3, length: 2 })
  assert.equal(r.text, '短（4h，3 票）')
  assert.equal(r.lowVotes, true)
})
check('只有等级 4', () => {
  const r = formatPlayTime({ length_minutes: null, length_votes: 10, length: 4 })
  assert.equal(r.text, LENGTH_LEVEL_LABELS[4])
  assert.equal(r.basis, 'level')
})
check('等级 1 与 5', () => {
  assert.equal(formatPlayTime({ length: 1 }).text, '极短（<2小时）')
  assert.equal(formatPlayTime({ length: 5 }).text, '极长（>50小时）')
})
check('两者都缺失 -> null', () =>
  assert.equal(formatPlayTime({ length_minutes: null, length: null }), null)
)
check('length_minutes = 0 视为缺失', () =>
  assert.equal(formatPlayTime({ length_minutes: 0, length: null }), null)
)
check('能识别旧版「约 X.X 小时」文案', () => {
  assert.equal(isLegacyValue('约 33.0 小时'), true)
  assert.equal(isLegacyValue('约 28.4 小时（投票数较少）'), true)
  assert.equal(isLegacyValue('长（33h，207 票）'), false)
})

console.log('\n[3] 自定义字段写入')
check('新增字段', () => {
  const r = upsertExtra([{ key: '企划', value: ['甲'] }], 'VNDB 参考时长', ['长（33h，207 票）'])
  assert.equal(r.changed, true)
  assert.equal(r.extra.length, 2)
  assert.deepEqual(r.extra[1], { key: 'VNDB 参考时长', value: ['长（33h，207 票）'] })
})
check('同值重复写入 -> changed=false', () => {
  const first = upsertExtra([], 'VNDB 参考时长', ['长（33h，207 票）'])
  const second = upsertExtra(first.extra, 'VNDB 参考时长', ['长（33h，207 票）'])
  assert.equal(second.changed, false)
})
check('更新值且保留其它字段顺序', () => {
  const base = [
    { key: '引擎', value: ['Kirikiri'] },
    { key: 'VNDB 参考时长', value: ['短（10h）'] }
  ]
  const r = upsertExtra(base, 'VNDB 参考时长', ['中等（12h30m，20 票）'])
  assert.equal(r.changed, true)
  assert.equal(r.extra[0].key, '引擎')
  assert.deepEqual(r.extra[1].value, ['中等（12h30m，20 票）'])
})
check('findExtraValue 大小写不敏感', () =>
  assert.deepEqual(findExtraValue([{ key: ' vndb 参考时长 ', value: ['x'] }], 'VNDB 参考时长'), ['x'])
)

console.log('\n[4] 真实 VNDB + 内存宿主（全链路）')

/** 内存版宿主：模拟 GameDB 的 getGame / setGameValue（深路径写入） */
function createMockApi(initialDocs) {
  const docs = JSON.parse(JSON.stringify(initialDocs))
  const setValueByPath = (doc, dotPath, value) => {
    const keys = dotPath.split('.')
    let cursor = doc
    for (let i = 0; i < keys.length - 1; i++) {
      if (cursor[keys[i]] == null || typeof cursor[keys[i]] !== 'object') cursor[keys[i]] = {}
      cursor = cursor[keys[i]]
    }
    cursor[keys[keys.length - 1]] = value
  }
  const writes = []
  return {
    docs,
    writes,
    pluginId: 'vnite-plugin-vndb-playtime',
    GameDB: {
      async getGame(id) {
        return JSON.parse(JSON.stringify(docs[id]))
      },
      async setGameValue(id, p, value) {
        setValueByPath(docs[id], p, JSON.parse(JSON.stringify(value)))
        writes.push({ id, path: p, value })
      },
      async setGame(id, data) {
        docs[id] = { ...docs[id], ...JSON.parse(JSON.stringify(data)) }
      },
      async getAllGames() {
        return docs
      }
    }
  }
}

const emptyMeta = (name, extra = [], vndbId = '') => ({
  _id: name,
  metadata: {
    name,
    originalName: '',
    vndbId,
    relatedSites: [],
    extra
  },
  record: {},
  save: {},
  memory: {},
  apperance: {}
})

const settings = {
  extraKey: 'VNDB 参考时长',
  autoSyncOnAdded: true,
  backfillOnActivate: true,
  searchFallback: true,
  cacheTtlHours: 1,
  requestIntervalMs: 300,
  maxRequestsPerWindow: 180
}

;(async () => {
  const limiter = new RateLimiter(settings.maxRequestsPerWindow, settings.requestIntervalMs)
  const client = new VndbClient({ limiter, cacheTtlMs: 3600e3 })

  await checkAsync('按 ID 命中（Ever17 / v17）', async () => {
    const api = createMockApi({
      g1: emptyMeta('Ever17', [{ key: '引擎', value: ['KID'] }], 'v17')
    })
    const outcome = await syncGame(api, 'g1', client, settings)
    assert.equal(outcome.status, 'updated', outcome.message)
    assert.equal(outcome.source, 'vndbId')
    const extra = api.docs.g1.metadata.extra
    assert.equal(extra.length, 2, '应保留原有字段')
    assert.equal(extra[0].key, '引擎')
    assert.equal(extra[1].key, 'VNDB 参考时长')
    assert.equal(extra[1].value[0], '长（33h，207 票）')
    console.log(`       -> ${extra[1].value[0]}（${outcome.vndbId}）`)
  })

  await checkAsync('按名称搜索命中（装甲悪鬼村正）', async () => {
    const api = createMockApi({ g2: emptyMeta('装甲悪鬼村正') })
    const outcome = await syncGame(api, 'g2', client, settings)
    assert.equal(outcome.status, 'updated', outcome.message)
    assert.equal(outcome.source, 'name')
    const value = api.docs.g2.metadata.extra[0].value[0]
    assert.ok(/（/.test(value), value)
    console.log(`       -> ${outcome.vndbId} ${value}`)
  })

  await checkAsync('重复同步不重复请求（幂等）', async () => {
    const api = createMockApi({
      g3: emptyMeta('Ever17', [{ key: 'VNDB 参考时长', value: ['长（33h，207 票）'] }], 'v17')
    })
    const outcome = await syncGame(api, 'g3', client, settings)
    assert.equal(outcome.status, 'skipped')
    assert.equal(api.writes.length, 0)
  })

  await checkAsync('VNDB 无此时长数据 -> no-data', async () => {
    const api = createMockApi({ g4: emptyMeta('Ever17 CrossOver Impression', [], 'v3794') })
    const outcome = await syncGame(api, 'g4', client, settings)
    assert.equal(outcome.status, 'no-data', outcome.message)
    assert.equal(api.writes.length, 0, '无数据不应写库')
  })

  await checkAsync('名称搜不到 -> not-matched', async () => {
    const api = createMockApi({ g5: emptyMeta('zzz-not-a-real-visual-novel-9f3a') })
    const outcome = await syncGame(api, 'g5', client, settings)
    assert.ok(['not-matched', 'no-data'].includes(outcome.status), outcome.message)
  })

  await checkAsync('候选打分：Ever17 优先本篇而非 2011 移植版', async () => {
    const list = await client.search('Ever17')
    const best = pickBestMatch(list, ['Ever17', 'Ever17 -the out of infinity-'])
    assert.ok(best, '应有候选')
    assert.equal(best.id, 'v17', `选到了 ${best.id} / ${best.title}`)
  })

  await checkAsync('外传不会被本篇压过（Phenogram）', async () => {
    const list = await client.search('STEINS;GATE: Linear Bounded Phenogram')
    const best = pickBestMatch(list, ['STEINS;GATE: Linear Bounded Phenogram'])
    assert.ok(best, '应有候选')
    assert.equal(best.id, 'v11660', `选到了 ${best.id} / ${best.title}`)
  })

  await checkAsync('短查询 "ISLAND" 不误配 Galzoo Island', async () => {
    const stub = {
      async byId() {
        return null
      },
      async search() {
        return [{ id: 'v334', title: 'Galzoo Island', length_votes: 8, length_minutes: 1704 }]
      }
    }
    const resolved = await resolveVn({ metadata: { name: 'ISLAND', originalName: 'ISLAND' } }, stub, {
      searchFallback: true
    })
    assert.equal(resolved, null, resolved ? `误配到 ${resolved.vndbId}` : '')
  })

  await checkAsync('中日文名走受控兜底（装甲悪鬼村正）', async () => {
    const stub = {
      async byId() {
        return null
      },
      async search() {
        return [{ id: 'v2016', title: 'Soukou Akki Muramasa', length_votes: 675, length_minutes: 4392 }]
      }
    }
    const resolved = await resolveVn(
      { metadata: { name: '装甲恶鬼村正', originalName: '装甲悪鬼村正' } },
      stub,
      { searchFallback: true }
    )
    assert.ok(resolved, '应命中')
    assert.equal(resolved.vndbId, 'v2016')
    assert.equal(resolved.confidence, 'fallback')
  })

  check('Dice 相似度对换语言标题有效', () => {
    const a = 'steinsgatelinearboundedphenogram'
    const b = 'steinsgatesenkeikousokunophenogram'
    assert.ok(diceSimilarity(a, b) > 0.5, String(diceSimilarity(a, b)))
    assert.equal(diceSimilarity('clannad', 'clannad'), 1)
  })

  console.log('\n[4.5] 刮削源（概况页「额外信息」放大镜手动刮削）')

const stubVn = (id, minutes, votes, level) => ({
  id,
  title: 'Ever17',
  length_minutes: minutes,
  length_votes: votes,
  length: level
})

await checkAsync('按 VNDB ID 直接命中，只返回 extra', async () => {
  const provider = createScraperProvider({
    client: {
      async byId(id) {
        return stubVn(id, 1980, 207, 4)
      },
      async search() {
        throw new Error('不应该搜索')
      }
    },
    settings
  })
  const meta = await provider.getGameMetadata({ type: 'id', value: 'v17' })
  assert.ok(meta, '应有结果')
  assert.deepEqual(meta.extra, [{ key: 'VNDB 参考时长', value: ['长（33h，207 票）'] }])
  assert.equal(meta.description, '', '不贡献简介')
  assert.equal(meta.tags.length, 0, '不贡献标签')
})

await checkAsync('按名称刮削时复用库内 vndbId（不走搜索）', async () => {
  const provider = createScraperProvider({
    client: {
      async byId(id) {
        assert.equal(id, 'v17')
        return stubVn(id, 3248, 380, 5)
      },
      async search() {
        throw new Error('有 vndbId 时不应搜索')
      }
    },
    settings,
    async findGameHints() {
      return { name: 'Ever17', originalName: '', vndbId: 'v17' }
    }
  })
  const meta = await provider.getGameMetadata({ type: 'name', value: 'Ever17' })
  assert.ok(meta)
  assert.deepEqual(meta.extra[0].value, ['极长（54h8m，380 票）'])
})

await checkAsync('VNDB 没有时长数据 -> 返回 null（该源在对话框中被过滤）', async () => {
  const provider = createScraperProvider({
    client: {
      async byId() {
        return stubVn('v3794', null, 0, null)
      },
      async search() {
        return []
      }
    },
    settings
  })
  assert.equal(await provider.getGameMetadata({ type: 'id', value: 'v3794' }), null)
})

await checkAsync('完全搜不到 -> 返回 null', async () => {
  const provider = createScraperProvider({
    client: {
      async byId() {
        return null
      },
      async search() {
        return []
      }
    },
    settings,
    async findGameHints() {
      return null
    }
  })
  assert.equal(await provider.getGameMetadata({ type: 'name', value: 'zzz-not-exist' }), null)
})

await checkAsync('刮削源只暴露 getGameMetadata（不会出现在添加游戏的数据源里）', () => {
  const provider = createScraperProvider({
    client: { async byId() { return null }, async search() { return [] } },
    settings
  })
  assert.equal(provider.id, PROVIDER_ID)
  assert.equal(typeof provider.getGameMetadata, 'function')
  assert.equal(provider.searchGames, undefined)
  assert.equal(provider.getGameCovers, undefined)
})

console.log('\n[5] 入口模块形态')
  await checkAsync('require() 能拿到 activate', async () => {
    const mod = require(path.join(dist, 'index.js'))
    assert.equal(typeof mod.activate, 'function')
    assert.equal(typeof mod.deactivate, 'function')
  })
  await checkAsync('dynamic import() 也能拿到 activate（宿主首选路径）', async () => {
    const { pathToFileURL } = require('node:url')
    const mod = await import(pathToFileURL(path.join(dist, 'index.js')).href)
    const plugin = mod.default || mod
    const activate = typeof plugin.activate === 'function' ? plugin.activate : plugin.default?.activate
    assert.equal(typeof activate, 'function')
  })

  console.log('\n[6] activate / deactivate（模拟宿主全流程）')
  await checkAsync('激活后 game:added 能自动写库，停用后解绑', async () => {
    const docs = {
      g9: {
        _id: 'g9',
        metadata: { name: 'Ever17', originalName: 'Ever17', vndbId: 'v17', relatedSites: [], extra: [] },
        record: {},
        save: {},
        memory: {},
        apperance: {}
      }
    }
    const kv = {}
    const handlers = {}
    const scraperState = { registered: null, unregistered: '' }
    const api = {
      pluginId: 'vnite-plugin-vndb-playtime',
      scraper: {
        registerProvider(provider) {
          scraperState.registered = provider
        },
        unregisterProvider(providerId) {
          scraperState.unregistered = providerId
        }
      },
      PluginDB: {
        async getValue(k, d) {
          return k in kv ? kv[k] : d
        },
        async setValue(k, v) {
          kv[k] = v
        }
      },
      GameDB: {
        async getGame(id) {
          return JSON.parse(JSON.stringify(docs[id]))
        },
        async setGameValue(id, p, v) {
          assert.equal(p, 'metadata.extra')
          docs[id].metadata.extra = JSON.parse(JSON.stringify(v))
        },
        async setGame() {},
        async getAllGames() {
          return docs
        }
      },
      eventBus: {
        on(type, handler) {
          handlers[type] = handler
          return () => delete handlers[type]
        }
      }
    }

    const plugin = require(path.join(dist, 'index.js'))
    await plugin.activate(api)
    assert.equal(typeof handlers['game:added'], 'function', '应注册 game:added')
    assert.equal(scraperState.registered?.id, PROVIDER_ID, '应注册刮削源')
    assert.equal(typeof scraperState.registered.getGameMetadata, 'function')

    await handlers['game:added']({ gameId: 'g9', name: 'Ever17' })
    assert.equal(docs.g9.metadata.extra.length, 1)
    assert.equal(docs.g9.metadata.extra[0].value[0], '长（33h，207 票）')

    await plugin.deactivate(api)
    assert.equal(handlers['game:added'], undefined, '停用后应解绑')
    assert.equal(scraperState.unregistered, PROVIDER_ID, '停用后应注销刮削源')

    // 重复激活 / 重复停用都不应抛错
    await plugin.activate(api)
    await plugin.deactivate(api)
  })

  await client.flush()

  console.log(`\n结果：${passed} 通过，${failed} 失败`)
  process.exit(failed === 0 ? 0 : 1)
})()
