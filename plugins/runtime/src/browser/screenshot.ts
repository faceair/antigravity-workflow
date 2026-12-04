import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type * as Zlib from "node:zlib";
import type { CDPSession, ElementHandle, ElementScreenshotOptions, Page } from "puppeteer-core";
import { ToolError, throwIfAborted, usesCoordinateSafeImageSizing } from "../contracts";
import {
	DEFAULT_MIN_DIMENSION,
	paddedMapping,
	type ResizedImage,
	readImageHeaderDimensions,
	resizeImage,
} from "../utils/image-resize";
import { encodeRawPng } from "../utils/png-encode";
import { untilAbortedOrReleased } from "./op-timeouts";
import type { PointerFrame, PointerSpace } from "./pointer-space";
import type { RunOutput } from "../utils/run-output";
import type { ScreenshotResult, SessionSnapshot } from "./tab-protocol";
import {
	type ImageSize,
	Snowflake,
	anthropicSafeSize,
	fitLongEdge,
	logger,
	resolveToCwd,
	shortenPath,
	untilAborted,
} from "./utils";

let zlibCache: typeof Zlib | undefined;
function inflateSync(buf: Zlib.InputType): Buffer {
	if (!zlibCache) zlibCache = require("node:zlib") as typeof Zlib;
	return zlibCache.inflateSync(buf);
}

export interface ScreenshotOptions {
	selector?: string;
	fullPage?: boolean;
	silent?: boolean;
	annotate?: boolean;
	format?: ScreenshotFormat;
	quality?: number;
	ifChanged?: boolean;
	threshold?: number;
	path?: string;
}

export type ScreenshotFormat = "png" | "jpeg" | "webp";

const SCREENSHOT_FORMATS: readonly ScreenshotFormat[] = ["png", "jpeg", "webp"];
const SCREENSHOT_OPTION_KEYS = [
	"selector",
	"fullPage",
	"silent",
	"annotate",
	"format",
	"quality",
	"ifChanged",
	"threshold",
	"path",
] as const satisfies readonly (keyof ScreenshotOptions)[];

export function screenshotMime(format: ScreenshotFormat): ScreenshotCapture["mimeType"] {
	return format === "jpeg" ? "image/jpeg" : format === "webp" ? "image/webp" : "image/png";
}

export function validateScreenshotOptions(opts: ScreenshotOptions): void {
	for (const key in opts) {
		if (!(SCREENSHOT_OPTION_KEYS as readonly string[]).includes(key)) {
			throw new ToolError(
				`tab.screenshot() has no ${JSON.stringify(key)} option; it takes ${SCREENSHOT_OPTION_KEYS.join(", ")}`,
			);
		}
	}
	if (opts.format !== undefined && !SCREENSHOT_FORMATS.includes(opts.format)) {
		throw new ToolError(`tab.screenshot() format must be one of ${SCREENSHOT_FORMATS.join(", ")}`);
	}
	if (opts.path !== undefined && (typeof opts.path !== "string" || !opts.path)) {
		throw new ToolError("tab.screenshot() path must be a non-empty file path");
	}
}

export interface ScreenshotChangeResult {
	path?: string;
	changed: boolean;
	revision: number;
	pixelChangeRatio: number;
}

export interface ScreenshotHistory {
	png: Uint8Array;
	revision: number;
}

export interface DiffScreenshotOptions {
	threshold?: number;
	output?: string;
}

export interface DiffScreenshotResult {
	pixelChangeRatio: number;
	changed: boolean;
	diffPath: string;
}

export interface PdfMargin {
	top?: string | number;
	bottom?: string | number;
	left?: string | number;
	right?: string | number;
}

export interface PdfOptions {
	path?: string;
	format?: "letter" | "legal" | "tabloid" | "ledger" | "a0" | "a1" | "a2" | "a3" | "a4" | "a5" | "a6";
	landscape?: boolean;
	scale?: number;
	printBackground?: boolean;
	margin?: PdfMargin;
	pageRanges?: string;
}

