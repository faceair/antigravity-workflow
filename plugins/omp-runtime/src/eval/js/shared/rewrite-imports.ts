import * as vm from "node:vm";

type TokenType =
	| "ident"
	| "private"
	| "number"
	| "string"
	| "template_no_sub"
	| "template_head"
	| "template_mid"
	| "template_tail"
	| "regex"
	| "punct";

interface Token {
	type: TokenType;
	value: string;
	start: number;
	end: number;
	lineBreakBefore: boolean;
}

interface SourceEdit {
	start: number;
	end: number;
	text: string;
}

const REGEX_PREV_KEYWORDS = new Set([
	"return",
	"throw",
	"case",
	"default",
	"delete",
	"void",
	"typeof",
	"yield",
	"await",
	"in",
	"instanceof",
	"of",
	"else",
	"do",
	"new",
	"export",
	"extends",
]);

const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

const NON_TERMINATING_PUNCT = new Set([
	"(",
	"[",
	"{",
	".",
	"?.",
	",",
	":",
	"?",
	"=",
	"+=",
	"-=",
	"*=",
	"/=",
	"%=",
	"**=",
	"<<=",
	">>=",
	">>>=",
	"&=",
	"|=",
	"^=",
	"&&=",
	"||=",
	"??=",
	"=>",
	"+",
	"-",
	"*",
	"/",
	"%",
	"**",
	"&&",
	"||",
	"??",
	"&",
	"|",
	"^",
	"<<",
	">>",
	">>>",
	"<",
	"<=",
	">",
	">=",
	"==",
	"!=",
	"===",
	"!==",
	"!",
	"~",
	"...",
]);

const NON_TERMINATING_KEYWORDS = new Set([
	"await",
	"typeof",
	"void",
	"delete",
	"new",
	"in",
	"instanceof",
	"of",
	"extends",
	"throw",
	"case",
	"else",
	"do",
	"export",
	"import",
	"as",
	"satisfies",
]);

const CONTINUATION_PUNCT = new Set([
	".",
	"?.",
	"?",
	":",
	"&&",
	"||",
	"??",
	"==",
	"!=",
	"===",
	"!==",
	"<=",
	">=",
	"<",
	">",
	"=",
	"+=",
	"-=",
	"*=",
	"/=",
	"%=",
	"**=",
	"<<=",
	">>=",
	">>>=",
	"&=",
	"|=",
	"^=",
	"&&=",
	"||=",
	"??=",
	"=>",
	",",
	"*",
	"/",
	"%",
	"**",
	"&",
	"|",
	"^",
	"<<",
	">>",
	">>>",
	"+",
	"-",
	"(",
	"[",
]);

const CONTINUATION_KEYWORDS = new Set(["in", "instanceof", "as", "satisfies"]);

const ASSIGN_OPS = new Set([
	"=",
	"+=",
	"-=",
	"*=",
	"/=",
	"%=",
	"**=",
	"<<=",
	">>=",
	">>>=",
	"&=",
	"|=",
	"^=",
	"&&=",
	"||=",
	"??=",
]);

const MULTI_CHAR_PUNCT = [
	">>>=",
	"===",
	"!==",
	">>>",
	"<<=",
	">>=",
	"**=",
	"&&=",
	"||=",
	"??=",
	"...",
	"=>",
	"?.",
	"??",
	"&&",
	"||",
	"**",
	"++",
	"--",
	"==",
	"!=",
	"<=",
	">=",
	"<<",
	">>",
	"+=",
	"-=",
	"*=",
	"/=",
	"%=",
	"&=",
	"|=",
	"^=",
];

function isIdentStart(ch: string): boolean {
	return (
		(ch >= "a" && ch <= "z") ||
		(ch >= "A" && ch <= "Z") ||
		ch === "_" ||
		ch === "$" ||
		ch === "\\" ||
		ch.charCodeAt(0) > 127
	);
}

