# docmux 需求 Gap 与默认假设

> 说明：以下为需求覆盖检查发现的缺口、冲突、描述不清之处，以及为不阻塞推进而定的默认假设。
> 每条假设均以「【假设】」标注，可在后续 Pro 复核中升级为显式决策。
> 涉及需求引用用需求ID（R 系列）标注。

## 一、需求缺口（Gap）清单

| Gap ID | 涉及需求 | 缺口描述 | 影响 | 处理建议 |
|---|---|---|---|---|
| G1 | R4.3 | percent 公式要求 `Σ weight_i × done_i/total_i`，但未规定各 stage 的默认权重值（parse vs render vs delegate vs finalize 各占多少） | 权重分配不明确会导致不同实现进度曲线不一致 | 【假设】默认权重：parse=0.35, render=0.45, delegate=0.15, finalize=0.05；允许 `-progress-weight` 覆盖 |
| G2 | R4.4 | 「按阶段权重 + 时间估算」未给出估算函数具体形式 | estimated 百分比实现无约束 | 【假设】估算采用阶段权重线性内插到阶段上限 + 该阶段已耗时/预估总耗时（预估总耗时缺省 60s，可配置 `--estimate-duration-ms`） |
| G3 | R2.2 / R2.3 | 未规定「无输出目标」与「无输入」时的行为；也未规定 `-o -`（stdout）与位置参数 `-` 同时出现的判定 | 参数解析边界不清 | 【假设】无输出或无输入 → 退出码 2；`-o -` 与位置参数 `-` 视为冲突（同通道）→ 退出码 2 |
| G4 | R2.8 | 多输入「冲突字段记 warning」未定义「冲突」的判定粒度与合并规则 | 合并语义不精确 | 【假设】同名元数据字段值不同即冲突；非空值优先于空值；列表型字段（如 author）拼接去重；`title`/`language` 冲突时取首输入并记 warning |
| G5 | R6.1 | 一级「内建 IR 解析/渲染」中 DOCX/ODT/EPUB 是 ZIP 容器格式，但需求未明确「内建」是否允许直接依赖 zip/xml 解析库，还是必须零第三方依赖 | 影响依赖边界与「native」判定 | 【假设】「内建」指不经过外部进程（非 delegate），允许使用 Rust crate（zip/quick-xml/roxmltree 等）；仍标 `native` |
| G6 | R6.2 | 二级「受控外部后端」未指定具体后端清单、版本、发现顺序、降级策略 | 委托行为不可复现 | 【假设】优先 LibreOffice headless（docx/odt/doc/ppt/xls/pdf/djvu/xps/wpd），其次 Pandoc（部分），版本不 pin 但记录在 `--list-formats` 的 backend 元信息；检测失败 → 该格式降级为 `unsupported`（标原因） |
| G7 | R7.6 | 「SIGTERM 取消须 ≤500ms」但 delegate 子进程可能阻塞于系统调用，无法保证子进程立即退出 | 时间上限可能超限 | 【假设】取消路径：先向子进程发 kill，超时 300ms 后强杀；500ms 指主进程发出 job_cancelled 的响应时间，子进程清理异步化 |
| G8 | R7.7 | `pipe:N` 中 N≥3 的 FD 在 Windows 上无原生 FD 语义（Windows 无 pipe:N 文件描述符约定） | 跨平台行为不一致 | 【假设】Windows 下 `pipe:N` 优先映射到命名管道 `\\.\pipe\docmux-fd-N`；如宿主不支持则报用法错误退出码 2 并给出说明 |
| G9 | R2.10 / R6 | `--capabilities` 矩阵大小 N×N 未设上限；冷门格式全互转会产生巨型矩阵与误导 | 输出膨胀 | 【假设】`--capabilities` 默认只输出「已知可转 + 已知不可转（含 reason）」两类；`unsupported`×`unsupported` 压缩为一条摘要，可用 `--capabilities-verbose` 展开全矩阵 |
| G10 | R7.1-C | 语言绑定（Rust crate / C ABI / Python wheel）未定义优先级与交付时间点 | 范围不确定 | 【假设】阶段二（可选）交付 C ABI（`docmux.h` + 静态/动态库），Rust crate 与 Python wheel 后续；阶段一仅 A/B 两种接入 |
| G11 | R3.2 | 外部资源路径引用未规定基准目录（相对 IR 文件 / 相对 cwd / 相对 job 目录） | round-trip 资源解析可能不一致 | 【假设】外部路径相对 IR 文件所在目录解析；管道流（无文件）中禁止外部路径，必须 base64 内联 |
| G12 | R4.9 | delegate「无细粒度进度」与「可细粒度」的判定阈值未定义 | 何时 N/A、何时给数值不明确 | 【假设】backend 无法提供 done/total 时即 N/A；backend 通过 JSONL 上报数值时则使用数值 |
| G13 | R7.8 | serve 模式多 job 并发：是否共享解析缓存、内存上限——需求已列为「实现取舍须 README 写明」，故为明确的开放项而非缺陷 | 见边界 | 【假设】默认不共享解析缓存（无状态优先）；每 job 独立进程内上下文，内存上限由 `--serve-max-jobs`（默认 4）与 `--serve-max-mem-mb`（默认 512）控制；README 写明 |
| G14 | R2.1 | 全局选项 vs 输入选项 vs 输出选项的完整清单未列（只举例了 `-f`、`-progress`、`--strict-lossy`） | 部分选项归类不明 | 【假设】选项分类规则：改变整体行为的为全局（`-progress`、`--no-progress`、`--strict-lossy`、`--dry-run`、`--error-json`、`--timeout-ms`、`--integration`、`--events`、`--serve`、`--socket`、`--token-file`、`--cache-dir`）；`-f` 为位置作用域；其余格式专属选项（如解析/渲染选项）位置作用域 |

