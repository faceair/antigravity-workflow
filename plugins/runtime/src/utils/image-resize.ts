/**
 * Image resize, header inspection, and padding utilities backed by Bun.Image.
 * Derived from oh-my-pi (MIT License).
 */
import type * as Zlib from "node:zlib";
import type { ImageContentBlock } from "../contracts";
import { encodeRawPng } from "./png-encode";

let zlibCache: typeof Zlib | undefined;
function inflateSync(buf: Zlib.InputType): Buffer {
	if (!zlibCache) zlibCache = require("node:zlib") as typeof Zlib;
	return zlibCache.inflateSync(buf);
}

export interface BoxEdges {
	top: number;
	bottom: number;
	left: number;
	right: number;
}

export interface ImageResizeOptions {
	maxWidth?: number;
	maxHeight?: number;
	minDimension?: number;
	maxBytes?: number;
	jpegQuality?: number;
	excludeWebP?: boolean;
}

export interface ResizedImage {
	buffer: Uint8Array;
	mimeType: string;
	originalWidth: number;
	originalHeight: number;
	width: number;
	height: number;
	wasResized: boolean;
	decodeFailed?: boolean;
	paddedContent?: BoxEdges;
	readonly data: string;
}

export interface ImageBytesInput {
	bytes: Uint8Array;
	mimeType?: string;
	data?: string;
}

const DEFAULT_MAX_BYTES = 500 * 1024;
export const DEFAULT_MIN_DIMENSION = 200;
const JUDGMENT_IMAGE_PATCH_SIDE = 28;

const DEFAULT_OPTIONS: Required<Omit<ImageResizeOptions, "excludeWebP">> = {
	maxWidth: 1568,
	maxHeight: 1568,
	maxBytes: DEFAULT_MAX_BYTES,
	jpegQuality: 80,
	minDimension: DEFAULT_MIN_DIMENSION,
};

export interface ImageHeaderDimensions {
	width: number;
	height: number;
	mimeType: string;
}

function readUint16BE(buffer: Uint8Array, offset: number): number {
	return (buffer[offset]! << 8) | buffer[offset + 1]!;
}

function readUint32BE(buffer: Uint8Array, offset: number): number {
	return ((buffer[offset]! << 24) | (buffer[offset + 1]! << 16) | (buffer[offset + 2]! << 8) | buffer[offset + 3]!) >>> 0;
}

function readPngHeaderDimensions(buffer: Uint8Array): ImageHeaderDimensions | undefined {
	if (buffer.length < 24) return undefined;
	if (
		buffer[0] !== 0x89 ||
		buffer[1] !== 0x50 ||
		buffer[2] !== 0x4e ||
		buffer[3] !== 0x47 ||
		buffer[4] !== 0x0d ||
		buffer[5] !== 0x0a ||
		buffer[6] !== 0x1a ||
		buffer[7] !== 0x0a
	) {
		return undefined;
	}
	if (readUint32BE(buffer, 8) !== 13) return undefined;
	if (buffer[12] !== 0x49 || buffer[13] !== 0x48 || buffer[14] !== 0x44 || buffer[15] !== 0x52) return undefined;
	const width = readUint32BE(buffer, 16);
	const height = readUint32BE(buffer, 20);
	if (width === 0 || height === 0) return undefined;
	return { width, height, mimeType: "image/png" };
}

function isJpegStartOfFrame(marker: number): boolean {
	return (
		(marker >= 0xc0 && marker <= 0xc3) ||
		(marker >= 0xc5 && marker <= 0xc7) ||
		(marker >= 0xc9 && marker <= 0xcb) ||
		(marker >= 0xcd && marker <= 0xcf)
	);
}

function readJpegHeaderDimensions(buffer: Uint8Array): ImageHeaderDimensions | undefined {
	if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return undefined;
	let offset = 2;
	while (offset + 3 < buffer.length) {
		if (buffer[offset] !== 0xff) {
			offset++;
			continue;
		}
		while (offset < buffer.length && buffer[offset] === 0xff) offset++;
		if (offset >= buffer.length) return undefined;
		const marker = buffer[offset++]!;
		if (marker === 0xd9 || marker === 0xda) return undefined;
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
		if (offset + 1 >= buffer.length) return undefined;
		const segmentLength = readUint16BE(buffer, offset);
		if (segmentLength < 2) return undefined;
		if (isJpegStartOfFrame(marker)) {
			if (offset + 7 >= buffer.length) return undefined;
			const height = readUint16BE(buffer, offset + 3);
			const width = readUint16BE(buffer, offset + 5);
			if (width === 0 || height === 0) return undefined;
			return { width, height, mimeType: "image/jpeg" };
		}
		offset += segmentLength;
	}
	return undefined;
}