function isIdentPart(ch: string): boolean {
	return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function isLineBreak(ch: string): boolean {
	return ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
}

function tokenize(code: string): Token[] {
	const tokens: Token[] = [];
	const len = code.length;
	let i = 0;
	let lineBreakBefore = false;

	// Track paren groups so `if (a) /re/` treats `/` as a regex literal.
	const parenStack: Array<{ isControlHeader: boolean }> = [];
	// Stack of template literal interpolation brace depths.
	const templateStack: number[] = [];

	const prevAllowsRegex = (): boolean => {
		const prev = tokens.at(-1);
		if (!prev) return true;
		if (prev.type === "template_head" || prev.type === "template_mid") return true;
		if (prev.type === "ident") return REGEX_PREV_KEYWORDS.has(prev.value);
		if (prev.type === "punct") {
			if (prev.value === ")") {
				return (prev as Token & { closedControlHeader?: boolean }).closedControlHeader === true;
			}
			return prev.value !== "]" && prev.value !== "++" && prev.value !== "--";
		}
		return false;
	};

	const scanTemplatePart = (start: number, isHead: boolean): void => {
		let cur = isHead ? start + 1 : start + 1;
		while (cur < len) {
			const c = code[cur];
			if (c === "\\") {
				cur += 2;
				continue;
			}
			if (c === "`") {
				cur++;
				tokens.push({
					type: isHead ? "template_no_sub" : "template_tail",
					value: code.slice(start, cur),
					start,
					end: cur,
					lineBreakBefore,
				});
				lineBreakBefore = false;
				i = cur;
				return;
			}
			if (c === "$" && code[cur + 1] === "{") {
				cur += 2;
				tokens.push({
					type: isHead ? "template_head" : "template_mid",
					value: code.slice(start, cur),
					start,
					end: cur,
					lineBreakBefore,
				});
				lineBreakBefore = false;
				templateStack.push(0);
				i = cur;
				return;
			}
			cur++;
		}
		// Unterminated template literal: emit remaining slice cleanly.
		tokens.push({
			type: isHead ? "template_no_sub" : "template_tail",
			value: code.slice(start, len),
			start,
			end: len,
			lineBreakBefore,
		});
		lineBreakBefore = false;
		i = len;
	};

	while (i < len) {
		const ch = code[i];

		// Whitespace
		if (ch === " " || ch === "\t" || ch === "\v" || ch === "\f" || ch === "\u00a0" || ch === "\ufeff") {
			i++;
			continue;
		}
		if (isLineBreak(ch)) {
			lineBreakBefore = true;
			i++;
			continue;
		}

		// Comments
		if (ch === "/" && code[i + 1] === "/") {
			i += 2;
			while (i < len && !isLineBreak(code[i])) i++;
			continue;
		}
		if (ch === "/" && code[i + 1] === "*") {
			i += 2;
			while (i < len && !(code[i] === "*" && code[i + 1] === "/")) {
				if (isLineBreak(code[i])) lineBreakBefore = true;
				i++;
			}
			if (i < len) i += 2;
			continue;
		}

		// Template literal start
		if (ch === "`") {
			scanTemplatePart(i, true);
			continue;
		}

		// Template interpolation brace tracking
		if (templateStack.length > 0) {
			if (ch === "{") {
				templateStack[templateStack.length - 1]++;
			} else if (ch === "}") {
				const depth = templateStack[templateStack.length - 1];
				if (depth === 0) {
					templateStack.pop();
					scanTemplatePart(i, false);
					continue;
				}
				templateStack[templateStack.length - 1]--;
			}
		}

		// String literals
		if (ch === "'" || ch === '"') {
			const start = i;
			const quote = ch;
			i++;
			while (i < len) {
				const c = code[i];
				if (c === "\\") {
					i += 2;
					continue;
				}
				if (c === quote) {
					i++;
					break;
				}
				if (isLineBreak(c)) break;
				i++;
			}
			tokens.push({ type: "string", value: code.slice(start, i), start, end: i, lineBreakBefore });
			lineBreakBefore = false;
			continue;
		}

		// Regex literals
		if (ch === "/" && prevAllowsRegex()) {
			const start = i;
			i++;
			let inClass = false;
			while (i < len) {
				const c = code[i];
				if (c === "\\") {
					i += 2;
					continue;
				}
				if (c === "[") {
					inClass = true;
					i++;
					continue;
				}
				if (c === "]" && inClass) {
					inClass = false;
					i++;
					continue;
				}
				if (c === "/" && !inClass) {
					i++;
					break;
				}
				if (isLineBreak(c)) break;
				i++;
			}
			while (i < len && /[a-zA-Z]/.test(code[i])) i++;
			tokens.push({ type: "regex", value: code.slice(start, i), start, end: i, lineBreakBefore });
			lineBreakBefore = false;
			continue;
		}

		// Numbers
		if ((ch >= "0" && ch <= "9") || (ch === "." && i + 1 < len && code[i + 1] >= "0" && code[i + 1] <= "9")) {
			const start = i;
			if (ch === "0" && (code[i + 1] === "x" || code[i + 1] === "X" || code[i + 1] === "b" || code[i + 1] === "B" || code[i + 1] === "o" || code[i + 1] === "O")) {
				i += 2;
				while (i < len && /[0-9a-fA-F_]/.test(code[i])) i++;
			} else {
				while (i < len && /[0-9_]/.test(code[i])) i++;
				if (code[i] === ".") {
					i++;
					while (i < len && /[0-9_]/.test(code[i])) i++;
				}
				if (code[i] === "e" || code[i] === "E") {
					i++;
					if (code[i] === "+" || code[i] === "-") i++;
					while (i < len && /[0-9_]/.test(code[i])) i++;
				}
			}
			if (code[i] === "n") i++;
			tokens.push({ type: "number", value: code.slice(start, i), start, end: i, lineBreakBefore });
			lineBreakBefore = false;
			continue;
		}

		// Private identifier
		if (ch === "#" && i + 1 < len && isIdentStart(code[i + 1])) {
			const start = i;
			i += 2;
			while (i < len && isIdentPart(code[i])) i++;
			tokens.push({ type: "private", value: code.slice(start, i), start, end: i, lineBreakBefore });
			lineBreakBefore = false;
			continue;
		}

		// Identifiers / keywords
		if (isIdentStart(ch)) {
			const start = i;
			i++;
			while (i < len && isIdentPart(code[i])) i++;
			tokens.push({ type: "ident", value: code.slice(start, i), start, end: i, lineBreakBefore });
			lineBreakBefore = false;
			continue;
		}

		// Punctuators
		let matchedPunct: string | undefined;
		for (const p of MULTI_CHAR_PUNCT) {
			if (code.startsWith(p, i)) {
				matchedPunct = p;
				break;
			}
		}
		const punct = matchedPunct ?? ch;
		const start = i;
		i += punct.length;
		const tok: Token & { closedControlHeader?: boolean } = {
			type: "punct",
			value: punct,
			start,
			end: i,
			lineBreakBefore,
		};
		if (punct === "(") {
			const prev = tokens.at(-1);
			const isControl = prev?.type === "ident" && CONTROL_PAREN_KEYWORDS.has(prev.value);
			parenStack.push({ isControlHeader: isControl });
		} else if (punct === ")") {
			const popped = parenStack.pop();
			if (popped?.isControlHeader) tok.closedControlHeader = true;
		}
		tokens.push(tok);
		lineBreakBefore = false;
	}

	return tokens;
}

function applySourceEdits(code: string, edits: SourceEdit[]): string {
	if (edits.length === 0) return code;
	edits.sort((a, b) => b.start - a.start);
	let result = code;
	for (const edit of edits) {
		result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
	}
	return result;
}

function skipBalanced(tokens: readonly Token[], startIdx: number): number {
	const open = tokens[startIdx]?.value;
	const close = open === "(" ? ")" : open === "[" ? "]" : open === "{" ? "}" : undefined;
	if (!close) return startIdx + 1;
	let depth = 1;
	let i = startIdx + 1;
	while (i < tokens.length && depth > 0) {
		const val = tokens[i].value;
		if (val === open) depth++;
		else if (val === close) depth--;
		i++;
	}
	return i;
}

function canEndStatement(prev: Token | undefined): boolean {
	if (!prev) return false;
	if (prev.type === "punct") return !NON_TERMINATING_PUNCT.has(prev.value);
	if (prev.type === "ident") return !NON_TERMINATING_KEYWORDS.has(prev.value);
	return true;
}

function canContinueExpression(next: Token): boolean {
	if (next.type === "punct") return CONTINUATION_PUNCT.has(next.value);
	if (next.type === "ident") return CONTINUATION_KEYWORDS.has(next.value);
	if (next.type === "template_head" || next.type === "template_no_sub") return true;
	return false;
}

/** Scan from `startIdx` until `;` or ASI at depth 0. Returns `{ stmtEndIdx, nextIdx }`. */
function scanUntilStatementEnd(
	tokens: readonly Token[],
	startIdx: number,
	options: { asiAfterReturn?: boolean } = {},
): { stmtEndIdx: number; nextIdx: number } {
	let paren = 0;
	let brace = 0;
	let bracket = 0;
	let i = startIdx;

	if (options.asiAfterReturn && i < tokens.length) {
		const first = tokens[i];
		if (first.lineBreakBefore || first.value === ";") {
			return { stmtEndIdx: startIdx, nextIdx: first.value === ";" ? i + 1 : i };
		}
	}

	while (i < tokens.length) {
		const tok = tokens[i];
		const depth = paren + brace + bracket;
		if (depth === 0) {
			if (tok.value === ";") {
				return { stmtEndIdx: i, nextIdx: i + 1 };
			}
			if (tok.value === "}") {
				return { stmtEndIdx: i, nextIdx: i };
			}
			if (i > startIdx && tok.lineBreakBefore) {
				const prev = tokens[i - 1];
				if (canEndStatement(prev) && !canContinueExpression(tok)) {
					return { stmtEndIdx: i, nextIdx: i };
				}
			}
		}
		if (tok.value === "(") paren++;
		else if (tok.value === ")" && paren > 0) paren--;
		else if (tok.value === "{") brace++;
		else if (tok.value === "}" && brace > 0) brace--;
		else if (tok.value === "[") bracket++;
		else if (tok.value === "]" && bracket > 0) bracket--;
		i++;
	}
	return { stmtEndIdx: tokens.length, nextIdx: tokens.length };
}

type StmtKind = "empty" | "import" | "export" | "var" | "function" | "class" | "block" | "control" | "return" | "expr";

interface TopLevelStmt {
	kind: StmtKind;
	startIdx: number;
	endIdx: number; // exclusive (before trailing `;`)
	nextIdx: number; // after trailing `;`
	isDirective?: boolean;
}

function isVariableKeyword(tokens: readonly Token[], idx: number): boolean {
	const tok = tokens[idx];
	if (!tok || tok.type !== "ident") return false;
	if (tok.value === "const" || tok.value === "var") return true;
	if (tok.value === "let") {
		const next = tokens[idx + 1];
		if (!next) return false;
		return next.type === "ident" || next.value === "{" || next.value === "[";
	}
	return false;
}

function parseStatement(tokens: readonly Token[], startIdx: number): TopLevelStmt {
	const first = tokens[startIdx];
	if (first.value === ";") {
		return { kind: "empty", startIdx, endIdx: startIdx + 1, nextIdx: startIdx + 1 };
	}

	if (first.type === "punct" && first.value === "{") {
		const end = skipBalanced(tokens, startIdx);
		return { kind: "block", startIdx, endIdx: end, nextIdx: end };
	}

	if (first.type === "ident") {
		const kw = first.value;
		const second = tokens[startIdx + 1];

		if (kw === "import") {
			if (second?.value === "(" || second?.value === ".") {
				const { stmtEndIdx, nextIdx } = scanUntilStatementEnd(tokens, startIdx);
				return { kind: "expr", startIdx, endIdx: stmtEndIdx, nextIdx };
			}
			const { stmtEndIdx, nextIdx } = scanUntilStatementEnd(tokens, startIdx);
			return { kind: "import", startIdx, endIdx: stmtEndIdx, nextIdx };
		}

		if (kw === "export") {
			// Check for `export [default] [async] function` or `export [default] class`
			let cursor = startIdx + 1;
			if (tokens[cursor]?.value === "default") cursor++;
			if (tokens[cursor]?.value === "async" && tokens[cursor + 1]?.value === "function") cursor++;
			if (tokens[cursor]?.value === "function" || tokens[cursor]?.value === "class") {
				const inner = parseStatement(tokens, cursor);
				return { kind: "export", startIdx, endIdx: inner.endIdx, nextIdx: inner.nextIdx };
			}
			const { stmtEndIdx, nextIdx } = scanUntilStatementEnd(tokens, startIdx);
			return { kind: "export", startIdx, endIdx: stmtEndIdx, nextIdx };
		}

		if (isVariableKeyword(tokens, startIdx)) {
			const { stmtEndIdx, nextIdx } = scanUntilStatementEnd(tokens, startIdx);
			return { kind: "var", startIdx, endIdx: stmtEndIdx, nextIdx };
		}

		if (kw === "async" && second?.type === "ident" && second.value === "function" && !second.lineBreakBefore) {
			const { endIdx, nextIdx } = parseFunctionOrClass(tokens, startIdx);
			return { kind: "function", startIdx, endIdx, nextIdx };
		}

		if (kw === "function") {
			const { endIdx, nextIdx } = parseFunctionOrClass(tokens, startIdx);
			return { kind: "function", startIdx, endIdx, nextIdx };
		}

		if (kw === "class") {
			const { endIdx, nextIdx } = parseFunctionOrClass(tokens, startIdx);
			return { kind: "class", startIdx, endIdx, nextIdx };
		}

		if (kw === "return") {
			const { stmtEndIdx, nextIdx } = scanUntilStatementEnd(tokens, startIdx + 1, { asiAfterReturn: true });
			return { kind: "return", startIdx, endIdx: stmtEndIdx, nextIdx };
		}

		if (kw === "if") {
			let cur = startIdx + 1;
			if (tokens[cur]?.value === "(") cur = skipBalanced(tokens, cur);
			if (cur < tokens.length) {
				const body = parseStatement(tokens, cur);
				cur = body.nextIdx;
				if (tokens[cur]?.type === "ident" && tokens[cur].value === "else") {
					const elseBody = parseStatement(tokens, cur + 1);
					return { kind: "control", startIdx, endIdx: elseBody.endIdx, nextIdx: elseBody.nextIdx };
				}
				return { kind: "control", startIdx, endIdx: body.endIdx, nextIdx: body.nextIdx };
			}
			return { kind: "control", startIdx, endIdx: cur, nextIdx: cur };
		}

		if (kw === "while" || kw === "with" || kw === "for") {
			let cur = startIdx + 1;
			if (kw === "for" && tokens[cur]?.type === "ident" && tokens[cur].value === "await") cur++;
			if (tokens[cur]?.value === "(") cur = skipBalanced(tokens, cur);
			if (cur < tokens.length) {
				const body = parseStatement(tokens, cur);
				return { kind: "control", startIdx, endIdx: body.endIdx, nextIdx: body.nextIdx };
			}
			return { kind: "control", startIdx, endIdx: cur, nextIdx: cur };
		}

		if (kw === "do") {
			let cur = startIdx + 1;
			if (cur < tokens.length) {
				const body = parseStatement(tokens, cur);
				cur = body.nextIdx;
				if (tokens[cur]?.type === "ident" && tokens[cur].value === "while") {
					cur++;
					if (tokens[cur]?.value === "(") cur = skipBalanced(tokens, cur);
				}
				const endIdx = cur;
				if (tokens[cur]?.value === ";") cur++;
				return { kind: "control", startIdx, endIdx, nextIdx: cur };
			}
			return { kind: "control", startIdx, endIdx: cur, nextIdx: cur };
		}

		if (kw === "switch") {
			let cur = startIdx + 1;
			if (tokens[cur]?.value === "(") cur = skipBalanced(tokens, cur);
			if (tokens[cur]?.value === "{") cur = skipBalanced(tokens, cur);
			return { kind: "control", startIdx, endIdx: cur, nextIdx: cur };
		}

		if (kw === "try") {
			let cur = startIdx + 1;
			if (tokens[cur]?.value === "{") cur = skipBalanced(tokens, cur);
			if (tokens[cur]?.type === "ident" && tokens[cur].value === "catch") {
				cur++;
				if (tokens[cur]?.value === "(") cur = skipBalanced(tokens, cur);
				if (tokens[cur]?.value === "{") cur = skipBalanced(tokens, cur);
			}
			if (tokens[cur]?.type === "ident" && tokens[cur].value === "finally") {
				cur++;
				if (tokens[cur]?.value === "{") cur = skipBalanced(tokens, cur);
			}
			return { kind: "control", startIdx, endIdx: cur, nextIdx: cur };
		}

		if (kw === "throw" || kw === "break" || kw === "continue" || kw === "debugger") {
			const { stmtEndIdx, nextIdx } = scanUntilStatementEnd(tokens, startIdx);
			return { kind: "control", startIdx, endIdx: stmtEndIdx, nextIdx };
		}

		// TypeScript top-level declarations
		if (
			kw === "interface" ||
			kw === "declare" ||
			kw === "enum" ||
			(kw === "abstract" && second?.value === "class") ||
			(kw === "type" && second?.type === "ident" && (tokens[startIdx + 2]?.value === "=" || tokens[startIdx + 2]?.value === "<"))
		) {
			// Scan up to `{ ... }` for interface/enum/abstract class, or `;`/ASI for `type`
			if (kw === "type" && tokens[startIdx + 2]?.value === "=") {
				const { stmtEndIdx, nextIdx } = scanUntilStatementEnd(tokens, startIdx);
				return { kind: "control", startIdx, endIdx: stmtEndIdx, nextIdx };
			}
			let cur = startIdx + 1;
			let depth = 0;
			while (cur < tokens.length) {
				const t = tokens[cur];
				if (depth === 0 && t.value === "{") {
					cur = skipBalanced(tokens, cur);
					return { kind: "control", startIdx, endIdx: cur, nextIdx: cur };
				}
				if (depth === 0 && t.value === ";") {
					return { kind: "control", startIdx, endIdx: cur, nextIdx: cur + 1 };
				}
				if (t.value === "(" || t.value === "[" || t.value === "<") depth++;
				else if ((t.value === ")" || t.value === "]" || t.value === ">") && depth > 0) depth--;
				cur++;
			}
			return { kind: "control", startIdx, endIdx: cur, nextIdx: cur };
		}

		// Labelled statement: `label: stmt`
		if (second?.type === "punct" && second.value === ":") {
			const inner = parseStatement(tokens, startIdx + 2);
			return { kind: "control", startIdx, endIdx: inner.endIdx, nextIdx: inner.nextIdx };
		}
	}

	const { stmtEndIdx, nextIdx } = scanUntilStatementEnd(tokens, startIdx);
	const isDirective =
		stmtEndIdx === startIdx + 1 && first.type === "string" && tokens[startIdx + 1]?.value === ";";
	return { kind: "expr", startIdx, endIdx: stmtEndIdx, nextIdx, isDirective };
}

function parseFunctionOrClass(tokens: readonly Token[], startIdx: number): { endIdx: number; nextIdx: number } {
	let cur = startIdx + 1;
	let paren = 0;
	let bracket = 0;
	while (cur < tokens.length) {
		const t = tokens[cur];
		if (paren === 0 && bracket === 0 && t.value === "{") {
			const end = skipBalanced(tokens, cur);
			return { endIdx: end, nextIdx: end };
		}
		if (t.value === "(") paren++;
		else if (t.value === ")" && paren > 0) paren--;
		else if (t.value === "[") bracket++;
		else if (t.value === "]" && bracket > 0) bracket--;
		cur++;
	}
	return { endIdx: cur, nextIdx: cur };
}

function parseTopLevelStatements(tokens: readonly Token[]): TopLevelStmt[] {
	const stmts: TopLevelStmt[] = [];
	let i = 0;
	while (i < tokens.length) {
		const stmt = parseStatement(tokens, i);
		stmts.push(stmt);
		i = Math.max(stmt.nextIdx, i + 1);
	}
	return stmts;
}

function isOuterParenthesized(tokens: readonly Token[], startIdx: number, endIdx: number): boolean {
	if (endIdx - startIdx < 2) return false;
	if (tokens[startIdx].value !== "(" || tokens[endIdx - 1].value !== ")") return false;
	return skipBalanced(tokens, startIdx) === endIdx;
}

function isObjectDestructuringAssignment(tokens: readonly Token[], startIdx: number, endIdx: number): boolean {
	// Inside outer `(...)`: check if tokens[startIdx + 1] is `{` and matching `}` is followed by `=`
	const innerStart = startIdx + 1;
	if (tokens[innerStart]?.value !== "{") return false;
	const afterBrace = skipBalanced(tokens, innerStart);
	return afterBrace < endIdx - 1 && tokens[afterBrace]?.value === "=";
}

function isSuppressedAssignmentExpression(tokens: readonly Token[], startIdx: number, endIdx: number): boolean {
	if (isOuterParenthesized(tokens, startIdx, endIdx)) {
		return isObjectDestructuringAssignment(tokens, startIdx, endIdx);
	}
	// Find the start of the last comma-separated expression at depth 0
	let lastExprStart = startIdx;
	let paren = 0;
	let brace = 0;
	let bracket = 0;
	for (let i = startIdx; i < endIdx; i++) {
		const v = tokens[i].value;
		if (v === "(") paren++;
		else if (v === ")" && paren > 0) paren--;
		else if (v === "{") brace++;
		else if (v === "}" && brace > 0) brace--;
		else if (v === "[") bracket++;
		else if (v === "]" && bracket > 0) bracket--;
		else if (paren === 0 && brace === 0 && bracket === 0 && v === ",") {
			lastExprStart = i + 1;
		}
	}
	// Check if lastExpr has a top-level assignment operator
	paren = 0;
	brace = 0;
	bracket = 0;
	for (let i = lastExprStart; i < endIdx; i++) {
		const tok = tokens[i];
		const v = tok.value;
		if (v === "(") paren++;
		else if (v === ")" && paren > 0) paren--;
		else if (v === "{") brace++;
		else if (v === "}" && brace > 0) brace--;
		else if (v === "[") bracket++;
		else if (v === "]" && bracket > 0) bracket--;
		else if (paren === 0 && brace === 0 && bracket === 0 && tok.type === "punct" && ASSIGN_OPS.has(v)) {
			return true;
		}
	}
	return false;
}

async function returnFinalExpression(
	code: string,
): Promise<{ source: string; returned: boolean | null; suppressed?: boolean }> {
	const tokens = tokenize(code);
	if (tokens.length === 0) return { source: code, returned: false };
	const stmts = parseTopLevelStatements(tokens);
	let lastIdx = stmts.length - 1;
	while (lastIdx >= 0 && stmts[lastIdx].kind === "empty") lastIdx--;
	const last = lastIdx >= 0 ? stmts[lastIdx] : undefined;
	if (!last) return { source: code, returned: false };

	if (last.kind === "expr") {
		const exprStart = tokens[last.startIdx].start;
		const exprEnd = tokens[last.endIdx - 1].end;
		const fullEnd = last.nextIdx > last.endIdx ? tokens[last.nextIdx - 1].end : exprEnd;
		const suppressed = isSuppressedAssignmentExpression(tokens, last.startIdx, last.endIdx);
		const exprSource = code.slice(exprStart, exprEnd);
		return {
			source: `${code.slice(0, exprStart)}__omp_set_final_expr__((${exprSource}));${code.slice(fullEnd)}`,
			returned: true,
			suppressed,
		};
	}

	if (last.kind === "return") {
		if (last.endIdx <= last.startIdx + 1) {
			return { source: code, returned: false };
		}
		const stmtStart = tokens[last.startIdx].start;
		const exprStart = tokens[last.startIdx + 1].start;
		const exprEnd = tokens[last.endIdx - 1].end;
		const fullEnd = last.nextIdx > last.endIdx ? tokens[last.nextIdx - 1].end : exprEnd;
		const exprSource = code.slice(exprStart, exprEnd);
		return {
			source: `${code.slice(0, stmtStart)}__omp_set_final_expr__((${exprSource}));${code.slice(fullEnd)}`,
			returned: true,
		};
	}

	return { source: code, returned: false };
}

const DYNAMIC_IMPORT_CALLEE = '(typeof __omp_import__ === "function" ? __omp_import__ : (s, o) => import(s, o))';

function decodeStringToken(tok: Token): string {
	const raw = tok.value;
	if (raw.startsWith('"')) {
		try {
			return JSON.parse(raw) as string;
		} catch {
			return raw.slice(1, -1);
		}
	}
	return raw.slice(1, -1).replace(/\\(.)/g, "$1");
}

function rewriteStaticImportStmt(tokens: readonly Token[], startIdx: number, endIdx: number): string | null {
	// Parse `import <clause> from <string> [with/assert { ... }]` or `import <string>`
	let i = startIdx + 1;
	if (i >= endIdx) return null;

	// Side-effect import: `import "mod"`
	if (tokens[i].type === "string") {
		const source = JSON.stringify(decodeStringToken(tokens[i]));
		const attrs = parseImportAttributes(tokens, i + 1, endIdx);
		return attrs ? `await __omp_import__(${source}, ${attrs});` : `await __omp_import__(${source});`;
	}

	let defaultName: string | undefined;
	let namespaceName: string | undefined;
	const namedPairs: Array<[string, string]> = [];

	if (tokens[i].type === "ident" && tokens[i].value !== "from") {
		defaultName = tokens[i].value;
		i++;
		if (tokens[i]?.value === ",") i++;
	}

	if (tokens[i]?.value === "*" && tokens[i + 1]?.value === "as" && tokens[i + 2]?.type === "ident") {
		namespaceName = tokens[i + 2].value;
		i += 3;
	} else if (tokens[i]?.value === "{") {
		const closeIdx = skipBalanced(tokens, i);
		let j = i + 1;
		while (j < closeIdx - 1) {
			if (tokens[j].value === ",") {
				j++;
				continue;
			}
			const impTok = tokens[j];
			const imp = impTok.type === "string" ? JSON.stringify(decodeStringToken(impTok)) : impTok.value;
			j++;
			let local = impTok.value;
			if (tokens[j]?.type === "ident" && tokens[j].value === "as" && tokens[j + 1]?.type === "ident") {
				local = tokens[j + 1].value;
				j += 2;
			}
			namedPairs.push([imp, local]);
		}
		i = closeIdx;
	}

	if (tokens[i]?.type !== "ident" || tokens[i].value !== "from") return null;
	i++;
	if (tokens[i]?.type !== "string") return null;
	const sourceLiteral = JSON.stringify(decodeStringToken(tokens[i]));
	const optionsLiteral = parseImportAttributes(tokens, i + 1, endIdx);
	const importCall = optionsLiteral
		? `__omp_import__(${sourceLiteral}, ${optionsLiteral})`
		: `__omp_import__(${sourceLiteral})`;

	if (namedPairs.length > 0) {
		const inner = namedPairs.map(([imp, loc]) => (imp === loc ? imp : `${imp}: ${loc}`)).join(", ");
		const props = defaultName ? `default: ${defaultName}, ${inner}` : inner;
		return `const { ${props} } = await ${importCall};`;
	}
	if (namespaceName && defaultName) {
		return `const ${namespaceName} = await ${importCall}; const ${defaultName} = ${namespaceName}.default;`;
	}
	if (namespaceName) return `const ${namespaceName} = await ${importCall};`;
	if (defaultName) return `const ${defaultName} = (await ${importCall}).default;`;
	return `await ${importCall};`;
}

function parseImportAttributes(tokens: readonly Token[], startIdx: number, endIdx: number): string | undefined {
	if (startIdx >= endIdx) return undefined;
	const kw = tokens[startIdx];
	if (kw.type !== "ident" || (kw.value !== "with" && kw.value !== "assert")) return undefined;
	if (tokens[startIdx + 1]?.value !== "{") return undefined;
	const closeIdx = skipBalanced(tokens, startIdx + 1);
	const pairs: string[] = [];
	let i = startIdx + 2;
	while (i < closeIdx - 1) {
		if (tokens[i].value === ",") {
			i++;
			continue;
		}
		const keyTok = tokens[i];
		const key = keyTok.type === "string" ? JSON.stringify(decodeStringToken(keyTok)) : keyTok.value;
		if (tokens[i + 1]?.value === ":" && tokens[i + 2]?.type === "string") {
			pairs.push(`${key}: ${JSON.stringify(decodeStringToken(tokens[i + 2]))}`);
			i += 3;
		} else {
			i++;
		}
	}
	return pairs.length > 0 ? `{ with: { ${pairs.join(", ")} } }` : undefined;
}

export async function rewriteImports(code: string): Promise<string> {
	if (!code.includes("import")) return code;
	const tokens = tokenize(code);
	const stmts = parseTopLevelStatements(tokens);
	const edits: SourceEdit[] = [];
	const rewrittenStmtRanges: Array<{ startIdx: number; endIdx: number }> = [];

	for (const stmt of stmts) {
		if (stmt.kind === "import") {
			const replacement = rewriteStaticImportStmt(tokens, stmt.startIdx, stmt.endIdx);
			if (replacement !== null) {
				const start = tokens[stmt.startIdx].start;
				const end = stmt.nextIdx > stmt.endIdx ? tokens[stmt.nextIdx - 1].end : tokens[stmt.endIdx - 1].end;
				edits.push({ start, end, text: replacement });
				rewrittenStmtRanges.push({ startIdx: stmt.startIdx, endIdx: stmt.endIdx });
			}
		}
	}

	const isInRewrittenImport = (idx: number): boolean =>
		rewrittenStmtRanges.some(range => idx >= range.startIdx && idx < range.endIdx);

	for (let i = 0; i < tokens.length; i++) {
		if (isInRewrittenImport(i)) continue;
		const tok = tokens[i];
		if (tok.type === "ident" && tok.value === "import" && tokens[i + 1]?.value === "(") {
			const prev = tokens[i - 1];
			if (prev && (prev.value === "." || prev.value === "?.")) continue;
			edits.push({ start: tok.start, end: tok.end, text: DYNAMIC_IMPORT_CALLEE });
		}
	}

	return applySourceEdits(code, edits);
}

export async function collectModuleSourceSpecifiers(code: string): Promise<string[]> {
	if (!code.includes("import") && !code.includes("export")) return [];
	const tokens = tokenize(code);
	const stmts = parseTopLevelStatements(tokens);
	const sources: string[] = [];
	for (const stmt of stmts) {
		if (stmt.kind === "import") {
			if (tokens[stmt.startIdx + 1]?.type === "string") {
				sources.push(decodeStringToken(tokens[stmt.startIdx + 1]));
				continue;
			}
			for (let i = stmt.startIdx + 1; i < stmt.endIdx - 1; i++) {
				if (tokens[i].type === "ident" && tokens[i].value === "from" && tokens[i + 1]?.type === "string") {
					sources.push(decodeStringToken(tokens[i + 1]));
					break;
				}
			}
		} else if (stmt.kind === "export") {
			for (let i = stmt.startIdx + 1; i < stmt.endIdx - 1; i++) {
				if (tokens[i].type === "ident" && tokens[i].value === "from" && tokens[i + 1]?.type === "string") {
					sources.push(decodeStringToken(tokens[i + 1]));
					break;
				}
			}
		}
	}
	return sources;
}

/**
 * Scan tokens to determine if top-level code contains `await`, `for await`, or `return`
 * outside any function / arrow / class / object method boundary.
 */
function requiresAsyncWrapperTokens(tokens: readonly Token[]): boolean {
	// Brace context stack: "control" (if/for/block/try/switch) vs "exec" (fn/class/method) vs "object"
	const braceStack: Array<"control" | "exec" | "object"> = [];
	let execSkipDepth = 0;

	const isObjectStart = (idx: number): boolean => {
		const prev = tokens[idx - 1];
		if (!prev) return false; // Start of program -> block
		if (prev.type === "punct") {
			return prev.value === "=" || prev.value === "(" || prev.value === "[" || prev.value === "," || prev.value === ":" || prev.value === "?" || prev.value === "=>" || NON_TERMINATING_PUNCT.has(prev.value);
		}
		if (prev.type === "ident") {
			return (
				prev.value === "return" ||
				prev.value === "throw" ||
				prev.value === "yield" ||
				prev.value === "await" ||
				prev.value === "typeof" ||
				prev.value === "void" ||
				prev.value === "delete" ||
				prev.value === "in" ||
				prev.value === "instanceof" ||
				prev.value === "of" ||
				prev.value === "case"
			);
		}
		return false;
	};

	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		const prev = tokens[i - 1];

		if (execSkipDepth > 0) {
			if (tok.value === "{") {
				braceStack.push("exec");
				execSkipDepth++;
			} else if (tok.value === "}") {
				braceStack.pop();
				execSkipDepth--;
			}
			continue;
		}

		// Arrow function `=>`: skip its body if `{ ... }` or expression body if preceded by `async`
		if (tok.value === "=>") {
			const next = tokens[i + 1];
			if (next?.value === "{") {
				braceStack.push("exec");
				execSkipDepth = 1;
				i++; // consume `{`
				continue;
			}
			// Expression-bodied arrow: scan to end of expression
			let p = 0;
			let b = 0;
			let br = 0;
			i++;
			while (i < tokens.length) {
				const t = tokens[i];
				if (p === 0 && b === 0 && br === 0) {
					if (t.value === ";" || t.value === "," || t.value === ")" || t.value === "]" || t.value === "}") {
						i--; // let outer loop handle terminator
						break;
					}
					if (i > 0 && t.lineBreakBefore && canEndStatement(tokens[i - 1]) && !canContinueExpression(t)) {
						i--;
						break;
					}
				}
				if (t.value === "(") p++;
				else if (t.value === ")" && p > 0) p--;
				else if (t.value === "{") b++;
				else if (t.value === "}" && b > 0) b--;
				else if (t.value === "[") br++;
				else if (t.value === "]" && br > 0) br--;
				i++;
			}
			continue;
		}

		if (tok.type === "ident" && (tok.value === "function" || tok.value === "class") && prev?.value !== "." && prev?.value !== "?.") {
			// Advance to `{` at balanced parens/brackets, then skip its `{ ... }` body
			let cur = i + 1;
			let p = 0;
			let br = 0;
			while (cur < tokens.length) {
				const t = tokens[cur];
				if (p === 0 && br === 0 && t.value === "{") {
					braceStack.push("exec");
					execSkipDepth = 1;
					i = cur;
					break;
				}
				// While scanning `class X extends <expr>`, check for `await` in `<expr>`
				if (tok.value === "class" && t.type === "ident" && t.value === "await" && tokens[cur - 1]?.value !== ".") {
					return true;
				}
				if (t.value === "(") p++;
				else if (t.value === ")" && p > 0) p--;
				else if (t.value === "[") br++;
				else if (t.value === "]" && br > 0) br--;
				cur++;
			}
			continue;
		}

		// Object literal method `{ foo() { ... }, async bar() { ... } }`
		if (braceStack.at(-1) === "object" && tok.value === "(") {
			const closeIdx = skipBalanced(tokens, i);
			if (tokens[closeIdx]?.value === "{") {
				braceStack.push("exec");
				execSkipDepth = 1;
				i = closeIdx;
				continue;
			}
		}

		if (tok.value === "{") {
			braceStack.push(isObjectStart(i) ? "object" : "control");
			continue;
		}
		if (tok.value === "}") {
			braceStack.pop();
			continue;
		}

		if (tok.type === "ident" && prev?.value !== "." && prev?.value !== "?.") {
			if (tok.value === "return" || tok.value === "await") {
				return true;
			}
		}
	}
	return false;
}