## 二、冲突/歧义清单

| Gap ID | 涉及需求 | 冲突/歧义 | 处理建议 |
|---|---|---|---|
| C1 | R4.1 ↔ R4.11 | 单一进度内核 vs 两形态「CLI 保留 N/A、集成禁 N/A」看似双实现 | 内核产出 `percent: Option<u8>` 统一值，两个渲染器各自决定如何表达 None（CLI→`N/A`，集成→估算值），故仍单内核，不构成双实现；需在测试中断言差异 |
| C2 | R2.2 ↔ R2.3 | 「输出为最后位置参数」与「`-o` 等价」在多个位置参数时冲突 | 【假设】位置参数最多 1 个作为输出；>1 个非 `-i` 参数 → 退出码 2 |
| C3 | R6.1 ↔ R6.2 | 同一格式可能既「内建」又可「委托」（如 pdf 既可能 native 库也可 backend） | 【假设】一个格式的 parse_status 取「优先级最高且当前可用」的策略并标注来源；可用 `--backend-preference` 覆盖（默认 native 优先于 backend） |
| C4 | R4.5 ↔ R4.9 | 「percent 不得回退」与「delegate 阶段允许 N/A」在 CLI 形态下可能并存 | 【假设】N/A 不代表回退；从 N/A 进入有数值时，数值必须 ≥ 此前最后一次非 N/A 值 |
| C5 | R5.1 ↔ R7.6 | 取消退出码 9，但 serve 模式下取消的是单个 job 而非进程 | 【假设】单 job 取消在事件流发 `job_cancelled`（无进程退出码）；进程级退出码 9 仅用于 stdio 单 job 模式被取消 |

## 三、信息缺失处的默认假设汇总

| # | 假设内容 | 涉及需求 | 标注 |
|---|---|---|---|
| A1 | 默认 stage 权重 parse=0.35 / render=0.45 / delegate=0.15 / finalize=0.05 | R4.3 | 【假设】 |
| A2 | 估算进度：阶段内线性插值 + `--estimate-duration-ms`（默认 60000） | R4.4 | 【假设】 |
| A3 | 无输入或无输出 → 退出码 2 | R2.2 | 【假设】 |
| A4 | 元数据冲突 = 同名字段值不同；非空优先；列表拼接去重；title/language 取首输入 | R2.8 | 【假设】 |
| A5 | 「native」允许直接依赖 zip/xml Rust crate，不经过外部进程 | R6.1 | 【假设】 |
| A6 | 二级后端：LibreOffice 优先、Pandoc 次之；不可用降级 unsupported 标原因 | R6.2 | 【假设】 |
| A7 | 取消：子进程 kill → 300ms 后强杀；500ms 为响应时限 | R7.6 | 【假设】 |
| A8 | Windows `pipe:N` → 命名管道映射，失败报用法错误 | R7.7 | 【假设】 |
| A9 | `--capabilities` 默认压缩矩阵，`--capabilities-verbose` 展开 | R2.10 | 【假设】 |
| A10 | 语言绑定阶段二仅 C ABI，Rust crate/Python wheel 后续 | R7.1 | 【假设】 |
| A11 | 外部资源路径相对 IR 文件解析；流式 IR 禁外部路径 | R3.2 | 【假设】 |
| A12 | serve 默认不共享解析缓存；`--serve-max-jobs=4`、`--serve-max-mem-mb=512` | R7.8 | 【假设】 |
| A13 | 全局/位置作用域选项分类清单见 G14 | R2.1 | 【假设】 |

## 四、明确不处理的开放项（转为 README 边界说明）

- delegate 百分比本质为估算（`estimated:true` 为诚实标注）。
- serve 模式并发语义（缓存共享、内存上限）为「实现取舍」，README 写明。
- 「支持所有格式」= 矩阵可发现 + 明确 unsupported，非字面全互转。
