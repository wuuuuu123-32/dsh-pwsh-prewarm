# dsh-pwsh-prewarm

DeepSeek Harness（DSH）桌面标准版工具提速包：**一次性无状态 PowerShell 预热插件 + 工具选择与后台等待规则**。

## 核心能力

1. **Cordis 预热插件（`lib/index.js`）**：
   - 非破坏式包装 `ctx.shell.execute`，默认关闭（`enabled: false`），配置开启后才介入。
   - **严守单次一次性与边界隔离**：每个预热进程在执行用户的第一条命令前没有任何用户输入；收到一条命令并执行完立即自然退出销毁，绝不跨调用共享工作目录、环境变量、函数或模块状态。
   - **隔离池键**：按 `owner + cwd + envSig + identity + sandboxPolicy + executable` 六元组隔离空闲池；全局最多 2 个空闲进程、每键最多 1 个、空闲 15 秒自动回收。
   - **安全透传边界**：以下情况在**派发前**透明交回原生 `ctx.shell.execute`，绝不干扰沙箱和后台契约：
     - 开关关闭（`enabled: false`）；
     - 受限沙箱（`read-only` / `workspace-write` 等非 unconfined 模式）；
     - 携带 `stdin`；
     - 空池未命中（`pool_miss`，先用原执行器响应当前调用，并在该调用 `done` 后异步补充一个预热进程，避免争抢 CPU）。
   - **完整契约兼容（DSH 0.3.0-rc.3）**：预热命中返回标准 `ShellExecution` 句柄（`status`、`exitCode`、`signal`、`observed.{stdout,stderr}.readFrom`、`done`、`readOutput()`、`kill()`、`result()`，并兼容 `onExpiry: 'none' | 'kill'` 与 `danger-full-access` 沙箱结构）。
   - **隐私安全可观测**：仅在加载/卸载时向 `~/.dsh/logs/dsh-pwsh-prewarm.log` 追加脱敏汇总统计，严禁记录命令、路径、环境变量或输出原文。

2. **工具选择与等待提速规则（`rules/DSH-Tool-Speed-Rules.md`）**：
   - 纯读取、列文件、文本检索优先原生 `read` / `glob` / `grep`，跳过短 `pwsh` 进程往返；
   - 仅当存在明确可并行的后续工作时使用 `run_in_background: true`，依赖内置通知与一次性 `job_output(wait: true)` 收口，禁止 `Start-Sleep` 或高频空轮询。

## 双版本隔离 A/B 实测对比（PowerShell 5.1 vs PowerShell 7.7.1）

> 全部使用合成工作区（`os.tmpdir()` 下 100 个 2,000 行 JS 文件）跑完完整 5 组验收，零生产数据、零历史命令落盘。详细报告见 `results/AB-Report-ps51.md` 与 `results/AB-Report-pwsh7.md`。

| 指标 | Windows PowerShell 5.1 (`powershell.exe`) | PowerShell 7.7.1 (`pwsh.exe`) |
|---|---|---|
| 空池冷启动回退（`pool_miss`） | 287.22 ms | 431.647 ms |
| 组 1：长任务「就绪 → 消费」P95 降幅 | **100%**（417.849 → 0.019 ms） | **100%**（414.685 → 0.019 ms） |
| 组 1：长任务端到端 P50 降幅 | **75.91%**（515.383 → 124.173 ms） | **75.95%**（512.699 → 123.321 ms） |
| 组 2：短命令总体 P50（原版 → 预热） | **315.466 → 102.174 ms**（净省 **213.292 ms**） | **400.442 → 240.731 ms**（净省 **159.711 ms**） |
| 组 2：总体 P95 比值（目标 ≤1.10） | **0.551** | **0.698** |
| 组 2：`calc (1+1)` P50 | 268.719 → **39.06 ms** | 359.907 → **63.718 ms** |
| 组 2：`list (100 JS)` P50 | 322.243 → **102.174 ms** | 400.442 → **240.693 ms** |
| 组 2：`match (100×2k行)` P50 | 506.317 → **275.359 ms** | 551.666 → **389.879 ms** |
| 组 2：预热命中率 | **99.67%**（300/301） | **99.34%**（299/301） |
| 组 3：双会话并发状态隔离 | 0 泄漏 | 0 泄漏 |
| 组 4：13 项边界语义等价（中文路径/多行/退出码/截断/超时/取消/沙箱/后台） | 13/13 PASS | 13/13 PASS |
| 组 5：热关开关回退与在途完成 | PASS | PASS |

**结论参考**：`pwsh 7.7.1` 带来现代 PowerShell 语法（`&&`/`||`、三元表达式、原生 UTF-8 默认等），但冷启动比 PS 5.1 更重（431.6 ms 对 287.2 ms），搭配 `dsh-pwsh-prewarm` 预热可将空档内短调用延迟显著压回；而简单文件读取/枚举/检索应始终按规则走 DSH 原生 `read`/`glob`/`grep`（12 到 100 ms 级），避免启动任何 PowerShell 进程。

## 安装与接入桌面版 Profile

在 `C:\Users\123\.dsh\profiles\desktop\package.json` 的 `dependencies` 中添加：

```json
"dsh-pwsh-prewarm": "link:E:/dsh/config/dsh-pwsh-prewarm"
```

在 `C:\Users\123\.dsh\profiles\desktop\cordis.patch.yml` 末尾通过 `- insert:` 接入（默认推荐配置见 `cordis.patch.example.yml`）：

```yaml
- insert:
    - id: pwsh-prewarm
      name: dsh-pwsh-prewarm
      disabled: false
      config:
        enabled: true
        maxGlobal: 2
        maxPerKey: 1
        idleTtlMs: 15000
```

### 一键回退

将 `cordis.patch.yml` 中 `pwsh-prewarm` 的 `disabled: false` 改为 `disabled: true`（或删除整段 `- insert`）并重启 DSH 即可完全恢复原生 `ctx.shell.execute`。

## 验证命令

```powershell
# Cordis ShellExecution 契约单元测试
npm test

# 5 组隔离 A/B 全量验收（支持 --executable 指定 powershell.exe 或 pwsh.exe）
node bench/run-ab-suite.mjs
```

## License

MIT
