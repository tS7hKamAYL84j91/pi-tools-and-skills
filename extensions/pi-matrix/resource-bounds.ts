/** Bounded concurrency, recent-ID, and callback-task helpers for Matrix ingress. */

interface Waiter {
	bytes: number;
	signal: AbortSignal;
	resolve: (release: () => void) => void;
	reject: (reason: unknown) => void;
	onAbort: () => void;
}

const abortReason = (signal: AbortSignal): AbortSignal["reason"] | Error =>
	signal.reason ?? new Error("Matrix attachment download aborted.");

/** Bounds concurrent downloads, reserved bytes, and pending admission requests. */
export class AttachmentDownloadResources {
	private readonly maxConcurrent: number;
	private readonly maxBytes: number;
	private readonly maxPending: number;
	private active = 0;
	private reserved = 0;
	private readonly waiters: Waiter[] = [];

	constructor(maxConcurrentDownloads: number, maxReservedBytes: number, maxPendingDownloads: number) {
		if (maxConcurrentDownloads <= 0 || maxReservedBytes <= 0 || maxPendingDownloads <= 0) {
			throw new Error("Matrix attachment resource bounds must be positive.");
		}
		this.maxConcurrent = maxConcurrentDownloads;
		this.maxBytes = maxReservedBytes;
		this.maxPending = maxPendingDownloads;
	}

	async run<T>(bytes: number, signal: AbortSignal, op: () => Promise<T>): Promise<T> {
		const release = await this.acquire(bytes, signal);
		try { return await op(); } finally { release(); }
	}

	private acquire(bytes: number, signal: AbortSignal): Promise<() => void> {
		if (bytes <= 0 || bytes > this.maxBytes) {
			return Promise.reject(new Error(`Matrix attachment reservation exceeds aggregate in-flight limit (${bytes} > ${this.maxBytes}).`));
		}
		if (signal.aborted) return Promise.reject(abortReason(signal));
		if (this.canAdmit(bytes) && !this.waiters.length) return Promise.resolve(this.reserve(bytes));
		if (this.waiters.length >= this.maxPending) return Promise.reject(new Error("Matrix attachment download queue is full."));
		return new Promise((resolve, reject) => {
			const w: Waiter = {
				bytes, signal, resolve, reject,
				onAbort: () => {
					const i = this.waiters.indexOf(w);
					if (i >= 0) this.waiters.splice(i, 1);
					reject(abortReason(signal));
					this.dispatch();
				},
			};
			signal.addEventListener("abort", w.onAbort, { once: true });
			this.waiters.push(w);
			this.dispatch();
		});
	}

	private canAdmit = (bytes: number) => this.active < this.maxConcurrent && this.reserved + bytes <= this.maxBytes;

	private reserve(bytes: number): () => void {
		this.active++; this.reserved += bytes;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.active--; this.reserved -= bytes;
			this.dispatch();
		};
	}

	private dispatch(): void {
		while (this.waiters.length && this.waiters[0] && this.canAdmit(this.waiters[0].bytes)) {
			const next = this.waiters.shift();
			if (!next) return;
			next.signal.removeEventListener("abort", next.onAbort);
			if (next.signal.aborted) next.reject(abortReason(next.signal));
			else next.resolve(this.reserve(next.bytes));
		}
	}
}

/** Insertion-order bounded set; duplicate insertion does not refresh age. */
export class BoundedRecentSet {
	private readonly maxSize: number;
	private readonly values = new Set<string>();

	constructor(maxSize: number) {
		if (maxSize <= 0) throw new Error("Recent Matrix event ID bound must be positive.");
		this.maxSize = maxSize;
	}

	has(value: string): boolean { return this.values.has(value); }

	add(value: string): void {
		if (this.values.has(value)) return;
		if (this.values.size >= this.maxSize) {
			const oldest = this.values.values().next().value;
			if (oldest !== undefined) this.values.delete(oldest);
		}
		this.values.add(value);
	}
}

/** Runs bounded detached callback tasks (FIFO queued up to maxPending) and isolates errors. */
export class BoundedTaskSet {
	private readonly maxActive: number;
	private readonly maxPending: number;
	private readonly active = new Set<Promise<void>>();
	private readonly pending: Array<{ op: () => void | Promise<void>; onError: (err: unknown) => void }> = [];
	private accepting = true;

	constructor(maxActive: number, maxPending = 256) {
		if (maxActive <= 0) throw new Error("Matrix callback task bound must be positive.");
		if (maxPending <= 0) throw new Error("Matrix callback pending bound must be positive.");
		this.maxActive = maxActive;
		this.maxPending = maxPending;
	}

	open(): void { this.accepting = true; }

	tryRun(op: () => void | Promise<void>, onError: (err: unknown) => void): boolean {
		if (!this.accepting) return false;
		if (this.active.size < this.maxActive) { this.start(op, onError); return true; }
		if (this.pending.length >= this.maxPending) return false;
		this.pending.push({ op, onError });
		return true;
	}

	private start(op: () => void | Promise<void>, onError: (err: unknown) => void): void {
		const task = Promise.resolve().then(op).catch(onError).finally(() => {
			this.active.delete(task);
			while (this.active.size < this.maxActive && this.pending.length) {
				const next = this.pending.shift();
				if (next) this.start(next.op, next.onError);
			}
		});
		this.active.add(task);
	}

	async closeAndDrain(): Promise<void> {
		this.accepting = false;
		while (this.pending.length || this.active.size) {
			while (this.active.size < this.maxActive && this.pending.length) {
				const next = this.pending.shift();
				if (next) this.start(next.op, next.onError);
			}
			if (!this.active.size) break;
			await Promise.allSettled([...this.active]);
		}
	}
}
