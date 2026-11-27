# docmux Flash 任务包

> 固定字段：任务ID / 任务名称 / 优先级 / 依赖任务 → 目标 → 输入契约 → 输出产物 → 涉及文件范围 → 边界条件与异常场景 → 验收标准 → 禁止事项 → 建议执行模型 → 需 Pro 复核的检查点。
> 优先级：P0（阻塞主干）> P1（核心）> P2（扩展）。
> 建议执行模型：**Pro**（跨模块接口/安全关键/架构调整/根因排查）| **Flash**（指令清晰、边界明确）。
> 任务包粒度：每个包 ≤ 3 文件或单模块，单次 Flash 会话可完成。

---

## 阶段 0：地基

### T01 工程脚手架与错误/退出码内核
- **任务名称**：创建 Cargo workspace 与 `error` 模块
- **优先级**：P0
- **依赖任务**：无
- **目标**：建立可编译的 `docmux` 二进制骨架 + 退出码/错误类型。
- **输入契约**：ADR-001（Rust）、§04-1（ExitCode）、§04-2（DocError/ErrorKind/SourceLocation）、R5.1
- **输出产物**：`Cargo.toml`、`src/main.rs`、`src/error.rs`、`tests/error_test.rs`
- **涉及文件范围**：`src/error.rs`、`src/main.rs`、`Cargo.toml`
- **边界条件与异常场景**：`ExitCode::as_u8()` 0–9 一一对应；`DocError::to_json_line()` 对 `fields` 空数组省略
- **验收标准**：`cargo build` 成功；`cargo test error::exit_code_mapping` 断言 10 个值；`docmux --help` 退出码 0
- **禁止事项**：禁止引入 `thiserror`/`anyhow` 之外的错误库（先用标准库 `std::error::Error`，避免依赖争议）
- **建议执行模型**：Flash（脚手架）→ 但 `error.rs` 字段语义需 Pro 复核
- **需 Pro 复核的检查点**：`ExitCode` 枚举与需求表 1:1 映射；`ErrorKind` 与 JSON `code` 字符串的映射

### T02 DocumentIR 数据模型与序列化
- **任务名称**：实现 `ir` 数据模型
- **优先级**：P0
- **依赖任务**：T01
- **目标**：落地 §04-3 的 `DocumentIR`/`Node`/`Span`/`DocumentMeta` 结构与 serde 派生。
- **输入契约**：§04-3、R1.2/R1.3/R1.5/R1.6
- **输出产物**：`src/ir/mod.rs`、`src/ir/node.rs`、`src/ir/meta.rs`
- **涉及文件范围**：`src/ir/{mod,node,meta}.rs`
- **边界条件与异常场景**：`Heading.level` 约束 1..=6（反序列化越界返回 ParseError）；`Node` 用 `#[serde(tag="type")]` 保证 JSON 可判别
- **验收标准**：`cargo test ir::node::covers_all_required_variants`（10 类节点）；JSON 反序列化 fixture 通过
- **禁止事项**：禁止引入 point-to-point 转换逻辑；禁止在本任务实现资源表（属 T03）
- **建议执行模型**：Pro（核心数据模型，全工程契约）
- **需 Pro 复核的检查点**：`Node` 枚举变体与 R1.2 清单逐一对照；serde 兼容 `-f ir` 的 tag/rename 约定

### T03 资源表与 hash 去重
- **任务名称**：实现 `ir::resource`
- **优先级**：P1
- **依赖任务**：T02
- **目标**：按 SHA-256 内容 hash 去重的资源表 + 内联/外部两种 payload。
- **输入契约**：§04-3.4、R1.4、R3.2、Gap A11
- **输出产物**：`src/ir/resource.rs`、`tests/resource_test.rs`
- **涉及文件范围**：`src/ir/resource.rs`
- **边界条件与异常场景**：同内容二次 `insert` 返回 `(id, true)` 且不新增；`ResourceId` 取 hash 前 12 位，冲突时追加序号
- **验收标准**：`cargo test resource::dedup_by_hash` 通过；外部路径 + 内联两种 payload 均能反序列化
- **禁止事项**：禁止用文件名做去重键；禁止在流式 IR 中输出外部路径
- **建议执行模型**：Flash
- **需 Pro 复核的检查点**：hash 冲突策略；ResourceId 稳定性（影响 round-trip）

