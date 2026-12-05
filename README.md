# Vnite 插件：VNDB 参考游玩时长

在 [Vnite](https://github.com/ximu3/vnite) 的游戏详情页显示该作品在 [VNDB](https://vndb.org) 上的**参考游玩时长**（Play time）。

数据写入游戏的**自定义元数据字段**，因此会出现在游戏概况页的「额外信息」卡片中：

```
额外信息
  引擎            Kirikiri
  VNDB 参考时长    长（33h，207 票）
```

文案与 VNDB 条目页那一行完全对齐（VNDB 原文：`Long (33h from 207 votes)`），**只保留 VNDB 自己的精度**，不做「约 28.4 小时」这类二次换算。

---

## 安装

### 方式一：下载现成插件包（推荐）

1. 到 [Releases](https://github.com/shuangye0/vnite-plugin-vndb-playtime/releases/latest) 下载最新的 `vnite-plugin-vndb-playtime-x.y.z.vnpkg`；
2. 打开 Vnite → 左侧「插件」页 → 安装 / 导入 → 选择该文件；
3. 启用插件，等待首次补齐完成。

### 方式二：从源码构建

```bash
git clone https://github.com/shuangye0/vnite-plugin-vndb-playtime.git
cd vnite-plugin-vndb-playtime
npm install
npm run pack          # 编译 + 打包
# 产物：dist/vnite-plugin-vndb-playtime-1.1.0.vnpkg
```

需要 Node.js 18+（开发时使用 22）。

### 方式三：手动解压到插件目录

把 `.vnpkg` 解压到 Vnite 的插件目录，重启后在插件页启用：

- Windows：`<Vnite 安装目录>\app\plugins\vnite-plugin-vndb-playtime\`（便携版即 `<便携版目录>\app\plugins\`）
- 解压后目录内应有 `manifest.json`、`package.json`、`dist/index.js`

---

## 功能

- **VNDB 原样时长**：`length_minutes` 存在时按 VNDB 的写法输出
  `长（33h，207 票）`、`极长（54h8m，380 票）`、`短（21m，454 票）`——整数小时或「小时 + 分钟」，没有小数小时。
- **票数一并展示**：对应 VNDB 的 `33h from 207 votes`，方便判断样本可信度。
- **粗略等级兜底**：`length_minutes` 为空但 `length` 存在时，按 1~5 映射为
  `极短（<2小时）` / `短（2-10小时）` / `中等（10-30小时）` / `长（30-50小时）` / `极长（>50小时）`。
- **两者都缺失**：不写库，只记一条日志（不污染元数据）。
- **自动 + 手动两条路**：
  - 新游戏入库（`game:added`）自动查询；
  - 概况页「额外信息」→ 放大镜 → 勾选结果 → 确定，手动刮任意一部；
  - 插件重新启用时补齐库里缺字段的游戏（已有字段的零请求）。
- **三级匹配**：`metadata.vndbId` → `relatedSites` 里的 vndb.org 链接 → 标题相似度搜索。
  手动刮削时还会先按标题反查本地库，复用该游戏已存的 ID / 链接。
- **按需请求**：只请求 `id,title,length_minutes,length_votes,length` 五个字段。
- **两层缓存**：内存 TTL 1 小时 + PluginDB 持久缓存 7 天（启动不重刷整个库）。
- **限流**：请求最小间隔 400ms，5 分钟窗口内最多 180 次（VNDB 上限 200 次 / 5 分钟）；命中 429 自动退避。
- **不阻塞宿主**：事件回调、批量补齐、刮削源回调全部 `try/catch` 包裹，失败只写日志。

---

## 工作原理（为什么是「额外信息」而不是独立卡片）

Vnite 插件 SDK（`vnite-plugin-sdk@0.2.2`）**没有 UI 插槽能力**。`IPluginAPI` 的全部成员只有 7 个：

```ts
interface IPluginAPI {
  readonly pluginId: string
  readonly ConfigDB: IConfigDB      // 宿主配置
  readonly GameDB: IGameDB          // 游戏库读写
  readonly PluginDB: IPluginDB      // 插件私有 KV 存储
  readonly eventBus: IEventBus      // 事件总线（game:added 等）
  readonly ipc: IIpcManager         // 主进程 IPC
  readonly scraper: IScraperManager // 刮削源注册
}
```

在 SDK 的 `dist/**/*.d.ts` 中全文搜索 `slot` / `overview` / `info-panel` / `component` / `render`，命中数为 **0**；宿主 `activatePlugin()` 就是 `new VnitePluginAPI(pluginId)` → `await plugin.activate(api)`，不存在渲染层注入点。

但宿主渲染层确实会渲染 `metadata.extra`：游戏概况页有 `ExtraInformationCard`，并带一个**放大镜搜索框**，它会调用 `scraper:get-game-extra-info-list` 聚合所有已注册刮削源的 `extra` 字段。

因此本插件做两件事，不需要 slot key、不依赖任何 UI hack：

- **自动**：`game:added` 事件 + 启动补齐 → 写入 `metadata.extra`；
- **手动**：`api.scraper.registerProvider()` 注册刮削源，让玩家能在概况页放大镜里主动刮一次。

> 社区中有用 `window.__TSR_ROUTER__` 往 `/plugin` 塞路由页面的做法，那是绕过官方 API 改路由表，和「往既有页面插一个卡片」是两件事，且随宿主升级极易失效——本插件未采用。
>
> 若将来宿主开放真正的 slot API，只需把「写 `metadata.extra`」换成「交给渲染组件」，解析 / 匹配 / 缓存 / 限流等数据层逻辑无需改动。

---

## 手动刮削：新加的游戏怎么主动拿时长

插件注册了一个数据源（id `vndb-playtime`）。入口在**游戏详情页 → 概况 → 额外信息卡片**：

1. 鼠标移到「额外信息」标题行，右侧出现两个图标；
2. 点**放大镜** → 弹出搜索框，默认填入游戏原名（可改）；
3. 点搜索，结果按**数据源分组**展示，其中一组 `vndb-playtime` 形如
   `VNDB 参考时长   [长（33h，207 票）]`；
4. 点中芯片（选中会高亮）→ 点「确定」→ 时长写入该游戏。

> 对话框会默认勾选该游戏**已有的额外信息**。要让旧值被替换，先取消勾选旧芯片、再勾新芯片，
> 否则同名字段下会同时留两个值（这是宿主的合并逻辑，不是插件行为）。

以下情况无需手动操作：

- 新游戏入库（`game:added`）→ 后台自动查一次；
- 插件重新启用 → 补齐所有缺字段的游戏。

---

## 验证

**1. 图形界面**

打开任意一部已匹配的作品 → 游戏详情页 → 概况 → 「额外信息」应出现
`VNDB 参考时长 = 长（33h，207 票）`。

**2. 对照 VNDB**

取日志里的 VNDB ID（如 `v17`），访问 `https://vndb.org/v17`，页面 `Play time` 一行即数据来源：
`Long (33h from 207 votes)` → 插件写 `长（33h，207 票）`。

**3. 命令行自检（不需要启动 Vnite）**

```bash
npm run smoke
```

用内存版 `IPluginAPI` 模拟宿主、真实请求 VNDB，覆盖 39 项断言：

- 文案格式化：`33h` / `54h8m` / `21m` / 只有等级 / 空数据
- 字段幂等写入（同值不重复写、保留其它自定义字段与顺序）
- 全链路：`vndbId` 命中 / 名称搜索命中 / 无数据 / 未匹配
- 刮削源：按 ID 命中、按名称复用库内 `vndbId`、无数据返回 `null`、不暴露 `searchGames`
- `activate` / `deactivate`：注册与注销刮削源、绑定与解绑 `game:added`
- 匹配质量回归：Ever17 不选 2011 移植版、Phenogram 不被本篇压过、`ISLAND` 不被 `Galzoo Island` 误配

**4. 确认落库**

Vnite 数据库在 `<数据目录>/app/database/game`（PouchDB over LevelDB）。也可以直接在详情页点开「额外信息」编辑框，看到键值对即代表写入成功。

---

## 匹配策略与已知限制

名称搜索是最不可靠的一环，VNDB 上同名 / 近名条目极多（本篇、移植、重制、外传、特典）。实测踩到的两个坑决定了当前算法：

| 现象 | 只按标题完全相同 | 只按票数 | 现在 |
| --- | --- | --- | --- |
| 查 `Ever17` 命中 v19373「Ever17」（2011 移植版，11 票） | ✗ | ✓ v17 | ✓ v17 |
| 查 `STEINS;GATE: Linear Bounded Phenogram` 命中 v2002 本篇（1041 票） | ✗ | ✗ | ✓ v11660 |

最终规则：

1. 标题归一化后**完全相同** → 直接采信；
2. 否则计算**字符二元组 Dice 相似度**，≥ 0.55 才接受（对「换语言的同一部作品」有效）；
3. **短查询收紧**：查询长度 ≤ 6 时要求相似度 ≥ 0.9，避免 `ISLAND` 被 `Galzoo Island` 骗走；
4. 没有任何证据时，仅在查询「含中日文」或长度 ≥ 9 时，退回 VNDB 相关度最高的候选；
5. 仍无结果 → 不写任何数据。

对一个 73 部作品的真实库实测：**67 部拿到数据**（vndbId / 关联链接 / 名称搜索三条路都用上），逐条人工核对无误。
未命中的 6 部是：

- `妹相随～黑白世界的缤纷冒险～`、`摇曳露营△ VIRTUAL CAMP`×2、`BLACK SOULS`、`anemoi -アネモイ-`：VNDB 无对应条目或搜索无返回；
- `ISLAND`：搜索结果被一堆「xx Island」淹没，真条目未进入候选。按规则拒绝（宁可不显示，也不写错数据）。

**要提高准确率的唯一可靠办法**：给游戏补上 VNDB ID。只要 `metadata.vndbId` 有值
（`v123` / `123` / `https://vndb.org/v123` 均可），就完全跳过名称搜索。

---

## 配置

`package.json` 的 `configuration` 声明了 4 个配置项：字段名、新增自动抓取、启用时补齐、名称搜索开关。

> **注意：Vnite 4.15.0 实测中，插件配置对话框的保存是空实现**（`setSaving(true)` 后直接 `toast.success("已保存")`，不写存储）。
> 也就是说在该版本里改配置不会真正生效。插件实际读取 PluginDB 中的 `settings` 键，不存在时全部走 `src/config.ts` 的 `DEFAULT_SETTINGS`。

想改默认值，直接改 `src/config.ts` 后重新 `npm run pack`：

```ts
export const DEFAULT_SETTINGS: PluginSettings = {
  extraKey: 'VNDB 参考时长',   // 写入 metadata.extra 的键名
  autoSyncOnAdded: true,       // game:added 时自动抓
  backfillOnActivate: true,    // 激活时补齐缺失项
  searchFallback: true,        // 没有 ID 时按名称搜索
  cacheTtlHours: 1,
  requestIntervalMs: 400,
  maxRequestsPerWindow: 180
}
```

---

## 错误处理与额度

| 情况 | 行为 |
| --- | --- |
| 网络异常 / 超时（15s） | 记 `warn` 日志，退避重试最多 2 次，最终放弃该条，不影响其它游戏 |
| 429 限流 | 按 3s×n 退避重试；滚动窗口限流器从源头压低速率 |
| 5xx | 1.5s×n 退避重试 |
| JSON 解析失败 | 打印响应前 120 字符，返回 `null`，不写库 |
| 写入数据库失败 | 记 error 日志；若 `setGameValue` 深路径写入未生效，用 `setGame` 全量兜底一次 |
| 事件 / 刮削回调内异常 | 全部吞掉，绝不向宿主抛错 |
| 刮削源 5s 超时 | 宿主聚合超时是 5 秒；命中缓存时毫秒级，冷启动通常 1~2 秒 |

限流按「5 分钟 180 次」设置（VNDB 上限 200），400ms 最小间隔。首次补齐 70 部量级约 40~70 秒，之后启动零请求。

---

## 常见问题

**Q：新加了游戏，但没看到时长？**
A：先看日志有没有 `已注册刮削源`。若该作品在 VNDB 搜不到，就不会有数据；也可以按上文用放大镜手动搜一次（可改搜索词，比如填英文原名）。

**Q：文案为什么是 `长（33h，207 票）`，不是「约 33 小时」？**
A：这是 VNDB 条目页 `Play time` 的原样写法。早期版本换算成一位小数属于自造精度，已废弃；升级时会自动把旧值替换掉（`DATA_FORMAT_VERSION` 机制）。

**Q：字段出现了，但详情页没看到？**
A：确认看的是「概况」里的额外信息区块；确认字段名没被改过（改名后旧字段会留在库里）。

**Q：能显示在「游玩数据」那种独立卡片里吗？**
A：不能。那需要宿主开放插槽，SDK 目前没有。`metadata.extra` 是唯一可写的展示位。

**Q：会覆盖已有的自定义字段吗？**
A：不会。写入是幂等的：同名字段原地更新，其它字段与顺序原样保留。

**Q：会不会被 VNDB 封？**
A：不会。未认证读取的官方额度是 200 次 / 5 分钟，插件压到 180 次且串行，并带持久缓存。

---

## 目录结构

```
vnite-vndb-playtime/
├── package.json          # 插件清单（Vnite 的 manifest 就是 package.json）
├── tsconfig.json
├── README.md
├── LICENSE
├── scripts/
│   └── smoke.cjs         # 冒烟测试：内存版宿主 + 真实 VNDB，39 项断言
└── src/
    ├── index.ts          # activate / deactivate、事件接线、刮削源注册、启动补齐
    ├── provider.ts       # 刮削源（ScraperProvider），供概况页放大镜手动刮削
    ├── config.ts         # 默认设置、缓存键、文案格式版本
    ├── log.ts            # 统一 [VNDB-Length] 前缀日志
    ├── http.ts           # POST JSON + 滚动窗口限流 + 429/5xx 重试
    ├── cache.ts          # TTL 缓存、防抖落盘
    ├── vndb.ts           # VNDB /kana/vn 客户端
    ├── resolve.ts        # 游戏 → VNDB 条目（ID / 链接 / 名称相似度）
    ├── format.ts         # 时长文案格式化（VNDB 原样）
    └── sync.ts           # 写入 metadata.extra（幂等 + 回读校验）
```

---

## 发布（维护者）

推一个 `v*` 标签即触发 GitHub Actions 自动编译、打包并创建 Release：

```bash
npm version patch        # 或 minor / major，会同步改 package.json
git push && git push --tags
```

产物 `dist/*.vnpkg` 会作为 Release 附件上传，用户可直接下载安装。

---

## 许可与声明

MIT，见 [LICENSE](LICENSE)。

数据来自 [VNDB](https://vndb.org)，遵循其 [API 使用条款](https://vndb.org/d17#3)；本插件仅做只读查询，不向 VNDB 写入任何内容。
本项目为非官方第三方插件，与 Vnite、VNDB 均无隶属关系。
