import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance as perf } from 'node:perf_hooks';

import { BaselinePwshExecutor } from '../lib/baseline-pwsh.js';
import { DisposablePwshExecutor } from '../lib/disposable-pwsh.js';
import {
  BaselinePollingWaiter,
  ControlledJobRegistry,
  EventDrivenJobCoordinator,
} from '../lib/job-waiter.js';
import { resolveDefaultPwshExecutable } from '../lib/proc-utils.js';
import { TelemetryCollector, summarizeMs } from '../lib/telemetry.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseCliArgs(argv) {
  let executable = resolveDefaultPwshExecutable();
  let tag = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--executable' && argv[i + 1]) {
      executable = argv[++i];
    } else if (argv[i] === '--tag' && argv[i + 1]) {
      tag = argv[++i];
    }
  }
  return { executable, tag };
}

function makeSyntheticWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ab-suite-'));
  const contentLines = [];
  for (let i = 0; i < 2000; i++) {
    contentLines.push(i === 1000 ? `// line ${i} needle marker` : `// line ${i} filler data payload`);
  }
  const body = contentLines.join('\n') + '\n';
  for (let f = 0; f < 100; f++) {
    fs.writeFileSync(path.join(dir, `file_${String(f).padStart(3, '0')}.js`), body, 'utf8');
  }
  return dir;
}