### T04 ConverterRegistry 与插件接口
- **任务名称**：实现 `registry` 模块
- **优先级**：P0
- **依赖任务**：T02, T03
- **目标**：落地 §04-4.1/4.2 的 Parser/Renderer trait 与注册表。
- **输入契约**：§04-4.1、§04-4.2、R1.7/R1.8、ADR-004
- **输出产物**：`src/registry.rs`、`tests/registry_test.rs`
- **涉及文件范围**：`src/registry.rs`
- **边界条件与异常场景**：重复注册同 format 返回错误或覆盖（需确定，见 Pro 复核）；`resolve_parser` 未命中返回 None
- **验收标准**：注册 mock Parser+Renderer 后 `--list-formats` 可见；`cargo test registry::engine_is_format_agnostic`（registry 无任何格式转换逻辑）
- **禁止事项**：禁止在 registry 中写具体格式转换逻辑；禁止 `as any` 反射
- **建议执行模型**：Pro（核心接口，决定全工程插件边界）
- **需 Pro 复核的检查点**：trait 签名（含 `ProgressCore`/`CancellationToken` 传参）、重复注册语义

### T05 进度内核 ProgressCore
- **任务名称**：实现单内核进度 + 单调守卫
- **优先级**：P0
- **依赖任务**：T01
- **目标**：落地 §04-4.3，`percent` 计算 + 单调守卫 + estimated 翻转。
- **输入契约**：§04-4.3、R4.2/R4.3/R4.4/R4.5、Gap C1/C4、ADR-003、Gap G1/G2
- **输出产物**：`src/progress/core.rs`、`tests/progress_test.rs`
- **涉及文件范围**：`src/progress/core.rs`
- **边界条件与异常场景**：权重和归一化；`total=None` 时 `heartbeat` 估算单调；从估算翻精确时 percent 不回退
- **验收标准**：`cargo test progress::monotonic_guard`、`progress::percent_formula`、`progress::estimated_flip` 均通过
- **禁止事项**：禁止在此模块感知 CLI/JSONL 输出形态（那是渲染器职责）
- **建议执行模型**：Pro（核心约束，§4 全部依赖它）
- **需 Pro 复核的检查点**：percent 公式实现、estimated 翻转与回退边界（C4）

---

## 阶段 1：进度渲染 / CLI / 嗅探 / IR 序列化

### T06 CLI 进度渲染器（`-progress`）
- **任务名称**：实现 key=value 进度输出到 stderr/pipe:N/文件
- **优先级**：P1
- **依赖任务**：T05
- **目标**：把 `ProgressSnapshot` 渲染为 §04-4.4 的 key=value 行，含全部必需字段。
- **输入契约**：§04-4.4、R4.6/R4.7/R4.8/R4.9/R4.10
- **输出产物**：`src/progress/cli.rs`
- **涉及文件范围**：`src/progress/cli.rs`
- **边界条件与异常场景**：`percent:None` 渲染为 `percent=N/A`；`total:None` → `total=N/A`；禁止输出 `frame`/`speed`/`out_time_ms`
- **验收标准**：单测断言输出含 `progress=`、`stage=`、`unit=`、`done=`、`total=`、`percent=`、`estimated=`、`throughput=`、`elapsed_ms=`；断言不含禁用字段
- **禁止事项**：禁止复用 JSONL 渲染器代码（保持职责单一，但不违反单内核——内核在 core）
- **建议执行模型**：Flash
- **需 Pro 复核的检查点**：字段拼写与需求逐字一致（`elapsed_ms`、`throughput`）