function collectPatternBindingNames(tokens: readonly Token[], startIdx: number, endIdx: number, names: string[]): void {
	// Extract binding identifiers from `a`, `{ a, b: c = d }`, `[x, ...rest]`, ignoring default values after `=` and property keys before `:`
	let i = startIdx;
	while (i < endIdx) {
		const tok = tokens[i];
		if (tok.value === "=") {
			// Skip default value expression until `,`, `}`, or `]` at current depth
			let p = 0;
			let b = 0;
			let br = 0;
			i++;
			while (i < endIdx) {
				const t = tokens[i];
				if (p === 0 && b === 0 && br === 0 && (t.value === "," || t.value === "}" || t.value === "]")) break;
				if (t.value === "(") p++;
				else if (t.value === ")" && p > 0) p--;
				else if (t.value === "{") b++;
				else if (t.value === "}" && b > 0) b--;
				else if (t.value === "[") br++;
				else if (t.value === "]" && br > 0) br--;
				i++;
			}
			continue;
		}
		if (tok.value === "[" && tokens[i - 1]?.value !== "," && i > startIdx && tokens[i - 1]?.value !== ":") {
			// Computed property key `{ [expr]: target }` -> skip `[expr]`
			i = skipBalanced(tokens, i);
			continue;
		}
		if (tok.type === "ident") {
			if (tokens[i + 1]?.value === ":") {
				// `{ key: target }` -> skip `key:`
				i += 2;
				continue;
			}
			names.push(tok.value);
		}
		i++;
	}
}

