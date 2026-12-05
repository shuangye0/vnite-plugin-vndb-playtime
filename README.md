# Vnite 插件：VNDB 参考游玩时长

在 [Vnite](https://github.com/ximu3/vnite) 的游戏详情页显示该作品在 [VNDB](https://vndb.org) 上的参考游玩时长。

数据写入 `metadata.extra`，显示在概况页的「额外信息」卡片：

```
额外信息
  引擎            Kirikiri
  VNDB 参考时长    长（33h，207 票）
```

文案与 VNDB 条目页一致（原文 `Long (33h from 207 votes)`），保留 VNDB 自己的精度，不做「约 28.4 小时」这类二次换算。

---

## 安装

**下载插件包（推荐）**

到 [Releases](https://github.com/shuangye0/vnite-plugin-vndb-playtime/releases/latest) 下载 `.vnpkg` → Vnite「插件」页 → 安装 / 导入 → 启用。

**从源码构建**（Node.js 18+）

```bash
git clone https://github.com/shuangye0/vnite-plugin-vndb-playtime.git
cd vnite-plugin-vndb-playtime
npm install && npm run pack      # 产物：dist/*.vnpkg
```


## 用法

**自动**：新游戏入库（`game:added`）时查一次；插件启用时补齐库里缺字段的游戏，已有字段的零请求。

**手动**：详情页 → 概况 → 「额外信息」→ 点放大镜 → 搜标题 → 勾选结果 → 确定。

> 对话框会默认勾选该游戏已有的额外信息。要替换旧值，先取消勾选旧芯片再勾新芯片，否则同名字段下会留两个值——这是宿主的合并逻辑。

匹配顺序：`metadata.vndbId` → `relatedSites` 里的 vndb.org 链接 → 标题相似度搜索。

**想提高准确率就给游戏补 VNDB ID**（`v123` / `123` / `https://vndb.org/v123` 均可），填了就完全跳过名称搜索。

---

## 数据格式

| 情况 | 输出 |
| --- | --- |
| VNDB 有 `length_minutes` | `长（33h，207 票）`、`极长（54h8m，380 票）`、`短（21m，454 票）` |
| 只有粗略等级 `length` | `极短（<2小时）` / `短（2-10小时）` / `中等（10-30小时）` / `长（30-50小时）` / `极长（>50小时）` |
| 两者都缺失 | 不写库，只记一条日志 |

写入是幂等的：同名字段原地更新，其它自定义字段与顺序原样保留。

---

## 为什么显示在「额外信息」

`vnite-plugin-sdk` 没有 UI 插槽——`IPluginAPI` 只有 `pluginId`、`ConfigDB`、`GameDB`、`PluginDB`、`eventBus`、`ipc`、`scraper` 七个成员，没有渲染注入点。但宿主会渲染 `metadata.extra`，并在概况页提供放大镜刮削入口。

所以本插件只走两条官方通道：写 `metadata.extra` + 注册刮削源，不需要 slot key，也不含 UI hack。

---

## 匹配规则

1. 标题归一化后完全相同 → 直接采信；
2. 否则按字符二元组 Dice 相似度，≥ 0.55 才接受；
3. 查询长度 ≤ 6 时要求 ≥ 0.9（避免 `ISLAND` 被 `Galzoo Island` 抢走）；
4. 没有明确证据时，仅当查询含中日文或长度 ≥ 9，取候选里票数最高的一条；
5. 仍无结果 → 不写任何数据。

VNDB 上同名条目很多（本篇、移植、重制、外传），名称搜索是最不可靠的一环。73 部真实库实测 **67 部命中**，逐条人工核对无误；未命中的 6 部里，`妹相随`、`摇曳露营 VR`、`BLACK SOULS`、`anemoi` 是 VNDB 本身没有条目，`ISLAND` 是结果被大量近名条目淹没、按规则主动放弃（宁可不显示，也不写错数据）。

---

## 限流与容错

- 请求最小间隔 400ms，5 分钟窗口最多 180 次（VNDB 未认证上限 200）；
- 429 按 3s×n 退避，5xx 按 1.5s×n 退避，超时 15s；
- 两层缓存：内存 1 小时 + PluginDB 持久 7 天，之后启动零请求；
- 事件与刮削回调全部 `try/catch`，失败只记日志，绝不向宿主抛错。

首次补齐 70 部量级约 40~70 秒。

---

## 配置

`package.json` 的 `configuration` 声明了 4 项：字段名、新增自动抓取、启用时补齐、名称搜索开关。

> **Vnite 4.15.0 的插件配置对话框保存是空实现**（只弹「已保存」，不写存储），改配置不会生效。插件实际读 PluginDB 的 `settings` 键，不存在时全走 `src/config.ts` 的兜底默认值。

要改默认值，编辑 `src/config.ts` 后重新 `npm run pack`。

---

## 开发

```bash
npm run smoke    # 内存版 IPluginAPI + 真实 VNDB，39 项断言
```

| 文件 | 职责 |
| --- | --- |
| `src/index.ts` | `activate` / `deactivate`、事件接线、启动补齐 |
| `src/provider.ts` | 刮削源，供概况页放大镜手动刮削 |
| `src/resolve.ts` | 游戏 → VNDB 条目（ID / 链接 / 名称相似度） |
| `src/format.ts` | 时长文案（VNDB 原样） |
| `src/sync.ts` | 写入 `metadata.extra`，幂等 + 回读校验 |
| `src/vndb.ts` `http.ts` `cache.ts` | API 客户端、限流重试、缓存 |

`dist/` 已提交进仓库：Vnite 插件市场在拿不到 Release 附件时会静默回退去下载仓库源码包，源码里没有 `dist/` 就会加载失败。所以改完代码要 `npm run build` 并把 `dist/` 一起提交。

发版：推 `v*` 标签触发 GitHub Actions 自动编译打包并创建 Release。

```bash
npm run build && git add -A && git commit -m "chore: 更新 dist"
npm version patch && git push --follow-tags
```

---

## 许可

MIT，见 [LICENSE](LICENSE)。

数据来自 [VNDB](https://vndb.org)，遵循其 [API 使用条款](https://vndb.org/d17#3)，插件只做只读查询。本项目为非官方第三方插件，与 Vnite、VNDB 均无隶属关系。