### T07 JSONL 集成进度渲染器
- **任务名称**：实现 0–100 整数 + 心跳的 JSONL 进度
- **优先级**：P1
- **依赖任务**：T05
- **目标**：把 `ProgressSnapshot` 渲染为 §04-9 的 `progress` 事件。
- **输入契约**：§04-9、R4.11、Gap C1
- **输出产物**：`src/progress/jsonl.rs`
- **涉及文件范围**：`src/progress/jsonl.rs`
- **边界条件与异常场景**：`percent:None` 用估算值替代（0–100 整数）；频率 ≥2Hz；percent 变化必发
- **验收标准**：单测断言 percent 恒为整数、单调不减、估算值打 `estimated:true`
- **禁止事项**：禁止输出 `N/A`；禁止 percent 回退
- **建议执行模型**：Flash
- **需 Pro 复核的检查点**：估算值替代策略与 core 的单调守卫一致性（C1）

### T08 FFmpeg 风格 CLI 参数解析
- **任务名称**：实现位置作用域参数解析
- **优先级**：P0
- **依赖任务**：T01
- **目标**：按 §2 语法解析全局/输入/输出选项与 `-i`/`-o`/`-f`/位置参数。
- **输入契约**：§2、R2.1–R2.6、Gap G3/G14/C2、ADR-006
- **输出产物**：`src/cli/parser.rs`、`tests/cli_parser_test.rs`
- **涉及文件范围**：`src/cli/parser.rs`
- **边界条件与异常场景**：`-o` 与位置参数同时出现 → 退出码 2；无输入/无输出 → 2；`-f` 位置作用域归属；多位置参数 → 2
- **验收标准**：`cargo test cli::parser` 覆盖上述互斥/作用域用例；`docmux -i a.md -o b.html c.html` 退出码 2
- **禁止事项**：禁止把解析结果直接耦合到执行（只产出 `ConversionPlan`）；禁止用 clap 的全局 `-f`（需手动实现位置作用域）
- **建议执行模型**：Pro（作用域语义复杂，易错）
- **需 Pro 复核的检查点**：`-f` 归属规则、`-o`/位置参数互斥判定、G14 选项分类清单

### T09 格式嗅探
- **任务名称**：实现 magic bytes + 启发式嗅探
- **优先级**：P1
- **依赖任务**：T04
- **目标**：落地 §04-7 的 `sniff_format`/`sniff_by_heuristic`。
- **输入契约**：§04-7、R2.7
- **输出产物**：`src/sniff.rs`、`tests/sniff_test.rs`
- **涉及文件范围**：`src/sniff.rs`
- **边界条件与异常场景**：zip 容器（`PK\x03\x04`）需二次判 docx/odt/epub；嗅探失败返回 None（上层报 unsupported_format）；显式 `-f` 跳过嗅探
- **验收标准**：`cargo test sniff::magic` 与 `sniff::heuristic`；`# heading` 识别为 markdown；`<!doctype html>` 识别为 html
- **禁止事项**：禁止嗅探逻辑依赖文件扩展名（管道无扩展名）
- **建议执行模型**：Flash
- **需 Pro 复核的检查点**：magic 表完整性与误判优先级

### T10 IR 线格式 round-trip 序列化
- **任务名称**：实现 `-f ir` 的规范化序列化/反序列化
- **优先级**：P1
- **依赖任务**：T02, T03
- **目标**：落地 §04-10 的 canonical JSON，保证 round-trip 等价。
- **输入契约**：§04-10、R3.1–R3.4、ADR-006
- **输出产物**：`src/ir/ser.rs`、`tests/ir_roundtrip_test.rs`
- **涉及文件范围**：`src/ir/ser.rs`
- **边界条件与异常场景**：确定性字节输出（键排序、无多余空格）；version 不匹配拒绝；外部资源路径差异 stderr 注明
- **验收标准**：`docmux -i a.md -f ir pipe:1 | docmux -f ir -i pipe:0 out.html` 语义等价（E2E#4）；`cargo test ir::roundtrip_byte_stable`
- **禁止事项**：禁止依赖 HashMap 迭代顺序（用 BTreeMap/稳定键序）
- **建议执行模型**：Flash
- **需 Pro 复核的检查点**：canonical 序列化的确定性保证、version 拒绝策略