interface ParsedDeclarator {
	targetStart: number;
	targetEnd: number;
	initStart?: number;
	initEnd?: number;
	singleIdent?: string;
	names: string[];
}

function parseVariableDeclarators(tokens: readonly Token[], startIdx: number, endIdx: number): ParsedDeclarator[] {
	const declarators: ParsedDeclarator[] = [];
	let i = startIdx + 1; // skip `const`/`let`/`var`
	while (i < endIdx) {
		const targetStartIdx = i;
		let p = 0;
		let b = 0;
		let br = 0;
		let eqIdx = -1;
		let declEndIdx = endIdx;
		while (i < endIdx) {
			const t = tokens[i];
			if (p === 0 && b === 0 && br === 0) {
				if (t.value === "=" && eqIdx === -1) eqIdx = i;
				else if (t.value === ",") {
					declEndIdx = i;
					break;
				}
			}
			if (t.value === "(") p++;
			else if (t.value === ")" && p > 0) p--;
			else if (t.value === "{") b++;
			else if (t.value === "}" && b > 0) b--;
			else if (t.value === "[") br++;
			else if (t.value === "]" && br > 0) br--;
			i++;
		}
		const targetEndIdx = eqIdx !== -1 ? eqIdx : declEndIdx;
		const names: string[] = [];
		collectPatternBindingNames(tokens, targetStartIdx, targetEndIdx, names);
		const singleIdent =
			targetEndIdx === targetStartIdx + 1 && tokens[targetStartIdx]?.type === "ident"
				? tokens[targetStartIdx].value
				: undefined;
		declarators.push({
			targetStart: tokens[targetStartIdx].start,
			targetEnd: tokens[targetEndIdx - 1].end,
			initStart: eqIdx !== -1 && eqIdx + 1 < declEndIdx ? tokens[eqIdx + 1].start : undefined,
			initEnd: eqIdx !== -1 && eqIdx + 1 < declEndIdx ? tokens[declEndIdx - 1].end : undefined,
			singleIdent,
			names,
		});
		i = declEndIdx + 1;
	}
	return declarators;
}

