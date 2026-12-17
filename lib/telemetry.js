import { randomBytes } from 'node:crypto';

export function newCallId() {
  return randomBytes(4).toString('hex');
}

export function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(s.length * p) - 1)];
}

export function summarizeMs(arr) {
  if (!arr.length) return { n: 0, p50: 0, p95: 0, max: 0 };
  return {
    n: arr.length,
    p50: +percentile(arr, 0.5).toFixed(3),
    p95: +percentile(arr, 0.95).toFixed(3),
    max: +Math.max(...arr).toFixed(3),
  };
}

/**
 * 隐私安全调用遥测收集器（阶段 A）。
 * 仅记录单调时钟时间戳、路径枚举与回退原因；严禁记录命令、路径、环境变量或输出原文。
 */
export class TelemetryCollector {
  constructor() {
    this.entries = [];
  }

  record(entry) {
    const safe = {
      callId: entry.callId || newCallId(),
      mode: entry.mode === 'background' ? 'background' : 'foreground',
      path: entry.path || 'baseline',
      fallbackReason: entry.fallbackReason || 'none',
      enqueue: entry.enqueue ?? null,
      approve: entry.approve ?? null,
      spawnStart: entry.spawnStart ?? null,
      ready: entry.ready ?? null,
      send: entry.send ?? null,
      firstByte: entry.firstByte ?? null,
      exit: entry.exit ?? null,
      ret: entry.ret ?? null,
      totalMs: entry.totalMs ?? 0,
      queueMs: entry.queueMs ?? 0,
      spawnToReadyMs: entry.spawnToReadyMs ?? 0,
      dispatchToFirstByteMs: entry.dispatchToFirstByteMs ?? 0,
      execMs: entry.execMs ?? 0,
    };
    this.entries.push(safe);
    return safe;
  }

  summary() {
    const byPath = {};
    const fallbackReasons = {};
    for (const e of this.entries) {
      (byPath[e.path] ??= []).push(e.totalMs);
      if (e.fallbackReason && e.fallbackReason !== 'none') {
        fallbackReasons[e.fallbackReason] = (fallbackReasons[e.fallbackReason] || 0) + 1;
      }
    }
    const prewarmHits = (byPath.prewarm || []).length;
    const fallbacks = (byPath.fallback || []).length;
    const routedTotal = prewarmHits + fallbacks;
    return {
      total: this.entries.length,
      hitRate: routedTotal > 0 ? +(prewarmHits / routedTotal).toFixed(4) : 0,
      paths: Object.fromEntries(Object.entries(byPath).map(([k, v]) => [k, summarizeMs(v)])),
      fallbackReasons,
    };
  }
}
