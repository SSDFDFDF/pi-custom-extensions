/** Byte-oriented SSE framing. Text is decoded once per complete line, never per chunk. */
export interface SseEvent {
	name: string;
	data: string;
	hasData: boolean;
	valid: boolean;
	/** Only comments, empty lines and SSE transport metadata. */
	heartbeat: boolean;
}

export class SseFramer {
	private line = new Uint8Array(256);
	private lineLength = 0;
	private eventBytes = 0;
	private skipLF = false;
	private endingBytes = 0;
	private pendingContinuation: SseEvent | undefined;
	private firstLine = true;
	private data: string[] = [];
	private name = "";
	private valid = true;
	private heartbeat = true;
	private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	disabled = false;
	disabledReason: string | undefined;

	constructor(private readonly maxEventBytes: number, private readonly googleBoundaries = false) {}

	get partial(): boolean {
		return this.eventBytes !== 0 || this.pendingContinuation !== undefined;
	}

	private resetEvent(): void {
		this.eventBytes = 0;
		this.endingBytes = 0;
		this.data = [];
		this.name = "";
		this.valid = true;
		this.heartbeat = true;
		this.pendingContinuation = undefined;
	}

	/**
	 * Return the exact byte prefix to forward. Generic SSE dispatches at CR and
	 * swallows its paired LF, so a hard terminal always stops at that CR.
	 * Google instead needs a complete SDK delimiter (LF LF, CR CR, or CRLF CRLF).
	 * Its final CRLF continuation stays pending across chunks, even for soft tails;
	 * an incompatible delimiter permanently disables inspection without losing bytes.
	 */
	scan(bytes: Uint8Array, onEvent: (event: SseEvent) => boolean): number {
		if (this.disabled) return bytes.length;
		for (let i = 0; i < bytes.length; i++) {
			const byte = bytes[i]!;
			this.endingBytes = ((this.endingBytes << 8) | byte) >>> 0;
			if (this.pendingContinuation) {
				if (byte !== 10) {
					this.dispose("unsupported-event-boundary");
					return bytes.length;
				}
				if (++this.eventBytes > this.maxEventBytes) {
					this.dispose("max-event-bytes");
					return bytes.length;
				}
				const event = this.pendingContinuation;
				this.skipLF = false;
				this.resetEvent();
				if (!onEvent(event)) return i + 1;
				continue;
			}
			if (this.skipLF) {
				this.skipLF = false;
				if (byte === 10) {
					// A paired LF after an event boundary belongs to the completed line.
					if (this.eventBytes > 0 && ++this.eventBytes > this.maxEventBytes) {
						this.dispose("max-event-bytes");
						return bytes.length;
					}
					continue;
				}
			}
			if (++this.eventBytes > this.maxEventBytes) {
				this.dispose("max-event-bytes");
				return bytes.length;
			}
			if (byte !== 10 && byte !== 13) {
				if (this.lineLength === this.line.length) {
					const grown = new Uint8Array(Math.min(this.maxEventBytes, this.line.length * 2));
					grown.set(this.line);
					this.line = grown;
				}
				this.line[this.lineLength++] = byte;
				continue;
			}
			this.skipLF = byte === 13;
			let text: string;
			try {
				text = this.decoder.decode(this.line.subarray(0, this.lineLength));
			} catch {
				this.valid = false;
				text = "\ufffd";
			}
			this.lineLength = 0;
			if (this.firstLine) {
				this.firstLine = false;
				if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
			}
			if (text === "") {
				const event: SseEvent = {
					name: this.name,
					data: this.data.join("\n"),
					hasData: this.data.length > 0,
					valid: this.valid,
					heartbeat: this.heartbeat,
				};
				if (this.googleBoundaries) {
					const lastTwo = this.endingBytes & 0xffff;
					if ((this.endingBytes & 0xffffff) === 0x0d0a0d) {
						// CRLF CR is an SSE boundary but not yet consumable by Google.
						this.pendingContinuation = event;
						continue;
					}
					if (lastTwo !== 0x0a0a && lastTwo !== 0x0d0d && this.endingBytes !== 0x0d0a0d0a) {
						this.dispose("unsupported-event-boundary");
						return bytes.length;
					}
				}
				this.resetEvent();
				if (!onEvent(event)) return i + 1;
				continue;
			}
			if (text.startsWith(":")) continue;
			const colon = text.indexOf(":");
			const field = colon < 0 ? text : text.slice(0, colon);
			let value = colon < 0 ? "" : text.slice(colon + 1);
			if (value.startsWith(" ")) value = value.slice(1);
			if (field === "data") {
				this.data.push(value);
				this.heartbeat = false;
			} else if (field === "event") {
				this.name = value;
				this.heartbeat = false;
			} else if (field !== "id" && field !== "retry") {
				this.heartbeat = false;
			}
		}
		return bytes.length;
	}

	/** Permanent passthrough, including after an over-limit event's eventual delimiter. */
	dispose(reason?: string): void {
		this.disabled = true;
		this.disabledReason ??= reason;
		this.line = new Uint8Array(0);
		this.lineLength = 0;
		this.skipLF = false;
		this.resetEvent();
	}
}
