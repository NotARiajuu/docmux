# 贡献指南

## 本地验证

```bash
node test/run-all.mjs
```

这一条命令会依次跑：契约单测（12）→ 六组 E2E → CLI 契约断言（19）→ IPC 服务用例，
全绿时末行打印 `ALL CHECKS PASSED`。CI 在 Linux / macOS / Windows × Node 20/22 上跑同一命令。

## 新增一种格式

不需要改引擎核心，两步：

1. 在 `src/formats/<format>.mjs` 里实现 `createXxxParser()` 与/或 `createXxxRenderer()`：

   ```js
   // Parser：bytes/text → DocumentIR
   export function createXxxParser() {
     return {
       name: 'xxx',
       parse(ctx) {           // ctx = { bytes, text, input, baseDir, format, options, report, check }
         ctx.report(0, 1);
         // ...
         return ir;           // 必须通过 validateIR()
       },
     };
   }

   // Renderer：DocumentIR → string | Buffer | { written: path }
   export function createXxxRenderer() {
     return {
       name: 'xxx',
       render(ctx) {          // ctx = { ir, format, options, report, check, addLossy, ... }
         ctx.report(0, ctx.ir.root.length);
         // ...
         return output;
       },
     };
   }
   ```

2. 在 `src/registry.mjs` 的 `FORMATS` 里登记该格式（名称、别名、扩展名、特性、已知 lossy 字段），
   然后在 `src/bootstrap.mjs` 里注册实例。

进度的两条硬约束：

- `report(done, total)` 的 `done` 必须单调不减；`total` 在能精确统计时给出，否则传 `null` 走估算。
- Parser 与 Renderer 都必须上报进度——不允许只给端到端一个百分比。

## 约定

- **零第三方依赖**：只用 `node:` 内置模块。新增依赖会被 CI 之外的人工评审拒绝。
- **不引入点对点直转**：任何 `A → B` 都必须经过 IR；需要版式保真时写 `BackendAdapter` 委托。
- **lossy 必须显式**：丢了什么就 `addLossy(code, fields, detail)` 记什么，禁止静默残缺。
- **错误必须映射到 0–9**：新增错误类型请复用现有 `ErrorKind`，或说明为何需要新退出码。
- 提交信息建议 `feat: ...` / `fix: ...` / `docs: ...` / `test: ...`。

## 提交 PR 前

- [ ] `node test/run-all.mjs` 全绿
- [ ] 新增/修改行为有对应断言
- [ ] 涉及用户可见变更时更新 `README.md` 与 `CHANGELOG.md`
- [ ] 没有把 `build/` 或临时脚本带进提交（`.gitignore` 已忽略）
