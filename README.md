# docmux

命令行文档转换引擎。输入经过 `Parser → DocumentIR → Renderer` 单向管道，没有任何格式到格式的点对点直转路径。新增一种格式 = 注册一个 Parser 和一个 Renderer，引擎核心不改。

```bash
docmux -i report.md -f html report.html
docmux -i report.md -f ir pipe:1 | docmux -f ir -i pipe:0 out.pdf
```

---

## 1. 运行环境与选型说明

| 项目 | 值 |
|---|---|
| 运行时 | Node.js **>= 20**（开发验证于 v24.18.1） |
| 第三方依赖 | **0**（只用 `node:zlib` / `node:crypto` / `node:worker_threads` / `node:net` 等内置模块） |
| 网络访问 | 无 |
| 驻留进程 | 仅 `--serve` 模式 |

需求 §8 的首选是 Rust 静态单二进制。本机没有 Rust 工具链（无 `cargo`/`rustc`，且 Visual Studio 未安装 MSVC 组件，无法链接），也没有可用的 Python 解释器，因此实现语言选择了唯一可用的 Node.js。

这带来的取舍是诚实的：

- **好的一面**：零第三方依赖、无编译步骤、`node bin/docmux.mjs` 即可运行、可被任何宿主以子进程方式集成；ZIP（docx/odt/epub）、XML、RTF、Markdown、HTML 全部手写，不引入供应链风险。
- **代价**：分发需要目标机装有 Node（不是"零运行时依赖"），启动约 40–60 ms（Rust 约为个位数毫秒）。若后续需要真正的单文件二进制，可用 Node SEA / `pkg` 打包，或按原 ADR 迁移到 Rust —— 引擎分层（`src/engine` 与 `src/formats` 之间只有 `DocumentIR` 契约）使迁移不需要改设计。

---

## 2. 目录结构

```
docmux/
  bin/docmux.mjs            入口
  src/
    main.mjs                CLI dispatch / 通道隔离 / 取消装配
    cli/parser.mjs          FFmpeg 风格参数解析（位置作用域）
    engine/
      convert.mjs           转换主流程（解析→合并→渲染→写出）
      ir-merge.mjs          多输入合并、CancellationToken、管道读写
      plan.mjs              本次 job 实际会跑的 stage 集合与权重
    ir/                     DocumentIR 模型 / 资源表 / canonical JSON
    formats/                markdown html text structured docx odt rtf epub latex rst ir
    backend/                BackendAdapter + LibreOffice/Pandoc/测试 stub
    progress/               单进度内核 + CLI/JSONL 两种渲染
    integration/            jsonl 事件、worker、serve(IPC)
    registry.mjs            格式矩阵与 Parser/Renderer 注册表
    sniff.mjs               magic bytes + 内容启发式嗅探
  test/
    unit/contracts.mjs      契约级单元测试（11 条）
    e2e/run-all.mjs         6 组端到端用例
    e2e/cli-checks.mjs      CLI 契约检查（19 条）
    e2e/serve.mjs           IPC 服务用例
    fixtures/               docx/odt/md 夹具 + 测试后端
```

运行全部验证：

```bash
node test/run-all.mjs
```

---

## 3. CLI 契约

```
docmux [全局选项] [输入选项] -i INPUT ... [输出选项] OUTPUT
```

- 输入用 `-i` 引入；输出是最后一个位置参数。
- `-o OUTPUT` 与位置参数等价，**同时出现 → 退出码 2**。
- `-f FMT` 是**位置作用域**选项：出现在某个 `-i` 之前，是那个输入的格式；出现在输出位置之前，是输出格式。

```bash
# 输入格式显式给出；输出格式由扩展名推断
docmux -f md -i README.md out.html

# 输入由 magic bytes / 内容嗅探（pipe 输入必须能嗅探到，或显式 -f）
cat README.md | docmux -i pipe:0 -f html pipe:1

# 多输入：按命令行顺序串联为单一 IR 序列
docmux -i cover.md -i body.docx -f html book.html
```

多输入语义：

- 文档级元数据取**第一个**输入；后续输入的同名字段若与之不同，记 `metadata_conflict` warning（保留首输入的值）。
- `authors` 取并集。
- 资源表按内容 SHA-256 合并去重。
- 不提供流映射（FFmpeg 的媒体流模型不适用于文档）。

### 3.1 管道

| 记号 | 含义 |
|---|---|
| `pipe:0` / `-`（作为输入） | 标准输入 |
| `pipe:1` / `-`（作为输出） | 标准输出 |
| `pipe:N`（N≥3，作为输出） | 第 N 号文件描述符，供宿主专用通道 |