---

## 阶段 2：一级原生格式

> 以下 T11–T20 均为「新增格式只需注册 Parser+Renderer」，实现统一遵循 §04-4.1 契约，每格式 1–2 文件。
> 统一验收基线：`--list-formats` 中 `parse_status=native`；E2E 冒烟 `docmux -i x.<ext> out.html` 不报 unsupported_format。

### T11 Markdown Parser + Renderer
- **优先级**：P0 | **依赖**：T04, T05 | **目标**：原生解析/渲染 Markdown 到 IR
- **输入契约**：§04-4.1、R6.1 | **输出**：`src/formats/markdown.rs`
- **边界/异常**：嵌套列表、围栏代码块（含语言）、引用块映射为 Paragraph+style；不支持 raw HTML 内嵌（记 lossy `inline_html`）
- **验收标准**：E2E#1（md→html）通过；`cargo test formats::markdown`
- **禁止事项**：禁止调用外部 pandoc；禁止引入 markdown 解析依赖前先 Pro 确认依赖许可
- **执行模型**：Flash | **Pro 复核**：lossy 字段清单（inline_html 等）

### T12 HTML Parser + Renderer
- **优先级**：P0 | **依赖**：T04, T05 | **目标**：解析/渲染 HTML
- **输入契约**：§04-4.1、R6.1 | **输出**：`src/formats/html.rs`
- **边界/异常**：`<h1>..<h6>`、`<ul>/<ol>`、`<table>`、`<pre><code>`、`<img>`；不执行 JS/CSS（记 lossy `css_js`）
- **验收标准**：E2E#1 输出为合法 HTML；`cargo test formats::html`
- **禁止事项**：禁止引入浏览器引擎；禁止执行脚本
- **执行模型**：Flash | **Pro 复核**：HTML 解析库选型（html5ever 等）

### T13 纯文本 Parser + Renderer
- **优先级**：P1 | **依赖**：T04 | **目标**：按段落/空行解析纯文本
- **输入契约**：§04-4.1、R6.1 | **输出**：`src/formats/plain.rs`
- **边界/异常**：换行符统一 `\n`；无元数据
- **验收标准**：`docmux -f txt -i a.txt out.html` 段落正确；`cargo test formats::plain`
- **执行模型**：Flash | **Pro 复核**：无

### T14 JSON/XML 结构化 Parser + Renderer
- **优先级**：P2 | **依赖**：T02 | **目标**：把 JSON/XML 结构映射为 IR（结构化表示）
- **输入契约**：§04-4.1、R6.1 | **输出**：`src/formats/structured.rs`
- **边界/异常**：约定 `{"root":[node,...]}` 映射；未知结构记 lossy `unknown_schema`
- **验收标准**：`cargo test formats::structured`；round-trip 保持结构
- **执行模型**：Flash | **Pro 复核**：结构化映射约定

### T15 DOCX Parser（原生 zip+xml）
- **优先级**：P1 | **依赖**：T03, T04 | **目标**：解 zip 读 `word/document.xml` 转 IR
- **输入契约**：§04-4.1、R6.1、Gap G5 | **输出**：`src/formats/docx.rs`
- **边界/异常**：段落/标题/表格/图片（媒体 rels→资源表）/脚注；页眉页脚暂不支持（记 lossy `header_footer`）
- **验收标准**：`docx→ir→md` E2E；`cargo test formats::docx`
- **执行模型**：Flash（较大，可拆）| **Pro 复核**：zip/xml 依赖选型与 lossy 范围
- **禁止事项**：禁止委托 LibreOffice 解析 docx（保持 native）