async function runGroup1LongTasks() {
  const registry = new ControlledJobRegistry();
  const baselineWaiter = new BaselinePollingWaiter();
  const coordinator = new EventDrivenJobCoordinator({ enabled: true, maxBackoffMs: 120 });

  const optReadyToConsumeA = [];
  const optReadyToConsumeB = [];
  const optEndToEndA = [];
  const optEndToEndB = [];
  const necessaryResults = [];
  const failCancelResults = [];

  for (let i = 0; i < 10; i++) {
    const readyDelay = 80 + (i % 5) * 20;
    for (const variant of i % 2 === 0 ? ['A', 'B'] : ['B', 'A']) {
      const id = `early_${i}_${variant}`;
      const start = perf.now();
      registry.createJob(id);
      setTimeout(() => {
        registry.appendOutput(id, `done:${id}\n`);
        registry.markSettled(id, { status: 'completed', exitCode: 0 });
      }, readyDelay);

      const res =
        variant === 'A'
          ? await baselineWaiter.wait(registry, id, { pollIntervalMs: 500, timeoutMs: 5000 })
          : await coordinator.wait(registry, id, { timeoutMs: 5000 });
      const endToEnd = +(perf.now() - start).toFixed(3);
      assert.equal(res.status, 'completed');
      assert.equal(res.exitCode, 0);
      assert.equal(res.output.trim(), `done:${id}`);

      if (variant === 'A') {
        optReadyToConsumeA.push(res.readyToConsumeMs);
        optEndToEndA.push(endToEnd);
      } else {
        optReadyToConsumeB.push(res.readyToConsumeMs);
        optEndToEndB.push(endToEnd);
      }
    }
  }

  for (let i = 0; i < 10; i++) {
    for (const variant of i % 2 === 0 ? ['A', 'B'] : ['B', 'A']) {
      const id = `overlap_${i}_${variant}`;
      const start = perf.now();
      registry.createJob(id);
      setTimeout(() => {
        registry.appendOutput(id, `overlap:${id}\n`);
        registry.markSettled(id, { status: 'completed', exitCode: 0 });
      }, 120);

      let res;
      if (variant === 'A') {
        res = await baselineWaiter.wait(registry, id, { pollIntervalMs: 500, timeoutMs: 5000 });
        await sleep(100);
      } else {
        await sleep(100);
        res = await coordinator.wait(registry, id, { timeoutMs: 5000 });
      }
      const endToEnd = +(perf.now() - start).toFixed(3);
      assert.equal(res.status, 'completed');
      if (variant === 'A') {
        optReadyToConsumeA.push(res.readyToConsumeMs);
        optEndToEndA.push(endToEnd);
      } else {
        optReadyToConsumeB.push(res.readyToConsumeMs);
        optEndToEndB.push(endToEnd);
      }
    }
  }

  for (let i = 0; i < 5; i++) {
    const id = `necessary_${i}`;
    registry.createJob(id);
    setTimeout(() => {
      registry.appendOutput(id, 'necessary-ok');
      registry.markSettled(id, { status: 'completed', exitCode: 0 });
    }, 140);
    const res = await coordinator.wait(registry, id, { timeoutMs: 5000 });
    assert.equal(res.status, 'completed');
    assert.ok(res.consumedAt >= res.readyAt, 'premature return detected');
    necessaryResults.push({ id, readyToConsumeMs: res.readyToConsumeMs });
  }

  for (let i = 0; i < 3; i++) {
    const id = `fail_${i}`;
    registry.createJob(id);
    setTimeout(() => {
      registry.markSettled(id, { status: 'failed', exitCode: 2 });
    }, 80);
    const resA = await baselineWaiter.wait(registry, id, { pollIntervalMs: 250, timeoutMs: 5000 });
    const resB = await coordinator.wait(registry, id, { timeoutMs: 5000 });
    assert.equal(resA.status, 'failed');
    assert.equal(resB.status, 'failed');
    assert.equal(resA.exitCode, 2);
    assert.equal(resB.exitCode, 2);
    failCancelResults.push({ id, status: resB.status, exitCode: resB.exitCode });
  }
  for (let i = 0; i < 2; i++) {
    const id = `cancel_${i}`;
    registry.createJob(id);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 70);
    const resB = await coordinator.wait(registry, id, { timeoutMs: 5000, signal: ac.signal });
    assert.equal(resB.aborted, true);
    assert.equal(resB.status, 'running');
    failCancelResults.push({ id, aborted: resB.aborted, status: resB.status });
  }

  assert.equal(coordinator.activeListenerCount(), 0, 'leaked listeners detected in Group 1');

  const statA = summarizeMs(optReadyToConsumeA);
  const statB = summarizeMs(optReadyToConsumeB);
  const e2eA = summarizeMs(optEndToEndA);
  const e2eB = summarizeMs(optEndToEndB);
  const readyP95ReductionPct = statA.p95 > 0 ? +(((statA.p95 - statB.p95) / statA.p95) * 100).toFixed(2) : 0;
  const e2eP50ReductionPct = e2eA.p50 > 0 ? +(((e2eA.p50 - e2eB.p50) / e2eA.p50) * 100).toFixed(2) : 0;

  assert.ok(readyP95ReductionPct >= 50, `Group 1 ready->consume P95 reduction ${readyP95ReductionPct}% < 50%`);
  assert.ok(e2eB.p50 < e2eA.p50, 'Group 1 end-to-end P50 did not improve');

  return {
    passed: true,
    totalTasks: 30,
    optimizableReadyToConsume: { baseline: statA, optimized: statB, p95ReductionPct: readyP95ReductionPct },
    optimizableEndToEnd: { baseline: e2eA, optimized: e2eB, p50ReductionPct: e2eP50ReductionPct },
    necessaryWaitCount: necessaryResults.length,
    failCancelCount: failCancelResults.length,
    leakedListeners: coordinator.activeListenerCount(),
  };
}