管道输入未给 `-f` 时：先做 magic bytes 判定（`%PDF`、`{\rtf`、OLE2、ZIP 二次判定 docx/odt/epub/ofd/xps、DjVu、WPD），再做文本启发（HTML / LaTeX / XML / JSON / reST / Markdown），最后才退回纯文本。嗅探失败 → 退出码 2 并说明。显式 `-f` 永远覆盖嗅探。

### 3.2 发现能力

```bash
docmux --list-formats            # JSON（默认，写 stdout）
docmux --list-formats --human    # 人类可读表格
docmux --capabilities json       # 格式矩阵 + 每对 can_convert
```

每个格式条目都标明：

- `parser.status`：`native` / `backend:<name>` / `unsupported`（附 `reason`）
- `renderer.status`：同上
- `features`：该格式支持的特性
- `lossy`：已知会丢失的字段

`can_convert` 的取值是 `true`、`false` 或 `{ "can_convert": false, "reason": "..." }`，宿主可直接用于文件对话框过滤与预判。

### 3.3 预演与严格模式

```bash
docmux --dry-run -i a.odt -f md out.md      # 只打印将调用的 Parser/Renderer、预计 lossy 字段、命令语义
docmux --strict-lossy -i a.odt -f md out.md # 有任何 lossy → 退出码 8
```

`--dry-run` 不读输入内容、不写输出、不产生进度事件。

---

## 4. DocumentIR 线格式（`-f ir`）

`-f ir` 是**对称**的：既可作为输出，也可作为输入，round-trip 等价。

```bash
docmux -i in.docx -f ir pipe:1 | docmux -f ir -i pipe:0 out.pdf
# 与 docmux -i in.docx out.pdf 语义等价（外部资源路径解析除外）
```

UTF-8 JSON，一个对象：

```jsonc
{
  "version": 1,
  "meta": { "title": "...", "authors": ["..."], "language": "zh-CN", "encoding": "utf-8",
            "created": null, "modified": null, "keywords": [], "extra": {} },
  "resources": [
    { "id": "res_1a2b3c4d5e6f7788", "hash": "<sha256>", "media_type": "image/png",
      "filename": "pic.png",
      "payload": { "kind": "inline", "data_base64": "..." } }
  ],
  "root": [ { "type": "heading", "level": 1, "inlines": [ { "type": "text", "value": "..." } ] } ],
  "source_format": "docx",
  "lossy": [ { "code": "lossy_conversion", "fields": ["columns"], "detail": "..." } ]
}
```

规范化规则（保证字节级稳定，round-trip 逐字节相等）：

- 对象 key 递归按字典序排序；无意义空白全部去掉。
- `resources` 按内容 hash 排序。
- 资源默认 **inline base64**，因此流经管道自包含。

**资源策略二选一（已文档化）**：

- 默认 `inline`：base64 内嵌，适合管道与跨进程传输。
- `--ir-resources external:<dir>`：把 payload 写成 `<dir>/<id>.<ext>`，JSON 里引用 `{"kind":"external","path":"..."}`。此时跨机器传输会失效，stderr 会注明外部资源路径的解析基准。

节点类型：`paragraph` `heading` `list` `table` `image` `code_block` `formula` `footnote` `section_break` `page_layout` `quote`；行内类型：`text` `strong` `em` `code` `link` `break`。`version` 不匹配一律按 `parse_error` 拒绝。

---

## 5. 进度内核（单实现、双形态）

`src/progress/core.mjs` 是**唯一**的进度实现。CLI 与集成 API 都只渲染它的 `snapshot()`，差别仅在输出形态。

模型：每个 stage 带 `weight` 与 `done/total`。可精确计算时

```
percent = round(Σ weight_i × done_i / total_i × 100),  estimated = false
```

不可精确时（管道输入、委托后端）按阶段权重 + 时间线性估算，`estimated = true`，且单调不减；进入可精确阶段后 `estimated` 可以翻回 `false`。同一 job 的 `percent` 有单调守卫，**不会回退**。

本次 job 只会跑它实际需要的 stage（例如原生 md→html 不跑 `delegate`），权重按这些 stage 归一化，因此终值一定是 100。

### 5.1 CLI 形态（`-progress URL`）

```bash
docmux -i a.md -f html -progress pipe:2 a.html
```

URL 为 `pipe:N` 或文件路径。结构化 `key=value` 逐行输出：