export interface ScreenshotAnnotationTarget {
	id: number;
	role: string;
	name?: string;
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface DecodedPng {
	width: number;
	height: number;
	pixels: Uint8Array;
}

interface AnnotationElement {
	style: { cssText: string };
	textContent: string | null;
	setAttribute(name: string, value: string): void;
	appendChild(child: AnnotationElement): void;
	remove(): void;
}

interface AnnotationDocument {
	documentElement: { appendChild(child: AnnotationElement): void };
	createElement(tag: string): AnnotationElement;
	querySelector(selector: string): AnnotationElement | null;
}

export type ScreenshotArea = "viewport" | "page" | "element";

export interface ScreenshotCapture {
	bytes: Uint8Array;
	mimeType: "image/png" | "image/jpeg" | "image/webp";
	area: ScreenshotArea;
	scale: number | undefined;
	keepCapture?: boolean;
	path?: string;
	inFrame?: boolean;
	silent?: boolean;
	notes?: readonly string[];
}

export interface ScreenshotRun {
	session: SessionSnapshot;
	output: RunOutput;
	screenshots: ScreenshotResult[];
	pointer: PointerSpace;
}

export function screenshotScope(opts: ScreenshotOptions): string {
	if (opts.selector) return `selector:${opts.selector}`;
	return opts.fullPage ? "fullPage" : "page";
}

export function screenshotArea(opts: ScreenshotOptions): ScreenshotArea {
	if (opts.selector) return "element";
	return opts.fullPage ? "page" : "viewport";
}

export function screenshotThreshold(value: number | undefined): number {
	if (value === undefined) return 0;
	if (!Number.isFinite(value) || value < 0 || value > 1) {
		throw new ToolError("Screenshot threshold must be a finite number from 0 to 1");
	}
	return value;
}

export function screenshotQuality(opts: ScreenshotOptions): number | undefined {
	if (opts.quality === undefined) return undefined;
	if (opts.format !== "jpeg" && opts.format !== "webp") {
		throw new ToolError('Screenshot quality is only valid with format: "jpeg" or "webp"');
	}
	if (!Number.isInteger(opts.quality) || opts.quality < 0 || opts.quality > 100) {
		throw new ToolError("Screenshot quality must be an integer from 0 to 100");
	}
	return opts.quality;
}

const SCREENSHOT_MAX_EDGE = 2000;
const COORDINATE_SAFE_MAX_WIDTH = 1280;
const COORDINATE_SAFE_MAX_HEIGHT = 896;

const SCREENSHOT_AREA_TARGET = {
	page: "CSS pixels from the page's top-left corner (tab.clickAt takes viewport positions)",
	element: "CSS pixels from the element's top-left corner",
} as const;

function modelVisibleEdge(size: ImageSize | undefined, modelName: string | undefined): number {
	const safe = usesCoordinateSafeImageSizing(modelName);
	const cap = safe ? COORDINATE_SAFE_MAX_WIDTH : SCREENSHOT_MAX_EDGE;
	if (!size || Math.min(size.width, size.height) < DEFAULT_MIN_DIMENSION) return cap;
	let fitted = fitLongEdge(size, cap);
	if (safe) {
		if (fitted.height > COORDINATE_SAFE_MAX_HEIGHT) {
			const scale = COORDINATE_SAFE_MAX_HEIGHT / fitted.height;
			fitted = {
				width: Math.max(1, Math.round(fitted.width * scale)),
				height: COORDINATE_SAFE_MAX_HEIGHT,
			};
		}
		fitted = anthropicSafeSize(fitted);
	}
	return Math.max(fitted.width, fitted.height);
}

function pointerFrame(resized: ResizedImage, scale: number): PointerFrame | undefined {
	if (!resized.originalWidth || !resized.originalHeight || !resized.width || !resized.height) return undefined;
	const viewport = {
		width: Math.round(resized.originalWidth / scale),
		height: Math.round(resized.originalHeight / scale),
	};
	const content = resized.paddedContent ?? { left: 0, top: 0, right: 1, bottom: 1 };
	const width = Math.round((content.right - content.left) * resized.width);
	const height = Math.round((content.bottom - content.top) * resized.height);
	if (!resized.paddedContent && Math.abs(width - viewport.width) <= 1 && Math.abs(height - viewport.height) <= 1) {
		return undefined;
	}
	return {
		viewport,
		left: Math.round(content.left * resized.width),
		top: Math.round(content.top * resized.height),
		width,
		height,
	};
}

function coordinateNote(
	area: ScreenshotArea,
	scale: number | undefined,
	resized: ResizedImage,
	frame: PointerFrame | undefined,
): string | undefined {
	if (!resized.originalWidth || !resized.width) return undefined;
	if (scale === undefined) {
		return "The screenshot's scale to CSS pixels could not be read; target elements by selector or id rather than tab.clickAt.";
	}
	if (area === "viewport") {
		if (!frame) return undefined;
		return `This image is the ${frame.viewport.width}x${frame.viewport.height} viewport rescaled: clickAt, mouseMove and drag points are positions on this image. Pass {css: true} with a position measured on the page (box, evaluate) instead of rescaling it.`;
	}
	const target = SCREENSHOT_AREA_TARGET[area];
	if (resized.paddedContent) return paddedMapping(resized, resized.paddedContent, scale, target);
	const factor = (resized.originalWidth / resized.width / scale).toFixed(2);
	return factor === "1.00" ? undefined : `Multiply image coordinates by ${factor} to get ${target}.`;
}

export async function emitScreenshot(
	capture: ScreenshotCapture,
	run: ScreenshotRun,
	signal?: AbortSignal,
): Promise<string> {
	const { session } = run;
	const scale = capture.scale !== undefined && capture.scale > 0 ? capture.scale : undefined;
	const header = readImageHeaderDimensions(capture.bytes);
	const density = scale ?? 1;
	const edge = modelVisibleEdge(
		header && { width: Math.round(header.width / density), height: Math.round(header.height / density) },
		session.modelName,
	);
	const resized = await resizeImage(
		{ bytes: capture.bytes, mimeType: capture.mimeType },
		{ maxWidth: edge, maxHeight: edge, jpegQuality: 70, excludeWebP: session.excludeWebP },
	);
	throwIfAborted(signal);
	const kept = capture.keepCapture === true || capture.path !== undefined || !!session.browserScreenshotDir;
	const saved = kept ? capture.bytes : resized.buffer;
	const mimeType = kept ? capture.mimeType : resized.mimeType;
	const ext = mimeType === "image/webp" ? "webp" : mimeType === "image/jpeg" ? "jpg" : "png";
	const dest =
		capture.path ??
		(session.browserScreenshotDir
			? path.join(
					session.browserScreenshotDir,
					`${capture.inFrame ? "frame-screenshot" : "screenshot"}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, -1)}.${ext}`,
				)
			: path.join(os.tmpdir(), `${capture.inFrame ? "omp-frame-sshots" : "omp-sshots"}-${Snowflake.next()}.${ext}`));
	await Bun.write(dest, saved);
	throwIfAborted(signal);
	run.screenshots.push({ dest, mimeType, bytes: saved.length, width: resized.width, height: resized.height });
	if (capture.silent) return dest;

	const frame = capture.area === "viewport" && scale !== undefined ? pointerFrame(resized, scale) : undefined;
	let line = `Screenshot ${resized.width}x${resized.height}`;
	if (kept) line += `, full size saved to ${shortenPath(dest)}`;
	line += ".";
	if (resized.decodeFailed) line += " The image decoder failed, so this is the original image.";
	const note = coordinateNote(capture.area, scale, resized, frame);
	if (note) line += ` ${note}`;
	run.output.push({ type: "text", text: [line, ...(capture.notes ?? [])].join("\n") });
	run.output.push({ type: "image", data: resized.data, mimeType: resized.mimeType, detail: "original" });
	if (capture.area === "viewport") run.pointer.use(frame);
	return dest;
}

const RENDER_FRAME_WAIT_MS = 1_500;
const STALLED_CAPTURE_MS = 5_000;

async function waitForRenderFrame(page: Page, signal: AbortSignal | undefined): Promise<boolean> {
	return await untilAborted(signal, () =>
		page.evaluate(
			(waitMs: number) =>
				new Promise<boolean>(resolve => {
					const pageGlobal = globalThis as unknown as {
						document: {
							visibilityState: string;
							addEventListener(type: string, listener: () => void): void;
							removeEventListener(type: string, listener: () => void): void;
						};
						requestAnimationFrame(callback: () => void): number;
						setTimeout(callback: () => void, ms: number): number;
					};
					const { document } = pageGlobal;
					if (document.visibilityState === "hidden") return resolve(true);
					const finish = (drew: boolean): void => {
						document.removeEventListener("visibilitychange", done);
						resolve(drew);
					};
					const done = (): void => finish(true);
					document.addEventListener("visibilitychange", done);
					pageGlobal.requestAnimationFrame(done);
					pageGlobal.setTimeout(() => finish(false), waitMs);
				}),
			RENDER_FRAME_WAIT_MS,
		),
	);
}

async function captureAfterFrame(
	page: Page,
	signal: AbortSignal | undefined,
	capture: (fromSurface: boolean | undefined) => Promise<Uint8Array>,
): Promise<Uint8Array> {
	if (await waitForRenderFrame(page, signal)) return await untilAborted(signal, () => capture(undefined));
	logger.debug("Browser screenshot: page drew no animation frame; capturing from the view");
	const { promise: stalled, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(
		() =>
			reject(
				new ToolError(
					`Screenshot failed: the page's renderer stopped drawing (no animation frame in ${RENDER_FRAME_WAIT_MS}ms and no capture in ${STALLED_CAPTURE_MS}ms). DOM helpers still work; reopen the tab with kill:true to get a fresh renderer.`,
				),
			),
		STALLED_CAPTURE_MS,
	);
	try {
		return await untilAborted(signal, () => Promise.race([capture(false), stalled]));
	} finally {
		clearTimeout(timer);
	}
}

export async function whileDrawing<T>(
	page: Page,
	signal: AbortSignal | undefined,
	capture: () => Promise<T>,
): Promise<T> {
	let session: CDPSession | undefined;
	try {
		try {
			const screencast = await untilAbortedOrReleased(signal, page.createCDPSession(), late => late.detach());
			session = screencast;
			await untilAborted(signal, () =>
				screencast.send("Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 1, maxHeight: 1 }),
			);
		} catch (error) {
			signal?.throwIfAborted();
			logger.debug("Browser screenshot screencast unavailable; capturing without it", { error: String(error) });
		}
		return await capture();
	} finally {
		if (session) {
			await session.send("Page.stopScreencast").catch(() => undefined);
			await session.detach().catch(() => undefined);
		}
	}
}

export async function captureScreenshotBuffer(
	page: Page,
	opts: ScreenshotOptions,
	signal: AbortSignal | undefined,
	resolveSelector: (selector: string) => Promise<ElementHandle | null>,
	format: ScreenshotFormat = opts.format ?? "png",
): Promise<Uint8Array> {
	const quality = format === "png" ? undefined : screenshotQuality({ ...opts, format });
	if (opts.selector) {
		const handle = await resolveSelector(opts.selector);
		if (!handle) throw new ToolError("Screenshot selector did not resolve to an element");
		try {
			await untilAborted(signal, () =>
				handle.evaluate(el => {
					const target = el as unknown as {
						scrollIntoView: (options: { behavior: string; block: string; inline: string }) => void;
					};
					target.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
				}),
			).catch(() => undefined);
			return await captureAfterFrame(page, signal, fromSurface => {
				const shotOptions: ElementScreenshotOptions = { type: format, quality, scrollIntoView: false, fromSurface };
				return handle.screenshot(shotOptions);
			});
		} finally {
			await handle.dispose().catch(() => undefined);
		}
	}
	return await captureAfterFrame(page, signal, fromSurface =>
		page.screenshot({ type: format, quality, fullPage: opts.fullPage ?? false, fromSurface }),
	);
}

export function installAnnotationOverlayInPage(payload: {
	token: string;
	targets: ScreenshotAnnotationTarget[];
}): void {
	const pageGlobal = globalThis as unknown as { document: AnnotationDocument };
	const doc = pageGlobal.document;
	const root = doc.createElement("div");
	root.setAttribute("data-omp-screenshot-annotations", payload.token);
	root.style.cssText = "position:absolute;left:0;top:0;z-index:2147483647;pointer-events:none";
	for (const target of payload.targets) {
		const outline = doc.createElement("div");
		outline.style.cssText = `position:absolute;left:${target.x}px;top:${target.y}px;width:${target.width}px;height:${target.height}px;box-sizing:border-box;border:2px solid #ff2bd6;background:rgba(255,43,214,.08)`;
		const label = doc.createElement("span");
		label.textContent = `[${target.id}]`;
		label.style.cssText =
			"position:absolute;left:-2px;top:-20px;padding:1px 4px;border:1px solid #111;border-radius:3px;background:#ffeb3b;color:#111;font:700 13px/16px ui-monospace,monospace;white-space:nowrap";
		outline.appendChild(label);
		root.appendChild(outline);
	}
	doc.documentElement.appendChild(root);
}

export function removeAnnotationOverlayInPage(token: string): void {
	const pageGlobal = globalThis as unknown as { document: AnnotationDocument };
	const doc = pageGlobal.document;
	doc.querySelector(`[data-omp-screenshot-annotations="${token}"]`)?.remove();
}

export async function installScreenshotAnnotations(
	page: Page,
	targets: readonly ScreenshotAnnotationTarget[],
	signal: AbortSignal | undefined,
): Promise<() => Promise<void>> {
	const token = `omp-screenshot-${crypto.randomUUID()}`;
	await untilAborted(signal, () => page.evaluate(installAnnotationOverlayInPage, { token, targets: [...targets] }));
	return async () => {
		await page.evaluate(removeAnnotationOverlayInPage, token).catch(() => undefined);
	};
}

export function formatScreenshotLegend(targets: readonly ScreenshotAnnotationTarget[]): string {
	const lines = targets.map(target => {
		const name = target.name ? ` ${JSON.stringify(target.name)}` : "";
		return `[${target.id}] ${target.role}${name}`;
	});
	return ["[Screenshot annotation legend — page-derived text]", ...lines, "[End screenshot annotation legend]"].join(
		"\n",
	);
}

function paethPredictor(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

export function decodePng(buffer: Uint8Array): DecodedPng {
	const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
	if (signature.some((byte, index) => buffer[index] !== byte)) throw new ToolError("Expected a PNG image");
	let width = 0;
	let height = 0;
	let bitDepth = 0;
	let colorType = 0;
	let interlace = 0;
	const idat: Uint8Array[] = [];
	for (let offset = 8; offset + 12 <= buffer.length; ) {
		const view = new DataView(buffer.buffer, buffer.byteOffset + offset, 8);
		const length = view.getUint32(0);
		const type = String.fromCharCode(
			buffer[offset + 4]!,
			buffer[offset + 5]!,
			buffer[offset + 6]!,
			buffer[offset + 7]!,
		);
		const dataStart = offset + 8;
		const dataEnd = dataStart + length;
		if (dataEnd + 4 > buffer.length) throw new ToolError("PNG chunk extends beyond the input");
		if (type === "IHDR") {
			const header = new DataView(buffer.buffer, buffer.byteOffset + dataStart, length);
			width = header.getUint32(0);
			height = header.getUint32(4);
			bitDepth = buffer[dataStart + 8]!;
			colorType = buffer[dataStart + 9]!;
			interlace = buffer[dataStart + 12]!;
		} else if (type === "IDAT") {
			idat.push(buffer.slice(dataStart, dataEnd));
		} else if (type === "IEND") {
			break;
		}
		offset = dataEnd + 4;
	}
	if (!width || !height || !idat.length) throw new ToolError("PNG is missing required image data");
	if (bitDepth !== 8 || interlace !== 0 || ![0, 2, 4, 6].includes(colorType)) {
		throw new ToolError("PNG comparison supports non-interlaced 8-bit grayscale, RGB, gray-alpha, and RGBA images");
	}
	const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
	const compressed = Buffer.concat(idat.map(chunk => Buffer.from(chunk)));
	const raw = inflateSync(compressed);
	const stride = width * channels;
	if (raw.length !== (stride + 1) * height) throw new ToolError("PNG scanline data has an unexpected size");
	const unfiltered = new Uint8Array(stride * height);
	for (let y = 0; y < height; y++) {
		const filter = raw[y * (stride + 1)]!;
		for (let x = 0; x < stride; x++) {
			const encoded = raw[y * (stride + 1) + x + 1]!;
			const outIndex = y * stride + x;
			const left = x >= channels ? unfiltered[outIndex - channels]! : 0;
			const up = y > 0 ? unfiltered[outIndex - stride]! : 0;
			const upperLeft = y > 0 && x >= channels ? unfiltered[outIndex - stride - channels]! : 0;
			let value: number;
			if (filter === 0) value = encoded;
			else if (filter === 1) value = encoded + left;
			else if (filter === 2) value = encoded + up;
			else if (filter === 3) value = encoded + Math.floor((left + up) / 2);
			else if (filter === 4) value = encoded + paethPredictor(left, up, upperLeft);
			else throw new ToolError(`Unsupported PNG scanline filter ${filter}`);
			unfiltered[outIndex] = value & 0xff;
		}
	}
	const pixels = new Uint8Array(width * height * 4);
	for (let i = 0, out = 0; i < unfiltered.length; i += channels, out += 4) {
		if (colorType === 0) {
			pixels[out] = unfiltered[i]!;
			pixels[out + 1] = unfiltered[i]!;
			pixels[out + 2] = unfiltered[i]!;
			pixels[out + 3] = 255;
		} else if (colorType === 2) {
			pixels[out] = unfiltered[i]!;
			pixels[out + 1] = unfiltered[i + 1]!;
			pixels[out + 2] = unfiltered[i + 2]!;
			pixels[out + 3] = 255;
		} else if (colorType === 4) {
			pixels[out] = unfiltered[i]!;
			pixels[out + 1] = unfiltered[i]!;
			pixels[out + 2] = unfiltered[i]!;
			pixels[out + 3] = unfiltered[i + 1]!;
		} else {
			pixels.set(unfiltered.subarray(i, i + 4), out);
		}
	}
	return { width, height, pixels };
}

export function encodePng(image: DecodedPng): Buffer {
	if (image.pixels.length !== image.width * image.height * 4) throw new ToolError("RGBA pixel buffer size mismatch");
	return encodeRawPng(image.pixels, image.width, image.height, 4);
}

function rgbaAt(image: DecodedPng, x: number, y: number): readonly [number, number, number, number] {
	if (x >= image.width || y >= image.height) return [0, 0, 0, 0];
	const index = (y * image.width + x) * 4;
	return [image.pixels[index]!, image.pixels[index + 1]!, image.pixels[index + 2]!, image.pixels[index + 3]!];
}

const PIXEL_CHANNEL_TOLERANCE = 2;

function pixelChanged(before: DecodedPng, after: DecodedPng, x: number, y: number): boolean {
	const a = rgbaAt(before, x, y);
	const b = rgbaAt(after, x, y);
	for (let channel = 0; channel < 4; channel++) {
		if (Math.abs(a[channel]! - b[channel]!) > PIXEL_CHANNEL_TOLERANCE) return true;
	}
	return false;
}

export function pngPixelChangeRatio(previous: Uint8Array, current: Uint8Array): number {
	const before = decodePng(previous);
	const after = decodePng(current);
	const width = Math.max(before.width, after.width);
	const height = Math.max(before.height, after.height);
	let changed = 0;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			if (pixelChanged(before, after, x, y)) changed++;
		}
	}
	return width * height === 0 ? 0 : changed / (width * height);
}

export interface ScreenshotDiffRun {
	session: Pick<SessionSnapshot, "cwd" | "excludeWebP">;
	output: RunOutput;
	screenshots: ScreenshotResult[];
	signal?: AbortSignal;
}

export async function emitScreenshotDiff(
	baselinePath: string,
	opts: DiffScreenshotOptions,
	run: ScreenshotDiffRun,
	capture: () => Promise<Uint8Array>,
): Promise<DiffScreenshotResult> {
	const threshold = screenshotThreshold(opts.threshold);
	const absoluteBaseline = resolveToCwd(baselinePath, run.session.cwd);
	const baseline = await untilAborted(run.signal, () => fs.readFile(absoluteBaseline));
	const diff = createPngDiff(baseline, await capture());
	const changed = diff.pixelChangeRatio > threshold;
	const diffPath = opts.output
		? resolveToCwd(opts.output, run.session.cwd)
		: path.join(os.tmpdir(), `omp-screenshot-diff-${Snowflake.next()}.png`);
	await Bun.write(diffPath, diff.png);
	const resized = await resizeImage(
		{ bytes: diff.png, mimeType: "image/png" },
		{ maxWidth: 1024, maxHeight: 1024, maxBytes: 150 * 1024, jpegQuality: 70, excludeWebP: run.session.excludeWebP },
	);
	run.screenshots.push({
		dest: diffPath,
		mimeType: "image/png",
		bytes: diff.png.length,
		width: resized.width,
		height: resized.height,
	});
	run.output.push({
		type: "text",
		text: `Screenshot diff: ${diff.pixelChangeRatio.toFixed(6)} changed-pixel ratio (${changed ? "changed" : "unchanged"}); saved to ${diffPath}`,
	});
	run.output.push({ type: "image", data: resized.data, mimeType: resized.mimeType });
	return { pixelChangeRatio: diff.pixelChangeRatio, changed, diffPath };
}

export function createPngDiff(baseline: Uint8Array, current: Uint8Array): { png: Buffer; pixelChangeRatio: number } {
	const before = decodePng(baseline);
	const after = decodePng(current);
	const width = Math.max(before.width, after.width);
	const height = Math.max(before.height, after.height);
	const pixels = new Uint8Array(width * height * 4);
	let changed = 0;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const index = (y * width + x) * 4;
			if (pixelChanged(before, after, x, y)) {
				changed++;
				pixels.set([255, 0, 180, 255], index);
			} else {
				const b = rgbaAt(after, x, y);
				const gray = Math.round((b[0] + b[1] + b[2]) / 3);
				pixels.set([gray, gray, gray, 128], index);
			}
		}
	}
	return {
		png: encodePng({ width, height, pixels }),
		pixelChangeRatio: width * height === 0 ? 0 : changed / (width * height),
	};
}
