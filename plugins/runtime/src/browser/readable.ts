export type ReadableFormat = "text" | "markdown";

export interface ReadableExtractOptions {
	selector?: string;
	outline?: boolean;
	filter?: string;
}

export interface ReadableResult {
	url: string;
	title?: string;
	byline?: string;
	excerpt?: string;
	contentLength: number;
	text?: string;
	markdown?: string;
}

interface HtmlNode {
	type: "element" | "text";
	tag: string;
	attrs: Record<string, string>;
	children: HtmlNode[];
	text: string;
	parent?: HtmlNode;
}

const VOID_TAGS = new Set([
	"area",
	"base",
	"br",
	"col",
	"embed",
	"hr",
	"img",
	"input",
	"link",
	"meta",
	"param",
	"source",
	"track",
	"wbr",
]);

const SKIP_TAGS = new Set(["script", "style", "noscript", "template", "svg"]);
const NOISE_TAGS = new Set(["nav", "footer", "aside", "header", "form"]);
const BLOCK_TAGS = new Set([
	"address",
	"article",
	"aside",
	"blockquote",
	"caption",
	"dd",
	"details",
	"dialog",
	"div",
	"dl",
	"dt",
	"fieldset",
	"figcaption",
	"figure",
	"footer",
	"form",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"header",
	"hr",
	"li",
	"main",
	"nav",
	"ol",
	"p",
	"pre",
	"section",
	"summary",
	"table",
	"tr",
	"ul",
]);

const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	"#39": "'",
	nbsp: "\u00a0",
	mdash: "\u2014",
	ndash: "\u2013",
	hellip: "\u2026",
	copy: "\u00a9",
	reg: "\u00ae",
	trade: "\u2122",
	laquo: "\u00ab",
	raquo: "\u00bb",
};

function decodeEntities(raw: string): string {
	return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z0-9]+);/g, (full, entity: string) => {
		if (entity.startsWith("#x") || entity.startsWith("#X")) {
			const code = Number.parseInt(entity.slice(2), 16);
			return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
		}
		if (entity.startsWith("#")) {
			const code = Number.parseInt(entity.slice(1), 10);
			return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
		}
		return NAMED_ENTITIES[entity] ?? full;
	});
}

function parseAttributes(attrStr: string): Record<string, string> {
	const attrs: Record<string, string> = {};
	const re = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
	for (const match of attrStr.matchAll(re)) {
		const name = match[1]!.toLowerCase();
		const value = match[2] ?? match[3] ?? match[4] ?? "";
		attrs[name] = decodeEntities(value);
	}
	return attrs;
}

function parseHtmlTree(html: string): HtmlNode {
	const root: HtmlNode = { type: "element", tag: "root", attrs: {}, children: [], text: "" };
	const stack: HtmlNode[] = [root];
	let pos = 0;
	const len = html.length;

	const appendText = (text: string) => {
		if (!text) return;
		const parent = stack[stack.length - 1]!;
		parent.children.push({ type: "text", tag: "", attrs: {}, children: [], text, parent });
	};

	while (pos < len) {
		const lt = html.indexOf("<", pos);
		if (lt === -1) {
			appendText(decodeEntities(html.slice(pos)));
			break;
		}
		if (lt > pos) {
			appendText(decodeEntities(html.slice(pos, lt)));
		}
		if (html.startsWith("<!--", lt)) {
			const end = html.indexOf("-->", lt + 4);
			pos = end === -1 ? len : end + 3;
			continue;
		}
		if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
			const end = html.indexOf(">", lt + 2);
			pos = end === -1 ? len : end + 1;
			continue;
		}
		const gt = html.indexOf(">", lt + 1);
		if (gt === -1) {
			appendText(decodeEntities(html.slice(lt)));
			break;
		}
		const tagBody = html.slice(lt + 1, gt).trim();
		pos = gt + 1;
		if (!tagBody) continue;
		if (tagBody.startsWith("/")) {
			const closeName = tagBody.slice(1).trim().toLowerCase().split(/\s+/)[0] ?? "";
			for (let i = stack.length - 1; i >= 1; i--) {
				if (stack[i]!.tag === closeName) {
					stack.length = i;
					break;
				}
			}
			continue;
		}
		const selfClosing = tagBody.endsWith("/");
		const cleanBody = selfClosing ? tagBody.slice(0, -1).trim() : tagBody;
		const spaceIdx = cleanBody.search(/[\s/]/);
		const tagName = (spaceIdx === -1 ? cleanBody : cleanBody.slice(0, spaceIdx)).toLowerCase();
		if (!tagName || !/^[a-zA-Z][a-zA-Z0-9:-]*$/.test(tagName)) continue;
		const attrRaw = spaceIdx === -1 ? "" : cleanBody.slice(spaceIdx);
		const parent = stack[stack.length - 1]!;
		const node: HtmlNode = {
			type: "element",
			tag: tagName,
			attrs: parseAttributes(attrRaw),
			children: [],
			text: "",
			parent,
		};
		parent.children.push(node);

		if (tagName === "script" || tagName === "style") {
			const closeRe = new RegExp(`</${tagName}\\s*>`, "i");
			const match = closeRe.exec(html.slice(pos));
			if (match) {
				pos += match.index + match[0].length;
			} else {
				pos = len;
			}
			continue;
		}
		if (!selfClosing && !VOID_TAGS.has(tagName)) {
			stack.push(node);
		}
	}
	return root;
}