### T16 ODT Parser（原生 zip+xml）
- **优先级**：P2 | **依赖**：T03, T04 | **目标**：解 zip 读 `content.xml` 转 IR
- **输入契约**：§04-4.1、R6.1 | **输出**：`src/formats/odt.rs`
- **边界/异常**：表格/图片/列表；分栏（columns）记 lossy（E2E#3 用它演示 lossy）
- **验收标准**：E2E#3（odt→md）产生 `lossy_conversion` warning 且退出码 0；`cargo test formats::odt`
- **执行模型**：Flash | **Pro 复核**：lossy 字段（columns/footnote）与 E2E#3 对齐

### T17 RTF Parser（原生）
- **优先级**：P2 | **依赖**：T04 | **目标**：解析 RTF 控制字转 IR
- **输入契约**：§04-4.1、R6.1 | **输出**：`src/formats/rtf.rs`
- **边界/异常**：支持 `\b \i \ul \par` 基础集；不支持的高级组记 lossy `rtf_advanced`
- **验收标准**：`cargo test formats::rtf`
- **执行模型**：Flash | **Pro 复核**：RTF 子集范围声明

### T18 EPUB Parser（原生 zip+xml）
- **优先级**：P2 | **依赖**：T03, T04 | **目标**：解析 EPUB（OPF + XHTML）转 IR
- **输入契约**：§04-4.1、R6.1 | **输出**：`src/formats/epub.rs`
- **边界/异常**：spine 顺序串联章节；图片入资源表；DRM 加密记 lossy `drm`
- **验收标准**：`cargo test formats::epub`
- **执行模型**：Flash | **Pro 复核**：EPUB 章节合并语义

### T19 LaTeX Parser（原生）
- **优先级**：P2 | **依赖**：T04 | **目标**：解析 LaTeX 常用结构转 IR
- **输入契约**：§04-4.1、R6.1 | **输出**：`src/formats/latex.rs`
- **边界/异常**：`\section`、`\textbf`、`\begin{itemize}`、`\begin{equation}`、`\includegraphics`；不支持的自定义宏记 lossy `latex_macro`
- **验收标准**：`cargo test formats::latex`
- **执行模型**：Flash | **Pro 复核**：公式 `Formula` 映射、宏范围

### T20 reStructuredText Parser（原生）
- **优先级**：P2 | **依赖**：T04 | **目标**：解析 reST 常用结构转 IR
- **输入契约**：§04-4.1、R6.1 | **输出**：`src/formats/rst.rs`
- **边界/异常**：标题下划线、列表、指令（`.. code-block::`）、表格；扩展指令记 lossy `rst_directive`
- **验收标准**：`cargo test formats::rst`
- **执行模型**：Flash | **Pro 复核**：指令映射范围

---

## 阶段 3：后端委托 / 矩阵 / 错误 / 合并

### T21 BackendAdapter 框架
- **任务名称**：子进程委托协议 + 心跳 + 取消
- **优先级**：P0 | **依赖**：T04, T05
- **目标**：落地 §04-6 的 `BackendAdapter` trait 与 `delegate` 通用执行器。
- **输入契约**：§04-6、R6.2/R6.3/R4.9、ADR-005、ADR-011、Gap G7
- **输出产物**：`src/backend/adapter.rs`、`tests/backend_adapter_test.rs`
- **边界/异常**：子进程 stdout 被 `pipe` 捕获受限（Windows 沙箱 EPERM 边界）→ 用文件中转；心跳 ≤500ms；取消 kill→300ms 强杀
- **验收标准**：mock 子进程 E2E 断言 delegate 心跳与取消；`cargo test backend::adapter`
- **禁止事项**：禁止伪造进度数值（无法细粒度时 N/A + 心跳）
- **执行模型**：Pro（子进程生命周期/取消为安全关键）
- **需 Pro 复核的检查点**：Windows 子进程管道/进程树 kill 语义、心跳定时器精度

### T22 LibreOffice headless Adapter
- **优先级**：P1 | **依赖**：T21 | **目标**：委托 LibreOffice 处理二级格式（docx→pdf 等）
- **输入契约**：§04-6、R6.2、Gap G6 | **输出**：`src/backend/libreoffice.rs`
- **边界/异常**：`soffice` 不在 PATH → `detect` 失败，格式降级 unsupported；`--headless --convert-to`
- **验收标准**：E2E#2（docx→pdf delegate 心跳）与 E2E#6（estimated 百分比）
- **执行模型**：Flash | **Pro 复核**：LibreOffice 版本兼容与 profile 目录隔离

