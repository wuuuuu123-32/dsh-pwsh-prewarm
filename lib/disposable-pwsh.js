import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { performance as perf } from 'node:perf_hooks';
import {
  ENCODING_PREAMBLE,
  computeEnvSignature,
  computePoolKey,
  createBoundedCollector,
  killProcessTree,
  mergeCommandEnv,
  resolveDefaultPwshExecutable,
} from './proc-utils.js';
import { newCallId } from './telemetry.js';

export class DisposablePwshExecutor {
  constructor({
    baseline = null,
    enabled = false,
    maxGlobal = 2,
    maxPerKey = 1,
    idleTtlMs = 15_000,
    allowConfinedSandbox = false,
    executable = resolveDefaultPwshExecutable(),
    getExecutable = null,
    timeoutMs = 120_000,
    maxOutputBytes = 64_000,
    telemetry = null,
  } = {}) {
    this.baseline = baseline;
    this.enabled = Boolean(enabled);
    this.maxGlobal = maxGlobal;
    this.maxPerKey = maxPerKey;
    this.idleTtlMs = idleTtlMs;
    this.allowConfinedSandbox = allowConfinedSandbox;
    this.executable = executable;
    this.getExecutable = typeof getExecutable === 'function' ? getExecutable : null;
    this.defaultTimeoutMs = timeoutMs;
    this.defaultMaxOutputBytes = maxOutputBytes;
    this.telemetry = telemetry;

    this.idlePool = new Map(); // poolKey -> worker[]
    this.inFlight = new Set();
    this.pendingWarmups = new Set();

    this.hits = 0;
    this.misses = 0;
    this.warmupsSpawned = 0;
    this.warmupsWasted = 0;
  }

  get activeIdleCount() {
    let total = 0;
    for (const list of this.idlePool.values()) total += list.length;
    return total;
  }

  getStats() {
    return {
      enabled: this.enabled,
      hits: this.hits,
      misses: this.misses,
      warmupsSpawned: this.warmupsSpawned,
      warmupsWasted: this.warmupsWasted,
      activeIdleCount: this.activeIdleCount,
      inFlightCount: this.inFlight.size,
    };
  }

  async setEnabled(val) {
    this.enabled = Boolean(val);
    if (!this.enabled) {
      await this.clearIdlePool();
    }
  }

  async clearIdlePool() {
    const kills = [];
    for (const list of this.idlePool.values()) {
      for (const w of list) {
        kills.push(this.#discardWorker(w));
      }
    }
    this.idlePool.clear();
    await Promise.allSettled(kills);
  }

  async dispose() {
    this.enabled = false;
    await this.clearIdlePool();
    await Promise.allSettled([...this.inFlight]);
  }

  #resolveExecutable(spec) {
    return spec?.executable || this.getExecutable?.() || this.executable;
  }

