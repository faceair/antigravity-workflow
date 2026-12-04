import { lineIndent, nestIndentedLines } from "./utils";

export interface ActNode {
	role: string;
	name: string;
	ref?: string;
	attributes: string[];
	text: string;
	children: ActNode[];
}

export const INTERACTIVE_ROLES: Readonly<Record<string, true>> = Object.fromEntries(
	"button link textbox combobox listbox checkbox radio tab menuitem menuitemcheckbox menuitemradio slider switch option spinbutton searchbox"
		.split(" ")
		.map(role => [role, true]),
);

const EMPTY_STRUCTURAL_ROLES = new Set(["generic", "none", "group"]);

export interface SnapshotPostProcessOptions {
	interactive?: boolean;
	compact?: boolean;
	urls?: boolean;
}

export type AriaHrefMap = Readonly<Record<string, string>>;

export type AriaSnapshotDiffResult =
	| { status: "full"; revision: number; snapshot: string }
	| { status: "unchanged"; revision: number }
	| { status: "delta"; revision: number; baseRevision: number; delta: string };

export interface AriaSnapshotBaseline {
	url: string;
	revision: number;
	snapshot: string;
}

interface SnapshotLine {
	text: string;
	indent: number;
	role?: string;
	name: string;
	children: SnapshotLine[];
	containsInteractive: boolean;
}

function parseSnapshot(snapshot: string): SnapshotLine[] {
	const roots = nestIndentedLines(snapshot, (text): SnapshotLine => {
		const body = text.trimStart().replace(/^-[ \t]*/, "");
		const role = /^([a-z][\w-]*)\b/i.exec(body)?.[1]?.toLowerCase();
		const name = (role ? body.slice(role.length) : body)
			.replace(/\[[^\]]*\]/g, "")
			.replace(/:\s*$/, "")
			.trim()
			.replace(/^(?:""|'')$/, "");
		const interactive = role !== undefined && INTERACTIVE_ROLES[role] === true;
		return { text, indent: lineIndent(text), role, name, children: [], containsInteractive: interactive };
	});
	const mark = (node: SnapshotLine): boolean => {
		for (const child of node.children) node.containsInteractive = mark(child) || node.containsInteractive;
		return node.containsInteractive;
	};
	for (const root of roots) mark(root);
	return roots;
}

function appendHref(text: string, role: string | undefined, hrefs: AriaHrefMap): string {
	if (role !== "link" || text.includes("[href=")) return text;
	const ref = /\[ref=(e\d+)\]/.exec(text)?.[1];
	const href = ref ? hrefs[ref] : undefined;
	if (!href) return text;
	const suffix = `[href=${JSON.stringify(href)}]`;
	return text.trimEnd().endsWith(":") ? `${text.trimEnd().slice(0, -1)} ${suffix}:` : `${text} ${suffix}`;
}

function renderSnapshot(
	nodes: readonly SnapshotLine[],
	options: SnapshotPostProcessOptions,
	hrefs: AriaHrefMap,
	indent: number,
): string[] {
	const output: string[] = [];
	for (const node of nodes) {
		if (options.interactive && !node.containsInteractive) continue;
		const promote =
			options.compact &&
			node.role !== undefined &&
			EMPTY_STRUCTURAL_ROLES.has(node.role) &&
			!node.name &&
			!node.containsInteractive;
		if (promote) {
			output.push(...renderSnapshot(node.children, options, hrefs, indent));
			continue;
		}
		output.push(`${" ".repeat(indent)}${appendHref(node.text.trimStart(), node.role, hrefs)}`);
		if (node.children.length > 0) {
			const originalStep = Math.max(2, node.children[0]!.indent - node.indent);
			output.push(...renderSnapshot(node.children, options, hrefs, indent + originalStep));
		}
	}
	return output;
}

export function postProcessAriaSnapshot(
	snapshot: string,
	options: SnapshotPostProcessOptions = {},
	hrefs: AriaHrefMap = {},
): string {
	if (!options.interactive && !options.compact && !options.urls) return snapshot;
	const roots = parseSnapshot(snapshot);
	if (roots.length === 0) return snapshot;
	return renderSnapshot(roots, options, options.urls ? hrefs : {}, roots[0]!.indent).join("\n");
}

