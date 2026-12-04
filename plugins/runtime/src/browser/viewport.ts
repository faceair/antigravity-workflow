import { isRecord } from "../contracts";

export interface EmulationViewport {
	width: number;
	height: number;
	scale?: number;
	isMobile?: boolean;
	hasTouch?: boolean;
}

const ALLOWED_VIEWPORT_KEYS = new Set(["width", "height", "scale", "deviceScaleFactor", "isMobile", "hasTouch"]);

export function parseEmulationViewport(value: unknown, label = "viewport"): EmulationViewport {
	if (!isRecord(value)) throw new Error(`${label} must be an object`);
	for (const key of Object.keys(value)) {
		if (!ALLOWED_VIEWPORT_KEYS.has(key)) {
			throw new Error(`${label} has unexpected key "${key}"`);
		}
	}
	if (typeof value.width !== "number" || !Number.isFinite(value.width)) {
		throw new Error(`${label}.width must be a finite number`);
	}
	if (typeof value.height !== "number" || !Number.isFinite(value.height)) {
		throw new Error(`${label}.height must be a finite number`);
	}
	if (value.scale !== undefined && (typeof value.scale !== "number" || !Number.isFinite(value.scale))) {
		throw new Error(`${label}.scale must be a finite number`);
	}
	if (
		value.deviceScaleFactor !== undefined &&
		(typeof value.deviceScaleFactor !== "number" || !Number.isFinite(value.deviceScaleFactor))
	) {
		throw new Error(`${label}.deviceScaleFactor must be a finite number`);
	}
	if (value.isMobile !== undefined && typeof value.isMobile !== "boolean") {
		throw new Error(`${label}.isMobile must be a boolean`);
	}
	if (value.hasTouch !== undefined && typeof value.hasTouch !== "boolean") {
		throw new Error(`${label}.hasTouch must be a boolean`);
	}
	const viewport: EmulationViewport = {
		width: value.width,
		height: value.height,
	};
	const resolvedScale = value.scale ?? value.deviceScaleFactor;
	if (resolvedScale !== undefined) viewport.scale = resolvedScale;
	if (value.isMobile !== undefined) viewport.isMobile = value.isMobile;
	if (value.hasTouch !== undefined) viewport.hasTouch = value.hasTouch;
	return viewport;
}