```
progress=continue|end
input=<path-or-pipe>
output=<path-or-pipe>
stage=parse|delegate|render|finalize
unit=node|page|byte|document|item
done=N
total=N|N/A
percent=F|N/A
estimated=true|false
throughput=N/s
elapsed_ms=N
```

- Parser 与 Renderer **两个阶段都必须产生事件**，由 `stage` 区分。
- `unit` 显式声明；媒体域字段（`frame`/`speed`/`out_time_ms`）不会出现。
- 委托后端拿不到细粒度进度时：`stage=delegate`，`done/total/percent` 允许 `N/A`，但至少每 500ms 一次 `progress=continue` 心跳（实测约 2.5–5 Hz）。不伪造数值。
- 无 `-progress` 时人类可读进度默认写 stderr；`--no-progress` 关闭；`--error-json` 下默认人类进度也关闭。
- `--progress-weight parse=0.3,render=0.65,...` 可覆盖权重；`--estimate-duration-ms` 控制估算斜率。

### 5.2 集成形态（宿主消费）

`progress.percent` **永远是 0–100 整数，禁止 N/A**。不可精确时输出 `estimated:true` 的估算值并保持心跳。这是与 CLI 形态唯一的契约差异（CLI 保留 `N/A`），代码注释与单元测试都显式断言这一点。

发送频率 ≥ 2 Hz；`percent` 变化时必发（内部按 50 ms 合并，避免 CPU 循环里的事件风暴）。

---

## 6. 退出码与错误语义

| 退出码 | 含义 |
|---|---|
| 0 | 成功（含 lossy warning） |
| 1 | 未分类通用错误 |
| 2 | 用法错误（参数解析 / 互斥冲突 / 输出通道冲突） |
| 3 | `unsupported_format` |
| 4 | `parse_error` |
| 5 | `render_error` |
| 6 | `resource_missing`（字体 / 图片 / 输入文件缺失） |
| 7 | `permission_error` |
| 8 | `lossy_strict_violation`（`--strict-lossy`） |
| 9 | `cancelled` |

stderr 同时输出人类可读行与结构化 JSON 行；`--error-json` 时**只有** JSON 行：

```
[error] parse_error: a.wpd (page 3, line 12) — ...
{"level":"error","code":"parse_error","input":"a.wpd","location":{"page":3,"line":12},"message":"..."}
{"level":"warning","code":"lossy_conversion","fields":["footnote","columns"],"message":"..."}
```

不存在"静默成功但输出残缺"的路径：解析不出结构就 `parse_error`，渲染器缺失就 `unsupported_format`，字段被丢弃就至少产生一条 `lossy_conversion`。

---

## 7. 格式覆盖：三层策略

"支持所有格式" = **矩阵可发现 + 能力可查询 + 未覆盖时给出明确 unsupported 及原因**，而不是字面上的任意两格式无损直转。

### 一级：内建 IR 解析 / 渲染

`markdown` `html` `text` `json` `xml` `docx` `odt` `rtf` `epub` `latex` `rst` `ir`

这 12 个格式的 Parser 与 Renderer 都是 `native`，双向可用。DOCX/ODT 的渲染器是刻意简化的 OOXML/ODF 写出器（标题、段落、列表、表格、图片、代码块），不追求与 Word/LibreOffice 的样式保真。

### 二级：委托后端

`pdf` `doc` `djvu` `wpd` `ofd` `xps` 通过 `BackendAdapter` 委托给外部工具：

- 自动探测 `soffice`（含 `C:\Program Files\LibreOffice\program`）与 `pandoc`。
- Adapter 与原生 Parser/Renderer 遵守**同一** `DocumentIR` 输出契约。
- 委托期间必须发 `stage=delegate` 心跳（250 ms 周期），取消时 SIGTERM + 300 ms 后强杀进程树。
- 未安装后端时，该格式的对应方向在矩阵中显示为 `unsupported`，并给出可操作的原因。

### 三级：显式未支持

缺后端、缺库、无可用解析器的格式一律标 `unsupported` + `reason`。**不会**静默降级为复制文件或"输出纯文本但声称成功"。

---

## 8. 宿主集成 API

### A. 子进程 + JSONL 事件流（默认推荐）

```bash
docmux --integration jsonl -i a.docx -f html out.html
```

事件协议 `v:1`：

```json
{"event":"job_started","v":1,"job_id":"job_ab12cd34"}
{"event":"progress","v":1,"job_id":"job_ab12cd34","stage":"parse","percent":42,"estimated":false,"done":120,"total":287,"unit":"node","elapsed_ms":1234}
{"event":"warning","v":1,"job_id":"job_ab12cd34","code":"lossy_conversion","fields":["footnote"]}
{"event":"job_completed","v":1,"job_id":"job_ab12cd34","output":"out.html","lossy":true}
{"event":"job_failed","v":1,"job_id":"job_ab12cd34","code":"parse_error","exit":4,"message":"..."}
{"event":"job_cancelled","v":1,"job_id":"job_ab12cd34"}
```