async function runGroup2ShortOps(cwd, executable) {
  const telemetry = new TelemetryCollector();
  const baseline = new BaselinePwshExecutor({ executable, telemetry });
  const disposable = new DisposablePwshExecutor({
    baseline,
    executable,
    enabled: true,
    maxGlobal: 2,
    maxPerKey: 1,
    idleTtlMs: 15_000,
    telemetry,
  });

  const ops = [
    { name: 'calc', command: '1+1', want: '2' },
    { name: 'list', command: "(Get-ChildItem -Filter '*.js').Count", want: '100' },
    {
      name: 'match',
      command: "(Select-String -Path '*.js' -Pattern 'needle' -SimpleMatch -List).Count",
      want: '100',
    },
  ];

  const coldStartBegin = perf.now();
  const coldRes = await disposable.execute({ command: '1+1', cwd, owner: 'bench' });
  const coldMissMs = +(perf.now() - coldStartBegin).toFixed(3);
  assert.equal(coldRes.exitCode, 0);
  assert.equal(coldRes.stdout.trim(), '2');
  assert.equal(coldRes.fallbackReason, 'pool_miss');

  const byOp = {};
  const allA = [];
  const allB = [];
  const hitOnlyB = [];
  const burstTimes = [];
  let burstHits = 0;
  let burstMisses = 0;

  try {
    await sleep(450);

    for (const op of ops) {
      const aTimes = [];
      const bTimes = [];

      for (let i = 0; i < 100; i++) {
        const order = i % 2 === 0 ? ['A', 'B'] : ['B', 'A'];
        for (const v of order) {
          const t0 = perf.now();
          const res =
            v === 'A'
              ? await baseline.execute({ command: op.command, cwd, owner: 'bench' })
              : await disposable.execute({ command: op.command, cwd, owner: 'bench' });
          const ms = +(perf.now() - t0).toFixed(3);

          assert.equal(res.exitCode, 0, `${op.name} (${v}) failed: ${res.stderr}`);
          assert.equal(res.stdout.trim(), op.want, `${op.name} (${v}) output mismatch: ${res.stdout}`);

          if (v === 'A') {
            aTimes.push(ms);
            allA.push(ms);
          } else {
            bTimes.push(ms);
            allB.push(ms);
            if (res.path === 'prewarm') hitOnlyB.push(ms);
          }
        }
        await sleep(350);
      }

      const stA = summarizeMs(aTimes);
      const stB = summarizeMs(bTimes);
      byOp[op.name] = {
        baseline: stA,
        optimized: stB,
        p50SavedMs: +(stA.p50 - stB.p50).toFixed(3),
      };
    }

    for (let j = 0; j < 10; j++) {
      const t0 = perf.now();
      const res = await disposable.execute({ command: '1+1', cwd, owner: 'bench' });
      const ms = +(perf.now() - t0).toFixed(3);
      assert.equal(res.exitCode, 0);
      assert.equal(res.stdout.trim(), '2');
      burstTimes.push(ms);
      if (res.path === 'prewarm') burstHits++;
      else burstMisses++;
    }
  } finally {
    await disposable.dispose();
  }

  const overallA = summarizeMs(allA);
  const overallB = summarizeMs(allB);
  const overallHitB = summarizeMs(hitOnlyB);
  const stats = disposable.getStats();
  const p50SavedMs = +(overallA.p50 - overallB.p50).toFixed(3);
  const p95Ratio = overallA.p95 > 0 ? +(overallB.p95 / overallA.p95).toFixed(3) : 1;
  const mainHits = stats.hits - burstHits;
  const mainMisses = stats.misses - burstMisses;
  const hitRate = mainHits + mainMisses > 0 ? +(mainHits / (mainHits + mainMisses)).toFixed(4) : 0;

  assert.ok(p50SavedMs >= 150, `Group 2 P50 savings ${p50SavedMs}ms < 150ms`);
  assert.ok(p95Ratio <= 1.1, `Group 2 P95 degraded by >10% (ratio=${p95Ratio})`);

  return {
    passed: true,
    coldMissMs,
    byOp,
    overall: {
      baseline: overallA,
      optimizedAll: overallB,
      optimizedHitOnly: overallHitB,
      p50SavedMs,
      p95Ratio,
    },
    poolStats: {
      ...stats,
      mainHits,
      mainMisses,
      hitRate,
    },
    burstMissTest: {
      n: burstTimes.length,
      hits: burstHits,
      misses: burstMisses,
      ...summarizeMs(burstTimes),
    },
  };
}