function readGifOrWebpHeaderDimensions(buffer: Uint8Array): ImageHeaderDimensions | undefined {
	if (buffer.length >= 10 && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) {
		const width = buffer[6]! | (buffer[7]! << 8);
		const height = buffer[8]! | (buffer[9]! << 8);
		if (width > 0 && height > 0) return { width, height, mimeType: "image/gif" };
	}
	if (
		buffer.length >= 30 &&
		buffer[0] === 0x52 &&
		buffer[1] === 0x49 &&
		buffer[2] === 0x46 &&
		buffer[3] === 0x46 &&
		buffer[8] === 0x57 &&
		buffer[9] === 0x45 &&
		buffer[10] === 0x42 &&
		buffer[11] === 0x50
	) {
		const chunk = String.fromCharCode(buffer[12]!, buffer[13]!, buffer[14]!, buffer[15]!);
		if (chunk === "VP8 " && buffer.length >= 30) {
			const width = (buffer[26]! | (buffer[27]! << 8)) & 0x3fff;
			const height = (buffer[28]! | (buffer[29]! << 8)) & 0x3fff;
			if (width > 0 && height > 0) return { width, height, mimeType: "image/webp" };
		} else if (chunk === "VP8L" && buffer.length >= 25) {
			const bits = buffer[21]! | (buffer[22]! << 8) | (buffer[23]! << 16) | (buffer[24]! << 24);
			const width = (bits & 0x3fff) + 1;
			const height = ((bits >>> 14) & 0x3fff) + 1;
			if (width > 0 && height > 0) return { width, height, mimeType: "image/webp" };
		} else if (chunk === "VP8X" && buffer.length >= 30) {
			const width = (buffer[24]! | (buffer[25]! << 8) | (buffer[26]! << 16)) + 1;
			const height = (buffer[27]! | (buffer[28]! << 8) | (buffer[29]! << 16)) + 1;
			if (width > 0 && height > 0) return { width, height, mimeType: "image/webp" };
		}
	}
	return undefined;
}

export function readImageHeaderDimensions(buffer: Uint8Array): ImageHeaderDimensions | undefined {
	if (buffer.length === 0) return undefined;
	if (buffer[0] === 0x89) return readPngHeaderDimensions(buffer);
	if (buffer[0] === 0xff) return readJpegHeaderDimensions(buffer);
	return readGifOrWebpHeaderDimensions(buffer);
}

function mayHaveAlpha(input: Uint8Array): boolean {
	if (input[0] === 0xff && input[1] === 0xd8) return false;
	if (!readPngHeaderDimensions(input)) return true;
	const colorType = input[25];
	if (colorType === 4 || colorType === 6) return true;
	for (let offset = 33; offset + 8 <= input.length; offset += 12 + readUint32BE(input, offset)) {
		const type = String.fromCharCode(...input.subarray(offset + 4, offset + 8));
		if (type === "tRNS") return true;
		if (type === "IDAT") return false;
	}
	return false;
}

export interface RgbaPixels {
	width: number;
	height: number;
	pixels: Uint8Array;
}