未知字段宿主应忽略；破坏性变更升 `v`。

**通道隔离**：`--integration jsonl` 时 stdout 专用于事件流，文档输出必须是文件路径或 `-o pipe:N`（N≥3）；若输出目标是 stdout → **退出码 2**。用 `--events pipe:N` 可把事件流改道，此时 stdout 恢复为数据通道。

**取消**：

| 触发 | 行为 |
|---|---|
| 宿主关闭 stdin | 取消；≤500 ms 内发 `job_cancelled`，退出码 9 |
| `SIGTERM` / `SIGINT` | 同上 |
| `--timeout-ms N` | 到时视为取消 |

取消是协作式的：解析/渲染在每个节点批次检查取消标志，委托后端在心跳点检查并杀子进程。转换跑在 `worker_threads` 里，主线程只负责监听 stdin 与转发事件，因此 CPU 密集的渲染也不会让取消失联。

### B. 本地 IPC 服务

```bash
docmux --serve --socket tcp:127.0.0.1:0 --token-file /tmp/docmux.token
docmux --serve --socket unix:/tmp/docmux.sock  --token-file /tmp/docmux.token
```

- 只监听回环地址或 Unix socket（Windows 上映射为命名管道）。
- 启动时生成一次性 token 写入 `--token-file`（长度 48，权限 0600），连接首行必须是 `{"cmd":"auth","token":"..."}`，否则断开。
- 监听地址以 `{"event":"listening","v":1,"address":"tcp:127.0.0.1:PORT","token_file":"..."}` 打到 stderr。

命令：

```json
{"cmd":"auth","token":"..."}                  -> {"event":"auth_ok","v":1}
{"cmd":"capabilities"}                        -> {"event":"capabilities","v":1,"formats":[...],"matrix":{...}}
{"cmd":"submit","job_id":"j1","inputs":[...], "output":{...}, "options":{...}}
{"cmd":"query","job_id":"j1"}
{"cmd":"cancel","job_id":"j1"}
```

Job 模型：`{job_id, inputs, output, options}`。事件与 A 相同，直接写在连接上（每行一个 JSON 对象）。

### C. 语言绑定

可选性能路径。核心是纯 ESM 模块（`main()` / `createRegistry()` / `convertPlan()`），绑定层应复用同一核心，禁止分叉实现。

引擎无状态可重入：每次 job 独立，除显式 `--cache-dir` 外不在磁盘留隐式状态；宿主已有任务队列时引擎不自建队列。

---

## 9. 验证

```bash
node test/run-all.mjs
```

四组：

1. **契约单元测试**（11 条）：退出码表、`DocError` JSON 形状、IR canonical round-trip、版本拒绝、资源 hash 去重、进度单调、`estimated` 翻转、CLI `N/A` vs 集成整数、格式嗅探、别名解析、非法标题级别。
2. **6 组端到端**：
   - `md → html` 用 `-progress pipe:2`，断言 `stage=parse` 与 `stage=render` 两段真实事件流；
   - `docx → pdf` 经委托后端，断言 `stage=delegate` 心跳；
   - `odt → md` 断言 lossy warning + 退出码 0，`--strict-lossy` 退出码 8；
   - 管道 + IR round-trip：`md → ir → html` 与直接 `md → html` **逐字节相同**；
   - 宿主集成：解析 JSONL，断言 `job_started`、`percent` 单调、parse→render 跨阶段、`percent ≥ 50` 时关闭 stdin 后 ≤500 ms 收到 `job_cancelled` 且退出码 9；
   - `docx → pdf` 估算路径：`estimated:true` 的 `percent` 持续增长、无回退、最终 `job_completed`。
3. **CLI 契约检查**（19 条）：`--dry-run` 不执行、`-o` 与位置参数冲突、不可用格式、缺失输入、未知选项、`--error-json` 纯 JSON、多输入元数据冲突、管道嗅探与覆盖、集成模式通道隔离、`--events pipe:3` 改道。
4. **IPC 服务**：token 鉴权、能力查询、提交/查询/取消、取消 ≤500 ms、优雅退出。

