import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EventEmitter } from 'node:events';

import { apply, inject, name } from '../lib/index.js';
import { DisposablePwshExecutor } from '../lib/disposable-pwsh.js';
import { resolveDefaultPwshExecutable } from '../lib/proc-utils.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createMockCtx({ sandboxMode = 'danger-full-access', executable = resolveDefaultPwshExecutable() } = {}) {
  const emitter = new EventEmitter();
  const originalCalls = [];

  const shell = {
    sandboxMode,
    program: { dialect: 'pwsh', executable },
    async execute(spec) {
      originalCalls.push(spec);
      let status = 'completed';
      let exitCode = 0;
      const done = Promise.resolve();
      const handle = {
        status,
        exitCode,
        signal: null,
        observed: {
          stdout: { readFrom: () => ({ text: 'ORIGINAL_OUT\n', nextOffset: 13, lossy: false }) },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
        },
        done,
        readOutput: () => ({ delta: 'ORIGINAL_OUT\n', lossy: false }),
        kill: () => false,
        result: async () => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          timeoutMs: spec.timeoutMs ?? 120_000,
          stdout: { text: 'ORIGINAL_OUT\n', truncated: false },
          stderr: { text: '', truncated: false },
          sandbox: { mode: spec.sandboxPolicy?.mode ?? sandboxMode, denied: false },
        }),
      };
      return handle;
    },
  };

  return {
    ctx: {
      shell,
      on: (event, fn) => emitter.on(event, fn),
      async emitAsync(event) {
        for (const fn of emitter.listeners(event)) {
          await fn();
        }
      },
    },
    originalExecute: shell.execute,
    originalCalls,
  };
}

test('Cordis export metadata matches DSH plugin contract', () => {
  assert.equal(name, 'dsh-pwsh-prewarm');
  assert.deepEqual(inject, ['shell']);
  assert.equal(typeof apply, 'function');
});

test('Default disabled config never wraps ctx.shell.execute', async () => {
  const tmpLog = path.join(os.tmpdir(), `pwsh-prewarm-test-${Date.now()}-1.log`);
  const { ctx, originalExecute } = createMockCtx();
  const api = apply(ctx, { logFile: tmpLog });
  try {
    assert.equal(ctx.shell.execute, originalExecute);
    assert.equal(api.getStats().enabled, false);
    const logText = fs.readFileSync(tmpLog, 'utf8');
    assert.match(logText, /"event":"loaded"/);
    assert.match(logText, /"enabled":false/);
  } finally {
    await ctx.emitAsync('dispose');
    fs.rmSync(tmpLog, { force: true });
  }
});

test('Enabled plugin fulfills full DSH ShellExecution contract on prewarm hit', async () => {
  const tmpLog = path.join(os.tmpdir(), `pwsh-prewarm-test-${Date.now()}-2.log`);
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pwsh-prewarm-cwd-'));
  const { ctx, originalCalls } = createMockCtx({ sandboxMode: 'danger-full-access' });
  const api = apply(ctx, { enabled: true, maxGlobal: 2, maxPerKey: 1, idleTtlMs: 15_000, logFile: tmpLog });

  try {
    const warmed = await api.warmup({ workdir: tmpCwd, sandboxPolicy: { mode: 'danger-full-access' } });
    assert.equal(warmed, true);

    const handle = await ctx.shell.execute({
      command: "Write-Output 'PREWARM_HELLO'; [Console]::Error.WriteLine('PREWARM_ERR')",
      workdir: tmpCwd,
      timeoutMs: 30_000,
      onExpiry: 'none',
      stdoutMaxBytes: 64_000,
      sandboxPolicy: { mode: 'danger-full-access' },
    });

    assert.equal(originalCalls.length, 0, 'should execute on prewarmed worker, not originalExecute');
    assert.equal(typeof handle.done.then, 'function');
    assert.equal(typeof handle.kill, 'function');
    assert.equal(typeof handle.readOutput, 'function');
    assert.equal(typeof handle.observed.stdout.readFrom, 'function');
    assert.equal(typeof handle.observed.stderr.readFrom, 'function');

    const res = await handle.result();
    assert.equal(handle.status, 'completed');
    assert.equal(handle.exitCode, 0);
    assert.equal(handle.signal, null);
    assert.equal(res.exitCode, 0);
    assert.equal(res.timedOut, false);
    assert.equal(res.aborted, false);
    assert.equal(res.timeoutMs, 30_000);
    assert.equal(res.stdout.text.trim(), 'PREWARM_HELLO');
    assert.equal(res.stderr.text.trim(), 'PREWARM_ERR');
    assert.deepEqual(res.sandbox, { mode: 'danger-full-access', denied: false });

    const obsOut = handle.observed.stdout.readFrom(0);
    assert.match(obsOut.text, /PREWARM_HELLO/);
    assert.equal(handle.observed.stdout.readFrom(obsOut.nextOffset).text, '');

    const delta1 = handle.readOutput();
    assert.match(delta1.delta, /PREWARM_HELLO/);
    assert.match(delta1.delta, /\[stderr\]/);
    assert.match(delta1.delta, /PREWARM_ERR/);
    const delta2 = handle.readOutput();
    assert.equal(delta2.delta, '');

    assert.equal(handle.kill(), false, 'kill after completion must return false');
  } finally {
    await ctx.emitAsync('dispose');
    fs.rmSync(tmpCwd, { recursive: true, force: true });
    fs.rmSync(tmpLog, { force: true });
  }
});

