import { EventEmitter } from 'node:events';
import { performance as perf } from 'node:perf_hooks';

export class ControlledJobRegistry {
  constructor() {
    this.jobs = new Map();
    this.emitter = new EventEmitter();
    this.emitter.setMaxListeners(200);
  }

  createJob(id, { initialOutput = '' } = {}) {
    const job = {
      id,
      status: 'running',
      exitCode: null,
      output: initialOutput,
      startedAt: perf.now(),
      readyAt: null,
      error: null,
    };
    this.jobs.set(id, job);
    return job;
  }

  appendOutput(id, chunk) {
    const job = this.jobs.get(id);
    if (!job) return;
    job.output += chunk;
    this.emitter.emit(`job:${id}:data`, job);
  }

  markSettled(id, { status = 'completed', exitCode = 0, error = null, readyAt = perf.now() } = {}) {
    const job = this.jobs.get(id);
    if (!job || job.status !== 'running') return job;
    job.status = status;
    job.exitCode = exitCode;
    job.error = error;
    job.readyAt = readyAt;
    this.emitter.emit(`job:${id}:settled`, job);
    return job;
  }

  getState(id) {
    return this.jobs.get(id) || null;
  }

  readDelta(id, offset = 0) {
    const job = this.jobs.get(id);
    if (!job) return { delta: '', nextOffset: offset };
    const nextOffset = job.output.length;
    return {
      delta: job.output.slice(offset),
      nextOffset,
    };
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class BaselinePollingWaiter {
  async wait(registry, jobId, { pollIntervalMs = 500, timeoutMs = 30_000, signal = null, readOffset = 0 } = {}) {
    const start = perf.now();
    const deadline = start + timeoutMs;

    while (true) {
      const job = registry.getState(jobId);
      if (!job) {
        const consumedAt = perf.now();
        return {
          status: 'missing',
          exitCode: null,
          output: '',
          nextOffset: readOffset,
          readyAt: null,
          consumedAt,
          readyToConsumeMs: 0,
          timedOut: false,
          aborted: false,
        };
      }
      if (job.status !== 'running') {
        const consumedAt = perf.now();
        const { delta, nextOffset } = registry.readDelta(jobId, readOffset);
        return {
          status: job.status,
          exitCode: job.exitCode,
          output: delta,
          nextOffset,
          readyAt: job.readyAt,
          consumedAt,
          readyToConsumeMs: job.readyAt ? Math.max(0, +(consumedAt - job.readyAt).toFixed(3)) : 0,
          timedOut: false,
          aborted: false,
        };
      }
      if (signal?.aborted) {
        const consumedAt = perf.now();
        const { delta, nextOffset } = registry.readDelta(jobId, readOffset);
        return {
          status: 'running',
          exitCode: null,
          output: delta,
          nextOffset,
          readyAt: null,
          consumedAt,
          readyToConsumeMs: 0,
          timedOut: false,
          aborted: true,
        };
      }
      const remaining = deadline - perf.now();
      if (remaining <= 0) {
        const consumedAt = perf.now();
        const { delta, nextOffset } = registry.readDelta(jobId, readOffset);
        return {
          status: 'running',
          exitCode: null,
          output: delta,
          nextOffset,
          readyAt: null,
          consumedAt,
          readyToConsumeMs: 0,
          timedOut: true,
          aborted: false,
        };
      }
      await sleep(Math.min(pollIntervalMs, remaining), signal);
    }
  }
}

export class EventDrivenJobCoordinator {
  constructor({ enabled = false, maxBackoffMs = 120, fallbackWaiter = new BaselinePollingWaiter() } = {}) {
    this.enabled = Boolean(enabled);
    this.maxBackoffMs = maxBackoffMs;
    this.fallbackWaiter = fallbackWaiter;
    this.waiterBuckets = new Map();
    this.sourceSubscriptions = new Map();
  }

  setEnabled(val) {
    this.enabled = Boolean(val);
  }

  activeListenerCount(jobId) {
    if (jobId !== undefined) return this.waiterBuckets.get(jobId)?.size || 0;
    let total = 0;
    for (const s of this.waiterBuckets.values()) total += s.size;
    return total;
  }

  #ensureBucketSubscription(registry, jobId) {
    if (this.sourceSubscriptions.has(jobId)) return;
    const eventName = `job:${jobId}:settled`;
    const onSettled = () => {
      const bucket = this.waiterBuckets.get(jobId);
      if (!bucket) return;
      for (const fn of [...bucket]) {
        fn();
      }
    };
    registry.emitter.on(eventName, onSettled);
    this.sourceSubscriptions.set(jobId, () => {
      registry.emitter.off(eventName, onSettled);
    });
  }

  #cleanupCaller(jobId, fn) {
    const bucket = this.waiterBuckets.get(jobId);
    if (!bucket) return;
    bucket.delete(fn);
    if (bucket.size === 0) {
      this.waiterBuckets.delete(jobId);
      const unsub = this.sourceSubscriptions.get(jobId);
      if (unsub) {
        unsub();
        this.sourceSubscriptions.delete(jobId);
      }
    }
  }