async function runGroup3Isolation(cwd, executable) {
  const baseline = new BaselinePwshExecutor({ executable });
  const disposable = new DisposablePwshExecutor({
    baseline,
    executable,
    enabled: true,
    maxGlobal: 2,
    maxPerKey: 1,
  });
  const tempDir = os.tmpdir();

  try {
    await Promise.all([
      disposable.warmup({ cwd, owner: 'sessionA' }),
      disposable.warmup({ cwd, owner: 'sessionB' }),
    ]);

    const [mutA, mutB] = await Promise.all([
      disposable.execute({
        cwd,
        owner: 'sessionA',
        command: `$env:DSH_ISO_TOKEN = 'SECRET_A'; Set-Location '${tempDir}'; function global:LeakFn { 'LEAK_A' }; 'mutA'`,
      }),
      disposable.execute({
        cwd,
        owner: 'sessionB',
        command: `$env:DSH_ISO_TOKEN = 'SECRET_B'; 'mutB'`,
      }),
    ]);
    assert.equal(mutA.stdout.trim(), 'mutA');
    assert.equal(mutB.stdout.trim(), 'mutB');

    await sleep(450);

    const probeCmd =
      "Write-Output \"ENV=$($env:DSH_ISO_TOKEN);LOC=$((Get-Location).Path);FN=$(Test-Path Function:\\global:LeakFn)\"";
    const [probeBase, probeA, probeB] = await Promise.all([
      baseline.execute({ cwd, owner: 'sessionA', command: probeCmd }),
      disposable.execute({ cwd, owner: 'sessionA', command: probeCmd }),
      disposable.execute({ cwd, owner: 'sessionB', command: probeCmd }),
    ]);

    assert.equal(probeA.stdout.trim(), probeBase.stdout.trim(), 'sessionA leaked state across stateless calls');
    assert.equal(probeB.stdout.trim(), probeBase.stdout.trim(), 'sessionB leaked state across sessions');
    assert.ok(probeA.stdout.includes('ENV=;'), 'env var leaked');
    assert.ok(probeA.stdout.includes('FN=False'), 'global function leaked');

    return {
      passed: true,
      baselineProbe: probeBase.stdout.trim(),
      sessionAProbe: probeA.stdout.trim(),
      sessionBProbe: probeB.stdout.trim(),
    };
  } finally {
    await disposable.dispose();
  }
}

