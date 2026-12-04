/**
 * Watchdog for eval cell work.
 *
 * A cell's `timeout` bounds time while the Python kernel or JS VM is in control.
 * Host-side bridge calls and package installs can {@link pause} the watchdog,
 * then {@link resume} starts a fresh timeout window once the runtime gets control back.
 *
 * Pause is reference-counted because multiple host waits can overlap.
 */
export class IdleTimeout {
	readonly #controller = new AbortController();
	readonly #idleMs: number;
	#deadlineMs: number;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#settled = false;
	#pauseDepth = 0;

	constructor(idleMs: number) {
		this.#idleMs = Math.max(1, Math.floor(idleMs));
		this.#deadlineMs = Date.now() + this.#idleMs;
		this.#arm(this.#idleMs);
	}

	/** Aborts with a `TimeoutError` reason once the active timeout window is exhausted. */
	get signal(): AbortSignal {
		return this.#controller.signal;
	}

	/** Configured active timeout window in milliseconds. */
	get idleMs(): number {
		return this.#idleMs;
	}

	/** Suspend timeout accounting while control is delegated to host-side work. */
	pause(): void {
		if (this.#settled) return;
		this.#pauseDepth++;
		if (this.#pauseDepth !== 1) return;
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
	}

	/** Resume timeout accounting with a fresh timeout window. */
	resume(): void {
		if (this.#settled || this.#pauseDepth === 0) return;
		this.#pauseDepth--;
		if (this.#pauseDepth > 0) return;
		this.#deadlineMs = Date.now() + this.#idleMs;
		this.#arm(this.#idleMs);
	}

	/** Stop the watchdog. Safe to call multiple times. */
	dispose(): void {
		if (this.#settled) return;
		this.#settled = true;
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
	}

	[Symbol.dispose](): void {
		this.dispose();
	}

	#arm(delayMs: number): void {
		const timer = setTimeout(() => this.#onExpire(), Math.max(0, delayMs));
		timer.unref?.();
		this.#timer = timer;
	}

	#onExpire(): void {
		if (this.#settled || this.#pauseDepth > 0) return;
		const remainingMs = this.#deadlineMs - Date.now();
		if (remainingMs > 0) {
			this.#arm(remainingMs);
			return;
		}
		this.#settled = true;
		this.#timer = undefined;
		const seconds = Math.max(1, Math.round(this.#idleMs / 1000));
		this.#controller.abort(new DOMException(`Idle for ${seconds}s`, "TimeoutError"));
	}
}
