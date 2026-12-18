// Persistent, non-blocking out-of-process Z3 worker pool (ADR-047 pattern).
// Keeps N warm Python+Z3 child processes alive over newline-delimited JSON stdio so
// runtime verification never blocks Node's event loop or pays Python/Z3 cold-start per request.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const DEFAULT_WORKER_SCRIPT = join(HERE, 'z3-runtime.py');

export function findZ3Python() {
  const local = join(HERE, '..', '.pythonlibs', 'bin', 'python');
  return existsSync(local) ? local : 'python3';
}

function parsePositiveInt(raw, fallback, { min = 1, max = 64 } = {}) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) return fallback;
  return Math.min(n, max);
}

class Z3WorkerProcess {
  constructor({ pythonPath, workerScript }) {
    this.child = spawn(pythonPath, [workerScript, '--serve'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.unref?.();
    this.child.stdin.unref?.();
    this.child.stdout.unref?.();
    this.child.stderr.unref?.();
    this.busy = false;
    this.alive = true;
    this.buffer = '';
    this.pending = null;
    this.onIdle = null;
    this.onExit = null;

    this.child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let newlineIndex = this.buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = this.buffer.slice(0, newlineIndex).trim();
        this.buffer = this.buffer.slice(newlineIndex + 1);
        if (line && this.pending) {
          const job = this.pending;
          this.pending = null;
          this.busy = false;
          clearTimeout(job.timer);
          job.resolve(line);
          this.onIdle?.(this);
        }
        newlineIndex = this.buffer.indexOf('\n');
      }
    });

    const handleCrash = (code) => {
      if (!this.alive) return;
      this.alive = false;
      this.busy = false;
      if (this.pending) {
        const job = this.pending;
        this.pending = null;
        clearTimeout(job.timer);
        const err = new Error('Z3 worker exited unexpectedly.');
        err.code = code;
        job.reject(err);
      }
      this.onExit?.(this);
    };

    this.child.on('error', (err) => handleCrash(err?.code ?? 'WORKER_ERROR'));
    this.child.on('exit', () => handleCrash('WORKER_EXIT'));
  }

  run(payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this.alive || this.busy) {
        reject(new Error('Z3 worker is not available.'));
        return;
      }
      this.busy = true;
      const timer = setTimeout(() => {
        if (this.pending) {
          const job = this.pending;
          this.pending = null;
          this.busy = false;
          this.kill();
          const err = new Error('Z3 worker request timed out.');
          err.code = 'ETIMEDOUT';
          job.reject(err);
        }
      }, timeoutMs);

      this.pending = { resolve, reject, timer };
      try {
        this.child.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending = null;
        this.busy = false;
        this.kill();
        reject(err);
      }
    });
  }

  kill() {
    if (!this.alive) return;
    this.alive = false;
    try { this.child.stdin.end(); } catch { /* ignore */ }
    try { this.child.kill('SIGTERM'); } catch { /* ignore */ }
    this.onExit?.(this);
  }
}

export class Z3WorkerPool {
  constructor({
    poolSize = parsePositiveInt(process.env.Z3_WORKER_POOL_SIZE, 2, { min: 1, max: 8 }),
    maxQueueSize = parsePositiveInt(process.env.Z3_WORKER_MAX_QUEUE, 32, { min: 1, max: 512 }),
    pythonPath = findZ3Python(),
    workerScript = DEFAULT_WORKER_SCRIPT,
  } = {}) {
    this.poolSize = poolSize;
    this.maxQueueSize = maxQueueSize;
    this.pythonPath = pythonPath;
    this.workerScript = workerScript;
    this.workers = [];
    this.queue = [];
    this.closed = false;
    this.totalProofsRun = 0;
    this.totalLatencyMs = 0;
  }

  _spawnWorker() {
    const worker = new Z3WorkerProcess({
      pythonPath: this.pythonPath,
      workerScript: this.workerScript,
    });
    worker.onIdle = () => this._drain();
    worker.onExit = (exited) => {
      const idx = this.workers.indexOf(exited);
      if (idx !== -1) this.workers.splice(idx, 1);
      this._drain();
    };
    this.workers.push(worker);
    return worker;
  }

  _acquireWorker() {
    const idle = this.workers.find((w) => w.alive && !w.busy);
    if (idle) return idle;
    if (this.workers.length < this.poolSize) return this._spawnWorker();
    return null;
  }

  _drain() {
    if (this.closed || this.queue.length === 0) return;
    while (this.queue.length > 0) {
      const worker = this._acquireWorker();
      if (!worker) return;
      const entry = this.queue.shift();
      this._dispatch(worker, entry);
    }
  }

  _dispatch(worker, { payload, timeoutMs, startedAt, resolve, reject }) {
    worker.run(payload, timeoutMs).then((raw) => {
      this.totalProofsRun += 1;
      this.totalLatencyMs += Date.now() - startedAt;
      resolve(raw);
    }, reject);
  }

  /** Submits a compiled Z3 request to an isolated out-of-process worker. Never blocks Node's event loop. */
  execute(payload, { timeoutMs = 10_000 } = {}) {
    if (this.closed) {
      const err = new Error('Z3 worker pool has been shut down.');
      err.code = 'Z3_POOL_CLOSED';
      return Promise.reject(err);
    }
    const startedAt = Date.now();
    const worker = this._acquireWorker();
    if (worker) {
      return new Promise((resolve, reject) => {
        this._dispatch(worker, { payload, timeoutMs, startedAt, resolve, reject });
      });
    }
    if (this.queue.length >= this.maxQueueSize) {
      const err = new Error(`Z3 worker pool queue is full (${this.maxQueueSize}).`);
      err.code = 'Z3_POOL_EXHAUSTED';
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ payload, timeoutMs, startedAt, resolve, reject });
    });
  }

  getHealthStats() {
    const activeWorkers = this.workers.filter((w) => w.alive).length;
    const busyWorkers = this.workers.filter((w) => w.alive && w.busy).length;
    return {
      poolSize: this.poolSize,
      activeWorkers,
      busyWorkers,
      queueDepth: this.queue.length,
      maxQueueSize: this.maxQueueSize,
      totalProofsRun: this.totalProofsRun,
      avgProofLatencyMs: this.totalProofsRun > 0 ? Math.round(this.totalLatencyMs / this.totalProofsRun) : 0,
    };
  }

  async shutdown() {
    if (this.closed) return;
    this.closed = true;
    const queued = this.queue.splice(0);
    for (const entry of queued) {
      const err = new Error('Z3 worker pool shut down before request ran.');
      err.code = 'Z3_POOL_CLOSED';
      entry.reject(err);
    }
    for (const worker of [...this.workers]) {
      worker.kill();
    }
    this.workers.length = 0;
  }
}

let defaultPool = null;

export function getDefaultZ3Pool() {
  if (!defaultPool || defaultPool.closed) {
    defaultPool = new Z3WorkerPool();
  }
  return defaultPool;
}

process.once('exit', () => {
  if (defaultPool && !defaultPool.closed) {
    for (const worker of [...defaultPool.workers]) worker.kill();
  }
});

export async function shutdownDefaultZ3Pool() {
  if (!defaultPool) return;
  const pool = defaultPool;
  defaultPool = null;
  await pool.shutdown();
}