function renderGlobalDeclarators(code: string, declarators: ParsedDeclarator[], joiner: string): string {
	const parts: string[] = [];
	for (const decl of declarators) {
		if (decl.initStart === undefined || decl.initEnd === undefined) continue;
		const initExpr = code.slice(decl.initStart, decl.initEnd);
		if (decl.singleIdent) {
			parts.push(`this[${JSON.stringify(decl.singleIdent)}] = (${initExpr})`);
		} else {
			const target = code.slice(decl.targetStart, decl.targetEnd);
			parts.push(`(${target} = (${initExpr}))`);
		}
	}
	return parts.join(joiner);
}

/** Collect nested `var` declarations inside top-level control flow (outside function/class/arrow boundaries). */
function collectNestedVars(
	tokens: readonly Token[],
	startIdx: number,
	endIdx: number,
	out: Array<{ varStartIdx: number; varEndIdx: number; inForInit: boolean; inForOf: boolean }>,
): void {
	let braceDepth = 0;
	let execSkip = 0;
	for (let i = startIdx; i < endIdx; i++) {
		const tok = tokens[i];
		const prev = tokens[i - 1];
		if (execSkip > 0) {
			if (tok.value === "{") execSkip++;
			else if (tok.value === "}") execSkip--;
			continue;
		}
		if (tok.value === "=>" && tokens[i + 1]?.value === "{") {
			execSkip = 1;
			i++;
			continue;
		}
		if (tok.type === "ident" && (tok.value === "function" || tok.value === "class") && prev?.value !== "." && prev?.value !== "?.") {
			let cur = i + 1;
			let p = 0;
			let br = 0;
			while (cur < endIdx) {
				if (p === 0 && br === 0 && tokens[cur].value === "{") {
					execSkip = 1;
					i = cur;
					break;
				}
				if (tokens[cur].value === "(") p++;
				else if (tokens[cur].value === ")" && p > 0) p--;
				else if (tokens[cur].value === "[") br++;
				else if (tokens[cur].value === "]" && br > 0) br--;
				cur++;
			}
			continue;
		}
		if (tok.value === "{") braceDepth++;
		else if (tok.value === "}" && braceDepth > 0) braceDepth--;

		if (tok.type === "ident" && tok.value === "var" && prev?.value !== "." && prev?.value !== "?.") {
			const inForParen = prev?.value === "(" && tokens[i - 2]?.value === "for";
			if (inForParen) {
				// Find `;` or `of`/`in` or `)`
				let j = i + 1;
				let p = 0;
				let b = 0;
				let br = 0;
				let isForOf = false;
				while (j < endIdx) {
					const t = tokens[j];
					if (p === 0 && b === 0 && br === 0) {
						if (t.value === ";" || t.value === ")") break;
						if (t.type === "ident" && (t.value === "of" || t.value === "in")) {
							isForOf = true;
							break;
						}
					}
					if (t.value === "(") p++;
					else if (t.value === ")" && p > 0) p--;
					else if (t.value === "{") b++;
					else if (t.value === "}" && b > 0) b--;
					else if (t.value === "[") br++;
					else if (t.value === "]" && br > 0) br--;
					j++;
				}
				out.push({ varStartIdx: i, varEndIdx: j, inForInit: !isForOf, inForOf: isForOf });
				i = j;
			} else {
				const { stmtEndIdx } = scanUntilStatementEnd(tokens, i);
				out.push({ varStartIdx: i, varEndIdx: stmtEndIdx, inForInit: false, inForOf: false });
				i = stmtEndIdx;
			}
		}
	}
}