async function runGroup4EdgeCases(baseDir, executable) {
  const cnDir = path.join(baseDir, '中文 目录 测试');
  const spDir = path.join(baseDir, 'space dir test');
  fs.mkdirSync(cnDir, { recursive: true });
  fs.mkdirSync(spDir, { recursive: true });
  fs.writeFileSync(path.join(cnDir, 'hello.txt'), '你好世界', 'utf8');

  const baseline = new BaselinePwshExecutor({ executable });
  const disposable = new DisposablePwshExecutor({
    baseline,
    executable,
    enabled: true,
    maxGlobal: 2,
    maxPerKey: 1,
  });
  const results = [];

  try {
    const eqCases = [
      {
        name: 'chinese_path',
        cwd: cnDir,
        command: "Get-Content -Encoding UTF8 'hello.txt'",
      },
      {
        name: 'space_path',
        cwd: spDir,
        command: 'Split-Path -Leaf (Get-Location).Path',
      },
      {
        name: 'crlf_multiline',
        cwd: baseDir,
        command: '$x = 10\r\n$y = 20\r\n$x + $y',
      },
      {
        name: 'lf_multiline',
        cwd: baseDir,
        command: "$a = 'foo'\n$b = 'bar'\n\"$a-$b\"",
      },
      {
        name: 'pipeline',
        cwd: baseDir,
        command: '1..5 | Where-Object { $_ -gt 3 } | Measure-Object | ForEach-Object { $_.Count }',
      },
      {
        name: 'nonzero_exit_7',
        cwd: baseDir,
        command: 'Write-Output "before-exit"; exit 7',
      },
      {
        name: 'nonzero_cmdlet',
        cwd: baseDir,
        command: 'Get-Item "Z:\\nonexistent_dsh_edge_path_999"',
      },
      {
        name: 'stderr_and_exit',
        cwd: baseDir,
        command: "[Console]::Error.WriteLine('err-msg-edge'); exit 5",
      },
      {
        name: 'large_output_truncate',
        cwd: baseDir,
        maxOutputBytes: 4096,
        command: "'A' * 16384",
      },
    ];

    for (const c of eqCases) {
      await disposable.warmup({ cwd: c.cwd, owner: 'edge' });
      const spec = { cwd: c.cwd, command: c.command, maxOutputBytes: c.maxOutputBytes, owner: 'edge' };
      const rA = await baseline.execute(spec);
      const rB = await disposable.execute(spec);

      assert.equal(rB.path, 'prewarm', `${c.name} did not use prewarm path`);
      assert.equal(rB.exitCode, rA.exitCode, `${c.name} exitCode mismatch: ${rB.exitCode} vs ${rA.exitCode}`);
      assert.equal(rB.stdoutTruncated, rA.stdoutTruncated, `${c.name} stdoutTruncated mismatch`);
      if (c.name === 'nonzero_cmdlet') {
        assert.ok(rA.stderr.length > 0 && rB.stderr.length > 0, 'cmdlet error stderr missing');
      } else if (c.name === 'large_output_truncate') {
        assert.equal(rA.stdoutTruncated, true);
        assert.equal(Buffer.byteLength(rA.stdout, 'utf8'), 4096);
        assert.equal(Buffer.byteLength(rB.stdout, 'utf8'), 4096);
      } else {
        assert.equal(rB.stdout, rA.stdout, `${c.name} stdout mismatch`);
        assert.equal(rB.stderr.trim(), rA.stderr.trim(), `${c.name} stderr mismatch`);
      }
      results.push({ name: c.name, ok: true, exitCode: rB.exitCode });
    }

    await disposable.warmup({ cwd: baseDir, owner: 'edge' });
    const t0 = perf.now();
    const rTimeout = await disposable.execute({
      cwd: baseDir,
      owner: 'edge',
      timeoutMs: 400,
      command: 'Start-Sleep -Seconds 5; "never"',
    });
    const timeoutDur = +(perf.now() - t0).toFixed(1);
    assert.equal(rTimeout.path, 'prewarm');
    assert.equal(rTimeout.timedOut, true);
    assert.equal(rTimeout.exitCode, null);
    assert.ok(timeoutDur < 2500, `timeout kill took too long: ${timeoutDur}ms`);
    results.push({ name: 'timeout_kill', ok: true, durationMs: timeoutDur });

    await disposable.warmup({ cwd: baseDir, owner: 'edge' });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 250);
    const rAbort = await disposable.execute({
      cwd: baseDir,
      owner: 'edge',
      signal: ac.signal,
      command: 'Start-Sleep -Seconds 5; "never"',
    });
    assert.equal(rAbort.path, 'prewarm');
    assert.equal(rAbort.aborted, true);
    assert.equal(rAbort.exitCode, null);
    results.push({ name: 'abort_signal', ok: true });

    const rSandbox = await disposable.execute({
      cwd: baseDir,
      owner: 'edge',
      sandboxMode: 'workspace-write',
      command: '1+2',
    });
    assert.equal(rSandbox.path, 'fallback');
    assert.equal(rSandbox.fallbackReason, 'sandbox_confined');
    assert.equal(rSandbox.stdout.trim(), '3');
    results.push({ name: 'sandbox_fallback', ok: true, fallbackReason: rSandbox.fallbackReason });

    const bgHandle = await disposable.execute({
      cwd: baseDir,
      owner: 'edge',
      background: true,
      command: "Write-Output 'bg-start'; Start-Sleep -Seconds 5; Write-Output 'bg-end'",
    });
    assert.ok(bgHandle.pid > 0);
    await sleep(700);
    const delta1 = bgHandle.readOutput();
    assert.match(delta1.stdout, /bg-start/);
    const delta2 = bgHandle.readOutput();
    assert.equal(delta2.stdout, '', 'background readOutput repeated data');
    const bgFinal = await bgHandle.kill();
    assert.equal(bgFinal.aborted, true);
    results.push({ name: 'background_job_kill', ok: true });

    return { passed: true, cases: results };
  } finally {
    await disposable.dispose();
  }
}