  #buildKey(spec) {
    const cwd = spec.cwd || spec.workdir || process.cwd();
    const env = mergeCommandEnv(spec.env, spec.dshEnv);
    const envSig = computeEnvSignature(env);
    const executable = this.#resolveExecutable(spec);
    return {
      cwd,
      env,
      executable,
      poolKey: computePoolKey({
        owner: spec.owner || 'default',
        cwd,
        envSig,
        identity: spec.identity || 'default',
        sandboxPolicy: spec.sandboxMode || spec.sandboxPolicy?.mode || 'none',
        executable,
      }),
    };
  }

  async #discardWorker(worker) {
    if (worker.ttlTimer) clearTimeout(worker.ttlTimer);
    if (!worker.consumed && !worker.wasted) {
      worker.wasted = true;
      this.warmupsWasted++;
    }
    try {
      worker.child.stdin?.destroy();
    } catch {}
    await killProcessTree(worker.pid);
  }

  #removeWorkerFromPool(poolKey, worker) {
    const list = this.idlePool.get(poolKey);
    if (!list) return;
    const idx = list.indexOf(worker);
    if (idx >= 0) list.splice(idx, 1);
    if (!list.length) this.idlePool.delete(poolKey);
  }

  #evictOldestIfNeeded() {
    while (this.activeIdleCount >= this.maxGlobal) {
      let oldestKey = null;
      let oldestWorker = null;
      for (const [k, list] of this.idlePool.entries()) {
        for (const w of list) {
          if (!oldestWorker || w.createdAt < oldestWorker.createdAt) {
            oldestWorker = w;
            oldestKey = k;
          }
        }
      }
      if (!oldestWorker) break;
      this.#removeWorkerFromPool(oldestKey, oldestWorker);
      this.#discardWorker(oldestWorker);
    }
  }

  /**
   * 启动一个尚未接收用户命令的一次性 pwsh 进程，并在收到就绪标记后放入空闲池。
   */
  warmup(spec = {}) {
    if (!this.enabled) return Promise.resolve(false);
    const { cwd, env, executable, poolKey } = this.#buildKey(spec);
    const existing = this.idlePool.get(poolKey) || [];
    if (existing.length >= this.maxPerKey) {
      const readyOne = existing.find((w) => w.ready && !w.consumed && !w.dead);
      if (readyOne) return Promise.resolve(true);
      if (existing[0]?.readyPromise) return existing[0].readyPromise;
      return Promise.resolve(true);
    }

    this.#evictOldestIfNeeded();

    const token = randomBytes(6).toString('hex');
    const marker = `__DSH_READY_${token}__`;
    const bootstrap =
      `${ENCODING_PREAMBLE}` +
      `[Console]::Out.WriteLine('${marker}'); [Console]::Out.Flush(); ` +
      `$b = [Console]::In.ReadLine(); ` +
      `if ([string]::IsNullOrEmpty($b)) { exit 0 }; ` +
      `$c = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b)); ` +
      `& ([scriptblock]::Create($c + "\`nif (-not \`$?) { exit 1 }"))`;

    const spawnStart = perf.now();
    const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', bootstrap], {
      cwd,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.warmupsSpawned++;

    const worker = {
      poolKey,
      pid: child.pid,
      child,
      spawnStart,
      readyAt: null,
      ready: false,
      consumed: false,
      wasted: false,
      dead: false,
      createdAt: Date.now(),
      ttlTimer: null,
      bufferedOut: [],
      bufferedErr: [],
      onOut: null,
      onErr: null,
      readyPromise: null,
    };

    const list = this.idlePool.get(poolKey) || [];
    list.push(worker);
    this.idlePool.set(poolKey, list);

    let readyBuf = '';
    const readyPromise = new Promise((resolve) => {
      const cleanupEarly = () => {
        worker.dead = true;
        this.#removeWorkerFromPool(poolKey, worker);
        if (!worker.consumed && !worker.wasted) {
          worker.wasted = true;
          this.warmupsWasted++;
        }
        resolve(false);
      };

      const onData = (chunk) => {
        if (worker.ready) {
          if (worker.onOut) worker.onOut(chunk);
          else worker.bufferedOut.push(chunk);
          return;
        }
        readyBuf += chunk.toString('utf8');
        const idx = readyBuf.indexOf(marker);
        if (idx === -1) return;
        const nl = readyBuf.indexOf('\n', idx + marker.length);
        if (nl === -1) return;

        worker.ready = true;
        worker.readyAt = perf.now();
        const rest = readyBuf.slice(nl + 1);
        readyBuf = '';
        if (rest.length > 0) {
          const restBuf = Buffer.from(rest, 'utf8');
          if (worker.onOut) worker.onOut(restBuf);
          else worker.bufferedOut.push(restBuf);
        }

        if (!this.enabled) {
          this.#removeWorkerFromPool(poolKey, worker);
          this.#discardWorker(worker);
          resolve(false);
          return;
        }

        if (this.idleTtlMs > 0) {
          worker.ttlTimer = setTimeout(() => {
            if (!worker.consumed && !worker.dead) {
              this.#removeWorkerFromPool(poolKey, worker);
              this.#discardWorker(worker);
            }
          }, this.idleTtlMs);
        }
        resolve(true);
      };

      child.stdout.on('data', onData);
      child.stderr.on('data', (chunk) => {
        if (worker.onErr) worker.onErr(chunk);
        else worker.bufferedErr.push(chunk);
      });
      child.once('error', cleanupEarly);
      child.once('close', () => {
        if (!worker.ready) cleanupEarly();
      });
    });

    worker.readyPromise = readyPromise;
    this.pendingWarmups.add(readyPromise);
    readyPromise.finally(() => this.pendingWarmups.delete(readyPromise));
    return readyPromise;
  }

  #popReadyWorker(poolKey) {
    const list = this.idlePool.get(poolKey);
    if (!list || !list.length) return null;
    const idx = list.findIndex((w) => w.ready && !w.consumed && !w.dead);
    if (idx === -1) return null;
    const [worker] = list.splice(idx, 1);
    if (!list.length) this.idlePool.delete(poolKey);
    if (worker.ttlTimer) {
      clearTimeout(worker.ttlTimer);
      worker.ttlTimer = null;
    }
    worker.consumed = true;
    return worker;
  }

  scheduleReplenish(spec) {
    if (!this.enabled) return;
    queueMicrotask(() => {
      if (this.enabled) this.warmup(spec).catch(() => {});
    });
  }

  /**
   * 尝试在已预热的一次性进程中立即派发命令，并返回符合 DSH `ShellExecution` 契约的句柄；
   * 若不可路由（开关关闭、沙箱受限、含 stdin、无就绪进程）则返回 null，由调用方透明回退原 `ctx.shell.execute`。
   */
  executeHandle(spec) {
    const callId = newCallId();
    const enqueue = perf.now();
    const approve = enqueue;

    const sandboxMode = spec.sandboxMode ?? spec.sandboxPolicy?.mode;
    const isUnconfined = sandboxMode === undefined || sandboxMode === 'none' || sandboxMode === 'danger-full-access';

    if (!this.enabled || spec.stdin !== undefined || (!isUnconfined && !this.allowConfinedSandbox)) {
      return null;
    }

    const { poolKey } = this.#buildKey(spec);
    const worker = this.#popReadyWorker(poolKey);
    if (!worker) {
      this.misses++;
      return null;
    }

    this.hits++;

    const onExpiry = spec.onExpiry ?? 'kill';
    const timeoutMs = spec.timeoutMs ?? this.defaultTimeoutMs;
    const maxOutputBytes = spec.maxOutputBytes ?? spec.stdoutMaxBytes ?? this.defaultMaxOutputBytes;
    const stdoutCol = createBoundedCollector(maxOutputBytes);
    const stderrCol = createBoundedCollector(maxOutputBytes);

    let firstByte = null;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let manualKilled = false;
    let stdoutReadCursor = 0;
    let stderrReadCursor = 0;
    let resultPromise = null;

    for (const b of worker.bufferedOut) {
      if (firstByte === null) firstByte = perf.now();
      stdoutCol.push(b);
    }
    for (const b of worker.bufferedErr) {
      if (firstByte === null) firstByte = perf.now();
      stderrCol.push(b);
    }
    worker.bufferedOut = [];
    worker.bufferedErr = [];

    worker.onOut = (chunk) => {
      if (firstByte === null) firstByte = perf.now();
      stdoutCol.push(chunk);
    };
    worker.onErr = (chunk) => {
      if (firstByte === null) firstByte = perf.now();
      stderrCol.push(chunk);
    };

    let timer = null;
    const onAbort = () => {
      if (!settled) {
        aborted = true;
        proc.status = 'killed';
        killProcessTree(worker.pid);
      }
    };

    let send;
    let dispatchError = null;
    const done = new Promise((resolve) => {
      if (onExpiry === 'kill' && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!settled) {
            timedOut = true;
            proc.status = 'killed';
            killProcessTree(worker.pid);
          }
        }, timeoutMs);
      }

      if (spec.signal) {
        if (spec.signal.aborted) onAbort();
        else spec.signal.addEventListener('abort', onAbort, { once: true });
      }

      send = perf.now();
      const b64 = Buffer.from(spec.command, 'utf8').toString('base64');
      try {
        worker.child.stdin.write(`${b64}\r\n`);
        worker.child.stdin.end();
      } catch (err) {
        dispatchError = err;
        settled = true;
        if (timer) clearTimeout(timer);
        if (spec.signal) spec.signal.removeEventListener('abort', onAbort);
        proc.status = 'killed';
        killProcessTree(worker.pid).finally(() => resolve());
        return;
      }

      worker.child.once('close', (code, signal) => {
        settled = true;
        if (timer) clearTimeout(timer);
        if (spec.signal) spec.signal.removeEventListener('abort', onAbort);

        const killedNow = manualKilled || timedOut || aborted || signal != null;
        if (proc.status === 'running') {
          proc.status = killedNow ? 'killed' : 'completed';
        }
        proc.exitCode = killedNow ? null : (code ?? 1);
        proc.signal = signal ?? null;

        const exit = perf.now();
        if (this.telemetry) {
          this.telemetry.record({
            callId,
            mode: onExpiry === 'none' ? 'background' : 'foreground',
            path: 'prewarm',
            fallbackReason: 'none',
            enqueue,
            approve,
            spawnStart: worker.spawnStart,
            ready: worker.readyAt,
            send,
            firstByte: firstByte ?? exit,
            exit,
            ret: exit,
            totalMs: +(exit - enqueue).toFixed(3),
            queueMs: +(approve - enqueue).toFixed(3),
            spawnToReadyMs: +(worker.readyAt - worker.spawnStart).toFixed(3),
            dispatchToFirstByteMs: +((firstByte ?? exit) - send).toFixed(3),
            execMs: +(exit - send).toFixed(3),
          });
        }
        resolve();
      });
    });

    const proc = {
      status: 'running',
      exitCode: null,
      signal: null,
      observed: {
        stdout: {
          readFrom: (fromByte = 0) => stdoutCol.readFrom(fromByte),
        },
        stderr: {
          readFrom: (fromByte = 0) => stderrCol.readFrom(fromByte),
        },
      },
      done,
      readOutput: () => {
        const out = stdoutCol.readFrom(stdoutReadCursor);
        const err = stderrCol.readFrom(stderrReadCursor);
        stdoutReadCursor = out.nextOffset;
        stderrReadCursor = err.nextOffset;
        const sep = out.text.length > 0 && !out.text.endsWith('\n') ? '\n' : '';
        return {
          delta: out.text + (err.text.length > 0 ? `${sep}[stderr]\n${err.text}` : ''),
          lossy: out.lossy || err.lossy,
        };
      },
      kill: () => {
        if (proc.status !== 'running') return false;
        proc.status = 'killed';
        manualKilled = true;
        aborted = spec.signal?.aborted === true;
        killProcessTree(worker.pid);
        return true;
      },
      result: () => {
        resultPromise ??= done.then(() => {
          if (dispatchError) throw dispatchError;
          const out = stdoutCol.finalize();
          const err = stderrCol.finalize();
          const base = {
            exitCode: proc.exitCode,
            signal: proc.signal,
            timedOut,
            aborted,
            timeoutMs: spec.timeoutMs ?? timeoutMs,
            stdout: out,
            stderr: err,
          };
          if (sandboxMode === 'danger-full-access') {
            base.sandbox = { mode: 'danger-full-access', denied: false };
          }
          return base;
        });
        return resultPromise;
      },
      _meta: {
        callId,
        path: 'prewarm',
        fallbackReason: 'none',
      },
    };

    this.inFlight.add(done);
    done.finally(() => {
      this.inFlight.delete(done);
      this.scheduleReplenish(spec);
    });

    return proc;
  }

  /**
   * 独立直用模式（供 A/B 基准套件调用）：返回扁平执行结果，包含回退至 baseline 的完整路径。
   */
  async execute(spec) {
    const callId = newCallId();
    const enqueue = perf.now();
    const approve = enqueue;

    let fallbackReason = null;
    if (!this.enabled) fallbackReason = 'disabled';
    else if (spec.background) fallbackReason = 'background';
    else if (spec.stdin !== undefined) fallbackReason = 'has_stdin';
    else if (spec.elevated) fallbackReason = 'elevated';
    else if (
      spec.sandboxMode &&
      spec.sandboxMode !== 'none' &&
      spec.sandboxMode !== 'danger-full-access' &&
      !this.allowConfinedSandbox
    ) {
      fallbackReason = 'sandbox_confined';
    }

    if (fallbackReason) {
      return this.baseline.execute(spec, {
        callId,
        enqueue,
        approve,
        telemetryPath: 'fallback',
        fallbackReason,
      });
    }

    const handle = this.executeHandle({
      ...spec,
      onExpiry: 'kill',
    });
    if (!handle) {
      return this.baseline
        .execute(spec, {
          callId,
          enqueue,
          approve,
          telemetryPath: 'fallback',
          fallbackReason: 'pool_miss',
        })
        .finally(() => this.scheduleReplenish(spec));
    }

    const res = await handle.result();
    return {
      callId: handle._meta.callId,
      exitCode: res.exitCode,
      stdout: res.stdout.text,
      stderr: res.stderr.text,
      stdoutTruncated: res.stdout.truncated,
      stderrTruncated: res.stderr.truncated,
      timedOut: res.timedOut,
      aborted: res.aborted,
      path: 'prewarm',
      fallbackReason: 'none',
    };
  }
}
