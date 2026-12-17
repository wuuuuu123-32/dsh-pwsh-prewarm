import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_ENV_OVERRIDES = Object.freeze({
  NO_COLOR: '1',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
});

export const ENCODING_PREAMBLE =
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); ';

export function candidatePwshPaths(env = process.env) {
  const programFiles = env.ProgramFiles ?? 'C:\\Program Files';
  const systemRoot = env.SystemRoot ?? 'C:\\Windows';
  const candidates = [join(programFiles, 'PowerShell', '7', 'pwsh.exe')];
  for (const entry of (env.PATH ?? '').split(';')) {
    const trimmed = entry.trim().replace(/^"|"$/g, '');
    if (trimmed.length === 0) continue;
    candidates.push(join(trimmed, 'pwsh.exe'));
  }
  const localAppData = env.LOCALAPPDATA;
  if (localAppData) {
    candidates.push(join(localAppData, 'Microsoft', 'WindowsApps', 'pwsh.exe'));
  }
  candidates.push(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
  return candidates;
}

function candidateExists(candidate) {
  try {
    const st = lstatSync(candidate);
    return st.isFile() || st.isSymbolicLink();
  } catch {
    return false;
  }
}

export function resolveDefaultPwshExecutable(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    for (const c of candidatePwshPaths(env)) {
      if (candidateExists(c)) return c;
    }
  }
  return 'powershell.exe';
}

export function killProcessTree(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
      resolve();
    }
  });
}

/**
 * 兼容 DSH `ByteStreamReader` 语义的字节采集器：
 * 支持最终读取、非消费式 `readFrom(fromByte)` 与增量消费游标读取。
 */
export function createBoundedCollector(maxBytes = 64_000) {
  const chunks = [];
  let bytes = 0;
  let totalSeen = 0;
  let truncated = false;
  let cachedBuf = null;

  function toBuffer() {
    if (!cachedBuf) {
      cachedBuf = Buffer.concat(chunks, bytes);
    }
    return cachedBuf;
  }

  return {
    push(chunk) {
      if (!chunk || chunk.length === 0) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalSeen += buf.length;
      if (bytes >= maxBytes) {
        truncated = true;
        return;
      }
      const room = maxBytes - bytes;
      if (buf.length > room) {
        chunks.push(buf.subarray(0, room));
        bytes += room;
        truncated = true;
      } else {
        chunks.push(buf);
        bytes += buf.length;
      }
      cachedBuf = null;
    },
    readFrom(fromByte = 0) {
      const full = toBuffer();
      const start = Math.max(0, Math.min(fromByte, full.length));
      return {
        text: full.subarray(start).toString('utf8'),
        nextOffset: full.length,
        lossy: truncated && totalSeen > full.length && fromByte < totalSeen,
      };
    },
    finalize() {
      return {
        text: toBuffer().toString('utf8'),
        truncated,
      };
    },
  };
}

export function computeEnvSignature(envObj) {
  const keys = Object.keys(envObj).sort();
  const h = createHash('sha256');
  for (const k of keys) {
    const v = envObj[k];
    if (v === undefined) continue;
    h.update(k);
    h.update('=');
    h.update(String(v));
    h.update('\0');
  }
  return h.digest('hex');
}

export function computePoolKey({ owner, cwd, envSig, identity, sandboxPolicy, executable }) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        owner || 'default',
        cwd || '',
        envSig || '',
        identity || 'default',
        sandboxPolicy || 'none',
        executable || 'powershell.exe',
      ]),
    )
    .digest('hex');
}

export function mergeCommandEnv(specEnv, dshEnv) {
  return {
    ...process.env,
    ...DEFAULT_ENV_OVERRIDES,
    ...(specEnv || {}),
    ...(dshEnv || {}),
  };
}