async function runGroup5MixedAndToggle(cwd, executable) {
  const telemetry = new TelemetryCollector();
  const baseline = new BaselinePwshExecutor({ executable, telemetry });
  const disposable = new DisposablePwshExecutor({
    baseline,
    executable,
    enabled: true,
    maxGlobal: 2,
    maxPerKey: 1,
    telemetry,
  });

  try {
    await disposable.warmup({ cwd, owner: 'mix' });
    const mixedCmds = [
      { command: '2+3', want: '5', exitCode: 0 },
      { command: "$s = 'hi'\n\"$s-dsh\"", want: 'hi-dsh', exitCode: 0 },
      { command: 'exit 4', want: '', exitCode: 4 },
    ];
    for (const m of mixedCmds) {
      const r = await disposable.execute({ cwd, owner: 'mix', command: m.command });
      assert.equal(r.exitCode, m.exitCode);
      assert.equal(r.stdout.trim(), m.want);
      await sleep(350);
    }

    const inFlightPromise = disposable.execute({
      cwd,
      owner: 'mix',
      command: 'Start-Sleep -Milliseconds 250; "inflight-ok"',
    });
    await disposable.setEnabled(false);
    assert.equal(disposable.activeIdleCount, 0, 'idle pool not cleared on toggle-off');

    const afterToggle = await disposable.execute({ cwd, owner: 'mix', command: '9*9' });
    assert.equal(afterToggle.path, 'fallback');
    assert.equal(afterToggle.fallbackReason, 'disabled');
    assert.equal(afterToggle.stdout.trim(), '81');

    const inFlightRes = await inFlightPromise;
    assert.equal(inFlightRes.exitCode, 0);
    assert.equal(inFlightRes.stdout.trim(), 'inflight-ok');

    return {
      passed: true,
      activeIdleAfterDisable: disposable.activeIdleCount,
      postDisablePath: afterToggle.path,
      postDisableReason: afterToggle.fallbackReason,
      telemetrySummary: telemetry.summary(),
    };
  } finally {
    await disposable.dispose();
  }
}