const NODE_KEY = /^(\/?[a-z][\w-]*)(?: ("(?:[^"\\]|\\.)*"))?((?: \[[^\]]*\])*)/i;

function yamlScalar(value: string): string {
	if (value.startsWith('"')) {
		try {
			return String(JSON.parse(value));
		} catch {
			return value.slice(1, -1);
		}
	}
	if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
	return value;
}

function parseAriaNode(line: string): ActNode | undefined {
	const body = line.trimStart().replace(/^-[ \t]*/, "");
	let key = body;
	let rest: string | undefined;
	if (body.startsWith("'")) {
		let end = 1;
		while (end < body.length && !(body[end] === "'" && body[end + 1] !== "'")) end += body[end] === "'" ? 2 : 1;
		key = body.slice(1, end).replaceAll("''", "'");
		rest = body.slice(end + 1);
	}
	const match = NODE_KEY.exec(key);
	if (!match) return undefined;
	const [whole, role, quoted, brackets] = match;
	rest ??= key.slice(whole.length);
	let ref: string | undefined;
	const attributes: string[] = [];
	for (const [, attribute] of brackets!.matchAll(/\[([^\]]*)\]/g)) {
		if (attribute!.startsWith("ref=")) ref = attribute!.slice(4);
		else attributes.push(attribute!);
	}
	const colon = /^:\s*(.*)$/.exec(rest);
	return {
		role: role!.toLowerCase(),
		name: quoted ? yamlScalar(quoted) : "",
		...(ref === undefined ? {} : { ref }),
		attributes,
		text: colon ? yamlScalar(colon[1]!.trim()) : "",
		children: [],
	};
}

export function parseAriaSnapshot(snapshot: string): ActNode[] {
	return nestIndentedLines(snapshot, parseAriaNode);
}

export function collectAriaSnapshotRefs(snapshot: string): string[] {
	const refs = new Set<string>();
	for (const match of snapshot.matchAll(/\[ref=(e\d+)\]/g)) refs.add(match[1]!);
	return [...refs];
}

export function ariaSnapshotBaselineKey(
	selector: string | undefined,
	options: SnapshotPostProcessOptions & { depth?: number; boxes?: boolean },
): string {
	return JSON.stringify({
		selector: selector ?? null,
		depth: options.depth ?? null,
		boxes: options.boxes ?? false,
		interactive: options.interactive ?? false,
		compact: options.compact ?? false,
		urls: options.urls ?? false,
	});
}

function unifiedReplacement(oldText: string, newText: string): string {
	const oldLines = oldText.split("\n");
	const newLines = newText.split("\n");
	let prefix = 0;
	while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
	let suffix = 0;
	while (
		suffix < oldLines.length - prefix &&
		suffix < newLines.length - prefix &&
		oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
	)
		suffix++;
	const start = Math.max(0, prefix - 3);
	const oldChangeEnd = oldLines.length - suffix;
	const newChangeEnd = newLines.length - suffix;
	const after = Math.min(3, suffix);
	return [
		`@@ -${start + 1},${oldChangeEnd + after - start} +${start + 1},${newChangeEnd + after - start} @@`,
		...oldLines.slice(start, prefix).map(line => ` ${line}`),
		...oldLines.slice(prefix, oldChangeEnd).map(line => `-${line}`),
		...newLines.slice(prefix, newChangeEnd).map(line => `+${line}`),
		...oldLines.slice(oldChangeEnd, oldChangeEnd + after).map(line => ` ${line}`),
	].join("\n");
}

export function diffAriaSnapshot(
	baselines: Map<string, AriaSnapshotBaseline>,
	key: string,
	url: string,
	snapshot: string,
): AriaSnapshotDiffResult {
	const previous = baselines.get(key);
	if (previous?.url === url && previous.snapshot === snapshot)
		return { status: "unchanged", revision: previous.revision };
	const revision = (previous?.revision ?? 0) + 1;
	baselines.set(key, { url, revision, snapshot });
	const delta = previous?.url === url ? unifiedReplacement(previous.snapshot, snapshot) : snapshot;
	if (delta.length >= snapshot.length) return { status: "full", revision, snapshot };
	return { status: "delta", revision, baseRevision: revision - 1, delta };
}
