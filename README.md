# 墓碑操作台 · Tombstone Ops Console

一个**零依赖**的分布式键值存储模拟器，用来演示“节点偶尔离线”时删除的正确语义：

- 删除写入**带版本的墓碑**（tombstone），不是直接把记录抹掉；
- 读取要能分辨**缺项**（副本没有任何记录）和**旧值**（副本持有较旧版本）——二者都需要修复；
- 墓碑**不能因为时间到了就回收**，只要还有副本没确认这次删除，它就必须保留；
  否则副本归队后会把已删除的键复活。

页面把整条链路做成可点击的操作台：切换节点在线状态、写入 / 删除键、从全部副本或指定副本读取、触发反熵修复、运行（或强行绕过）墓碑回收。右侧日志按模拟时钟记录每一次操作及涉及的副本。

## 运行

```bash
node serve.mjs            # http://127.0.0.1:4173/
```

无需 `npm install`，需要 Node.js ≥ 20（使用 `import.meta.dirname` 与内置测试运行器）。

## 结构

```
index.html            页面骨架
assets/console.css    设计令牌（亮/暗两套）与组件样式
assets/NotoSansSC-subset.woff2  按页面字符集裁剪的中文字体子集
src/engine.js         纯函数：副本放置、版本比较、墓碑可回收判定、指标汇总
src/simulator.js      状态机：写入 / 删除 / 读取 / 直读 / 反熵修复 / 回收
src/scenario.js       九步引导场景（真实作用于同一个集群）
src/render.js         DOM 渲染
src/ui.js             控制器与事件绑定
serve.mjs             静态文件服务器
test/engine.test.js   引擎与状态机单元测试（node:test）
test/ui.test.mjs      Playwright 浏览器冒烟测试
```

## 数据模型

五个节点，每个键固定落在 **3 个**副本上（键的 FNV-1a 哈希决定起点，沿环取连续三个）。每个副本对每个键最多持有一条记录：

```js
{ version: 3, kind: 'live' | 'tombstone', value, at, origin }
```

- 版本高者胜；**同版本墓碑胜**，避免删除与写入相撞时靠顺序翻盘。
- `null` 表示“该副本没有记录”，它只说明缺项，**从不**被当作删除的证据。

## 回收规则

一个墓碑可以回收，当且仅当**两道门同时通过**：

| 门 | 条件 | 代码 |
|---|---|---|
| 安全 | 该键的全部副本都持有 ≥ 删除版本的记录 | `engine.js · tombstoneCollectable` |
| 策略 | 墓碑年龄 ≥ 保留期 | `engine.js · gcCandidates` |

`sweep()` 只回收两道门都过的墓碑；被拒绝的会连同原因写进日志。“反例：仅按时间回收”按钮走 `sweepUnsafe()`，它故意跳过安全门，用来现场演示复活——该路径与安全路径完全隔离。

## 测试

```bash
node --test 'test/*.test.js'    # 16 个引擎 / 状态机测试
node --test test/ui.test.mjs    # 需先启动 serve.mjs 并安装 playwright + chromium
```

浏览器测试在无法解析 `playwright` 时会自动跳过，不作为应用依赖。