### T23 Pandoc Adapter
- **优先级**：P2 | **依赖**：T21 | **目标**：委托 Pandoc 处理补充格式
- **输入契约**：§04-6、R6.2 | **输出**：`src/backend/pandoc.rs`
- **边界/异常**：`pandoc` 不在 PATH → unsupported；`--to json` 转 IR 桥接
- **验收标准**：`cargo test backend::pandoc`
- **执行模型**：Flash | **Pro 复核**：Pandoc AST↔DocumentIR 映射保真度

### T24 格式矩阵 --list-formats / --capabilities
- **任务名称**：格式矩阵输出
- **优先级**：P1 | **依赖**：T04
- **目标**：落地 §04-4.2 的 `all_formats`/`capabilities` 与 §2 的两种输出。
- **输入契约**：R2.9/R2.10、R6.4/R6.5、Gap G9
- **输出产物**：`src/cli/list_formats.rs`
- **边界/异常**：`--human` 表格对齐；`unsupported` 含 reason；矩阵默认压缩、`--capabilities-verbose` 展开
- **验收标准**：`docmux --list-formats` 为合法 JSON；`--human` 含四列状态；`--capabilities json` 每项含 can_convert
- **执行模型**：Flash | **Pro 复核**：矩阵压缩策略（G9）
- **禁止事项**：禁止对 unsupported×unsupported 输出 `can_convert:true`

### T25 错误报告与 lossy/strict-lossy/dry-run
- **任务名称**：stderr 双格式错误输出 + 策略
- **优先级**：P0 | **依赖**：T01
- **目标**：落地 §04-8、R5.2–R5.5。
- **输入契约**：§04-8、R5.2/R5.3/R5.4/R5.5
- **输出产物**：`src/error/report.rs`
- **边界/异常**：`--error-json` 仅 JSON；`--strict-lossy` 将 lossy 升级退出码 8；`--dry-run` 不落盘
- **验收标准**：E2E#3 默认退出码 0 + warning JSON；加 `--strict-lossy` 退出码 8；`--dry-run` 无输出文件
- **执行模型**：Flash | **Pro 复核**：lossy→strict 升级判定点（parse 阶段 vs render 阶段）
- **禁止事项**：禁止静默成功但输出残缺

### T26 多输入合并与元数据冲突
- **任务名称**：多输入顺序串联 + 元数据合并
- **优先级**：P1 | **依赖**：T02
- **目标**：落地 §2.8 合并语义（ADR-010、Gap G4）。
- **输入契约**：R2.8、ADR-010、Gap G4 | **输出**：`src/engine/merge.rs`
- **边界/异常**：元数据冲突记 warning；资源 hash 合并去重；顺序保序
- **验收标准**：多输入 E2E 顺序正确 + 冲突 warning + 资源去重；`cargo test engine::merge`
- **执行模型**：Flash | **Pro 复核**：冲突判定与列表型字段合并规则

---

## 阶段 4：宿主集成

### T27 --integration jsonl 与输出通道隔离
- **任务名称**：JSONL 事件流 + 通道隔离
- **优先级**：P0 | **依赖**：T07, T08
- **目标**：落地 §04-9 事件协议、R7.2–R7.5/R7.7。
- **输入契约**：§04-9、R7.2/R7.3/R7.4/R7.5/R7.7、ADR-008
- **输出产物**：`src/integration/jsonl.rs`、`src/integration/channels.rs`
- **边界/异常**：stdout 专用事件流时文档输出到 stdout → 退出码 2；`--events pipe:N` 改道恢复 stdout 数据通道
- **验收标准**：E2E#5 解析事件序列；单测断言通道隔离退出码 2
- **执行模型**：Pro（协议契约 + 通道隔离安全关键）
- **需 Pro 复核的检查点**：事件字段 schema、`v:1` 版本、通道隔离判定

