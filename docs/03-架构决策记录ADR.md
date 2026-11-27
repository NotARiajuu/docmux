# docmux 架构决策记录（ADR）

> 每条 ADR 包含：背景、候选方案、决策、理由、权衡、影响范围、回滚条件。
> 「必须由 Pro 决策」与「可交给 Flash 执行」的边界在每条末尾标注。

---

## ADR-001 实现语言：Rust

- **背景**：需求 §8 要求「优先 Rust（静态单二进制、无运行时依赖、适合管道）；若 Python 须 uv+打包并说明生态优势」。
- **候选方案**：
  1. Rust（静态链接单二进制）
  2. Python + uv + PyInstaller/pex
- **决策**：选 Rust。
- **理由**：进度内核对时序与单调性敏感，需无 GIL 的精确控制；单二进制利于管道与子进程集成；`clap`/`serde`/`zip`/`quick-xml` 生态足以覆盖一级格式；无运行时依赖最契合「依赖可控且可分发」。
- **权衡**：开发速度慢于 Python，但关键路径（进度/取消/管道）的确定性收益更大。
- **影响范围**：全工程。模块契约（§04）以 Rust trait/struct 表达；C ABI（T32）为阶段二。
- **回滚条件**：若一级格式的 zip/xml 解析在 Rust 生态出现阻塞性缺口且两周无法缓解，则回退 Python + uv 方案（保留 §04 的语义契约不变，仅改实现语言）。
- **边界**：本决策由 Pro 决策；语言选定后的脚手架搭建（T01）可由 Flash 执行。

---

## ADR-002 转换路径：Hub-and-Spoke，禁止点对点

- **背景**：需求 §1 强制 `Input→Parser→DocumentIR→Renderer→Output`，禁止任意两格式直转。
- **候选方案**：
  1. Hub-and-Spoke（统一 IR）
  2. 点对点转换器矩阵
- **决策**：Hub-and-Spoke。
- **理由**：新增格式复杂度 O(1)（注册一对 Parser/Renderer）；IR 作为单一真源便于 lossy 追踪、资源去重、round-trip。
- **权衡**：单条转换路径需经 IR，极端保真场景（如 docx→pdf 版式）可能丢精度；由 BackendAdapter（ADR-005）兜底保真。
- **影响范围**：`engine::pipeline` 只接受 IR，不接受格式对。
- **回滚条件**：不适用（需求硬约束）。
- **边界**：架构约束由 Pro 定；pipeline 代码（T01）Flash 实现。

---

## ADR-003 进度内核：单实现 + 双渲染器

- **背景**：需求 §4.1 强制进度内核只实现一次，CLI 与集成共用，禁止双实现；差异仅在 N/A 的呈现。
- **候选方案**：
  1. 单内核输出 `percent: Option<u8>`，两个渲染器各自呈现
  2. 两套独立进度实现（被需求禁止）
- **决策**：方案 1。`ProgressCore` 产出 `Option<u8>`（None=N/A）；`CliProgressRenderer` 把 None 呈现为 `N/A`，`JsonlProgressRenderer` 把 None 用 `estimated=true` 的估算值替代（0–100 整数）。
- **理由**：满足单内核；N/A 差异下沉到渲染层，符合需求「差别仅在输出形态」。
- **权衡**：渲染器需各自实现 None 的替代逻辑；由单测断言差异（见 Gap C1）。
- **影响范围**：`progress::core` 不感知输出形态；渲染器实现细节不共享。
- **回滚条件**：若估算值替代逻辑导致集成端 percent 回退，改为在 core 内显式维护「集成形态单调值」缓存（仍单内核）。
- **边界**：内核接口由 Pro 定；两个渲染器（T06/T07）Flash 实现。

---

## ADR-004 插件协议：Rust trait + 静态注册表

- **背景**：需求 §1.7/§1.8 要求 Parser/Renderer 注册进 `ConverterRegistry`，新增格式不改核心。
- **候选方案**：
  1. Rust trait 对象 + 进程内静态注册
  2. 动态库 dlopen 插件（.so/.dll）
  3. 配置文件驱动
- **决策**：方案 1（进程内 trait 对象），预留方案 2 的 `abi` 边界（阶段二 C ABI）。
- **理由**：一级格式为内置功能，无需运行时动态加载带来的 ABI 稳定成本；trait 对象足够满足「注册即发现」；C ABI 在阶段二补充，不阻塞阶段一。
- **权衡**：新增内置格式需重新编译；动态加载的优势（热插拔）非当前需求。
- **影响范围**：`registry::ConverterRegistry`、`Plugin` trait（§04 契约）。
- **回滚条件**：若出现「第三方无需重编译接入」的硬需求，升级为 dlopen 插件并在 trait 上增加 `extern "C"` 稳定 ABI。
- **边界**：trait 签名由 Pro 定；具体格式 Parser/Renderer（T11–T20）Flash 实现。

---

## ADR-005 后端委托：子进程 + 受控协议（非进程内 FFI）

- **背景**：需求 §6.2 二级格式经 `BackendAdapter` 委托 LibreOffice/Pandoc 等；须遵守 IR 输出契约与 delegate 心跳。
- **候选方案**：
  1. 子进程 + JSONL 控制协议
  2. 进程内 FFI（C 库链接）
