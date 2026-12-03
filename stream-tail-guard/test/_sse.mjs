/** Dependency-free SSE/stream helpers; all timers and reader locks are scoped. */
export const encoder = new TextEncoder();
export const decoder = new TextDecoder();
export const sse = (event, payload) =>
	`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(payload)}\n\n`;
export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const asBytes = (value) => typeof value === "string" ? encoder.encode(value) : value;

export function source(chunks, { hang = true, onCancel, onPull, highWaterMark = 0 } = {}) {
	let index = 0;
	return new ReadableStream({
		pull(controller) {
			onPull?.();
			if (index < chunks.length) controller.enqueue(asBytes(chunks[index++]));
			else if (hang) return new Promise(() => {});
			else controller.close();
		},
		cancel(reason) { return onCancel?.(reason); },
	}, { highWaterMark });
}

/** A source whose arrivals can be controlled independently of downstream consumption. */
export function controlled({ onCancel } = {}) {
	let controller;
	let pulls = 0;
	let cancels = 0;
	const stream = new ReadableStream({
		start(value) { controller = value; },
		pull() { pulls++; },
		cancel(reason) { cancels++; return onCancel?.(reason); },
	}, { highWaterMark: 0 });
	return {
		stream,
		push: (value) => controller.enqueue(asBytes(value)),
		close: () => controller.close(),
		error: (error) => controller.error(error),
		get pulls() { return pulls; },
		get cancels() { return cancels; },
	};
}

export async function within(promise, timeoutMs = 1500) {
	let timer;
	try {
		return await Promise.race([
			promise,
			new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timed out waiting for stream")), timeoutMs); }),
		]);
	} finally { clearTimeout(timer); }
}

export async function drainBytes(stream, { timeoutMs = 1500 } = {}) {
	const reader = stream.getReader();
	const chunks = [];
	let length = 0;
	try {
		for (;;) {
			const next = await within(reader.read(), timeoutMs);
			if (next.done) {
				const result = new Uint8Array(length);
				let offset = 0;
				for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
				return result;
			}
			chunks.push(next.value);
			length += next.value.length;
		}
	} catch (error) {
		void reader.cancel(error).catch(() => {});
		throw error;
	} finally { reader.releaseLock(); }
}

export async function drain(stream, options) {
	return new TextDecoder().decode(await drainBytes(stream, options));
}

/** Deterministic byte partitions, including cuts inside UTF-8 code points and CRLF. */
export function partition(value, seed = 1, maxChunk = 23) {
	const bytes = asBytes(value);
	const result = [];
	let offset = 0;
	while (offset < bytes.length) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		const end = Math.min(bytes.length, offset + 1 + seed % maxChunk);
		result.push(bytes.subarray(offset, end));
		offset = end;
	}
	return result;
}

export const requestOptions = (signal) => ({ apiKey: "k", reasoning: "off", ...(signal ? { signal } : {}) });
