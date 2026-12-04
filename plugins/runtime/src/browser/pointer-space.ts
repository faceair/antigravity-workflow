import { ToolError } from "../contracts";
import type { ImageSize } from "./utils";

export interface PointerFrame {
	viewport: ImageSize;
	left: number;
	top: number;
	width: number;
	height: number;
}

export interface PointerPoint {
	x: number;
	y: number;
	css?: boolean;
}

export class PointerSpace {
	#frame: PointerFrame | undefined;
	#resized: ImageSize | undefined;

	use(frame: PointerFrame | undefined): void {
		this.#frame = frame;
		this.#resized = undefined;
	}

	resized(viewport: ImageSize): void {
		this.#resized = viewport;
	}

	toViewport(point: PointerPoint, viewport: ImageSize | undefined = this.#resized): { x: number; y: number } {
		const frame = this.#frame;
		if (!frame || point.css) return { x: point.x, y: point.y };
		if (
			viewport &&
			(Math.abs(viewport.width - frame.viewport.width) > 1 || Math.abs(viewport.height - frame.viewport.height) > 1)
		) {
			throw new ToolError(
				`The viewport is ${viewport.width}x${viewport.height} now, and the last screenshot shows it at ${frame.viewport.width}x${frame.viewport.height}: pointer positions are read on that image. ` +
					"Take a new screenshot, or pass { css: true } to give viewport CSS pixels.",
			);
		}
		return {
			x: ((point.x - frame.left) * frame.viewport.width) / frame.width,
			y: ((point.y - frame.top) * frame.viewport.height) / frame.height,
		};
	}
}