test('onExpiry=none supports live kill() and preserves killed state', async () => {
  const { ctx } = createMockCtx({ sandboxMode: 'danger-full-access' });
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pwsh-prewarm-kill-'));
  const api = apply(ctx, { enabled: true, logFile: false });

  try {
    await api.warmup({ workdir: tmpCwd, sandboxPolicy: { mode: 'danger-full-access' } });
    const handle = await ctx.shell.execute({
      command: "Write-Output 'STARTED'; Start-Sleep -Seconds 10; Write-Output 'NEVER'",
      workdir: tmpCwd,
      timeoutMs: 100,
      onExpiry: 'none',
      stdoutMaxBytes: 64_000,
      sandboxPolicy: { mode: 'danger-full-access' },
    });

    await sleep(300);
    assert.equal(handle.status, 'running', 'onExpiry=none must not time out at 100ms');
    const killed = handle.kill();
    assert.equal(killed, true);
    assert.equal(handle.kill(), false);
    const res = await handle.result();
    assert.equal(handle.status, 'killed');
    assert.equal(res.timedOut, false);
    assert.equal(res.exitCode, null);
    assert.doesNotMatch(res.stdout.text, /NEVER/);
  } finally {
    await ctx.emitAsync('dispose');
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test('Confined sandbox, stdin, and pool_miss fall back cleanly and restore on dispose', async () => {
  const tmpLog = path.join(os.tmpdir(), `pwsh-prewarm-test-${Date.now()}-3.log`);
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pwsh-prewarm-fb-'));
  const { ctx, originalExecute, originalCalls } = createMockCtx({ sandboxMode: 'workspace-write' });
  const api = apply(ctx, { enabled: true, logFile: tmpLog });

  try {
    // 1. Confined workspace-write passes through
    const rConfined = await (
      await ctx.shell.execute({
        command: '1+1',
        workdir: tmpCwd,
        timeoutMs: 5000,
        sandboxPolicy: { mode: 'workspace-write' },
      })
    ).result();
    assert.equal(rConfined.stdout.text.trim(), 'ORIGINAL_OUT');
    assert.equal(originalCalls.length, 1);

    // 2. danger-full-access with stdin passes through
    await ctx.shell.execute({
      command: '1+1',
      workdir: tmpCwd,
      stdin: 'abc',
      timeoutMs: 5000,
      sandboxPolicy: { mode: 'danger-full-access' },
    });
    assert.equal(originalCalls.length, 2);

    // 3. danger-full-access pool_miss falls back then replenishes for next call
    await ctx.shell.execute({
      command: '1+1',
      workdir: tmpCwd,
      timeoutMs: 5000,
      sandboxPolicy: { mode: 'danger-full-access' },
    });
    assert.equal(originalCalls.length, 3);
    assert.equal(api.getStats().misses, 1);

    await sleep(400); // wait for auto replenish
    const hHit = await ctx.shell.execute({
      command: '2+3',
      workdir: tmpCwd,
      timeoutMs: 5000,
      sandboxPolicy: { mode: 'danger-full-access' },
    });
    const rHit = await hHit.result();
    assert.equal(originalCalls.length, 3, 'replenished worker must serve next call');
    assert.equal(rHit.stdout.text.trim(), '5');
    assert.equal(api.getStats().hits, 1);
  } finally {
    await ctx.emitAsync('dispose');
    assert.equal(ctx.shell.execute, originalExecute, 'dispose must restore original ctx.shell.execute');
    assert.equal(api.getStats().activeIdleCount, 0, 'dispose must clear all idle workers');
    const logText = fs.readFileSync(tmpLog, 'utf8');
    assert.match(logText, /"event":"disposed"/);
    fs.rmSync(tmpCwd, { recursive: true, force: true });
    fs.rmSync(tmpLog, { force: true });
  }
});
