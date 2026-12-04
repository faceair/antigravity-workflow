/**
 * Static eval-facade assets for the computer prelude.
 * Derived from oh-my-pi (MIT License).
 */
import { withPreludeArguments } from "../utils/prelude-arguments";
import { unknownOptionsMessage } from "./option-errors";
// @ts-expect-error Bun imports this JavaScript source as text instead of evaluating its module shape.
import computerJavascript from "./prelude.js" with { type: "text" };
import computerPython from "./prelude.py" with { type: "text" };

export const computerPreludeAssets = {
	javascript: withPreludeArguments(computerJavascript).replace(
		"/* COMPUTER_OPTION_VALIDATOR */",
		`const unknownOptionsMessage = ${unknownOptionsMessage.toString()};`,
	),
	python: computerPython,
} as const;
