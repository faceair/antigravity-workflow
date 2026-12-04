import { type ImageContentBlock, isRecord } from "../contracts";

export type EvalLanguage = "py" | "js";

export interface EvalStatusEvent {
	op: string;
	[key: string]: unknown;
}

export interface EvalTableColumn {
	head: string;
	numeric?: boolean;
}

export type EvalView =
	| { kind: "json"; value: unknown }
	| { kind: "table"; columns: EvalTableColumn[]; rows: string[][] }
	| { kind: "markdown"; text: string }
	| Record<string, unknown>;

export type EvalDisplayOutput =
	| ImageContentBlock
	| { type: "view"; text: string; view: EvalView }
	| { type: "status"; event: EvalStatusEvent };

/** Extract optional `ImageContentBlock` metadata accepted at the untyped JS/Python boundary. */
export function evalImageMetadata(value: unknown): Pick<ImageContentBlock, "detail"> {
	const metadata: Pick<ImageContentBlock, "detail"> = {};
	if (!isRecord(value)) return metadata;
	if (value.detail === "auto" || value.detail === "low" || value.detail === "high" || value.detail === "original") {
		metadata.detail = value.detail;
	}
	return metadata;
}