- **决策**：方案 1。
- **理由**：外部后端生命周期独立、崩溃隔离、取消可控（kill 进程树）；FFI 链接需精确版本绑定且易崩溃影响主进程。心跳与取消天然映射到子进程 IO。
- **权衡**：子进程启动开销 + 中间文件传输；换取稳定性与「受控」语义。
- **影响范围**：`backend::adapter`（T21）、`backend::libreoffice`（T22）、`backend::pandoc`（T23）。
- **回滚条件**：若性能瓶颈确认来自子进程启动（高频批量场景），引入长驻子进程池（daemon 模式）复用。
- **边界**：Adapter trait 与心跳契约由 Pro 定；具体后端适配 Flash 实现。

---

## ADR-006 IR 序列化：canonical JSON + version 字段 + 资源内联默认

- **背景**：需求 §3 要求 `-f ir` 规范化 UTF-8 JSON，schema 含 version/meta/resources/root，资源 base64 内联或外部路径二选一，round-trip 等价。
- **候选方案**：
  1. JSON（serde_json），字段名固定，资源默认 base64 内联
  2. 二进制（CBOR/bincode）
- **决策**：方案 1（canonical JSON，键按固定顺序，序列化前排序 map 键）。
- **理由**：需求明确要求 UTF-8 JSON，宿主/调试可读；canonical（确定性）保证 round-trip 字节稳定。
- **权衡**：base64 使体积约 +33%；外部路径模式（`resources[].external_path`）可避免大资源膨胀。
- **影响范围**：`ir::ser`（T10）、`ir::resource`（T03）。
- **回滚条件**：若大文档 IR 体积成为瓶颈，保留外部路径模式 + 可选 zstd 压缩扩展（`version` 升 2）。
- **边界**：schema 由 Pro 定；序列化实现 Flash。

---

## ADR-007 退出码：固定枚举 0–9，不扩展语义

- **背景**：需求 §5.1 规定稳定退出码 0–9。
- **候选方案**：
  1. 枚举 10 值，1:1 映射需求表
  2. 细分更多码（面向脚本）
- **决策**：方案 1，`ExitCode` repr(u8) 0–9；额外语义走 stderr JSON 的 `code` 字段（如 `parse_error`），不新增进程退出码。
- **理由**：需求固定 10 值；细分语义用结构化 `code`/`location` 表达，避免破坏脚本契约。
- **权衡**：进程码粒度粗，需依赖 JSON 行做精细判定。
- **影响范围**：`error::ExitCode`（T01）、`error::report`（T25）。
- **回滚条件**：不适用（需求硬约束）。
- **边界**：枚举由 Pro 定；报告格式化 Flash。

---

## ADR-008 事件协议版本：`v:1` + 未知字段忽略 + 破坏性变更升 v

- **背景**：需求 §7.4/§7.5。
- **候选方案**：
  1. 显式 `v` 字段 + 忽略未知字段
  2. 严格 schema 校验
- **决策**：方案 1。
- **理由**：向前兼容；宿主忽略未知字段；破坏性变更（删/改语义字段）升 `v`。
- **权衡**：无 schema 强校验，宿主需自行容错。
- **影响范围**：`integration::events`（T27）。
- **回滚条件**：不适用。
- **边界**：事件 schema 由 Pro 定；发射实现 Flash。

---

## ADR-009 serve 并发：默认无共享缓存、每 job 独立上下文

- **背景**：需求 §7.8 + 边界说明（serve 并发语义为实现取舍）。
- **候选方案**：
  1. 每 job 独立上下文、不共享解析缓存
  2. 进程级共享解析缓存 + LRU
- **决策**：方案 1（默认），保留 `--cache-dir` 显式磁盘缓存能力。
- **理由**：需求 §7.2 强调无状态可重入；共享缓存引入并发安全与内存上限复杂度，收益仅在高频同源重复解析。
- **权衡**：重复解析浪费；由显式 `--cache-dir` 覆盖。
- **影响范围**：`integration::serve`（T28）。
- **回滚条件**：若实测同源重复解析成为瓶颈，引入按 content-hash 的只读缓存（`--cache-dir` 启用）。
- **边界**：并发模型由 Pro 定；serve 实现 Flash 执行但需 Pro 复核并发安全。

---

## ADR-010 多输入合并：顺序串联 + 首输入元数据优先

- **背景**：需求 §2.8。
- **候选方案**：
  1. 顺序串联节点，元数据首输入优先，冲突 warning
  2. 元数据字典合并（后者覆盖）
- **决策**：方案 1。
- **理由**：需求明示「取第一个输入，冲突字段记 warning」；顺序串联保序。
- **权衡**：非首输入元数据被丢弃（仅 warning），符合需求。
- **影响范围**：`engine::merge`（T26）。
- **回滚条件**：不适用。
- **边界**：合并规则由 Pro 定；实现 Flash。

---

## ADR-011 取消模型：CancellationToken + 协作式检查点

- **背景**：需求 §7.6 取消 ≤500ms、退出码 9。
- **候选方案**：
  1. 协作式 token 检查点（每 N 个节点/每 delegate 轮询检查）+ 子进程强杀
  2. 信号驱动强制终止
- **决策**：方案 1。Parser/Renderer 在节点级检查 `CancellationToken`；delegate 子进程 poll + kill 树。
- **理由**：保证输出一致性（不在半写状态留下残缺文件）；500ms 由「检查点密度 ≤100ms + 子进程 kill 上限 300ms」保证。
- **权衡**：需要各 Parser/Renderer 显式接入 token；契约强制。
- **影响范围**：`integration::cancel`（T29）、所有 Parser/Renderer 签名。
- **回滚条件**：不适用（需求硬约束）。
- **边界**：token 接口由 Pro 定；各格式接入 Flash 实现。
