import { parseArgs } from "../cli/args.ts";
import type { InlineExtension } from "../core/extensions/types.ts";
import codemodeExtension from "./codemode/index.ts";
import llamaExtension from "./llama/index.ts";
import mcpExtension from "./mcp/index.ts";
import { createPoiseExtension } from "./poise/index.ts";
import toolSearchExtension from "./tool-search/index.ts";

/** Whether the command line holds a prompt or file for the first turn, which pi runs right after startup. */
function startedWithPrompt(): boolean {
	const args = parseArgs(process.argv.slice(2));
	return args.messages.length > 0 || args.fileArgs.length > 0;
}

export const builtInExtensions: InlineExtension[] = [
	{ name: "llama.cpp", factory: llamaExtension, builtin: true },
	{ name: "poise", factory: createPoiseExtension({ startedWithPrompt }), builtin: true },
	// Replaceable: an extension that registers `codemode`, `tool_search`, or `/mcp` (such as a third-party
	// MCP extension) takes over instead of running alongside the built-in one.
	{ name: "codemode", factory: codemodeExtension, replaceable: true, builtin: true },
	{ name: "tool-search", factory: toolSearchExtension, replaceable: true, builtin: true },
	{ name: "mcp", factory: mcpExtension, replaceable: true, builtin: true },
];