async function demoteTopLevelLexicals(code: string, options: { publishGlobals?: boolean } = {}): Promise<string> {
	const publishGlobals = options.publishGlobals === true;
	const fastPath = publishGlobals ? /\b(?:const|let|class|var|function)\b/ : /\b(?:const|let|class)\b/;
	if (!fastPath.test(code)) return code;

	const tokens = tokenize(code);
	const stmts = parseTopLevelStatements(tokens);
	const edits: SourceEdit[] = [];

	if (!publishGlobals) {
		for (const stmt of stmts) {
			if (stmt.kind === "var") {
				const kw = tokens[stmt.startIdx];
				if (kw.value === "const" || kw.value === "let") {
					edits.push({ start: kw.start, end: kw.end, text: "var" });
				}
			} else if (stmt.kind === "class") {
				const classTok = tokens[stmt.startIdx];
				const idTok = tokens[stmt.startIdx + 1];
				if (idTok?.type === "ident" && idTok.value !== "extends") {
					const classSrc = code.slice(classTok.start, tokens[stmt.endIdx - 1].end);
					const hasSemi = stmt.nextIdx > stmt.endIdx;
					edits.push({
						start: classTok.start,
						end: tokens[stmt.endIdx - 1].end,
						text: `var ${idTok.value} = ${classSrc}${hasSemi ? "" : ";"}`,
					});
				}
			}
		}
		return applySourceEdits(code, edits);
	}

	const bindingNames = new Set<string>();
	const hoistedFunctions: string[] = [];
	let directiveEnd = 0;
	let sawNonDirective = false;

	for (const stmt of stmts) {
		if (!sawNonDirective && stmt.isDirective) {
			directiveEnd = tokens[stmt.nextIdx - 1].end;
			continue;
		}
		sawNonDirective = true;

		if (stmt.kind === "var") {
			const declarators = parseVariableDeclarators(tokens, stmt.startIdx, stmt.endIdx);
			for (const decl of declarators) {
				for (const name of decl.names) bindingNames.add(name);
			}
			const rendered = renderGlobalDeclarators(code, declarators, ";\n");
			const start = tokens[stmt.startIdx].start;
			const end = stmt.nextIdx > stmt.endIdx ? tokens[stmt.nextIdx - 1].end : tokens[stmt.endIdx - 1].end;
			edits.push({ start, end, text: rendered ? `${rendered};` : ";" });
		} else if (stmt.kind === "function") {
			let cur = stmt.startIdx;
			if (tokens[cur].value === "async") cur++;
			cur++; // `function`
			if (tokens[cur]?.value === "*") cur++;
			const idTok = tokens[cur];
			if (idTok?.type === "ident") {
				bindingNames.add(idTok.value);
				const fnSrc = code.slice(tokens[stmt.startIdx].start, tokens[stmt.endIdx - 1].end);
				hoistedFunctions.push(`this[${JSON.stringify(idTok.value)}] = (${fnSrc});`);
				const start = tokens[stmt.startIdx].start;
				const end = stmt.nextIdx > stmt.endIdx ? tokens[stmt.nextIdx - 1].end : tokens[stmt.endIdx - 1].end;
				edits.push({ start, end, text: "" });
			}
		} else if (stmt.kind === "class") {
			const idTok = tokens[stmt.startIdx + 1];
			if (idTok?.type === "ident" && idTok.value !== "extends") {
				bindingNames.add(idTok.value);
				const classSrc = code.slice(tokens[stmt.startIdx].start, tokens[stmt.endIdx - 1].end);
				const start = tokens[stmt.startIdx].start;
				const end = stmt.nextIdx > stmt.endIdx ? tokens[stmt.nextIdx - 1].end : tokens[stmt.endIdx - 1].end;
				edits.push({ start, end, text: `this[${JSON.stringify(idTok.value)}] = (${classSrc});` });
			}
		} else if (stmt.kind === "control" || stmt.kind === "block") {
			const nestedVars: Array<{ varStartIdx: number; varEndIdx: number; inForInit: boolean; inForOf: boolean }> = [];
			collectNestedVars(tokens, stmt.startIdx, stmt.endIdx, nestedVars);
			for (const nv of nestedVars) {
				const declarators = parseVariableDeclarators(tokens, nv.varStartIdx, nv.varEndIdx);
				for (const decl of declarators) {
					for (const name of decl.names) bindingNames.add(name);
				}
				const start = tokens[nv.varStartIdx].start;
				const end = tokens[nv.varEndIdx - 1].end;
				if (nv.inForOf) {
					const target = declarators[0] ? code.slice(declarators[0].targetStart, declarators[0].targetEnd) : "";
					edits.push({ start, end, text: target });
				} else if (nv.inForInit) {
					edits.push({ start, end, text: renderGlobalDeclarators(code, declarators, ", ") });
				} else {
					const rendered = renderGlobalDeclarators(code, declarators, "; ");
					edits.push({ start, end, text: rendered ? `{ ${rendered}; }` : ";" });
				}
			}
		}
	}

	if (edits.length === 0 && bindingNames.size === 0) return code;
	const result = applySourceEdits(code, edits);
	const prelude = [...bindingNames].map(name => `if (!(${JSON.stringify(name)} in this)) this[${JSON.stringify(name)}] = undefined;`);
	const initBlock = [...prelude, ...hoistedFunctions].join("\n");
	if (!initBlock) return result;
	const separator = directiveEnd > 0 ? "\n" : "";
	return `${result.slice(0, directiveEnd)}${separator}${initBlock}\n${result.slice(directiveEnd)}`;
}