> 关于 E2E 用的 PDF 后端：本机未安装 LibreOffice/Pandoc，因此 `pdf` 在默认环境下是 `unsupported`。第 2、6 组用例通过 `DOCMUX_TEST_BACKEND=1` 挂载 `test/fixtures/backend-stub.mjs` —— 一个**真实的子进程**，遵守同一 Adapter 协议（周期心跳 + 输出文件 + 可被 kill），用于验证委托契约本身。它不是 PDF 转换器，产出的最小 PDF 只用于断言文件头。

---

## 10. 已知边界（不假装解决）

1. **委托后端的百分比本质是估算**。`estimated:true` 是诚实标注，不是精确进度。宿主若需要严格进度条，应接受该标志并采用不确定态 UI（indeterminate spinner），而不是把估算值当作真实比例。
2. **serve 模式的并发语义**：单进程、多 job 并发执行（每个 submit 一个独立 job + 独立 `ProgressCore`），**默认不共享解析缓存**；内存上限即宿主进程上限，引擎不设额外配额；已完成 job 保留 60 秒供查询，之后回收；无持久化。如需跨 job 缓存，显式传 `--cache-dir`（当前版本仅预留接口）。
3. **"支持所有格式" = 矩阵可发现 + 明确 unsupported**，不是字面全互转。`--capabilities` 给出的 `can_convert:false` 就是最终答案。
4. **DOCX/ODT 渲染器是简化实现**：样式表、编号定义、页眉页脚、批注、修订不会往返保真；这些字段在解析侧记为 lossy，渲染侧不会伪造。
5. **IR 资源**默认 base64 内联；`external:` 模式下路径跨机器不可移植，stderr 会提示。
6. **取消是协作式检查点**：若某个第三方渲染器在单次调用内长时间不返回且不检查取消，取消延迟会超过 500 ms。内置的解析器/渲染器与委托后端都满足该契约。
7. **LaTeX / reST** 的解析覆盖常用子集（章节、列表、代码块、公式、表格、图片），不是完整实现；preamble、宏包、指令参数会记 lossy。

---

## 11. 新增一种格式

1. 在 `src/registry.mjs` 的 `FORMATS` 里加条目（`name`/`aliases`/`extensions`/`features`/`lossyFields`）。
2. 写 `createXxxParser()`：`parse(ctx) -> DocumentIR`，`ctx = {bytes, text, input, baseDir, format, options, report(done,total?), check()}`。
3. 写 `createXxxRenderer()`：`render(ctx) -> string | Buffer`，`ctx = {ir, format, options, report, check, addLossy}`。
4. 在 `src/bootstrap.mjs` 里 `reg.registerParser('xxx', ...)` / `reg.registerRenderer('xxx', ...)`。

引擎、CLI、进度、错误处理、集成协议都不需要改动。若新格式需要外部工具，注册为 `{kind:'backend', backend:'name', available, reason, ...}`，矩阵会自动显示 `backend:name` 或 `unsupported`。

---

## 12. 仓库、许可与贡献

| 项 | 值 |
|---|---|
| 许可 | [MIT](LICENSE) |
| 版本 | 0.1.0（见 [CHANGELOG.md](CHANGELOG.md)） |
| CI | GitHub Actions：Linux / macOS / Windows × Node 20 / 22，跑 `node test/run-all.mjs` 与冒烟用例 |
| 设计文档 | [`docs/`](docs/) —— 需求追踪矩阵、ADR、接口契约、任务包、风险清单 |

### 仓库结构（入库内容）

```
docmux/
├── bin/docmux.mjs        CLI 入口（可执行）
├── src/                  引擎（27 个模块，零第三方依赖）
│   ├── engine/           IR 合并、转换编排、阶段规划
│   ├── formats/          各格式 Parser / Renderer
│   ├── ir/               DocumentIR 模型、资源表、线格式序列化
│   ├── progress/         进度内核（单实现）+ CLI / JSONL 两种形态
│   ├── backend/          委托后端适配器（LibreOffice / Pandoc / stub）
│   └── integration/      JSONL 事件流、IPC 服务、worker
├── test/                 契约单测、六组 E2E、CLI 断言、IPC 用例、fixtures
├── docs/                 设计与决策文档
└── package.json          无依赖，仅声明 bin + scripts
```

`build/` 是本地跑测试与演示时的输出目录，已被 `.gitignore` 忽略。

### 贡献

见 [CONTRIBUTING.md](CONTRIBUTING.md)。两条硬性约定：**零第三方依赖**、**不允许点对点直转**。

### 发布前替换

`package.json` 里的 `repository` / `homepage` / `bugs` 目前是 `OWNER` 占位符，
建好 GitHub 仓库后替换成你的账号与仓库名即可（README 无需改动）。