  async wait(
    registry,
    jobId,
    { timeoutMs = 30_000, signal = null, readOffset = 0, noPushEvents = false, pollIntervalMs = 500 } = {},
  ) {
    if (!this.enabled) {
      return this.fallbackWaiter.wait(registry, jobId, {
        pollIntervalMs,
        timeoutMs,
        signal,
        readOffset,
      });
    }

    const checkDone = () => {
      const job = registry.getState(jobId);
      if (!job) {
        return {
          done: true,
          result: {
            status: 'missing',
            exitCode: null,
            output: '',
            nextOffset: readOffset,
            readyAt: null,
            consumedAt: perf.now(),
            readyToConsumeMs: 0,
            timedOut: false,
            aborted: false,
          },
        };
      }
      if (job.status !== 'running') {
        const consumedAt = perf.now();
        const { delta, nextOffset } = registry.readDelta(jobId, readOffset);
        return {
          done: true,
          result: {
            status: job.status,
            exitCode: job.exitCode,
            output: delta,
            nextOffset,
            readyAt: job.readyAt,
            consumedAt,
            readyToConsumeMs: job.readyAt ? Math.max(0, +(consumedAt - job.readyAt).toFixed(3)) : 0,
            timedOut: false,
            aborted: false,
          },
        };
      }
      return { done: false };
    };

    const pre = checkDone();
    if (pre.done) return pre.result;

    if (signal?.aborted) {
      const { delta, nextOffset } = registry.readDelta(jobId, readOffset);
      return {
        status: 'running',
        exitCode: null,
        output: delta,
        nextOffset,
        readyAt: null,
        consumedAt: perf.now(),
        readyToConsumeMs: 0,
        timedOut: false,
        aborted: true,
      };
    }

    if (noPushEvents) {
      const deadline = perf.now() + timeoutMs;
      let backoff = 15;
      while (true) {
        const check = checkDone();
        if (check.done) return check.result;
        if (signal?.aborted) {
          const { delta, nextOffset } = registry.readDelta(jobId, readOffset);
          return {
            status: 'running',
            exitCode: null,
            output: delta,
            nextOffset,
            readyAt: null,
            consumedAt: perf.now(),
            readyToConsumeMs: 0,
            timedOut: false,
            aborted: true,
          };
        }
        const remaining = deadline - perf.now();
        if (remaining <= 0) {
          const { delta, nextOffset } = registry.readDelta(jobId, readOffset);
          return {
            status: 'running',
            exitCode: null,
            output: delta,
            nextOffset,
            readyAt: null,
            consumedAt: perf.now(),
            readyToConsumeMs: 0,
            timedOut: true,
            aborted: false,
          };
        }
        await sleep(Math.min(backoff, remaining), signal);
        backoff = Math.min(this.maxBackoffMs, backoff * 2);
      }
    }

    return new Promise((resolve) => {
      let finished = false;
      let timer = null;

      const finish = (payload) => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        this.#cleanupCaller(jobId, onNotify);
        resolve(payload);
      };

      const onNotify = () => {
        const res = checkDone();
        if (res.done) finish(res.result);
      };

      const onAbort = () => {
        const { delta, nextOffset } = registry.readDelta(jobId, readOffset);
        finish({
          status: 'running',
          exitCode: null,
          output: delta,
          nextOffset,
          readyAt: null,
          consumedAt: perf.now(),
          readyToConsumeMs: 0,
          timedOut: false,
          aborted: true,
        });
      };

      let bucket = this.waiterBuckets.get(jobId);
      if (!bucket) {
        bucket = new Set();
        this.waiterBuckets.set(jobId, bucket);
      }
      bucket.add(onNotify);
      this.#ensureBucketSubscription(registry, jobId);

      const post = checkDone();
      if (post.done) {
        finish(post.result);
        return;
      }

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const { delta, nextOffset } = registry.readDelta(jobId, readOffset);
          finish({
            status: 'running',
            exitCode: null,
            output: delta,
            nextOffset,
            readyAt: null,
            consumedAt: perf.now(),
            readyToConsumeMs: 0,
            timedOut: true,
            aborted: false,
          });
        }, timeoutMs);
      }
    });
  }
}