function findFirst(root: HtmlNode, predicate: (node: HtmlNode) => boolean): HtmlNode | null {
	for (const child of root.children) {
		if (child.type !== "element") continue;
		if (predicate(child)) return child;
		const found = findFirst(child, predicate);
		if (found) return found;
	}
	return null;
}

function collectElements(root: HtmlNode, predicate: (node: HtmlNode) => boolean, out: HtmlNode[] = []): HtmlNode[] {
	for (const child of root.children) {
		if (child.type !== "element") continue;
		if (predicate(child)) out.push(child);
		collectElements(child, predicate, out);
	}
	return out;
}

function matchesSimpleSelector(node: HtmlNode, token: string): boolean {
	if (node.type !== "element") return false;
	let rest = token.trim();
	if (!rest) return false;
	const tagMatch = /^([a-zA-Z*][a-zA-Z0-9-]*)/.exec(rest);
	if (tagMatch) {
		const tag = tagMatch[1]!.toLowerCase();
		if (tag !== "*" && node.tag !== tag) return false;
		rest = rest.slice(tagMatch[0].length);
	}
	while (rest.length > 0) {
		if (rest.startsWith("#")) {
			const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
			if (!m || node.attrs.id !== m[1]) return false;
			rest = rest.slice(m[0].length);
		} else if (rest.startsWith(".")) {
			const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
			if (!m) return false;
			const classes = (node.attrs.class ?? "").split(/\s+/);
			if (!classes.includes(m[1]!)) return false;
			rest = rest.slice(m[0].length);
		} else if (rest.startsWith("[")) {
			const m = /^\[([^\]]+)\]/.exec(rest);
			if (!m) return false;
			const inner = m[1]!;
			const eqIdx = inner.indexOf("=");
			if (eqIdx === -1) {
				if (!(inner.trim().toLowerCase() in node.attrs)) return false;
			} else {
				const attrName = inner.slice(0, eqIdx).trim().toLowerCase();
				const rawVal = inner.slice(eqIdx + 1).trim();
				const unquoted =
					(rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))
						? rawVal.slice(1, -1)
						: rawVal;
				if (node.attrs[attrName] !== unquoted) return false;
			}
			rest = rest.slice(m[0].length);
		} else {
			return false;
		}
	}
	return true;
}

function querySelectorSimple(root: HtmlNode, selector: string): HtmlNode | null {
	for (const branch of selector.split(",")) {
		const parts = branch.trim().split(/\s+/).filter(Boolean);
		if (parts.length === 0) continue;
		const matchChain = (node: HtmlNode, idx: number): boolean => {
			if (!matchesSimpleSelector(node, parts[idx]!)) return false;
			if (idx === 0) return true;
			for (let p = node.parent; p; p = p.parent) {
				if (matchChain(p, idx - 1)) return true;
			}
			return false;
		};
		const hit = findFirst(root, node => matchChain(node, parts.length - 1));
		if (hit) return hit;
	}
	return null;
}

function rawText(node: HtmlNode): string {
	if (node.type === "text") return node.text;
	if (SKIP_TAGS.has(node.tag)) return "";
	return node.children.map(rawText).join("");
}