function toBase64(bytes: Uint8Array): string {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

async function readRgba(image: any): Promise<RgbaPixels | undefined> {
	const png: Uint8Array = await image.png({ compressionLevel: 0 }).bytes();
	let width = 0;
	let height = 0;
	let channels = 0;
	const idat: Uint8Array[] = [];
	for (let offset = 8; offset + 12 <= png.length; offset += 12 + readUint32BE(png, offset)) {
		const type = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
		const data = png.subarray(offset + 8, offset + 8 + readUint32BE(png, offset));
		if (type === "IHDR") {
			width = readUint32BE(data, 0);
			height = readUint32BE(data, 4);
			const layout = data[8] === 8 && data[12] === 0 ? data[9] : undefined;
			channels = layout === 6 ? 4 : layout === 2 ? 3 : 0;
		} else if (type === "IDAT") {
			idat.push(data);
		} else if (type === "IEND") {
			break;
		}
	}
	if (channels === 0) return undefined;
	const raw = inflateSync(Buffer.concat(idat));
	const stride = width * channels;
	if (raw.length !== (stride + 1) * height) return undefined;
	const pixels = new Uint8Array(width * 4 * height);
	for (let y = 0; y < height; y++) {
		const row = y * (stride + 1);
		if (raw[row] !== 0) return undefined;
		const line = raw.subarray(row + 1, row + 1 + stride);
		if (channels === 4) {
			pixels.set(line, y * stride);
			continue;
		}
		for (let x = 0; x < width; x++) {
			const at = (y * width + x) * 4;
			pixels[at] = line[x * 3]!;
			pixels[at + 1] = line[x * 3 + 1]!;
			pixels[at + 2] = line[x * 3 + 2]!;
			pixels[at + 3] = 255;
		}
	}
	return { width, height, pixels };
}

async function premultipliedPng(input: Uint8Array): Promise<Uint8Array | undefined> {
	const BunImage = (Bun as any).Image;
	const source = await readRgba(new BunImage(input));
	if (!source) return undefined;
	const { pixels } = source;
	let translucent = false;
	for (let i = 0; i < pixels.length; i += 4) {
		const alpha = pixels[i + 3]!;
		if (alpha === 255) continue;
		translucent = true;
		for (let c = i; c < i + 3; c++) pixels[c] = Math.round((pixels[c]! * alpha) / 255);
	}
	return translucent ? encodeRawPng(pixels, source.width, source.height, 4, 0) : undefined;
}

function unpremultiply(pixels: Uint8Array): void {
	for (let i = 0; i < pixels.length; i += 4) {
		const alpha = pixels[i + 3]!;
		if (alpha === 255) continue;
		for (let c = i; c < i + 3; c++) {
			pixels[c] = alpha === 0 ? 0 : Math.min(255, Math.round((pixels[c]! * 255) / alpha));
		}
	}
}

function isWebPExcluded(): boolean {
	const raw = Bun.env.OMP_NO_WEBP;
	if (raw === undefined) return false;
	const v = raw.toLowerCase();
	return v === "1" || v === "true";
}

interface EncodedCandidate {
	buffer: Uint8Array;
	mimeType: string;
}

function pickSmallest(...candidates: EncodedCandidate[]): EncodedCandidate {
	return candidates.reduce((best, c) => (c.buffer.length < best.buffer.length ? c : best));
}

function encodedResult(
	best: EncodedCandidate,
	originalWidth: number,
	originalHeight: number,
	width: number,
	height: number,
): ResizedImage {
	let data: string | undefined;
	return {
		buffer: best.buffer,
		mimeType: best.mimeType,
		originalWidth,
		originalHeight,
		width,
		height,
		wasResized: true,
		get data() {
			data ??= toBase64(best.buffer);
			return data;
		},
	};
}

function judgmentImagePatches(width: number, height: number): number {
	return Math.ceil(width / JUDGMENT_IMAGE_PATCH_SIDE) * Math.ceil(height / JUDGMENT_IMAGE_PATCH_SIDE);
}

export interface ImageFitBounds {
	minSide?: number;
	maxSide?: number;
	minPixels?: number;
	maxPixels?: number;
	maxBytes?: number;
	maxPatches?: number;
}

const FIT_JPEG_QUALITIES = [90, 80, 70, 60, 50, 40];

function padRgba(source: RgbaPixels, width: number, height: number, left: number, top: number): Uint8Array {
	const canvas = new Uint8Array(width * height * 4);
	new Uint32Array(canvas.buffer).fill(new Uint32Array(source.pixels.slice(0, 4).buffer)[0]!);
	const stride = source.width * 4;
	for (let y = 0; y < source.height; y++) {
		canvas.set(source.pixels.subarray(y * stride, (y + 1) * stride), ((top + y) * width + left) * 4);
	}
	return encodeRawPng(canvas, width, height, 4);
}

async function fitImageBytes(
	input: Uint8Array,
	{ width, height }: { width: number; height: number },
	bounds: ImageFitBounds,
): Promise<{ buffer: Uint8Array; mimeType: string; width: number; height: number; content: BoxEdges }> {
	const BunImage = (Bun as any).Image;
	const {
		minSide = 1,
		maxSide = Infinity,
		minPixels = 1,
		maxPixels = Infinity,
		maxBytes = Infinity,
		maxPatches = Infinity,
	} = bounds;
	const area = width * height;
	const patch = JUDGMENT_IMAGE_PATCH_SIDE;
	const ceiling = Math.min(
		maxSide / Math.max(width, height),
		Math.sqrt(maxPixels / area),
		Math.sqrt((maxPatches * patch * patch) / area),
	);
	const floor = Math.max(minSide / Math.min(width, height), Math.sqrt(minPixels / area));
	const scale = floor > 1 ? Math.min(floor, ceiling) : Math.min(1, ceiling);
	let scaledWidth = Math.min(maxSide, Math.max(1, Math.round(width * scale)));
	let scaledHeight = Math.min(maxSide, Math.max(1, Math.round(height * scale)));
	if (scaledWidth * scaledHeight > maxPixels) {
		if (scaledWidth >= scaledHeight) scaledWidth = Math.floor(maxPixels / scaledHeight);
		else scaledHeight = Math.floor(maxPixels / scaledWidth);
	}
	if (judgmentImagePatches(scaledWidth, scaledHeight) > maxPatches) {
		if (scaledWidth >= scaledHeight) {
			scaledWidth = Math.max(1, patch * Math.floor(maxPatches / Math.ceil(scaledHeight / patch)));
		} else {
			scaledHeight = Math.max(1, patch * Math.floor(maxPatches / Math.ceil(scaledWidth / patch)));
		}
	}

	let canvasWidth = Math.max(scaledWidth, minSide);
	let canvasHeight = Math.max(scaledHeight, minSide);
	if (canvasWidth * canvasHeight < minPixels) {
		if (canvasWidth >= canvasHeight) canvasHeight = Math.ceil(minPixels / canvasWidth);
		else canvasWidth = Math.ceil(minPixels / canvasHeight);
	}
	const left = (canvasWidth - scaledWidth) >> 1;
	const top = (canvasHeight - scaledHeight) >> 1;

	const resized = new BunImage(input).resize(scaledWidth, scaledHeight);
	let png: Uint8Array;
	if (canvasWidth === scaledWidth && canvasHeight === scaledHeight) {
		png = await resized.png().bytes();
	} else {
		const source = await readRgba(resized);
		if (!source) throw new Error("fitImage: the resized image did not read back as RGBA");
		png = padRgba(source, canvasWidth, canvasHeight, left, top);
	}

	let encoded = png;
	let mimeType = "image/png";
	for (const quality of FIT_JPEG_QUALITIES) {
		if (encoded.length <= maxBytes) break;
		encoded = await new BunImage(png).jpeg({ quality }).bytes();
		mimeType = "image/jpeg";
	}
	if (encoded.length > maxBytes) throw new Error(`fitImage: no encoding fits ${maxBytes} bytes`);
	return {
		buffer: encoded,
		mimeType,
		width: canvasWidth,
		height: canvasHeight,
		content: {
			top: top / canvasHeight,
			bottom: (top + scaledHeight) / canvasHeight,
			left: left / canvasWidth,
			right: (left + scaledWidth) / canvasWidth,
		},
	};
}

export async function resizeImage(
	img: ImageContentBlock | ImageBytesInput | Uint8Array,
	options?: ImageResizeOptions,
): Promise<ResizedImage> {
	const BunImage = (Bun as any).Image;
	const excludeWebP = options?.excludeWebP ?? isWebPExcluded();
	const opts = { ...DEFAULT_OPTIONS, ...options, excludeWebP };
	let inputBuffer: Uint8Array;
	let callerMime: string | undefined;
	let originalData: string | undefined;
	if (img instanceof Uint8Array) {
		inputBuffer = img;
	} else if ("bytes" in img) {
		inputBuffer = img.bytes;
		callerMime = img.mimeType;
		originalData = img.data;
	} else {
		inputBuffer = Buffer.from(img.data, "base64");
		callerMime = img.mimeType;
		originalData = img.data;
	}
	const getOriginalData = (): string => {
		originalData ??= toBase64(inputBuffer);
		return originalData;
	};

	try {
		const { width: originalWidth, height: originalHeight, format } = await new BunImage(inputBuffer).metadata();
		const sourceMime = format ? `image/${format}` : (callerMime ?? "application/octet-stream");
		const originalSize = inputBuffer.length;
		const comfortableSize = opts.maxBytes / 4;
		const minDimension = Math.min(opts.minDimension, opts.maxWidth, opts.maxHeight);
		if (
			originalWidth >= minDimension &&
			originalHeight >= minDimension &&
			originalWidth <= opts.maxWidth &&
			originalHeight <= opts.maxHeight &&
			originalSize <= comfortableSize &&
			!(opts.excludeWebP && sourceMime === "image/webp")
		) {
			return {
				buffer: inputBuffer,
				mimeType: sourceMime,
				originalWidth,
				originalHeight,
				width: originalWidth,
				height: originalHeight,
				wasResized: false,
				get data() {
					return getOriginalData();
				},
			};
		}

		let targetWidth = originalWidth;
		let targetHeight = originalHeight;

		if (targetWidth > opts.maxWidth) {
			targetHeight = Math.round((targetHeight * opts.maxWidth) / targetWidth);
			targetWidth = opts.maxWidth;
		}
		if (targetHeight > opts.maxHeight) {
			targetWidth = Math.round((targetWidth * opts.maxHeight) / targetHeight);
			targetHeight = opts.maxHeight;
		}

		if (targetWidth < minDimension || targetHeight < minDimension) {
			const shortEdge = Math.min(targetWidth, targetHeight);
			const upscale = Math.min(minDimension / shortEdge, opts.maxWidth / targetWidth, opts.maxHeight / targetHeight);
			if (upscale > 1) {
				targetWidth = Math.min(opts.maxWidth, Math.round(targetWidth * upscale));
				targetHeight = Math.min(opts.maxHeight, Math.round(targetHeight * upscale));
			}
		}
		if (targetWidth < minDimension || targetHeight < minDimension) {
			const fitted = await fitImageBytes(
				inputBuffer,
				{ width: originalWidth, height: originalHeight },
				{ minSide: minDimension, maxSide: Math.min(opts.maxWidth, opts.maxHeight), maxBytes: opts.maxBytes },
			);
			return {
				...encodedResult(
					{ buffer: fitted.buffer, mimeType: fitted.mimeType },
					originalWidth,
					originalHeight,
					fitted.width,
					fitted.height,
				),
				paddedContent: fitted.content,
			};
		}

		const premultiplied = mayHaveAlpha(inputBuffer) ? await premultipliedPng(inputBuffer) : undefined;
		const translucent = premultiplied !== undefined;
		const lossy = !(translucent && opts.excludeWebP);

		async function resizedPng(width: number, height: number, compressionLevel?: number): Promise<Uint8Array> {
			if (!premultiplied) {
				const image = new BunImage(inputBuffer).resize(width, height);
				return (compressionLevel === undefined ? image.png() : image.png({ compressionLevel })).bytes();
			}
			const resized = await readRgba(new BunImage(premultiplied).resize(width, height));
			if (!resized) throw new Error("resizeImage: a translucent resize lost its alpha channel");
			unpremultiply(resized.pixels);
			return encodeRawPng(resized.pixels, width, height, 4, compressionLevel);
		}

		async function encodeLossy(
			source: Uint8Array,
			quality: number,
			width?: number,
			height?: number,
		): Promise<EncodedCandidate> {
			const pipeline = () => {
				const image = new BunImage(source);
				return width === undefined || height === undefined ? image : image.resize(width, height);
			};
			const candidates = await Promise.all([
				...(translucent
					? []
					: [
							pipeline()
								.jpeg({ quality })
								.bytes()
								.then((b: Uint8Array) => ({ buffer: b, mimeType: "image/jpeg" })),
						]),
				...(opts.excludeWebP
					? []
					: [
							pipeline()
								.webp({ quality })
								.bytes()
								.then((b: Uint8Array) => ({ buffer: b, mimeType: "image/webp" })),
						]),
			]);
			return pickSmallest(...candidates);
		}

		const qualitySteps = [70, 60, 50, 40];
		const scaleSteps = [1.0, 0.75, 0.5, 0.35, 0.25];

		let finalWidth = targetWidth;
		let finalHeight = targetHeight;

		let targetPng: Uint8Array;
		let firstLossy: EncodedCandidate | undefined;
		if (translucent) {
			targetPng = await resizedPng(targetWidth, targetHeight);
			firstLossy = lossy ? await encodeLossy(targetPng, opts.jpegQuality) : undefined;
		} else {
			[targetPng, firstLossy] = await Promise.all([
				resizedPng(targetWidth, targetHeight),
				encodeLossy(inputBuffer, opts.jpegQuality, targetWidth, targetHeight),
			]);
		}
		let best: EncodedCandidate = { buffer: targetPng, mimeType: "image/png" };
		if (firstLossy) best = pickSmallest(best, firstLossy);
		if (best.buffer.length <= opts.maxBytes) {
			return encodedResult(best, originalWidth, originalHeight, finalWidth, finalHeight);
		}

		for (const quality of lossy ? qualitySteps : []) {
			best = await encodeLossy(targetPng, quality);
			if (best.buffer.length <= opts.maxBytes) {
				return encodedResult(best, originalWidth, originalHeight, finalWidth, finalHeight);
			}
		}

		for (const scale of scaleSteps) {
			if (!lossy && scale === 1) continue;
			const width = Math.round(targetWidth * scale);
			const height = Math.round(targetHeight * scale);
			if (width < 100 || height < 100) break;
			finalWidth = width;
			finalHeight = height;

			if (!lossy) {
				best = { buffer: await resizedPng(finalWidth, finalHeight), mimeType: "image/png" };
				if (best.buffer.length <= opts.maxBytes) {
					return encodedResult(best, originalWidth, originalHeight, finalWidth, finalHeight);
				}
				continue;
			}
			const resized = scale === 1 ? targetPng : await resizedPng(finalWidth, finalHeight, 0);
			for (const quality of qualitySteps) {
				best = await encodeLossy(resized, quality);
				if (best.buffer.length <= opts.maxBytes) {
					return encodedResult(best, originalWidth, originalHeight, finalWidth, finalHeight);
				}
			}
		}

		return encodedResult(best, originalWidth, originalHeight, finalWidth, finalHeight);
	} catch {
		const headerDimensions = readImageHeaderDimensions(inputBuffer);
		const fallbackMimeType = callerMime ?? headerDimensions?.mimeType ?? "application/octet-stream";
		if (excludeWebP && (fallbackMimeType === "image/webp" || (!callerMime && !headerDimensions))) {
			throw new Error("resizeImage: failed to decode image and cannot honor excludeWebP for a WebP source");
		}
		return {
			buffer: inputBuffer,
			mimeType: fallbackMimeType,
			originalWidth: headerDimensions?.width ?? 0,
			originalHeight: headerDimensions?.height ?? 0,
			width: headerDimensions?.width ?? 0,
			height: headerDimensions?.height ?? 0,
			wasResized: false,
			decodeFailed: true,
			get data() {
				return getOriginalData();
			},
		};
	}
}

export function paddedMapping(result: ResizedImage, content: BoxEdges, scale: number, target: string): string {
	const left = Math.round(content.left * result.width);
	const top = Math.round(content.top * result.height);
	const contentWidth = (content.right - content.left) * result.width;
	const contentHeight = (content.bottom - content.top) * result.height;
	const xFactor = (result.originalWidth / contentWidth / scale).toFixed(2);
	const yFactor = (result.originalHeight / contentHeight / scale).toFixed(2);
	return `Subtract padding offset (${left}, ${top}), then multiply x by ${xFactor} and y by ${yFactor} to map to ${target}.`;
}

export function formatDimensionNote(result: ResizedImage): string | undefined {
	if (!result.wasResized) return undefined;
	if (!result.originalWidth || !result.originalHeight || !result.width || !result.height) return undefined;
	if (result.width === result.originalWidth && result.height === result.originalHeight) return undefined;
	if (result.paddedContent) {
		return `[Image: original ${result.originalWidth}x${result.originalHeight}, displayed at ${result.width}x${result.height} with padding. ${paddedMapping(result, result.paddedContent, 1, "original image coordinates")}]`;
	}
	const scale = result.originalWidth / result.width;
	return `[Image: original ${result.originalWidth}x${result.originalHeight}, displayed at ${result.width}x${result.height}. Multiply coordinates by ${scale.toFixed(2)} to map to original image.]`;
}
