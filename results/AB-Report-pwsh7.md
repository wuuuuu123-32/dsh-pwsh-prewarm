# DeepSeek Harness 隔离 A/B 验收报告（pwsh.exe）

生成时间：2026-12-17T04:46:53.434Z · Node v24.21.0 · 总体结论：**全部通过**

## 1. 受控长任务 A/B（30 组，固定轮询 vs 事件驱动协调器）
- 可优化组「就绪 → 消费」P50 / P95：原版 **386.944 / 414.685 ms** → 优化后 **0.008 / 0.019 ms**（P95 降幅 **100%**，目标 ≥50%）
- 可优化组端到端交付 P50：原版 **512.699 ms** → 优化后 **123.321 ms**（降幅 **75.95%**）
- 必要等待组（5 组）无提前返回；失败与取消组（5 组）残留监听器：**0**

## 2. 短操作 A/B（3 类 × 100 次交替运行，原版 vs 一次性预热）
- 首次空池冷启动回退耗时：**431.647 ms**
- 总体（含未命中）P50 / P95：原版 **400.442 / 978.334 ms** → 优化后 **240.731 / 683.299 ms**
- 总体 P50 净节省：**159.711 ms**（目标 ≥150 ms）；P95 比值：**0.698**（目标 ≤1.10）
- 仅预热命中 P50 / P95：**240.731 / 683.308 ms**；命中率：**99.34%**（命中 299 / 未命中 2 / 预热浪费 1）
- 0ms 连续突发压力观测（10 次无间隔连发）：命中 5 / 回退 5，P50 / P95 = **76.905 / 419.982 ms**
- 分项 P50（原版 → 优化）：calc 359.907 → 63.718 ms；list 400.442 → 240.693 ms；match 551.666 → 389.879 ms

## 3. 双独立会话并发隔离
- 原版探针：`ENV=;LOC=C:\Users\123\AppData\Local\Temp\dsh-ab-suite-FwgCf2;FN=False`
- Session A 后续探针：`ENV=;LOC=C:\Users\123\AppData\Local\Temp\dsh-ab-suite-FwgCf2;FN=False`
- Session B 并发探针：`ENV=;LOC=C:\Users\123\AppData\Local\Temp\dsh-ab-suite-FwgCf2;FN=False`
- 结论：环境变量、工作目录与全局函数 0 泄漏。

## 4. 边界与语义等价性（13 项）
- `chinese_path`: PASS
- `space_path`: PASS
- `crlf_multiline`: PASS
- `lf_multiline`: PASS
- `pipeline`: PASS
- `nonzero_exit_7`: PASS
- `nonzero_cmdlet`: PASS
- `stderr_and_exit`: PASS
- `large_output_truncate`: PASS
- `timeout_kill`: PASS
- `abort_signal`: PASS
- `sandbox_fallback`: PASS
- `background_job_kill`: PASS

## 5. 混合负载与热关开关回退复测
- 关开关后空闲池剩余进程数：**0**
- 关开关后新调用路由：`path=fallback`, `fallbackReason=disabled`
- 在途任务正常完成，遥测汇总未记录任何命令、路径或输出原文。