function blockText(root: HtmlNode): string {
	if (SKIP_TAGS.has(root.tag)) return rawText(root).trimEnd();
	const parts: string[] = [];
	let pendingBreaks = 0;
	let cellsInRow = 0;
	const append = (text: string): void => {
		if (pendingBreaks > 0) {
			while (parts.length > 0) {
				const last = parts[parts.length - 1]!.replace(/[ \t]+$/, "");
				if (last) {
					parts[parts.length - 1] = last;
					parts.push("\n".repeat(pendingBreaks));
					break;
				}
				parts.pop();
			}
			pendingBreaks = 0;
		}
		parts.push(text);
	};
	const walk = (node: HtmlNode, pre: boolean): void => {
		if (node.type === "text") {
			let text = node.text;
			if (!pre) {
				text = text.replace(/[ \t\n\r\f]+/g, " ");
				const last = parts[parts.length - 1];
				if (pendingBreaks > 0 || !last || " \n\t".includes(last.at(-1)!)) text = text.replace(/^ /, "");
			}
			if (text) append(text);
			return;
		}
		if (node !== root && SKIP_TAGS.has(node.tag)) return;
		if (node.tag === "br") {
			if (parts.length > 0) pendingBreaks++;
			return;
		}
		if (node.tag === "tr") cellsInRow = 0;
		if (node.tag === "td" || node.tag === "th") {
			if (cellsInRow > 0) append("\t");
			cellsInRow++;
		}
		const breaks = node.tag === "p" ? 2 : BLOCK_TAGS.has(node.tag) ? 1 : 0;
		pendingBreaks = Math.max(pendingBreaks, breaks);
		for (const child of node.children) walk(child, pre || node.tag === "pre");
		pendingBreaks = Math.max(pendingBreaks, breaks);
	};
	walk(root, root.tag === "pre");
	return parts.join("").trimEnd();
}

function resolveUrl(href: string, baseUrl: string): string {
	const trimmed = href.trim();
	if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("javascript:")) return trimmed;
	try {
		return new URL(trimmed, baseUrl).toString();
	} catch {
		return trimmed;
	}
}