### T28 --serve IPC 服务
- **任务名称**：本地 IPC 长驻服务
- **优先级**：P1 | **依赖**：T27
- **目标**：落地 R7.8、ADR-009（socket + token + 多 job）。
- **输入契约**：R7.8、ADR-009、Gap G13 | **输出**：`src/integration/serve.rs`
- **边界/异常**：仅回环/Unix socket；token 写入 `--token-file`；连接无 token 拒绝；并发默认无共享缓存
- **验收标准**：`docmux --serve --socket tcp:127.0.0.1:0 --token-file t` 启动；带 token 连接可 submit/query/cancel
- **执行模型**：Pro（并发安全）| **需 Pro 复核**：并发模型与资源上限（ADR-009）

### T29 取消/超时
- **任务名称**：CancellationToken + 信号/超时处理
- **优先级**：P0 | **依赖**：T05, T21
- **目标**：落地 R7.6、ADR-011（≤500ms 取消，退出码 9）。
- **输入契约**：R7.6、ADR-011、Gap G7 | **输出**：`src/integration/cancel.rs`
- **边界/异常**：SIGTERM / stdin 关闭 / `--timeout-ms` 到时；子进程 kill→300ms 强杀
- **验收标准**：E2E#5 关 stdin 后 ≤500ms 收到 job_cancelled 且退出码 9；`cargo test integration::cancel`
- **执行模型**：Pro（时序/信号安全关键）| **需 Pro 复核**：跨平台信号（Windows 无 SIGTERM 语义，用 ctrl-c / stdin EOF）

---

## 阶段 5：测试 / 打包 / 绑定

### T30 E2E 测试套件（6 组用例）
- **任务名称**：6 组端到端验证
- **优先级**：P0 | **依赖**：全部核心任务
- **目标**：落地需求 §8.4 的 6 组 E2E。
- **输入契约**：R8.4、§8 交付物清单 | **输出**：`tests/e2e/*.sh`（或 PowerShell 等价）+ fixture
- **边界/异常**：用例逐条对应：①md→html 两阶段进度 ②docx→pdf delegate 心跳 ③odt→md lossy+strict ④管道 IR round-trip ⑤宿主集成取消 ⑥docx→pdf estimated 百分比
- **验收标准**：`cargo test --test e2e` 或 `tests/e2e/run_all.sh` 6 组全绿，断言见各用例需求原文
- **执行模型**：Pro（验收即交付）| **需 Pro 复核**：每条断言是否覆盖需求原文硬性约定
- **禁止事项**：禁止用 sleep 伪造进度；禁止跳过任何一组

### T31 静态二进制打包与 README
- **任务名称**：打包 + 文档
- **优先级**：P1 | **依赖**：T30
- **目标**：产出静态单二进制 + README（含边界说明）。
- **输入契约**：R8.1/R8.5、ADR-001 | **输出**：release 二进制、`README.md`
- **边界/异常**：README 写明 3 处边界（delegate 估算、serve 并发、三层策略语义）+ 依赖清单
- **验收标准**：`cargo build --release` 单文件可运行；README 含三处边界
- **执行模型**：Flash | **Pro 复核**：README 边界表述与实现一致

### T32 C ABI / Python wheel（阶段二，可选）
- **任务名称**：语言绑定
- **优先级**：P2 | **依赖**：T31
- **目标**：交付 C ABI（`docmux.h` + 库），Rust crate/Python wheel 后续。
- **输入契约**：R7.1-C、Gap G10、ADR-004 | **输出**：`cabi/` 目录
- **边界/异常**：ABI 版本号独立（`ABI=1`）；与 A/B 共用同一核心，禁止分叉
- **验收标准**：`cargo test cabi::smoke`
- **执行模型**：Pro（ABI 稳定）| **需 Pro 复核**：ABI 导出面
- **禁止事项**：禁止复制核心逻辑到绑定层
