/**
 * Zero-dependency OMP-compatible AssistantMessageEventStream implementation.
 *
 * Uses O(1) amortized head-indexed queues and Promise.withResolvers() so
 * concurrent turns and rapid streaming deltas avoid Array.shift() overhead.
 */

import type {
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
} from "./types.ts";

function createFallbackAbortedMessage(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "",
		provider: "",
		model: "",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "aborted",
		timestamp: Date.now(),
	};
}

export class LocalAssistantMessageEventStream implements AssistantMessageEventStream {
	#queue: Array<AssistantMessageEvent | undefined> = [];
	#queueHead = 0;
	#waiters: Array<PromiseWithResolvers<IteratorResult<AssistantMessageEvent>> | undefined> = [];
	#waiterHead = 0;
	#done = false;
	#resultSettled = false;
	#lastPartial: AssistantMessage | undefined = undefined;
	readonly #resultDeferred = Promise.withResolvers<AssistantMessage>();

	get done(): boolean {
		return this.#done;
	}

	push(event: AssistantMessageEvent): void {
		if (this.#done) return;

		if (event.type === "done") {
			this.#done = true;
			this.#settleResult(event.message);
		} else if (event.type === "error") {
			this.#done = true;
			this.#settleResult(event.error);
		} else {
			this.#lastPartial = event.partial;
		}

		const waiter = this.#dequeueWaiter();
		if (waiter) {
			waiter.resolve({ value: event, done: false });
		} else {
			this.#queue.push(event);
		}

		if (this.#done) {
			this.#closeRemainingWaiters();
		}
	}

	end(result?: AssistantMessage): void {
		this.#done = true;
		if (result !== undefined) {
			this.#settleResult(result);
		} else if (!this.#resultSettled) {
			this.#settleResult(this.#lastPartial ?? createFallbackAbortedMessage());
		}
		this.#closeRemainingWaiters();
	}

	result(): Promise<AssistantMessage> {
		return this.#resultDeferred.promise;
	}

	[Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
		return {
			next: (): Promise<IteratorResult<AssistantMessageEvent>> => this.#next(),
			return: async (): Promise<IteratorResult<AssistantMessageEvent>> => ({
				value: undefined,
				done: true,
			}),
		};
	}

	#next(): Promise<IteratorResult<AssistantMessageEvent>> {
		if (this.#queueHead < this.#queue.length) {
			const value = this.#queue[this.#queueHead];
			this.#queue[this.#queueHead] = undefined;
			this.#queueHead++;
			if (this.#queueHead >= this.#queue.length) {
				this.#queue.length = 0;
				this.#queueHead = 0;
			} else if (this.#queueHead > 64 && this.#queueHead * 2 >= this.#queue.length) {
				this.#queue = this.#queue.slice(this.#queueHead);
				this.#queueHead = 0;
			}
			if (value !== undefined) {
				return Promise.resolve({ value, done: false });
			}
		}

		if (this.#done) {
			return Promise.resolve({ value: undefined, done: true });
		}

		const waiter = Promise.withResolvers<IteratorResult<AssistantMessageEvent>>();
		this.#waiters.push(waiter);
		return waiter.promise;
	}

	#dequeueWaiter(): PromiseWithResolvers<IteratorResult<AssistantMessageEvent>> | undefined {
		while (this.#waiterHead < this.#waiters.length) {
			const waiter = this.#waiters[this.#waiterHead];
			this.#waiters[this.#waiterHead] = undefined;
			this.#waiterHead++;
			if (this.#waiterHead >= this.#waiters.length) {
				this.#waiters.length = 0;
				this.#waiterHead = 0;
			} else if (this.#waiterHead > 64 && this.#waiterHead * 2 >= this.#waiters.length) {
				this.#waiters = this.#waiters.slice(this.#waiterHead);
				this.#waiterHead = 0;
			}
			if (waiter !== undefined) {
				return waiter;
			}
		}
		return undefined;
	}

	#closeRemainingWaiters(): void {
		let waiter = this.#dequeueWaiter();
		while (waiter) {
			waiter.resolve({ value: undefined, done: true });
			waiter = this.#dequeueWaiter();
		}
	}

	#settleResult(message: AssistantMessage): void {
		if (this.#resultSettled) return;
		this.#resultSettled = true;
		this.#resultDeferred.resolve(message);
	}
}

export function createLocalAssistantMessageEventStream(): AssistantMessageEventStream {
	return new LocalAssistantMessageEventStream();
}