function nodeToMarkdown(root: HtmlNode, baseUrl: string): string {
	const chunks: string[] = [];
	const listStack: Array<{ ordered: boolean; index: number }> = [];

	const push = (s: string) => {
		if (s) chunks.push(s);
	};

	const ensureBlankLine = () => {
		const joined = chunks.join("");
		if (!joined) return;
		if (joined.endsWith("\n\n")) return;
		if (joined.endsWith("\n")) chunks.push("\n");
		else chunks.push("\n\n");
	};

	const ensureNewline = () => {
		const joined = chunks.join("");
		if (!joined || joined.endsWith("\n")) return;
		chunks.push("\n");
	};

	const inlineText = (node: HtmlNode): string => {
		if (node.type === "text") return node.text.replace(/[ \t\n\r\f]+/g, " ");
		if (SKIP_TAGS.has(node.tag)) return "";
		if (node.tag === "br") return "\n";
		if (node.tag === "img") {
			const alt = (node.attrs.alt ?? "").trim();
			const src = node.attrs.src ? resolveUrl(node.attrs.src, baseUrl) : "";
			return src ? `![${alt}](${src})` : alt;
		}
		if (node.tag === "code") {
			const code = rawText(node).trim();
			return code ? `\`${code}\`` : "";
		}
		if (node.tag === "a") {
			const label = node.children.map(inlineText).join("").trim();
			const href = node.attrs.href ? resolveUrl(node.attrs.href, baseUrl) : "";
			if (!href || href.startsWith("javascript:")) return label;
			return label ? `[${label}](${href})` : href;
		}
		if (node.tag === "strong" || node.tag === "b") {
			const text = node.children.map(inlineText).join("").trim();
			return text ? `**${text}**` : "";
		}
		if (node.tag === "em" || node.tag === "i") {
			const text = node.children.map(inlineText).join("").trim();
			return text ? `*${text}*` : "";
		}
		return node.children.map(inlineText).join("");
	};

	const walk = (node: HtmlNode, pre: boolean): void => {
		if (node.type === "text") {
			if (pre) {
				push(node.text);
			} else {
				const collapsed = node.text.replace(/[ \t\n\r\f]+/g, " ");
				if (collapsed === " " && (chunks.length === 0 || /[\s\n]$/.test(chunks[chunks.length - 1]!))) {
					return;
				}
				push(collapsed);
			}
			return;
		}
		if (SKIP_TAGS.has(node.tag)) return;
		if (node.attrs["aria-hidden"] === "true") return;

		if (/^h[1-6]$/.test(node.tag)) {
			ensureBlankLine();
			const level = Number(node.tag[1]);
			const text = node.children.map(inlineText).join("").replace(/\s+/g, " ").trim();
			if (text) {
				push(`${"#".repeat(level)} ${text}\n\n`);
			}
			return;
		}
		if (node.tag === "hr") {
			ensureBlankLine();
			push("---\n\n");
			return;
		}
		if (node.tag === "br") {
			push("\n");
			return;
		}
		if (node.tag === "pre") {
			ensureBlankLine();
			const codeChild = node.children.find(c => c.type === "element" && c.tag === "code");
			const langClass = (codeChild?.attrs.class ?? node.attrs.class ?? "").match(/language-([a-zA-Z0-9_-]+)/)?.[1] ?? "";
			const content = rawText(codeChild ?? node).replace(/^\n+|\n+$/g, "");
			push(`\`\`\`${langClass}\n${content}\n\`\`\`\n\n`);
			return;
		}
		if (node.tag === "code") {
			const text = rawText(node).trim();
			if (text) push(`\`${text}\``);
			return;
		}
		if (node.tag === "blockquote") {
			ensureBlankLine();
			const inner = nodeToMarkdown({ ...node, tag: "div" }, baseUrl).trim();
			if (inner) {
				push(
					inner
						.split("\n")
						.map(line => `> ${line}`)
						.join("\n") + "\n\n",
				);
			}
			return;
		}
		if (node.tag === "a") {
			const label = node.children.map(inlineText).join("").replace(/\s+/g, " ").trim();
			const href = node.attrs.href ? resolveUrl(node.attrs.href, baseUrl) : "";
			if (!href || href.startsWith("javascript:")) {
				push(label);
			} else {
				push(label ? `[${label}](${href})` : href);
			}
			return;
		}
		if (node.tag === "img") {
			const alt = (node.attrs.alt ?? "").trim();
			const src = node.attrs.src ? resolveUrl(node.attrs.src, baseUrl) : "";
			if (src) push(`![${alt}](${src})`);
			else if (alt) push(alt);
			return;
		}
		if (node.tag === "strong" || node.tag === "b") {
			const text = node.children.map(inlineText).join("").trim();
			if (text) push(`**${text}**`);
			return;
		}
		if (node.tag === "em" || node.tag === "i") {
			const text = node.children.map(inlineText).join("").trim();
			if (text) push(`*${text}*`);
			return;
		}
		if (node.tag === "ul" || node.tag === "ol") {
			ensureBlankLine();
			listStack.push({ ordered: node.tag === "ol", index: 1 });
			for (const child of node.children) walk(child, false);
			listStack.pop();
			ensureBlankLine();
			return;
		}
		if (node.tag === "li") {
			ensureNewline();
			const top = listStack[listStack.length - 1];
			const indent = "  ".repeat(Math.max(0, listStack.length - 1));
			const bullet = top?.ordered ? `${top.index++}. ` : "- ";
			push(`${indent}${bullet}`);
			for (const child of node.children) walk(child, false);
			ensureNewline();
			return;
		}
		if (node.tag === "table") {
			ensureBlankLine();
			const rows = collectElements(node, el => el.tag === "tr");
			const matrix = rows.map(row =>
				collectElements(row, el => el.tag === "th" || el.tag === "td").map(cell =>
					cell.children.map(inlineText).join("").replace(/\s+/g, " ").trim().replace(/\|/g, "\\|"),
				),
			);
			const nonEmpty = matrix.filter(r => r.length > 0);
			if (nonEmpty.length > 0) {
				const cols = Math.max(...nonEmpty.map(r => r.length));
				const pad = (r: string[]) => [...r, ...Array(Math.max(0, cols - r.length)).fill("")];
				const header = pad(nonEmpty[0]!);
				push(`| ${header.join(" | ")} |\n`);
				push(`| ${header.map(() => "---").join(" | ")} |\n`);
				for (const row of nonEmpty.slice(1)) {
					push(`| ${pad(row).join(" | ")} |\n`);
				}
				push("\n");
			}
			return;
		}
		if (node.tag === "p") {
			ensureBlankLine();
			for (const child of node.children) walk(child, false);
			ensureBlankLine();
			return;
		}
		if (BLOCK_TAGS.has(node.tag)) {
			ensureNewline();
			for (const child of node.children) walk(child, false);
			ensureNewline();
			return;
		}
		for (const child of node.children) walk(child, pre);
	};

	walk(root, false);
	return chunks
		.join("")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function scoreReadableCandidate(node: HtmlNode): number {
	const text = blockText(node);
	if (text.length < 80) return 0;
	const pCount = collectElements(node, el => el.tag === "p").length;
	const linkTextLen = collectElements(node, el => el.tag === "a").reduce((acc, a) => acc + rawText(a).length, 0);
	const linkDensity = text.length > 0 ? linkTextLen / text.length : 1;
	let bonus = 0;
	if (node.tag === "article" || node.tag === "main") bonus += 500;
	if (node.attrs.role === "main") bonus += 400;
	if (NOISE_TAGS.has(node.tag)) bonus -= 400;
	const cls = `${node.attrs.class ?? ""} ${node.attrs.id ?? ""}`.toLowerCase();
	if (/article|content|entry|post|main|story/.test(cls)) bonus += 200;
	if (/sidebar|footer|nav|menu|comment|banner|cookie|modal/.test(cls)) bonus -= 300;
	return (text.length + pCount * 80 + bonus) * Math.max(0.1, 1 - linkDensity);
}

function pickBestReadableNode(root: HtmlNode): HtmlNode | null {
	for (const selector of ["[data-pagefind-body]", "main article", "article", "main", "[role='main']"]) {
		const hit = querySelectorSimple(root, selector);
		if (hit && blockText(hit).length >= 80) return hit;
	}
	const candidates = collectElements(root, el => el.tag === "article" || el.tag === "main" || el.tag === "section" || el.tag === "div");
	let best: HtmlNode | null = null;
	let bestScore = 0;
	for (const candidate of candidates) {
		const score = scoreReadableCandidate(candidate);
		if (score > bestScore) {
			bestScore = score;
			best = candidate;
		}
	}
	return best ?? querySelectorSimple(root, "body") ?? root;
}

function normalize(text: string | null | undefined): string | undefined {
	return text?.trim() || undefined;
}

function markdownHeading(line: string): { level: number; title: string } | null {
	const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
	return match ? { level: match[1]!.length, title: match[2]! } : null;
}

export function filterMarkdownSections(markdown: string, filter: string): string {
	const needle = filter.trim().toLocaleLowerCase();
	if (!needle) return markdown;
	const lines = markdown.split("\n");
	const keep = new Uint8Array(lines.length);
	for (let index = 0; index < lines.length; index++) {
		const heading = markdownHeading(lines[index]!);
		if (!heading || !heading.title.toLocaleLowerCase().includes(needle)) continue;
		let end = index + 1;
		while (end < lines.length) {
			const next = markdownHeading(lines[end]!);
			if (next && next.level <= heading.level) break;
			end++;
		}
		keep.fill(1, index, end);
	}
	return lines
		.filter((_, index) => keep[index] === 1)
		.join("\n")
		.trim();
}

const PLAIN_TEXT_MARKUP = /\\([\\`*_[\]~])|(?<![\p{L}\p{N}_])_+|_+(?![\p{L}\p{N}_])|[*`~]/gu;

function markdownToPlainText(markdown: string): string {
	return markdown
		.replace(/^#{1,6}\s+/gm, "")
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/^\s*[-*+]\s+/gm, "")
		.replace(PLAIN_TEXT_MARKUP, (_match, escaped?: string) => escaped ?? "")
		.trim();
}

export async function extractReadableFromHtml(
	html: string,
	url: string,
	format: ReadableFormat,
	options: ReadableExtractOptions = {},
): Promise<ReadableResult | null> {
	const tree = parseHtmlTree(html);
	const titleNode = querySelectorSimple(tree, "title");
	const title = normalize(titleNode ? rawText(titleNode) : undefined);
	const authorMeta = findFirst(
		tree,
		el => el.tag === "meta" && (el.attrs.name?.toLowerCase() === "author" || el.attrs.property === "article:author"),
	);
	const byline = normalize(authorMeta?.attrs.content);

	let target: HtmlNode | null;
	if (options.selector) {
		target = querySelectorSimple(tree, options.selector);
		if (!target) return null;
	} else {
		target = pickBestReadableNode(tree);
	}
	if (!target) return null;

	const plain = blockText(target).trimEnd();
	const excerpt = normalize(plain.slice(0, 240));
	let content: string | undefined = plain || undefined;

	if (format === "markdown" || options.filter || options.outline) {
		let md = normalize(nodeToMarkdown(target, url)) ?? content;
		if (md && options.filter) md = normalize(filterMarkdownSections(md, options.filter));
		if (md && options.outline) {
			md = normalize(
				md
					.split("\n")
					.filter(line => markdownHeading(line) !== null)
					.join("\n"),
			);
		}
		if (md && format === "text" && !options.outline) {
			md = markdownToPlainText(md);
		}
		content = md;
	}

	if (!content) return null;
	return {
		url,
		title,
		byline,
		excerpt,
		contentLength: content.length,
		text: format === "text" ? content : undefined,
		markdown: format === "markdown" ? content : undefined,
	};
}
