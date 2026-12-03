/**
 * Chrome native messaging host framing and relay session loop.
 *
 * Chrome starts one host per `chrome.runtime.connectNative` port and talks to it over stdio: every message is a
 * uint32 little-endian byte length followed by that many bytes of UTF-8 JSON. stdout carries only those frames; logs
 * go to stderr.
 *
 * Chrome caps host→extension messages at 1 MiB, so long lines go out as `chunk` frames.
 * Derived from oh-my-pi (MIT License).
 */
import { isRecord } from "../../contracts";
import { serveRelayLink } from "./native-relay";
import type { FromNativeHost, ToNativeHost } from "./protocol";

/** Largest encoded frame the host writes; under Chrome's 1 MiB host→extension cap with headroom. */
export const NATIVE_FRAME_LIMIT = 900 * 1024;
/** Characters per `chunk` piece before shrinking to fit {@link NATIVE_FRAME_LIMIT}. */
const CHUNK_CHARS = 256 * 1024;
const frameDecoder = new TextDecoder();

/** Process boundary of the native host; tests swap stdio. */
export interface NativeRelayHostIo {
	/** Chrome's side of the port: length-prefixed JSON frames, ends when the extension disconnects. */
	input: ReadableStream<Uint8Array>;
	/** Writes one complete length-prefixed frame to Chrome. */
	write(bytes: Uint8Array): void;
	/** Port the relay serves (or joins) on (`0` for an OS-assigned loopback port). */
	relayPort: number;
	/** Optional state dir where the endpoint discovery file is published. */
	stateDir?: string;
	/** Whether `/ext` WebSocket upgrades are allowed (default `true`; native host sets `false`). */
	allowExtWebSocket?: boolean;
	/** Diagnostics; never stdout. */
	log(message: string): void;
}

/** Encodes one native messaging frame (4-byte LE length prefix + UTF-8 JSON). */
export function encodeNativeFrame(message: FromNativeHost | ToNativeHost): Uint8Array {
	const body = Buffer.from(JSON.stringify(message), "utf8");
	const frame = new Uint8Array(4 + body.byteLength);
	new DataView(frame.buffer).setUint32(0, body.byteLength, true);
	frame.set(body, 4);
	return frame;
}

/** Incremental decoder for length-prefixed native messaging frames. */
export class NativeFrameReader {
	#buffer = Buffer.alloc(0);

	/** Appends bytes and returns every message they complete. */
	push(bytes: Uint8Array): unknown[] {
		const joined = Buffer.concat([this.#buffer, bytes]);
		const messages: unknown[] = [];
		let offset = 0;
		while (joined.byteLength - offset >= 4) {
			const length = joined.readUInt32LE(offset);
			if (joined.byteLength - offset - 4 < length) break;
			messages.push(JSON.parse(frameDecoder.decode(joined.subarray(offset + 4, offset + 4 + length))));
			offset += 4 + length;
		}
		this.#buffer = offset === 0 ? joined : Buffer.from(joined.subarray(offset));
		return messages;
	}
}

/**
 * Splits one relay line into the native frames that carry it: a single `relay` frame when it fits under
 * {@link NATIVE_FRAME_LIMIT}, else `chunk` frames the extension concatenates in `index` order.
 */
export function lineFrames(line: string, chunkId: number): FromNativeHost[] {
	const whole: FromNativeHost = { t: "relay", line };
	if (Buffer.byteLength(JSON.stringify(whole), "utf8") <= NATIVE_FRAME_LIMIT) return [whole];
	const frames: FromNativeHost[] = [];
	let start = 0;
	while (start < line.length) {
		let end = Math.min(line.length, start + CHUNK_CHARS);
		for (;;) {
			// Never split a surrogate pair (high surrogate D800–DBFF last) across chunks.
			const last = line.charCodeAt(end - 1);
			if (end < line.length && last >= 0xd800 && last <= 0xdbff) end--;
			const frame: FromNativeHost = {
				t: "chunk",
				relay: true,
				id: chunkId,
				index: frames.length,
				last: end === line.length,
				data: line.slice(start, end),
			};
			if (Buffer.byteLength(JSON.stringify(frame), "utf8") <= NATIVE_FRAME_LIMIT) {
				frames.push(frame);
				break;
			}
			end = start + Math.max(1, Math.floor((end - start) / 2));
		}
		start = end;
	}
	return frames;
}

function isToNativeHost(value: unknown): value is ToNativeHost {
	if (!isRecord(value)) return false;
	switch (value.t) {
		case "link":
			return typeof value.extensionId === "string";
		case "relay":
			return typeof value.line === "string";
		default:
			return false;
	}
}

/**
 * Runs one native relay host session over `io`; resolves once the extension disconnects (stdin EOF) or the server restarts.
 */
export async function serveNativeRelayHost(io: NativeRelayHostIo): Promise<void> {
	let disconnected = false;
	const send = (message: FromNativeHost) => {
		if (!disconnected) io.write(encodeNativeFrame(message));
	};
	let chunkSeq = 0;
	const sendRelayLine = (line: string) => {
		for (const frame of lineFrames(line, ++chunkSeq)) send(frame);
	};
	const reader = io.input.getReader();
	const frames = new NativeFrameReader();
	const queued: ToNativeHost[] = [];

	/** Next extension message, or null once the port closed. */
	const next = async (): Promise<ToNativeHost | null> => {
		for (;;) {
			const message = queued.shift();
			if (message) return message;
			const { done, value } = await reader.read();
			if (done) {
				disconnected = true;
				return null;
			}
			for (const decoded of frames.push(value)) {
				if (isToNativeHost(decoded)) queued.push(decoded);
				else io.log(`ignoring malformed message ${JSON.stringify(decoded).slice(0, 200)}`);
			}
		}
	};

	const first = await next();
	if (first === null) return;
	if (first.t !== "link") {
		io.log(`unexpected initial message ${first.t}; expected link{extensionId}`);
		return;
	}
	await serveRelayLink({
		port: io.relayPort,
		extensionId: first.extensionId,
		stateDir: io.stateDir,
		allowExtWebSocket: io.allowExtWebSocket,
		next,
		send,
		relayLine: sendRelayLine,
		log: io.log,
	});
}

/** Entry helper for serving Chrome Native Messaging over this process's stdio. */
export async function runNativeHost(
	relayPort = 0,
	stateDir?: string,
	options: { allowExtWebSocket?: boolean } = {},
): Promise<void> {
	let flushed = Promise.resolve();
	await serveNativeRelayHost({
		input: Bun.stdin.stream(),
		write: bytes => {
			const { promise, resolve } = Promise.withResolvers<void>();
			process.stdout.write(bytes, () => resolve());
			flushed = promise;
		},
		relayPort,
		stateDir,
		allowExtWebSocket: options.allowExtWebSocket,
		log: message => {
			process.stderr.write(`omp-runtime native host: ${message}\n`);
		},
	});
	await flushed;
}
