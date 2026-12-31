# Changelog

本文件记录 docmux 的可见变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.2.0] - 2026-12-31

### 文档兼容性

- RTF 按分组恢复格式，跳过字体表、元数据和隐藏内容，处理 Unicode、中文代码页和普通表格。导出保留列表文字和表格，图片使用占位文字并报告损失。
- 文本支持 UTF-8 和带 BOM 的 UTF-16 LE/BE。TXT、Markdown、HTML、RST 和 LaTeX 若不是有效的 UTF-8 且无 BOM，会尝试 GB18030。无标记的编码存在歧义。
- DOCX 修正多图关系编号、外部链接、制表符、中文标题和粗斜体组合。
- 按需解码文本，减少二进制文档的内存开销。文件先写入目标目录下的临时位置，完成后再替换。渲染失败、取消或严格模式拒绝输出时清理工作目录。

### 修复

- **委托后端取消延迟**：`BackendAdapter` 收到取消时不再等待 `taskkill /T` 返回，而是立即让 job 进入取消态、把进程树回收放到后台（150ms 后）。
  此前在负载较高的 Windows CI 上，`/T` 自身的阻塞会让 `job_cancelled` 延迟到 864ms，超出 500ms 契约。
- **serve 用例**：客户端 socket 增加 `error` 监听，避免服务端关闭时的 `ECONNRESET` 变成未捕获异常。

### 文档

- **重写 README**：改为面向首次接触者的叙述结构（是什么 / 为什么 / 30 秒上手 / 核心概念 / 速查表），
  补充与 pandoc·LibreOffice 的对比、Node.js 集成示例、锚点目录。
- **新增 [`README.en.md`](README.en.md)**：英文版，与中文版结构一一对应，顶部提供双语切换。

## [0.1.0] - 2026-11-27

首个可运行版本。

### 新增

- **Hub-and-Spoke 架构**：`Input → Parser → DocumentIR → Renderer → Output`，
  引擎只做格式路由、IR 生命周期与进度聚合（`src/engine/convert.mjs`），禁止点对点直转。
- **DocumentIR**：树状节点（段落 / 标题 / 列表 / 表格 / 图片 / 代码块 / 公式 / 脚注 / 分节符 / 页面布局）、
  文档元数据、按内容 hash 去重的资源表、来源格式标识、lossy 记录（`src/ir/*`）。
- **一级格式（内建 Parser + Renderer）**：Markdown、HTML、纯文本、JSON、XML、DOCX、ODT、RTF、EPUB、LaTeX、reStructuredText、IR。
- **IR 线格式 `-f ir`**：规范化 JSON（key 排序、资源按 hash 排序），支持 `--ir-resources external:<dir>`，
  `docmux -i in.docx -f ir pipe:1 | docmux -f ir -i pipe:0 out.pdf` 与直转字节等价。
- **CLI 契约**：FFmpeg 风格位置作用域（`-i` / `-o` / `-f`）、`pipe:0` / `pipe:1` / `-`、多输入串联、
  magic bytes 与内容嗅探、`--list-formats`（JSON / `--human`）、`--capabilities json`、`--dry-run`。
- **进度内核（单实现双形态）**：`ProgressCore` 一次实现，CLI 形态输出 `percent=N/A` + `estimated`，
  集成形态输出 0–100 整数；parse 与 render 两阶段都产生事件；单调不回退；delegate 阶段 ≥2Hz 心跳。
- **错误语义**：退出码 0–9 稳定映射；stderr 人类行 + 结构化 JSON 行（`--error-json` 仅 JSON）；
  lossy 默认 warning + 退出码 0，`--strict-lossy` 升级为 8。
- **三层格式策略**：内建 / 委托后端（`BackendAdapter`，LibreOffice、Pandoc 探测）/ 显式 `unsupported` 并给出原因。
- **宿主集成**：`--integration jsonl`（JSONL 事件流，`v:1`）、`--serve --socket unix|tcp`（一次性 token、
  auth/capabilities/submit/query/cancel）、stdio 关闭或 SIGTERM 即取消（退出码 9，实测 ≤500ms）。
- **测试**：契约单测 12 项、六组端到端用例、19 项 CLI 契约断言、IPC 服务用例。

### 已知边界

见 README §10：委托后端的百分比本质是估算；无 LibreOffice/Pandoc 时 PDF 与旧式二进制格式为 `unsupported`；
"支持所有格式" 指矩阵可发现 + 明确信号，不是字面意义上的任意两格式无损互转。
