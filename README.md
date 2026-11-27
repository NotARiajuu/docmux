# docmux

**把「文档格式互转」做成一条可组合的流水线。**

[![CI](https://github.com/NotARiajuu/docmux/actions/workflows/ci.yml/badge.svg)](https://github.com/NotARiajuu/docmux/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/NotARiajuu/docmux)](https://github.com/NotARiajuu/docmux/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)

**简体中文** | [English](README.en.md)

```bash
docmux -i 报告.md -f html 报告.html
```

一行命令，Markdown 变 HTML。但 docmux 想解决的不是「一次转换」，而是**很多格式 × 很多格式**的转换怎么不写成一张蜘蛛网。

---

## 目录

- [这是什么](#这是什么)
- [30 秒上手](#30-秒上手)
- [为什么不用 pandoc / LibreOffice 直接调](#为什么不用-pandoc--libreoffice-直接调)
- [四个核心概念](#四个核心概念)
- [常用命令速查](#常用命令速查)
- [命令行详解](#命令行详解)
- [IR 线格式](#ir-线格式-f-ir)
- [进度是怎么算的](#进度是怎么算的)
- [退出码](#退出码)
- [支持哪些格式](#支持哪些格式)
- [集成到你的软件](#集成到你的软件)
- [测试与验证](#测试与验证)
- [已知边界](#已知边界)
- [新增一种格式](#新增一种格式)
- [许可与贡献](#许可与贡献)

---

## 这是什么

假设你要支持 10 种格式互转。如果每种格式都直连其他格式，你需要 10 × 9 = **90 条转换代码**，每条都要单独测试、单独修 bug。

docmux 换了个做法：**所有格式先翻译成同一种中间格式（DocumentIR），再从中间格式翻译成目标格式。**

```
        ┌──────────┐        ┌────────────┐        ┌───────────┐
  .docx │          │        │            │        │           │ .html
  .md   │  Parser  │───────▶│ DocumentIR │───────▶│ Renderer  │ .pdf
  .odt  │          │        │            │        │           │ .docx
  .epub └──────────┘        └────────────┘        └───────────┘
```

于是 10 种格式只需要 **10 个 Parser + 10 个 Renderer**，而且任意两种格式天然能互转 —— 转换路径数从 90 降到 20。

**适合谁：**

- 写脚本 / 做批处理，需要「一条命令把目录里的文档全转掉」
- 做桌面软件 / 服务端，需要把转换能力**嵌进自己的程序**，还要一条真实的进度条
- 需要**可预测的失败**：哪种格式不支持、丢了哪些内容，都要能被程序读出来

**不适合谁：**

- 需要 100% 版式保真的排版场景（页眉页脚、编号样式、分栏、批注都要一模一样）——那类需求请直接用 Word / LibreOffice，docmux 会把这类损失明确标出来（见 [有损（lossy）](#四个核心概念)）

---

## 30 秒上手

需要 **Node.js ≥ 20**，不需要 `npm install`（零第三方依赖）。

```bash
git clone https://github.com/NotARiajuu/docmux.git
cd docmux

# 1. 看看它能干什么
node bin/docmux.mjs --list-formats --human

# 2. 转一个文件
node bin/docmux.mjs -i test/fixtures/sample.md -f html out.html

# 3. 跑完整测试（约 10 秒）
node test/run-all.mjs
```

输出 `ALL CHECKS PASSED` 就说明环境没问题。

> 想全局使用，可以 `npm link`，之后直接用 `docmux` 命令。

---

## 为什么不用 pandoc / LibreOffice 直接调

它们都是好东西，docmux 在需要时也会**调用** LibreOffice（处理 PDF、旧版 DOC 等）。区别在于「你怎么用它」：

| | 直接调 pandoc / soffice | docmux |
|---|---|---|
| 转换本身 | 很强，覆盖广 | 一级格式内建，其余委托给它们 |
| 进度 | 基本没有，或只有 0% / 100% | **分阶段真实百分比**：解析 37%、渲染 84% |
| 能力查询 | 查文档、试错 | `--capabilities json` 程序可直接读 |
| 失败原因 | stderr 文本，格式不固定 | **稳定的退出码 0–9** + 结构化 JSON |
| 丢内容 | 静默发生，你不知道 | 每个字段都记 `lossy` 并告警 |
| 嵌进软件 | 解析输出、猜进度 | JSONL 事件流 / 本地 IPC 服务 |

一句话：pandoc 是**给你用的工具**，docmux 是**给程序和脚本用的引擎**。

---

## 四个核心概念

### 1. 单向流水线：Input → Parser → DocumentIR → Renderer → Output

没有「A 格式直接转 B 格式」的代码路径，一条都没有。所有转换都必须经过中间表示。

DocumentIR 长这样（简化）：

```jsonc
{
  "version": 1,
  "meta":      { "title": "季度报告", "authors": ["张三"], "language": "zh-CN" },
  "resources": [ /* 图片、字体，按内容 hash 去重 */ ],
  "root": [
    { "type": "heading",   "level": 1, "inlines": [{ "type": "text", "value": "季度报告" }] },
    { "type": "paragraph", "inlines": [{ "type": "text", "value": "正文……" }] },
    { "type": "table",     "rows": [ /* ... */ ] }
  ],
  "source_format": "docx",
  "lossy": [ { "code": "lossy_conversion", "fields": ["columns"] } ]
}
```

节点类型：`paragraph` `heading` `list` `table` `image` `code_block` `formula` `footnote` `section_break` `page_layout` `quote`。

**这也是为什么加新格式很便宜**：写一个 Parser 吐 IR、一个 Renderer 吃 IR，就完事了，引擎、CLI、进度、错误处理全都不用动。

### 2. 进度是分阶段的，不是一个假百分比

docmux 把一次转换拆成四个阶段：

```
parse（解析）  →  delegate（委托外部工具，可选）  →  render（渲染）  →  finalize（写盘）
```

每个阶段有自己的权重和 `done / total`，所以进度条是**真的在动**：

```
stage=parse   done=37/37    percent=41
stage=render  done=11/14    percent=84
```

原生转换拿得到精确数据 → `estimated=false`；管道输入或委托外部程序拿不到 → 按时间估算，`estimated=true` 并**明确标注**，绝不假装精确。

### 3. 丢内容必须说出来（lossy）

比如 ODT 是双栏排版，转 Markdown 时双栏信息必然消失。docmux 不会装作没事：

```
[warning] lossy_conversion: fields=columns — multi-column layout flattened to single flow
{"level":"warning","code":"lossy_conversion","fields":["columns"]}
```

退出码仍然是 0（转换成功了，只是有损）。如果你希望「有损就失败」，加 `--strict-lossy`，退出码变成 8。

### 4. 能力是可查询的矩阵

```bash
docmux --capabilities json | jq '.matrix["markdown"]["pdf"]'
```

```json
{ "can_convert": false, "reason": "output format \"pdf\" has no available renderer (no PDF backend available...)" }
```

宿主程序可以据此**在文件对话框里直接灰掉不支持的选项**，而不是等用户点了才报错。

---

## 常用命令速查

```bash
# 基本转换（输出格式由扩展名推断）
docmux -i 报告.md -f html 报告.html

# 显式指定输入格式（管道、或扩展名不可靠时）
cat 报告.md | docmux -i pipe:0 -f html pipe:1 > 报告.html

# 多个输入拼成一份文档
docmux -i 封面.md -i 正文.docx -f html 全书.html

# 只预演，不执行
docmux --dry-run -i 报告.odt -f md 报告.md

# 有损就报错退出（CI / 批处理里很有用）
docmux --strict-lossy -i 报告.odt -f md 报告.md

# 看进度（写 stderr，可与数据管道共存）
docmux -i 报告.md -f html -progress pipe:2 报告.html

# 看能力矩阵
docmux --list-formats --human
docmux --capabilities json

# 批量：把当前目录所有 docx 转成 md
for f in *.docx; do docmux -i "$f" -f md "${f%.docx}.md" || echo "失败: $f"; done
```

---

## 命令行详解

```
docmux [全局选项] [输入选项] -i INPUT ... [输出选项] OUTPUT
```

规则和 FFmpeg 一致：**选项的位置决定它作用于谁**。

| 规则 | 说明 |
|---|---|
| `-i` | 引入一个输入，可以出现多次 |
| 最后一个位置参数 | 输出文件 |
| `-o OUTPUT` | 与位置参数等价，**两者同时出现 → 退出码 2** |
| `-f FMT` | 位置作用域：放在某个 `-i` 之前 = 那个输入的格式；放在输出位置之前 = 输出格式 |

```bash
# -f html 出现在输出位置之前 → 输出格式是 html
docmux -i input.md -f html output.html

# -f md 出现在 -i 之前 → 输入格式是 md
docmux -f md -i input.txt -f html output.html
```

### 管道

| 写法 | 含义 |
|---|---|
| `pipe:0` 或 `-`（作为输入） | 标准输入 |
| `pipe:1` 或 `-`（作为输出） | 标准输出 |
| `pipe:N`（N ≥ 3，作为输出） | 第 N 号文件描述符，给宿主专用通道 |

管道输入没有 `-f` 时，docmux 会**猜**：

1. 先看文件头（`%PDF`、`{\rtf`、ZIP 内有什么、DjVu、WPD…）
2. 再看内容特征（HTML / LaTeX / XML / JSON / reST / Markdown）
3. 都猜不出才退回纯文本；仍不行 → 退出码 2 并说明

显式 `-f` 永远优先于猜测。

### 多输入怎么合并

- 文档元数据取**第一个**输入；后来的输入若字段不同，记 `metadata_conflict` 警告（**保留第一个**）
- `authors` 取并集
- 图片等资源按内容 SHA-256 **去重**
- 不提供「流映射」（那是音视频模型的思路，文档不适用）

### 预演与严格模式

```bash
docmux --dry-run -i a.odt -f md out.md
```

只会打印：将调用哪个 Parser / Renderer、预计会丢哪些字段、等价命令。**不读文件、不写文件、不发进度事件。**

```bash
docmux --strict-lossy -i a.odt -f md out.md
```

有任何 lossy → 退出码 8（适合放进 CI，防止悄悄丢内容）。

---

## IR 线格式（`-f ir`）

`ir` 是一种**真正的格式**：既可以是输出，也可以是输入，而且是**对称**的。

```bash
docmux -i in.docx -f ir pipe:1 | docmux -f ir -i pipe:0 out.html
# 与 docmux -i in.docx -f html out.html 结果逐字节相同
```

为什么有用：

- **调试**：看看解析器到底读出了什么
- **缓存**：解析一次，渲染多次（换个模板、换个输出格式）
- **跨进程**：一个进程解析，另一个进程渲染
- **测试**：IR 是稳定中间产物，容易断言

格式是 UTF-8 JSON：

```jsonc
{
  "version": 1,
  "meta": { "title": "...", "authors": ["..."], "language": "zh-CN",
            "encoding": "utf-8", "created": null, "modified": null },
  "resources": [
    { "id": "res_1a2b3c4d", "hash": "<sha256>", "media_type": "image/png",
      "filename": "pic.png", "payload": { "kind": "inline", "data_base64": "..." } }
  ],
  "root": [ /* 节点树 */ ],
  "source_format": "docx",
  "lossy": [ /* 解析阶段已知的损失 */ ]
}
```

**规范化规则**（保证字节级可复现）：对象 key 递归按字典序排序、无多余空白、`resources` 按内容 hash 排序。

**资源存哪里，两种模式二选一：**

| 模式 | 用法 | 适用 |
|---|---|---|
| `inline`（默认） | base64 内嵌在 JSON 里 | 管道、跨进程、单文件自包含 |
| `external:<dir>` | 图片写到 `<dir>/<id>.<ext>`，JSON 里引用路径 | 大文件、想用外部工具看图片 |

`external` 模式下路径不可跨机器移植，stderr 会说明解析基准。

`version` 不匹配 → 直接 `parse_error`，不做兼容猜测。

---

## 进度是怎么算的

`src/progress/core.mjs` 是**唯一**的进度实现。CLI 和集成 API 都只是把它的快照渲染成不同格式 —— 没有第二套逻辑。

### 算法

每个阶段有 `weight`（权重）和 `done/total`（进度）：

```
能精确计算时：
  percent = round( Σ weight_i × (done_i / total_i) × 100 )
  estimated = false

不能精确计算时（管道输入、委托外部程序）：
  按阶段权重 + 已用时间线性估算
  estimated = true    ← 诚实标注
```

两条硬保证：

- **单调不回退**：同一个 job 的 `percent` 永远只增不减
- **只算实际会跑的阶段**：原生 `md → html` 不跑 `delegate`，权重按实际阶段归一化，所以终值一定是 100%

### CLI 形态（`-progress URL`）

```bash
docmux -i a.md -f html -progress pipe:2 a.html
```

`URL` 可以是 `pipe:N` 或文件路径。每行一个 `key=value`：

```
progress=continue
input=a.md
output=a.html
stage=parse
unit=node
done=37
total=37
percent=41
estimated=false
throughput=1200/s
elapsed_ms=31
```

字段约定：

- `stage` 区分四个阶段 —— **解析和渲染都必须有事件**，不允许只给端到端一个数
- `unit` 明确写计量单位（`node` / `page` / `byte` / `document` / `item`）
- 委托外部程序拿不到细粒度进度时：`stage=delegate`，`percent` 允许是 `N/A`，但至少每 500 ms 发一次心跳，**不伪造数字**
- 没有 `-progress` 时，人类可读进度默认写 stderr；`--no-progress` 关闭；`--error-json` 下也自动关闭

可调参数：

```bash
--progress-weight parse=0.3,render=0.65,finalize=0.05   # 覆盖权重
--estimate-duration-ms 30000                            # 估算斜率（默认 60s 到 99%）
```

### 集成形态（给宿主程序）

**差别只有一处**：`percent` 永远是 `0–100` 的整数，**不允许 `N/A`** —— 因为宿主进度条需要数字。

拿不到精确值时，就发 `estimated:true` 的估算值 + 保持心跳。这条差异在代码注释和单元测试里都显式断言，不是口头约定。

发送频率 ≥ 2 Hz，`percent` 变化时必发（内部按 50 ms 合并，避免 CPU 密集时刷屏）。

---

## 退出码

脚本最需要的东西：**失败要能被程序区分**。

| 退出码 | 含义 | 典型场景 |
|---|---|---|
| 0 | 成功（**含**有损警告） | 转换完成，可能带 warning |
| 1 | 未分类错误 | 兜底 |
| 2 | 用法错误 | 参数写错、`-o` 与位置参数冲突、输出通道冲突 |
| 3 | `unsupported_format` | 这个方向没实现，或缺后端 |
| 4 | `parse_error` | 输入文件读不懂 / IR 版本不匹配 |
| 5 | `render_error` | 能读但写不出来 |
| 6 | `resource_missing` | 缺图片、缺字体、输入文件不存在 |
| 7 | `permission_error` | 没权限读写 |
| 8 | `lossy_strict_violation` | 用了 `--strict-lossy` 且有损失 |
| 9 | `cancelled` | 被取消 / 超时 |

stderr **同时**输出人类可读行和结构化 JSON 行（`--error-json` 时只输出 JSON）：

```
[error] parse_error: a.wpd (page 3, line 12) — ...
{"level":"error","code":"parse_error","input":"a.wpd","location":{"page":3,"line":12},"message":"..."}
{"level":"warning","code":"lossy_conversion","fields":["footnote","columns"]}
```

**不存在「静默成功但输出残缺」**：读不懂结构就 `parse_error`，没有渲染器就 `unsupported_format`，字段丢了至少一条 warning。

---

## 支持哪些格式

「支持所有格式」的诚实含义是：**矩阵可发现 + 能力可查询 + 未支持时说明原因**，而不是地球上任意两种格式都能无损互转。

### 一级：内建（Parser + Renderer 都是 native）

| 格式 | 扩展名 | 说明 |
|---|---|---|
| Markdown | `.md` `.markdown` | CommonMark 常用子集 + GFM 表格 |
| HTML | `.html` `.htm` | 输出完整 HTML5 文档 |
| 纯文本 | `.txt` | — |
| JSON | `.json` | 结构化表示 |
| XML | `.xml` | 结构化表示 |
| DOCX | `.docx` | 手写 OOXML 读写 |
| ODT | `.odt` | 手写 ODF 读写 |
| RTF | `.rtf` | 常用控制字子集 |
| EPUB | `.epub` | 多章节合并 / 生成 |
| LaTeX | `.tex` `.latex` | 常用子集 |
| reStructuredText | `.rst` | 常用子集 |
| IR | `.ir` | 中间表示本身 |

这 12 种格式**双向可用**，不需要外部程序。

> DOCX/ODT 的**写出**刻意保持简单（标题、段落、列表、表格、图片、代码块），不追求与 Word 的样式保真 —— 需要的话交给 LibreOffice。

### 二级：委托给外部后端

`pdf` `doc` `djvu` `wpd` `ofd` `xps`

- 自动探测 `soffice`（含 `C:\Program Files\LibreOffice\program`）和 `pandoc`
- 后端适配器与原生 Parser **遵守同一套 DocumentIR 契约**（宿主看不出来区别）
- 委托期间每 250 ms 一次心跳；取消时 SIGTERM，300 ms 后强杀整个进程树
- 没装后端 → 矩阵里显示 `unsupported` 并给出可操作原因

### 三级：明确不支持

缺后端、缺库、没有解析器的，**一律标 `unsupported` + 原因**。绝不降级成「复制文件」或「输出纯文本但声称成功」。

---

## 集成到你的软件

三种方式，从简单到深入。

### 方式 A：子进程 + JSONL 事件流（推荐）

语言无关、无端口冲突、生命周期跟着宿主走。

```bash
docmux --integration jsonl -i a.docx -f html out.html
```

stdout 每行一个 JSON 事件：

```json
{"event":"job_started","v":1,"job_id":"job_ab12cd34"}
{"event":"progress","v":1,"job_id":"job_ab12cd34","stage":"parse","percent":42,"estimated":false,"done":120,"total":287,"unit":"node","elapsed_ms":1234}
{"event":"warning","v":1,"job_id":"job_ab12cd34","code":"lossy_conversion","fields":["footnote"]}
{"event":"job_completed","v":1,"job_id":"job_ab12cd34","output":"out.html","lossy":true}
{"event":"job_failed","v":1,"job_id":"job_ab12cd34","code":"parse_error","exit":4,"message":"..."}
{"event":"job_cancelled","v":1,"job_id":"job_ab12cd34"}
```

Node.js 里大概长这样：

```js
import { spawn } from 'node:child_process';

const child = spawn(process.execPath, [
  'bin/docmux.mjs', '--integration', 'jsonl', '-i', 'a.docx', '-f', 'html', 'out.html',
], { stdio: ['pipe', 'pipe', 'pipe'] });   // stdin 必须保持打开！

child.stdout.setEncoding('utf8');
let buf = '';
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const ev = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (ev.event === 'progress') setProgress(ev.percent, ev.estimated);
    if (ev.event === 'job_completed') done(ev.output);
  }
});

// 取消：关闭 stdin 即可
// child.stdin.end();
```

**通道隔离**：开了 `--integration jsonl`，stdout 就是事件专用。文档输出必须是文件路径或 `-o pipe:N`（N ≥ 3）；如果输出目标是 stdout → **退出码 2**。也可以用 `--events pipe:N` 把事件改道，stdout 就还给数据。

**取消**：

| 触发方式 | 行为 |
|---|---|
| 宿主关闭 stdin | 取消，≤ 500 ms 内发 `job_cancelled`，退出码 9 |
| `SIGTERM` / `SIGINT` | 同上 |
| `--timeout-ms N` | 到时视为取消 |

取消是协作式的：解析/渲染在每批节点检查标志，委托后端在心跳点检查并杀掉子进程。转换跑在 `worker_threads` 里，主线程只负责监听 stdin，所以**即使渲染是 CPU 密集的，取消也不会失联**（实测 2–3 ms 响应）。

### 方式 B：本地 IPC 服务

长驻进程、支持多 job 并发、可以查询能力。

```bash
docmux --serve --socket tcp:127.0.0.1:0 --token-file /tmp/docmux.token
docmux --serve --socket unix:/tmp/docmux.sock  --token-file /tmp/docmux.token
```

- 只监听**回环地址**或 Unix socket（Windows 上映射成命名管道）
- 启动时生成一次性 token 写入 `--token-file`（48 字符，权限 0600）
- 连接第一行必须是 `{"cmd":"auth","token":"..."}`，否则断开
- 实际监听地址以 `{"event":"listening","v":1,"address":"tcp:127.0.0.1:PORT"}` 打到 stderr

命令：

```json
{"cmd":"auth","token":"..."}                      → {"event":"auth_ok","v":1}
{"cmd":"capabilities"}                            → {"event":"capabilities","v":1,"formats":[...],"matrix":{...}}
{"cmd":"submit","job_id":"j1","inputs":[...],"output":{...},"options":{...}}
{"cmd":"query","job_id":"j1"}
{"cmd":"cancel","job_id":"j1"}
```

Job 模型：`{ job_id, inputs, output, options }`。事件格式与方式 A 完全相同。

### 方式 C：语言绑定

可选性能路径。核心是纯 ESM 模块（`main()` / `createRegistry()` / `convertPlan()`），绑定层必须复用同一核心 —— **禁止分叉实现**。

### 无状态约定

每次 job 独立，除了显式 `--cache-dir` 之外**不在磁盘留隐式状态**。宿主已经有任务队列时，引擎不会自己再建一个。

---

## 测试与验证

```bash
node test/run-all.mjs
```

四组，全绿输出 `ALL CHECKS PASSED`：

| 组 | 内容 |
|---|---|
| **契约单元测试**（12 条） | 退出码表、错误 JSON 形状、IR round-trip 逐字节一致、版本拒绝、资源 hash 去重、进度单调、`estimated` 翻转、CLI `N/A` vs 集成整数、格式嗅探、别名、非法标题级别、行内图片 |
| **6 组端到端** | ①`md→html` 两阶段真实进度 ②`docx→pdf` 委托心跳 ③`odt→md` lossy 与 `--strict-lossy` ④管道 IR round-trip 逐字节相同 ⑤宿主集成取消 ≤500ms 退出码 9 ⑥委托路径 `estimated` 单调增长 |
| **CLI 契约检查**（19 条） | `--dry-run` 不执行、`-o` 冲突、不可用格式、缺文件、未知选项、`--error-json` 纯 JSON、多输入元数据冲突、管道嗅探与覆盖、通道隔离、`--events pipe:3` 改道 |
| **IPC 服务** | token 鉴权、能力查询、提交/查询/取消、取消 ≤ 500 ms、优雅退出 |

> **关于 PDF 用例**：本机没有 LibreOffice/Pandoc 时 `pdf` 就是 `unsupported`。第 2、6 组用 `DOCMUX_TEST_BACKEND=1` 挂载 `test/fixtures/backend-stub.mjs` —— 一个**真实的子进程**，遵守同一套 Adapter 协议（周期心跳 + 写文件 + 可被 kill），用来验证委托契约本身。它不是 PDF 转换器。

CI 在 Linux / macOS / Windows × Node 20 / 22 上都跑同一套。

---

## 已知边界

不假装解决的事：

1. **委托后端的百分比本质是估算。** `estimated:true` 是诚实标注，不是精确进度。宿主如果需要严格进度条，请接受这个标志并用不确定态 UI，而不是把估算值当真实比例。
2. **`--serve` 的并发语义**：单进程多 job 并发，每个 submit 独立 `ProgressCore`，**默认不共享解析缓存**；内存上限即宿主进程上限；完成的 job 保留 60 秒供查询；无持久化。`--cache-dir` 目前只预留接口。
3. **「支持所有格式」= 矩阵可发现 + 明确 unsupported**，不是字面全互转。`--capabilities` 里的 `can_convert:false` 就是最终答案。
4. **DOCX/ODT 写出是简化实现**：样式表、编号定义、页眉页脚、批注、修订不会往返保真；解析侧会记为 lossy，渲染侧不会伪造。
5. **IR 资源**默认 base64 内联；`external:` 模式路径不可跨机器移植（stderr 会提示）。
6. **取消靠协作式检查点**：如果某个第三方渲染器单次调用长时间不返回且不检查取消，延迟会超过 500ms。内置解析器/渲染器和委托后端都满足该契约。
7. **LaTeX / reST** 覆盖常用子集（章节、列表、代码块、公式、表格、图片），不是完整实现；preamble、宏包、指令参数会记 lossy。

---

## 新增一种格式

四步，引擎不用改：

```js
// 1. src/registry.mjs 的 FORMATS 里加条目
{ name: 'xyz', aliases: [], extensions: ['.xyz'], features: [...], lossyFields: [...] }

// 2. 写 Parser：输入 → DocumentIR
export function createXyzParser() {
  return {
    parse(ctx) {           // ctx = { bytes, text, input, baseDir, format, options, report, check }
      const ir = /* ... */;
      ctx.report(1, 1);    // 进度：done, total
      ctx.check();         // 取消检查点
      return ir;
    },
  };
}

// 3. 写 Renderer：DocumentIR → 输出
export function createXyzRenderer() {
  return {
    render(ctx) {          // ctx = { ir, format, options, report, check, addLossy }
      ctx.addLossy('lossy_conversion', ['footnotes'], '脚注被展开为正文');
      return '...';        // string | Buffer | { written: path }
    },
  };
}

// 4. src/bootstrap.mjs 注册
reg.registerParser('xyz', createXyzParser());
reg.registerRenderer('xyz', createXyzRenderer());
```

如果要依赖外部程序，注册成 `{ kind:'backend', backend:'name', available, reason }`，矩阵会自动显示 `backend:name` 或 `unsupported`。

详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 许可与贡献

| 项 | 值 |
|---|---|
| 许可 | [MIT](LICENSE) |
| 版本 | 0.1.0（见 [CHANGELOG.md](CHANGELOG.md)） |
| CI | GitHub Actions，Linux / macOS / Windows × Node 20 / 22 |
| 设计文档 | [`docs/`](docs/) —— 需求追踪矩阵、ADR、接口契约、任务包、风险清单 |

两条硬性约定：**零第三方依赖**、**不允许点对点直转**。

### 仓库结构

```
docmux/
├── bin/docmux.mjs        CLI 入口
├── src/
│   ├── main.mjs          分发 / 通道隔离 / 取消装配
│   ├── cli/parser.mjs    FFmpeg 风格参数解析（位置作用域）
│   ├── engine/           转换编排、IR 合并、阶段规划
│   ├── formats/          各格式 Parser / Renderer
│   ├── ir/               DocumentIR 模型、资源表、线格式
│   ├── progress/         进度内核（单实现）+ CLI / JSONL 渲染
│   ├── backend/          委托后端（LibreOffice / Pandoc / stub）
│   ├── integration/      JSONL 事件、worker、IPC 服务
│   ├── registry.mjs      格式矩阵与注册表
│   └── sniff.mjs         格式嗅探
├── test/                 单元 / E2E / CLI / IPC 用例与 fixtures
├── docs/                 设计文档
└── package.json          无依赖，只声明 bin 与 scripts
```

`build/` 是本地测试输出目录，已被 `.gitignore` 忽略。
