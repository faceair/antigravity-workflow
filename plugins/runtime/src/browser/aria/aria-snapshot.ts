import type { ElementHandle, Frame, JSHandle, Page, Realm } from "puppeteer-core";
import { ToolError } from "../../contracts";
import {
	type AriaHrefMap,
	collectAriaSnapshotRefs,
	postProcessAriaSnapshot,
	type SnapshotPostProcessOptions,
} from "../snapshot-plus";
import ariaBundle from "./aria-snapshot.bundle.txt" with { type: "text" };

export interface AriaSnapshotOptions extends SnapshotPostProcessOptions {
	depth?: number;
	boxes?: boolean;
	diff?: boolean;
}

export interface AriaSnapshotPayload {
	snapshot: string;
	hrefs: Record<string, string>;
}

const BUNDLE_SCOPE = `var module = { exports: {} };\n${ariaBundle}\n`;

const collectHrefs = (refs: string): string =>
	`var hrefs = {}; for (var ref of ${refs}) { var el = module.exports.resolveAriaRef(ref); if (el && el.tagName === "A" && el.href) hrefs[ref] = el.href; }`;

function buildEvaluator(params: string[], body: string): (...args: unknown[]) => unknown {
	return new Function(...params, `${BUNDLE_SCOPE}${body}`) as (...args: unknown[]) => unknown;
}

const evaluateAriaSnapshot = buildEvaluator(["root", "request"], "return module.exports.ariaSnapshot(root, request);");
const evaluateResolveRef = buildEvaluator(["ref"], "return module.exports.resolveAriaRef(ref);");
const evaluateAriaHrefs = buildEvaluator(["refs"], `${collectHrefs("refs")} return hrefs;`);

const snapshotRequest = (options: AriaSnapshotOptions) => ({ depth: options.depth, boxes: options.boxes });

function isolatedRealmOf(page: Page | Frame): Realm {
	return "mainFrame" in page ? page.mainFrame().isolatedRealm() : page.isolatedRealm();
}

export async function captureAriaSnapshot(
	page: Page | Frame,
	root: ElementHandle | null,
	options: AriaSnapshotOptions = {},
): Promise<string> {
	const realm = isolatedRealmOf(page);
	const adoptedRoot = root && root.realm !== realm ? await realm.adoptHandle(root) : root;
	try {
		const request = snapshotRequest(options);
		const snapshot = (await realm.evaluate(
			evaluateAriaSnapshot as never,
			adoptedRoot as never,
			request as never,
		)) as string;
		const hrefs = options.urls
			? ((await realm.evaluate(evaluateAriaHrefs as never, collectAriaSnapshotRefs(snapshot) as never)) as AriaHrefMap)
			: {};
		return postProcessAriaSnapshot(snapshot, options, hrefs);
	} finally {
		if (adoptedRoot && adoptedRoot !== root) {
			await adoptedRoot.dispose().catch(() => undefined);
		}
	}
}

export async function resolveAriaRefHandle(page: Page | Frame, ref: string): Promise<ElementHandle | null> {
	const realm = isolatedRealmOf(page);
	const handle = (await realm.evaluateHandle(evaluateResolveRef as never, ref as never)) as JSHandle;
	const element = handle.asElement();
	if (!element) await handle.dispose().catch(() => undefined);
	return element as ElementHandle | null;
}

const PLAYWRIGHT_ONLY_SELECTOR_RE =
	/:has-text\(|:text\(|:text-is\(|:text-matches\(|:visible\b|:hidden\b|:nth-match\(|:near\(|:above\(|:below\(|:right-of\(|:left-of\(/;

function describeNonString(selector: unknown): string {
	if (selector === null || selector === undefined) return "no selector (null/undefined passed)";
	if (typeof selector === "number")
		return "a number (an observe() id goes through tab.id(n); to pause for milliseconds, sleep in the cell with await Bun.sleep(ms) or call wait(ms) inside tab.run)";
	if (typeof selector === "function")
		return "a function (to wait for a page condition, call page.waitForFunction(fn) inside tab.run, or use tab.waitForText/tab.waitForUrl)";
	if (typeof selector !== "object") return `a ${typeof selector}`;
	if ("then" in selector && typeof selector.then === "function") return "a Promise (missing await?)";
	const proto = Object.getPrototypeOf(selector);
	const plain = proto === Object.prototype || proto === null;
	return plain && !Object.values(selector).some(value => typeof value === "function")
		? "an options object (the selector comes first; to wait for time or a condition, use wait(ms | predicate) inside tab.run)"
		: "an element handle";
}

export function assertSelectorString(selector: unknown): asserts selector is string {
	if (typeof selector === "string") return;
	throw new ToolError(
		`Browser selector must be a string; got ${describeNonString(selector)}. ` +
			"tab.click/type/fill/waitFor take string selectors only — " +
			'call the element\'s own method instead (tab.id(n).click()) or pass a string like "aria-ref=eN".',
	);
}

const SELECTOR_ENGINE_PREFIXES = [
	"aria/",
	"text/",
	"xpath/",
	"pierce/",
	"label/",
	"placeholder/",
	"testid/",
	"alt/",
	"title/",
	"role/",
	"aria-ref=",
	"aria-ref/",
	"ariaref/",
	"p-",
] as const;

const LEGACY_SELECTOR_PREFIXES = ["p-aria/", "p-text/", "p-xpath/", "p-pierce/"] as const;

export function assertSupportedSelector(selector: unknown): asserts selector is string {
	assertSelectorString(selector);
	if (
		!SELECTOR_ENGINE_PREFIXES.some(prefix => selector.startsWith(prefix)) &&
		PLAYWRIGHT_ONLY_SELECTOR_RE.test(selector)
	) {
		throw new ToolError(
			`Playwright-only selector ${JSON.stringify(selector)} is not supported by the browser tool. ` +
				`Use a puppeteer text selector ("text/Allow all"), an aria selector ("aria/Name"), CSS, or "xpath/...".`,
		);
	}
	if (/^p-[a-z]+\//.test(selector) && !LEGACY_SELECTOR_PREFIXES.some(prefix => selector.startsWith(prefix))) {
		throw new ToolError(
			`Unsupported selector prefix. Use CSS or puppeteer query handlers (aria/, text/, xpath/, pierce/). Got: ${selector}`,
		);
	}
}

export function parseAriaRefSelector(selector: string): string | null {
	assertSelectorString(selector);
	return /^(?:(?:aria-ref=|aria-ref\/|ariaref\/)\s*|@?)(e\d+)$/.exec(selector.trim())?.[1] ?? null;
}
