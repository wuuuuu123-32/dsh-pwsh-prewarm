# 更新日志

## v0.1.0 — 2026-12-17

- 首发 v0.1.0：包含 Cordis 预热插件（支持 PowerShell 5.1 与 pwsh 7.7.1，契约测试 5/5 通过，双版本 5 组 A/B 验收全通过）及 DSH 工具选择/等待提速规则。

## v0.1.0 (2026-12-17)

- 新增 Cordis 插件 `dsh-pwsh-prewarm`（`name = 'dsh-pwsh-prewarm'`, `inject = ['shell']`），默认关闭（`enabled: false`），开启后以非破坏方式包装 `ctx.shell.execute`。
- 实现与 DSH 0.3.0-rc.3 `@deepseek-ai/dsh-shell` / `dsh-pwsh-local` / `dsh-pwsh-sandbox` 完全对齐的 `ShellExecution` 句柄契约：`status`、`exitCode`、`signal`、`observed.{stdout,stderr}.readFrom`、`done`、`readOutput()`、`kill()`、`result()`，并完整支持 `onExpiry: 'none' | 'kill'` 及 `danger-full-access` 沙箱结果标注。
- 严格遵循「每进程仅执行一条命令后自然退出」「隔离池键（owner/cwd/envSig/identity/sandboxPolicy/executable）」「空闲 TTL 回收与全局上限淘汰」「池外并发/受限沙箱/stdin 派发前透明透传」与「命令结束后异步补池避免 CPU 争抢」。
- 附带阶段 B/C.1 `DSH-Tool-Speed-Rules.md`、`cordis-contract.test.mjs` 合约测试与 5 组合成输入隔离 A/B 验收套件。
