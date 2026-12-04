/**
 * Compact first-call API guides injected once per conversation when a session
 * first uses `browser` or `computer` inside `eval`. Keeps steady-state context
 * at zero extra tokens while preventing common signature/unit mistakes.
 */

export type PreludeGuideName = "browser" | "computer";

const PRELUDE_GUIDES: Record<PreludeGuideName, string> = {
	browser: [
		"browser (Chrome Relay only — real logged-in Chrome):",
		"- Session: `await browser.open({ name?, url?, target?, persist?, timeout?, allowed_domains? })` -> `BrowserTab`; `browser.tab(name)`, `await browser.tabs()`, `await browser.targets()`, `await browser.close({ name?, all? })`. Python uses kwargs.",
		"- Lifecycle: opened Relay tabs close on session end unless `persist: true`; borrowed `target` tabs remain open in Chrome.",
		"- Inspect: `observe({ selector?, viewportOnly? })` (ids), `ariaSnapshot()` (refs), `text(sel?)`, `extract()`, `form(sel?)`, `screenshot({ selector?, fullPage?, silent? })` -> `{ path, width, height }`, `requests()`, `console()`.",
		"- Act: `tab.id(n)` / `tab.ref('e5')` handles with `click`, `dblclick`, `hover`, `check`/`uncheck`, `fill`, `type`, `press`, `select(sel, ...vals)` (for `<select>`, not `fill`), `uploadFile`, `scroll`, `drag`, `clickAt`.",
		"- Wait & JS: `open`/`close`/`run` take `timeout` in **seconds**; `waitForSelector`/`waitForUrl`/`waitForText` take **milliseconds**. `tab.evaluate(fn)` runs in page (pass a function to use `return`; string is an expression). `tab.run(async ({ tab, page, browser }) => ...)` runs in Bun/Puppeteer (Python `tab.run(code)` takes a JS code string).",
		"- Pitfalls: navigation/re-render invalidates `observe()` ids — re-observe in the same cell. Selectors: CSS, `aria/...`, `text/...`, `xpath/...`, `pierce/...`, `label/...`, `placeholder/...`, `role/<role>[name=\"...\"]` (no Playwright selectors).",
	].join("\n"),
	computer: [
		"computer (native desktop AX, screenshots, background/takeover input):",
		"- Root: `capabilities()`, `displays()`, `windows({ app?, title? })` (plain objects `{ id, app, title, x, y, width, height, focused }`, NOT handles), `window(idOrFilter)` (`ComputerWindow` handle; supports `{ wait: ms }`), `focusedWindow()`, `apps.list({ query?, runningOnly? })`, `apps.open(idOrPathOrUrl, { activate?, app?, reveal? })`, `clipboard.read()`/`write()`, `control.acquire({ reason })`/`release()`/`state()`, `close()`.",
		"- macOS launch: prefer `const { window: win } = await computer.apps.open(app)` when app may be closed/windowless; open files/URLs or reveal in Finder in one call with `computer.apps.open(path, { reveal: true })`.",
		"- Window (`win`): `screenshot({ silent? })`, `zoom({ x, y, width, height })`, `observe({ silent?, all?, maxDepth? })`, `ax({ all?, maxDepth? })` (**single formatted text string** with `[ref=eN]`, NEVER `.map()` it), `find({ role?, title?, value?, limit? })` (array of handles), `ref('eN')` (chainable: `await win.ref('e5').press()`), `menu.items(path?)`/`menu.select(path)`, `click`/`doubleClick`/`move`/`drag`/`scroll`/`type`/`press`/`holdKeys`/`holdMouse`, `bringToCurrentSpace()`, `raise()` (Python: `raise_()`).",
		"- Element (`el`): `value()`, `setValue(v)`, `selectText(text, { prefix?, suffix?, select? })`, `bounds()`, `actions()`, `perform(action, { menu? })`, `press(chordOrMenu?)`, `type(text)`, `click()`, `focus()`, `parent()`, `children()`.",
		"- Multi-step: `await computer.run(async ({ desktop, wait, assert }) => ..., { args?, read_only?, timeout? })` (Python `computer.run(code, read_only=...)` takes a JS code string). Window handles, frames, and AX refs persist across cells.",
	].join("\n"),
};

const BROWSER_IDENT_RE = /\bbrowser\b/;
const COMPUTER_IDENT_RE = /\bcomputer\b/;
const STANDALONE_MAGIC_RE = /^\s*%(?:load|pip|bun)\b/;

export function detectUsedPreludes(code: string): PreludeGuideName[] {
	if (!code || STANDALONE_MAGIC_RE.test(code)) return [];
	const used: PreludeGuideName[] = [];
	if (BROWSER_IDENT_RE.test(code)) used.push("browser");
	if (COMPUTER_IDENT_RE.test(code)) used.push("computer");
	return used;
}

export function formatPreludeGuides(names: readonly PreludeGuideName[]): string {
	const sections = names.map(name => PRELUDE_GUIDES[name]);
	return `<prelude-guide note="Sent once per conversation on first use">\n${sections.join("\n\n")}\n</prelude-guide>`;
}
