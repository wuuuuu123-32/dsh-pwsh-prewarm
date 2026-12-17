import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DisposablePwshExecutor } from './disposable-pwsh.js';
import { resolveDefaultPwshExecutable } from './proc-utils.js';
import { TelemetryCollector } from './telemetry.js';

export const name = 'dsh-pwsh-prewarm';
export const inject = ['shell'];

const VERSION = '0.1.0';
const DEFAULT_LOG_PATH = path.join(os.homedir(), '.dsh', 'logs', 'dsh-pwsh-prewarm.log');

function appendSafeLog(logFile, payload) {
  if (!logFile) return;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, JSON.stringify({ ts: new Date().toISOString(), ...payload }) + '\n', 'utf8');
  } catch {
    // 观测日志写入失败不得影响命令执行
  }
}

export function apply(ctx, config = {}) {
  const enabled = Boolean(config.enabled ?? false);
  const logFile = config.logFile === false ? null : (config.logFile || DEFAULT_LOG_PATH);
  const originalShell = ctx.shell;
  const rawExecute = originalShell.execute;
  const originalExecute = rawExecute.bind(originalShell);
  const telemetry = new TelemetryCollector();

  const getExecutable = () => originalShell.program?.executable || resolveDefaultPwshExecutable();

  const disposable = new DisposablePwshExecutor({
    enabled,
    maxGlobal: Number(config.maxGlobal ?? 2),
    maxPerKey: Number(config.maxPerKey ?? 1),
    idleTtlMs: Number(config.idleTtlMs ?? 15_000),
    allowConfinedSandbox: false,
    executable: getExecutable(),
    getExecutable,
    telemetry,
  });

  if (enabled) {
    originalShell.execute = async (spec) => {
      const mode = spec.sandboxPolicy?.mode ?? originalShell.sandboxMode;
      const isUnconfined = mode === undefined || mode === 'none' || mode === 'danger-full-access';

      if (disposable.enabled && isUnconfined && spec.stdin === undefined) {
        const execSpec = {
          ...spec,
          cwd: spec.workdir,
          sandboxMode: mode,
          executable: getExecutable(),
        };
        const handle = disposable.executeHandle(execSpec);
        if (handle) {
          return handle;
        }
        const fallbackHandle = await originalExecute(spec);
        if (fallbackHandle?.done && typeof fallbackHandle.done.finally === 'function') {
          fallbackHandle.done.finally(() => disposable.scheduleReplenish(execSpec));
        } else {
          disposable.scheduleReplenish(execSpec);
        }
        return fallbackHandle;
      }

      return originalExecute(spec);
    };
  }

  appendSafeLog(logFile, {
    event: 'loaded',
    version: VERSION,
    enabled,
    executable: path.basename(getExecutable()),
    defaultSandboxMode: originalShell.sandboxMode ?? 'none',
    maxGlobal: disposable.maxGlobal,
    maxPerKey: disposable.maxPerKey,
    idleTtlMs: disposable.idleTtlMs,
  });

  ctx.on('dispose', async () => {
    originalShell.execute = rawExecute;
    await disposable.dispose();
    appendSafeLog(logFile, {
      event: 'disposed',
      version: VERSION,
      stats: disposable.getStats(),
      telemetry: telemetry.summary(),
    });
  });

  return {
    getStats: () => disposable.getStats(),
    getTelemetry: () => telemetry.summary(),
    setEnabled: (v) => disposable.setEnabled(v),
    warmup: (spec) => disposable.warmup(spec),
  };
}

export default { name, inject, apply };