const TS_TRANSPILER = new Bun.Transpiler({ loader: "ts" });
const TSX_TRANSPILER = new Bun.Transpiler({ loader: "tsx" });

const LOOKS_LIKE_TS =
	/(?:\bimport\s+type\b|\bexport\s+type\b|\b(?:import|export)\s*\{[^}\n]*\btype\s+\w|\binterface\s+\w|\btype\s+\w+\s*=|\b(?:as|satisfies)\s+(?:[A-Z]|\bconst\b)|:\s*(?:string|number|boolean|any|unknown|void|never|object|[A-Z]\w*)\b|<\s*[A-Z]\w*\s*[,>])/;

export function stripTypeScriptSyntax(
	code: string,
	options: { force?: boolean; loader?: "ts" | "tsx" } = {},
): string {
	if (!options.force && !LOOKS_LIKE_TS.test(code)) return code;
	try {
		const transpiler = options.loader === "tsx" ? TSX_TRANSPILER : TS_TRANSPILER;
		return transpiler.transformSync(code);
	} catch {
		return code;
	}
}

export async function diagnoseCellSyntaxError(code: string): Promise<SyntaxError | undefined> {
	try {
		TS_TRANSPILER.transformSync(code);
		new vm.Script(code);
		return undefined;
	} catch (error) {
		return error instanceof SyntaxError ? error : new SyntaxError(error instanceof Error ? error.message : String(error));
	}
}

export async function wrapCode(code: string): Promise<{
	source: string;
	asyncWrapped: boolean;
	finalExpressionReturned: boolean | null;
	finalExpressionSuppressed?: boolean;
}> {
	const finalExpression = await returnFinalExpression(code);
	const stripped = stripTypeScriptSyntax(finalExpression.source);
	const importsRewritten = await rewriteImports(stripped);
	const needsAsyncWrapper = requiresAsyncWrapperTokens(tokenize(importsRewritten));
	const demoted = await demoteTopLevelLexicals(importsRewritten, { publishGlobals: needsAsyncWrapper });
	if (!needsAsyncWrapper) {
		return {
			source: demoted,
			asyncWrapped: false,
			finalExpressionReturned: finalExpression.returned,
			finalExpressionSuppressed: finalExpression.suppressed,
		};
	}
	return {
		source: `(async () => {\n${demoted}\n})()`,
		asyncWrapped: true,
		finalExpressionReturned: finalExpression.returned,
		finalExpressionSuppressed: finalExpression.suppressed,
	};
}
