import { spawn } from 'node:child_process';
import { performance as perf } from 'node:perf_hooks';
import {
  ENCODING_PREAMBLE,
  createBoundedCollector,
  killProcessTree,
  mergeCommandEnv,
  resolveDefaultPwshExecutable,
} from './proc-utils.js';
import { newCallId } from './telemetry.js';

export class BaselinePwshExecutor {
  constructor({
    executable = resolveDefaultPwshExecutable(),
    timeoutMs = 120_000,
    maxOutputBytes = 64_000,
    telemetry = null,
  } = {}) {
    this.executable = executable;
    this.defaultTimeoutMs = timeoutMs;
    this.defaultMaxOutputBytes = maxOutputBytes;
    this.telemetry = telemetry;
  }

  async execute(spec, meta = {}) {
    const callId = meta.callId || newCallId();
    const enqueue = meta.enqueue ?? perf.now();
    const approve = meta.approve ?? enqueue;
    const cwd = spec.cwd || process.cwd();
    const timeoutMs = spec.timeoutMs ?? this.defaultTimeoutMs;
    const maxOutputBytes = spec.maxOutputBytes ?? this.defaultMaxOutputBytes;
    const exe = spec.executable || this.executable;
    const env = mergeCommandEnv(spec.env, spec.dshEnv);
    const argv = [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `${ENCODING_PREAMBLE}${spec.command}`,
    ];

    const stdoutCol = createBoundedCollector(maxOutputBytes);
    const stderrCol = createBoundedCollector(maxOutputBytes);
    let incStdout = [];
    let incStderr = [];

    const spawnStart = perf.now();
    const child = spawn(exe, argv, {
      cwd,
      env,
      windowsHide: true,
      stdio: [spec.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const send = perf.now();

    if (spec.stdin !== undefined && child.stdin) {
      child.stdin.end(spec.stdin);
    }

    let firstByte = null;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const onStdout = (chunk) => {
      if (firstByte === null) firstByte = perf.now();
      stdoutCol.push(chunk);
      if (spec.background) incStdout.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    const onStderr = (chunk) => {
      if (firstByte === null) firstByte = perf.now();
      stderrCol.push(chunk);
      if (spec.background) incStderr.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);

    let timer = null;
    if (!spec.background && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (!settled) {
          timedOut = true;
          killProcessTree(child.pid);
        }
      }, timeoutMs);
    }

    const onAbort = () => {
      if (!settled) {
        aborted = true;
        killProcessTree(child.pid);
      }
    };
    if (spec.signal) {
      if (spec.signal.aborted) onAbort();
      else spec.signal.addEventListener('abort', onAbort, { once: true });
    }

    const resultPromise = new Promise((resolve, reject) => {
      let spawnErr = null;
      child.once('error', (err) => {
        spawnErr = err;
      });
      child.once('close', (code) => {
        settled = true;
        if (timer) clearTimeout(timer);
        if (spec.signal) spec.signal.removeEventListener('abort', onAbort);
        const exit = perf.now();
        const out = stdoutCol.finalize();
        const err = stderrCol.finalize();
        const ret = perf.now();

        if (this.telemetry) {
          this.telemetry.record({
            callId,
            mode: spec.background ? 'background' : 'foreground',
            path: meta.telemetryPath || 'baseline',
            fallbackReason: meta.fallbackReason || 'none',
            enqueue,
            approve,
            spawnStart,
            ready: spawnStart,
            send,
            firstByte: firstByte ?? exit,
            exit,
            ret,
            totalMs: +(ret - enqueue).toFixed(3),
            queueMs: +(approve - enqueue).toFixed(3),
            spawnToReadyMs: +(send - spawnStart).toFixed(3),
            dispatchToFirstByteMs: +((firstByte ?? exit) - send).toFixed(3),
            execMs: +(exit - spawnStart).toFixed(3),
          });
        }

        if (spawnErr && !timedOut && !aborted) {
          reject(spawnErr);
          return;
        }
        resolve({
          callId,
          exitCode: timedOut || aborted ? null : (code ?? 1),
          stdout: out.text,
          stderr: err.text,
          stdoutTruncated: out.truncated,
          stderrTruncated: err.truncated,
          timedOut,
          aborted,
          path: meta.telemetryPath || 'baseline',
          fallbackReason: meta.fallbackReason || 'none',
        });
      });
    });

    if (spec.background) {
      return {
        callId,
        pid: child.pid,
        readOutput() {
          const out = Buffer.concat(incStdout).toString('utf8');
          const err = Buffer.concat(incStderr).toString('utf8');
          incStdout = [];
          incStderr = [];
          return { stdout: out, stderr: err };
        },
        wait() {
          return resultPromise;
        },
        async kill() {
          aborted = true;
          await killProcessTree(child.pid);
          return resultPromise;
        },
      };
    }

    return resultPromise;
  }
}
