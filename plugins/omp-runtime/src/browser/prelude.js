{
	/* PRELUDE_ARGUMENTS */
	// Functions and RegExps nested in plain objects and arrays (`requests({filter: /x/})`) are encoded too.
	const encodeArg = (label, value) => {
		if (typeof value === "function") return { __omp_fn: serializeFunction(label, value) };
		if (value instanceof RegExp) return { __omp_re: { source: value.source, flags: value.flags } };
		if (Array.isArray(value)) return value.map(item => encodeArg(label, item));
		if (value !== null && typeof value === "object") {
			const prototype = Object.getPrototypeOf(value);
			if (prototype === Object.prototype || prototype === null) {
				return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encodeArg(label, item)]));
			}
		}
		return value;
	};
	const encodeArgs = (label, args) => {
		const trimmed = [...args];
		while (trimmed.length > 0 && trimmed[trimmed.length - 1] === undefined) trimmed.pop();
		return trimmed.map(value => encodeArg(label, value));
	};
	const invoke = async (action, options, quiet = false) => {
		const response = await globalThis.__omp_prelude__("browser", { ...options, action });
		if (typeof response === "string") {
			if (!quiet && response.length > 0) globalThis.__omp_log__("log", response);
			return {};
		}
		const failure = response?.hasError ? response.details?.error : undefined;
		let text = typeof response?.text === "string" ? response.text : "";
		const failureLine = failure ? `${failure.name}: ${failure.message}` : undefined;
		if (failureLine && text.endsWith(failureLine)) text = text.slice(0, -failureLine.length);
		if (!quiet && text.length > 0) {
			globalThis.__omp_log__("log", text);
		}
		if (response?.hasError) {
			const error = new Error(failure?.message ?? (response.text || "Browser call failed"));
			error.name = failure?.name ?? "Error";
			throw error;
		}
		return response && typeof response.details === "object" && response.details !== null ? response.details : {};
	};
	const inspectCustom = Symbol.for("nodejs.util.inspect.custom");
	const knownElementKeys = new Set(["id", "role", "name", "value", "description", "keyshortcuts", "states"]);
	const snapshot = root => {
		const records = [];
		const seen = new Set();
		const visit = (value, inherited = false) => {
			if (value === null || typeof value !== "object" || seen.has(value)) return;
			seen.add(value);
			const keys = Reflect.ownKeys(value);
			const properties = keys.map(key => Object.getOwnPropertyDescriptor(value, key));
			const prototype = Object.getPrototypeOf(value);
			records.push({ object: value, prototype, keys, properties, inherited });
			visit(prototype, true);
			if (!inherited) for (const property of properties) visit(property.value);
		};
		visit(root);
		return records;
	};
	const untouched = records => {
		for (const { object, prototype, keys, properties, inherited } of records) {
			const now = Reflect.ownKeys(object);
			if (Object.getPrototypeOf(object) !== prototype || now.length !== keys.length) return false;
			for (let at = 0; at < keys.length; at++) {
				const was = properties[at];
				const is = now[at] === keys[at] && Object.getOwnPropertyDescriptor(object, keys[at]);
				if (!is) return false;
				if (inherited) {
					if (is.get !== was.get || is.set !== was.set || is.writable !== was.writable) return false;
					if (is.configurable !== was.configurable) return false;
				} else if (!("value" in is)) return false;
				if (!Object.is(is.value, was.value) || is.enumerable !== was.enumerable) return false;
			}
		}
		return true;
	};
	const plain = { depth: null, compact: true, breakLength: Infinity, maxArrayLength: null, maxStringLength: null };
	const showField = (value, inspect) =>
		typeof value === "string" ? JSON.stringify(value) : inspect(value, { ...plain, customInspect: false });
	const elementLine = (entry, inspect) => {
		if (entry === null || typeof entry !== "object") return showField(entry, inspect);
		const element = Object.assign(Object.create(null), entry);
		const role = element.role;
		let line = `[${showField(element.id, inspect)}] ${typeof role === "string" && /^\S+$/.test(role) ? role : showField(role, inspect)}`;
		for (const key of ["name", "value", "description", "keyshortcuts"]) {
			if (element[key] !== undefined)
				line += ` ${key === "name" ? "" : `${key}=`}${showField(element[key], inspect)}`;
		}
		for (const [key, value] of Object.entries(element)) {
			if (!knownElementKeys.has(key) && value !== undefined) line += ` ${key}=${showField(value, inspect)}`;
		}
		if (Array.isArray(element.states) && element.states.length > 0) line += ` ${element.states.join(" ")}`;
		return line;
	};
	const withPrintForm = observation => {
		if (observation === null || typeof observation !== "object" || !Array.isArray(observation.elements)) {
			return observation;
		}
		const elements = observation.elements;
		let records = [];
		const printAs = (target, open, close, rows) =>
			Object.defineProperty(target, inspectCustom, {
				value(depth, options, inspect) {
					if (this !== target) return this;
					if (!untouched(records)) {
						return inspect(target, { ...options, depth, customInspect: false, maxArrayLength: null });
					}
					const lines = rows(inspect);
					if (lines.length === 0) return `${open}${close}`;
					return Number.isFinite(depth) && depth === options.depth
						? `${lines.join("\n")}\n`
						: [open, ...lines.map(line => `  ${line}`), close].join("\n");
				},
			});
		printAs(elements, "[", "]", inspect => elements.map(element => elementLine(element, inspect)));
		printAs(observation, "Observation {", "}", inspect => {
			const lines = [];
			for (const [key, value] of Object.entries(observation)) {
				if (key !== "elements" && value !== undefined) lines.push(`${key}: ${showField(value, inspect)}`);
			}
			lines.push(`elements (${elements.length}; tab.id(n) acts on [n]):`);
			for (const element of elements) lines.push(elementLine(element, inspect));
			return lines;
		});
		records = snapshot(observation);
		return observation;
	};
	const callValue = async (name, chain) => {
		const details = await invoke("call", { name, chain });
		return details.value;
	};
	const directMethods = [
		"url",
		"title",
		"goto",
		"back",
		"forward",
		"reload",
		"pushState",
		"frames",
		"dialog",
		"handleDialog",
		"setDialogs",
		"pageDialogs",
		"ariaSnapshot",
		"a11y",
		"screenshot",
		"diffScreenshot",
		"pdf",
		"extract",
		"click",
		"dblclick",
		"hover",
		"focus",
		"check",
		"uncheck",
		"keyDown",
		"keyUp",
		"mouseMove",
		"mouseDown",
		"mouseUp",
		"clickAt",
		"wheel",
		"highlight",
		"type",
		"fill",
		"press",
		"scroll",
		"drag",
		"scrollIntoView",
		"select",
		"form",
		"uploadFile",
		"waitForUrl",
		"text",
		"html",
		"value",
		"attr",
		"count",
		"box",
		"styles",
		"isVisible",
		"isEnabled",
		"isChecked",
		"waitForText",
		"evaluate",
		"waitFor",
		"waitForSelector",
		"emulate",
		"devices",
		"clipboardRead",
		"clipboardWrite",
		"clipboardCopy",
		"clipboardPaste",
		"cookies",
		"setCookies",
		"clearCookies",
		"storage",
		"setStorage",
		"clearStorage",
		"saveState",
		"loadState",
		"addInitScript",
		"removeInitScript",
		"initScripts",
		"waitForDownload",
		"downloads",
		"fetchFile",
		"clearConsole",
		"traceStart",
		"traceStop",
		"profileStart",
		"profileStop",
		"metrics",
		"route",
		"unroute",
		"routes",
		"requests",
		"request",
		"clearRequests",
		"harStart",
		"harStop",
		"allowedDomains",
		"vitals",
		"recordStart",
		"recordStop",
		"recordRestart",
		"recording",
	];
	const elementMethods = [
		"click",
		"dblclick",
		"check",
		"uncheck",
		"highlight",
		"type",
		"fill",
		"press",
		"hover",
		"focus",
		"select",
		"uploadFile",
		"scrollIntoView",
		"boundingBox",
		"isVisible",
		"isHidden",
		"text",
		"html",
		"value",
		"attr",
		"styles",
		"isEnabled",
		"isChecked",
		"evaluate",
	];
	const frameMethods = [
		"click",
		"fill",
		"type",
		"press",
		"text",
		"html",
		"value",
		"attr",
		"count",
		"isVisible",
		"ariaSnapshot",
		"evaluate",
		"waitFor",
		"waitForSelector",
		"screenshot",
	];
	const arrayMembers = [
		"slice",
		"filter",
		"map",
		"forEach",
		"find",
		"findLast",
		"some",
		"every",
		"reduce",
		"at",
		"includes",
		"join",
		"flatMap",
		"sort",
		"toSorted",
		"reverse",
		"concat",
		"indexOf",
		"findIndex",
		"copyWithin",
		"fill",
		"findLastIndex",
		"flat",
		"keys",
		"lastIndexOf",
		"pop",
		"push",
		"reduceRight",
		"shift",
		"splice",
		"toReversed",
		"toSpliced",
		"unshift",
		"values",
		"with",
	];
	const waitInstead =
		'pause with await Bun.sleep(ms); wait for the page with tab.waitFor(selector), tab.waitForText(text) or tab.waitForUrl(pattern); for network idle pass { waitUntil: "networkidle0" } to tab.goto(url, …) or wait_until to browser.open';
	const missingTabMembers = {
		wait: waitInstead,
		waitForTimeout: waitInstead,
		waitForLoadState: waitInstead,
		waitForURL: "did you mean tab.waitForUrl(pattern)?",
		navigate: "did you mean tab.goto(url)?",
		$: "act on a selector directly (tab.click(selector), tab.text(selector), tab.count(selector)), or use page.$(selector) inside tab.run",
		$$: "act on a selector directly (tab.click(selector), tab.text(selector), tab.count(selector)), or use page.$$(selector) inside tab.run",
		on: "a tab emits no events; read what the page did with tab.console(), tab.errors() and tab.requests(), or wait with tab.waitForText(text) or tab.waitForUrl(pattern)",
		setExtraHTTPHeaders: "did you mean tab.emulate({ headers })?",
	};
	const captureResult = (method, result) => {
		if (result === null || typeof result !== "object" || !Array.isArray(result.entries)) return result;
		const readEntries = member =>
			new TypeError(
				`tab.${method}() returns { entries, nextSeq, dropped }, not an array, so it has no ${member}; read its entries: (await tab.${method}()).entries${member.startsWith(".") ? member : ""}`,
			);
		for (const member of arrayMembers) {
			Object.defineProperty(result, member, {
				value: () => {
					throw readEntries(`.${member}()`);
				},
			});
		}
		Object.defineProperty(result, "length", {
			get: () => {
				throw readEntries(".length");
			},
		});
		Object.defineProperty(result, Symbol.iterator, {
			value: () => {
				throw readEntries("iterator");
			},
		});
		return result;
	};
	const makeElement = (name, handleMethod, handleArgs) => {
		const element = {};
		const renderedArgs = handleArgs.map(value => JSON.stringify(value)).join(", ");
		element.toString = () => `<element tab.${handleMethod}(${renderedArgs}) on ${name}>`;
		Object.defineProperty(element, inspectCustom, { value: element.toString });
		for (const method of elementMethods) {
			element[method] = (...args) =>
				callValue(name, [
					{ method: handleMethod, args: handleArgs },
					{ method, args: encodeArgs("tab helper argument", args) },
				]);
		}
		return Object.freeze(element);
	};
	const makeFrame = (name, selector) => {
		const frame = {};
		frame.toString = () => `<frame tab.frame(${JSON.stringify(selector)}) on ${name}>`;
		Object.defineProperty(frame, inspectCustom, { value: frame.toString });
		for (const method of frameMethods) {
			frame[method] = (...args) =>
				callValue(name, [
					{ method: "frame", args: encodeArgs("tab helper argument", [selector]) },
					{ method, args: encodeArgs("frame helper argument", args) },
				]);
		}
		return Object.freeze(frame);
	};
	const makeTab = name => {
		const tab = {};
		Object.defineProperty(tab, "name", { value: name, enumerable: true });
		tab.toString = () => `<tab ${name}>`;
		Object.defineProperty(tab, inspectCustom, { value: tab.toString });
		for (const method of directMethods) {
			tab[method] = (...args) => callValue(name, [{ method, args: encodeArgs("tab helper argument", args) }]);
		}
		for (const method of ["console", "errors"]) {
			tab[method] = (...args) =>
				callValue(name, [{ method, args: encodeArgs("tab helper argument", args) }]).then(result =>
					captureResult(method, result),
				);
		}
		for (const member in missingTabMembers) {
			const hint = missingTabMembers[member];
			Object.defineProperty(tab, member, {
				value: () => {
					throw new TypeError(`tab.${member}() does not exist; ${hint}`);
				},
			});
		}
		tab.id = id => makeElement(name, "id", encodeArgs("tab helper argument", [id]));
		tab.ref = id => makeElement(name, "ref", encodeArgs("tab helper argument", [id]));
		tab.frame = selector => makeFrame(name, selector);
		tab.observe = (...args) =>
			callValue(name, [{ method: "observe", args: encodeArgs("tab helper argument", args) }]).then(withPrintForm);
		tab.run = async (fnOrCode, options) => {
			if (typeof fnOrCode !== "function" && typeof fnOrCode !== "string") {
				throw new TypeError("tab.run() expects a function or code string");
			}
			if (typeof fnOrCode === "function" && Array.isArray(options)) {
				throw new TypeError(
					"tab.run() expects an options object; pass the function's arguments as { args: [...] }: tab.run(async ({ page }, url) => …, { args: [url] })",
				);
			}
			const opts = validateOptions("tab.run", options);
			const args = opts.args ?? [];
			if (typeof fnOrCode === "string" && (!Array.isArray(args) || args.length > 0)) {
				throw new TypeError("tab.run() passes args only to a function; a code string receives none");
			}
			if (!Array.isArray(args)) {
				throw new TypeError(
					"tab.run() args must be an array of the function's arguments after its scope: tab.run(async ({ page }, url) => …, { args: [url] })",
				);
			}
			const parameters = { name };
			if (opts.timeout !== undefined) parameters.timeout = opts.timeout;
			if (typeof fnOrCode === "function") {
				parameters.fn = serializeFunction("tab.run()", fnOrCode);
				parameters.args = encodeArgs("tab helper argument", args);
			} else {
				parameters.code = fnOrCode;
			}
			const details = await invoke("run", parameters);
			const value = details.value;
			const isObservation =
				typeof value?.url === "string" &&
				["width", "height"].every(key => typeof value.viewport?.[key] === "number") &&
				["x", "y", "width", "height", "scrollWidth", "scrollHeight"].every(
					key => typeof value.scroll?.[key] === "number",
				) &&
				Array.isArray(value.elements) &&
				value.elements.every(
					element =>
						typeof element?.id === "number" &&
						typeof element.role === "string" &&
						Array.isArray(element.states) &&
						element.states.every(state => typeof state === "string"),
				);
			return isObservation ? withPrintForm(value) : value;
		};
		tab.close = async options => {
			const opts = validateOptions("tab.close", options);
			await invoke("close", { ...opts, name });
		};
		return Object.freeze(tab);
	};
	const answerChromeDialog = async (id, button) => {
		if ((typeof id !== "string" && typeof id !== "number") || String(id).length === 0) {
			throw new TypeError("browser.answerChromeDialog() expects the popup id browser.chromeDialogs() listed");
		}
		if (typeof button !== "string" || button.trim().length === 0) {
			throw new TypeError('browser.answerChromeDialog() expects a button name, such as "Allow" or "Escape"');
		}
		const details = await invoke("answerChromeDialog", { dialog: String(id), button }, true);
		return details.value;
	};
	globalThis.browser = Object.freeze({
		async open(options) {
			if (typeof options === "string") {
				throw new TypeError(
					"browser.open() expects an options object; pass the URL inside it: browser.open({ url, name })",
				);
			}
			const opts = validateOptions("browser.open", options);
			const details = await invoke("open", opts);
			return makeTab(typeof details.name === "string" ? details.name : (opts.name ?? "main"));
		},
		tab(name = "main") {
			if (typeof name !== "string" || name.length === 0) {
				throw new TypeError("browser.tab() expects a tab name");
			}
			return makeTab(name);
		},
		async tabs() {
			const details = await invoke("tabs", {}, true);
			return Array.isArray(details.value) ? details.value : [];
		},
		async targets(options) {
			const details = await invoke("targets", validateOptions("browser.targets", options), true);
			return Array.isArray(details.value) ? details.value : [];
		},
		async chromeDialogs() {
			const details = await invoke("chromeDialogs", {}, true);
			const dialogs = Array.isArray(details.value) ? details.value : [];
			return dialogs.map(dialog =>
				Object.defineProperty(dialog, "answer", { value: button => answerChromeDialog(dialog.id, button) }),
			);
		},
		answerChromeDialog,
		async allowDownloads(origin) {
			if (typeof origin !== "string" || origin.length === 0) {
				throw new TypeError('browser.allowDownloads() expects a site, such as "https://bank.example"');
			}
			const details = await invoke("allowDownloads", { origin });
			return Array.isArray(details.value) ? details.value : [];
		},
		async close(options) {
			await invoke("close", validateOptions("browser.close", options));
		},
	});
}