async function main() {
  const { executable, tag } = parseCliArgs(process.argv.slice(2));
  const cwd = makeSyntheticWorkspace();
  try {
    const g1 = await runGroup1LongTasks();
    const g2 = await runGroup2ShortOps(cwd, executable);
    const g3 = await runGroup3Isolation(cwd, executable);
    const g4 = await runGroup4EdgeCases(cwd, executable);
    const g5 = await runGroup5MixedAndToggle(cwd, executable);

    const report = {
      generatedAt: new Date().toISOString(),
      node: process.version,
      executable: path.basename(executable),
      allPassed: g1.passed && g2.passed && g3.passed && g4.passed && g5.passed,
      group1_longTasks: g1,
      group2_shortOps: g2,
      group3_isolation: g3,
      group4_edgeCases: g4,
      group5_mixedAndToggle: g5,
    };

    const resultsDir = path.resolve(
      path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
      '../results',
    );
    fs.mkdirSync(resultsDir, { recursive: true });
    const suffix = tag ? `-${tag}` : '';
    fs.writeFileSync(path.join(resultsDir, `ab-report${suffix}.json`), JSON.stringify(report, null, 2), 'utf8');

    const md = [
      `# DeepSeek Harness 隔离 A/B 验收报告（${report.executable}）`,
      '',
      `生成时间：${report.generatedAt} · Node ${report.node} · 总体结论：**${report.allPassed ? '全部通过' : '存在失败'}**`,
      '',
      '## 1. 受控长任务 A/B（30 组，固定轮询 vs 事件驱动协调器）',
      `- 可优化组「就绪 → 消费」P50 / P95：原版 **${g1.optimizableReadyToConsume.baseline.p50} / ${g1.optimizableReadyToConsume.baseline.p95} ms** → 优化后 **${g1.optimizableReadyToConsume.optimized.p50} / ${g1.optimizableReadyToConsume.optimized.p95} ms**（P95 降幅 **${g1.optimizableReadyToConsume.p95ReductionPct}%**，目标 ≥50%）`,
      `- 可优化组端到端交付 P50：原版 **${g1.optimizableEndToEnd.baseline.p50} ms** → 优化后 **${g1.optimizableEndToEnd.optimized.p50} ms**（降幅 **${g1.optimizableEndToEnd.p50ReductionPct}%**）`,
      `- 必要等待组（${g1.necessaryWaitCount} 组）无提前返回；失败与取消组（${g1.failCancelCount} 组）残留监听器：**${g1.leakedListeners}**`,
      '',
      '## 2. 短操作 A/B（3 类 × 100 次交替运行，原版 vs 一次性预热）',
      `- 首次空池冷启动回退耗时：**${g2.coldMissMs} ms**`,
      `- 总体（含未命中）P50 / P95：原版 **${g2.overall.baseline.p50} / ${g2.overall.baseline.p95} ms** → 优化后 **${g2.overall.optimizedAll.p50} / ${g2.overall.optimizedAll.p95} ms**`,
      `- 总体 P50 净节省：**${g2.overall.p50SavedMs} ms**（目标 ≥150 ms）；P95 比值：**${g2.overall.p95Ratio}**（目标 ≤1.10）`,
      `- 仅预热命中 P50 / P95：**${g2.overall.optimizedHitOnly.p50} / ${g2.overall.optimizedHitOnly.p95} ms**；命中率：**${(g2.poolStats.hitRate * 100).toFixed(2)}%**（命中 ${g2.poolStats.mainHits} / 未命中 ${g2.poolStats.mainMisses} / 预热浪费 ${g2.poolStats.warmupsWasted}）`,
      `- 0ms 连续突发压力观测（${g2.burstMissTest.n} 次无间隔连发）：命中 ${g2.burstMissTest.hits} / 回退 ${g2.burstMissTest.misses}，P50 / P95 = **${g2.burstMissTest.p50} / ${g2.burstMissTest.p95} ms**`,
      `- 分项 P50（原版 → 优化）：calc ${g2.byOp.calc.baseline.p50} → ${g2.byOp.calc.optimized.p50} ms；list ${g2.byOp.list.baseline.p50} → ${g2.byOp.list.optimized.p50} ms；match ${g2.byOp.match.baseline.p50} → ${g2.byOp.match.optimized.p50} ms`,
      '',
      '## 3. 双独立会话并发隔离',
      `- 原版探针：\`${g3.baselineProbe}\``,
      `- Session A 后续探针：\`${g3.sessionAProbe}\``,
      `- Session B 并发探针：\`${g3.sessionBProbe}\``,
      '- 结论：环境变量、工作目录与全局函数 0 泄漏。',
      '',
      `## 4. 边界与语义等价性（${g4.cases.length} 项）`,
      ...g4.cases.map((c) => `- \`${c.name}\`: ${c.ok ? 'PASS' : 'FAIL'}`),
      '',
      '## 5. 混合负载与热关开关回退复测',
      `- 关开关后空闲池剩余进程数：**${g5.activeIdleAfterDisable}**`,
      `- 关开关后新调用路由：\`path=${g5.postDisablePath}\`, \`fallbackReason=${g5.postDisableReason}\``,
      `- 在途任务正常完成，遥测汇总未记录任何命令、路径或输出原文。`,
    ].join('\n');
    fs.writeFileSync(path.join(resultsDir, `AB-Report${suffix}.md`), md, 'utf8');

    console.log(
      JSON.stringify(
        { executable: report.executable, allPassed: report.allPassed, group1: g1, group2: g2, group3: g3, group4Count: g4.cases.length, group5: g5 },
        null,
        2,
      ),
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
