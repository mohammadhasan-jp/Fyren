/**
 * The buffer that sits between the user's code and SQLite.
 *
 * Two hard requirements from the spec, both enforced here:
 *
 *   1. NON-BLOCKING — `enqueue()` only pushes onto an array and returns.
 *      The actual SQLite write happens later, on a timer, off the caller's
 *      await path.
 *
 *   2. NEVER BREAK THE USER'S PROGRAM — if writing fails (disk full, corrupt
 *      file), we report it through `onError` and drop what could not be
 *      written. A profiler that crashes the thing it is profiling is worse than
 *      no profiler.
 *
 * A database locked by another process is not a failure but a wait: those
 * events are kept and retried, a bounded number of times.
 */

import type { WriteOp } from './types.ts';
import { isBusyError, type Storage } from './storage.ts';

const MAX_BUSY_ATTEMPTS = 10;

/**
 * Queues holding unwritten events. Their timers are unref'd, so a script that
 * simply ends would otherwise lose its last moments. Queues are listed only
 * while they hold something, so an abandoned profiler is not kept alive, and
 * one shared listener avoids Node's max-listeners warning.
 */
const unflushed = new Set<WriteQueue>();
let exitHookInstalled = false;

function flushOnExit(queue: WriteQueue): void {
  unflushed.add(queue);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const pending of [...unflushed]) pending.close();
  });
}

export interface QueueOptions {
  /** Flush at most this often, in ms. */
  flushIntervalMs?: number;
  /** Flush immediately once the buffer reaches this many ops. */
  maxBufferSize?: number;
  /** Called on write failure. Defaults to a one-line warning on stderr. */
  onError?: (err: unknown) => void;
}

export class WriteQueue {
  #storage: Storage;
  #buffer: WriteOp[] = [];
  #timer: ReturnType<typeof setTimeout> | null = null;
  #closed = false;
  #busyAttempts = 0;

  #flushIntervalMs: number;
  #maxBufferSize: number;
  #onError: (err: unknown) => void;

  constructor(storage: Storage, options: QueueOptions = {}) {
    this.#storage = storage;
    this.#flushIntervalMs = options.flushIntervalMs ?? 250;
    this.#maxBufferSize = options.maxBufferSize ?? 200;
    this.#onError =
      options.onError ??
      ((err) => {
        console.warn('[fyren] failed to write events:', err);
      });
  }

  enqueue(op: WriteOp): void {
    if (this.#closed) return;

    this.#buffer.push(op);
    flushOnExit(this);

    // While another process holds the lock, only the timer retries: flushing on
    // every event past the limit would make each one wait for that lock.
    if (this.#buffer.length >= this.#maxBufferSize && this.#busyAttempts === 0) {
      this.flush();
      return;
    }
    this.#schedule();
  }

  #schedule(): void {
    if (this.#timer !== null) return;

    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.flush();
    }, this.#flushIntervalMs);

    // unref so a pending flush never keeps the user's process alive.
    this.#timer.unref?.();
  }

  /** Drain the buffer now. Safe to call at any time; never throws. */
  flush(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (this.#buffer.length === 0) return;

    const batch = this.#buffer;
    this.#buffer = [];

    try {
      this.#storage.applyBatch(batch);
      this.#busyAttempts = 0;
    } catch (err) {
      if (isBusyError(err)) this.#retryLater(batch, err);
      else this.#salvage(batch, err);
    }

    if (this.#buffer.length === 0) unflushed.delete(this);
  }

  #retryLater(ops: WriteOp[], err: unknown): void {
    this.#busyAttempts += 1;
    if (this.#busyAttempts >= MAX_BUSY_ATTEMPTS) {
      this.#busyAttempts = 0;
      this.#report(err);
      return;
    }
    this.#buffer = ops;
    this.#schedule();
  }

  /** The transaction rolled back; write the events one by one so only the bad ones are lost. */
  #salvage(ops: WriteOp[], batchError: unknown): void {
    this.#busyAttempts = 0;
    let firstError: unknown = ops.length === 1 ? batchError : null;

    for (let i = 0; ops.length > 1 && i < ops.length; i += 1) {
      try {
        this.#storage.applyBatch([ops[i]!]);
      } catch (err) {
        if (isBusyError(err)) {
          this.#retryLater(ops.slice(i), err);
          break;
        }
        firstError ??= err;
      }
    }

    if (firstError !== null) this.#report(firstError);
  }

  #report(err: unknown): void {
    try {
      this.#onError(err);
    } catch {
      // Often running inside a timer, where a throwing handler would take the
      // user's process down.
    }
  }

  /** Final flush; further enqueues are ignored. */
  close(): void {
    // No timer will run after this, so a locked database is retried right here.
    // Ends because #retryLater gives up after MAX_BUSY_ATTEMPTS.
    while (this.#buffer.length > 0) this.flush();
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#closed = true;
  }

  /** Ops waiting to be written. Exposed for tests. */
  get pending(): number {
    return this.#buffer.length;
  }
}
