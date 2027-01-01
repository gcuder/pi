/**
 * Poise configuration.
 *
 * Read from `poise.json` in the agent directory and, for trusted projects, from
 * `<project>/.pi/poise.json`. A project value replaces the global one, except `checks` and `guards`,
 * where the project entries run after the global ones. `autoInit` is read from the global file only
 * and `roots` from the project file only.
 *
 * ```json
 * {
 *   "roots": ["backend", "frontend"],
 *   "plan": { "gate": true, "threshold": 2, "nudge": true },
 *   "docs": { "nudge": true, "floor": 4 },
 *   "checks": [
 *     { "name": "ruff format", "extensions": [".py"], "command": ["ruff", "format", "{file}"] },
 *     { "name": "architecture", "extensions": [".py"], "command": ["python3", "scripts/check_architecture.py", "{file}"] }
 *   ],
 *   "guards": [{ "pattern": "\\bterraform\\s+apply\\b", "reason": "Deploys run from CI, see docs/workflows.md." }]
 * }
 * ```
 *
 * The environment turns features off for one process: `POISE=0` everything, and `POISE_BRIEF`,
 * `POISE_GATE`, `POISE_NUDGE_PLAN`, `POISE_NUDGE_DOCS`, `POISE_CHECKS`, `POISE_GUARDS` and
 * `POISE_AUTO_INIT` one feature each. These are the names the poise scripts in a repository read.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "../../config.ts";
import { stripBom } from "../../utils/text.ts";

/** What pi does at startup in a git repository without a harness. */
export type PoiseAutoInit = "auto" | "ask" | "off";

/** A command run after a successful `write` or `edit` of a matching file. */
export interface PoiseCheck {
	name: string;
	/** File extensions the check applies to, with the dot. Every file when omitted. */
	extensions?: string[];
	/** Argv. `{file}` is the absolute file path, `{root}` the harness root that owns it. */
	command: string[];
}

/** A `bash` or `powershell` command pattern that is blocked. */
export interface PoiseGuard {
	pattern: RegExp;
	reason: string;
}

export interface PoiseConfig {
	autoInit: PoiseAutoInit;
	/** Harness roots relative to the project directory. Undefined: the nearest one at or above it. */
	roots?: string[];
	brief: boolean;
	plan: { gate: boolean; threshold: number; nudge: boolean };
	docs: { nudge: boolean; floor: number };
	sourceExtensions: string[];
	checks: PoiseCheck[];
	checkTimeoutMs: number;
	guards: PoiseGuard[];
	/** Problems found in the config files, each naming its file. */
	errors: string[];
	/** The project `poise.json` when the project is trusted. */
	projectConfig?: string;
}

/** The features the environment leaves on. */
export interface PoiseFeatures {
	enabled: boolean;
	brief: boolean;
	gate: boolean;
	planNudge: boolean;
	docsNudge: boolean;
	checks: boolean;
	guards: boolean;
	autoInit: boolean;
}

export const DEFAULT_SOURCE_EXTENSIONS = [
	".c",
	".cc",
	".cpp",
	".cs",
	".cts",
	".go",
	".h",
	".hpp",
	".java",
	".js",
	".jsx",
	".kt",
	".mjs",
	".mts",
	".php",
	".py",
	".rb",
	".rs",
	".scala",
	".swift",
	".ts",
	".tsx",
	".vue",
];

/**
 * Guards every harness gets. They are heuristics over the command text, not a sandbox: they catch
 * the plain spelling of a destructive delete and of a commit that skips the repository's git hooks,
 * which are the backstop the harness relies on.
 */
const DEFAULT_GUARDS: PoiseGuard[] = [
	{
		// `rm -rf` (flags in any order or case) of `/`, `~`, `$HOME`, their `/*`, or a bare `*`.
		pattern:
			/\brm\s+(?:-{1,2}[\w-]+\s+)*?-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)[a-z]*\s+(?:-{1,2}[\w-]+\s+)*(?:\/\*?|(?:~|\$HOME|\$\{HOME\})(?:\/\*?)?|\*)(?=\s|$|[;&|])/i,
		reason: "recursive forced delete of the root, the home directory or everything in a directory",
	},
	{
		pattern: /\bgit\b[^\n;|&]*\s(?:commit|push|merge|rebase|am|cherry-pick|revert)\b[^\n;|&]*\s--no-verify\b/,
		reason: "skipping git hooks with --no-verify; the hooks run this repository's checks",
	},
];

const PLAN_KEYS = ["gate", "threshold", "nudge"];
const DOCS_KEYS = ["nudge", "floor"];
const CONFIG_KEYS = [
	"autoInit",
	"roots",
	"brief",
	"plan",
	"docs",
	"sourceExtensions",
	"checks",
	"checkTimeoutMs",
	"guards",
	"defaultGuards",
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

interface ConfigState {
	config: PoiseConfig;
	defaultGuards: boolean;
	guards: PoiseGuard[];
}

type Scope = "global" | "project";

function readBoolean(
	source: Record<string, unknown>,
	key: string,
	where: string,
	errors: string[],
): boolean | undefined {
	const value = source[key];
	if (value === undefined || typeof value === "boolean") return value;
	errors.push(`${where}: ${key} must be a boolean`);
	return undefined;
}

function readCount(
	source: Record<string, unknown>,
	key: string,
	minimum: number,
	where: string,
	errors: string[],
): number | undefined {
	const value = source[key];
	if (value === undefined) return undefined;
	if (typeof value === "number" && Number.isInteger(value) && value >= minimum) return value;
	errors.push(`${where}: ${key} must be an integer of at least ${minimum}`);
	return undefined;
}

function reportUnknownKeys(source: Record<string, unknown>, known: string[], where: string, errors: string[]): void {
	for (const key of Object.keys(source)) {
		if (!known.includes(key)) errors.push(`${where}: unknown key "${key}"`);
	}
}

function readCheck(value: unknown, where: string, errors: string[]): PoiseCheck | undefined {
	if (!isRecord(value) || !isStringArray(value.command) || value.command.length === 0) {
		errors.push(`${where}: needs "command" as a non-empty array of strings`);
		return undefined;
	}
	if (value.extensions !== undefined && !isStringArray(value.extensions)) {
		errors.push(`${where}: extensions must be an array of strings`);
		return undefined;
	}
	if (value.name !== undefined && typeof value.name !== "string") {
		errors.push(`${where}: name must be a string`);
		return undefined;
	}
	return {
		name: value.name ?? value.command.filter((part) => !part.includes("{")).join(" "),
		command: value.command,
		...(value.extensions ? { extensions: value.extensions } : {}),
	};
}

function readGuard(value: unknown, where: string, errors: string[]): PoiseGuard | undefined {
	if (!isRecord(value) || typeof value.pattern !== "string" || typeof value.reason !== "string") {
		errors.push(`${where}: needs "pattern" and "reason" strings`);
		return undefined;
	}
	if (value.flags !== undefined && typeof value.flags !== "string") {
		errors.push(`${where}: flags must be a string`);
		return undefined;
	}
	try {
		// A global or sticky pattern remembers where its last match ended, so it would miss every other command.
		return { pattern: new RegExp(value.pattern, (value.flags ?? "i").replace(/[gy]/g, "")), reason: value.reason };
	} catch (error) {
		errors.push(`${where}: ${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	}
}

function readConfigFile(path: string, scope: Scope, state: ConfigState): void {
	const { config } = state;
	const { errors } = config;
	if (!existsSync(path)) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(stripBom(readFileSync(path, "utf8")));
	} catch (error) {
		errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}
	if (!isRecord(parsed)) {
		errors.push(`${path}: expected an object`);
		return;
	}
	reportUnknownKeys(parsed, CONFIG_KEYS, path, errors);

	if (parsed.autoInit !== undefined) {
		if (scope === "project") errors.push(`${path}: autoInit is only read from the global poise.json`);
		else if (parsed.autoInit === "auto" || parsed.autoInit === "ask" || parsed.autoInit === "off") {
			config.autoInit = parsed.autoInit;
		} else errors.push(`${path}: autoInit must be "auto", "ask" or "off"`);
	}
	if (parsed.roots !== undefined) {
		if (scope === "global") errors.push(`${path}: roots is only read from a project's poise.json`);
		else if (isStringArray(parsed.roots) && parsed.roots.length > 0) config.roots = parsed.roots;
		else errors.push(`${path}: roots must be a non-empty array of directories`);
	}
	config.brief = readBoolean(parsed, "brief", path, errors) ?? config.brief;
	if (isRecord(parsed.plan)) {
		reportUnknownKeys(parsed.plan, PLAN_KEYS, `${path}: plan`, errors);
		config.plan = {
			gate: readBoolean(parsed.plan, "gate", `${path}: plan`, errors) ?? config.plan.gate,
			threshold: readCount(parsed.plan, "threshold", 0, `${path}: plan`, errors) ?? config.plan.threshold,
			nudge: readBoolean(parsed.plan, "nudge", `${path}: plan`, errors) ?? config.plan.nudge,
		};
	} else if (parsed.plan !== undefined) errors.push(`${path}: plan must be an object`);
	if (isRecord(parsed.docs)) {
		reportUnknownKeys(parsed.docs, DOCS_KEYS, `${path}: docs`, errors);
		config.docs = {
			nudge: readBoolean(parsed.docs, "nudge", `${path}: docs`, errors) ?? config.docs.nudge,
			floor: readCount(parsed.docs, "floor", 1, `${path}: docs`, errors) ?? config.docs.floor,
		};
	} else if (parsed.docs !== undefined) errors.push(`${path}: docs must be an object`);
	if (parsed.sourceExtensions !== undefined) {
		if (isStringArray(parsed.sourceExtensions) && parsed.sourceExtensions.every((item) => item.startsWith("."))) {
			config.sourceExtensions = parsed.sourceExtensions;
		} else errors.push(`${path}: sourceExtensions must be an array of extensions such as ".py"`);
	}
	config.checkTimeoutMs = readCount(parsed, "checkTimeoutMs", 1, path, errors) ?? config.checkTimeoutMs;
	if (Array.isArray(parsed.checks)) {
		for (const [index, value] of parsed.checks.entries()) {
			const check = readCheck(value, `${path}: checks[${index}]`, errors);
			if (check) config.checks.push(check);
		}
	} else if (parsed.checks !== undefined) errors.push(`${path}: checks must be an array`);
	if (Array.isArray(parsed.guards)) {
		for (const [index, value] of parsed.guards.entries()) {
			const guard = readGuard(value, `${path}: guards[${index}]`, errors);
			if (guard) state.guards.push(guard);
		}
	} else if (parsed.guards !== undefined) errors.push(`${path}: guards must be an array`);
	state.defaultGuards = readBoolean(parsed, "defaultGuards", path, errors) ?? state.defaultGuards;
}

/** Load the global and, when the project is trusted, the project poise configuration. */
export function loadPoiseConfig(options: { agentDir: string; cwd: string; projectTrusted: boolean }): PoiseConfig {
	const state: ConfigState = {
		config: {
			autoInit: "auto",
			brief: true,
			plan: { gate: true, threshold: 2, nudge: true },
			docs: { nudge: true, floor: 4 },
			sourceExtensions: DEFAULT_SOURCE_EXTENSIONS,
			checks: [],
			checkTimeoutMs: 60_000,
			guards: [],
			errors: [],
		},
		defaultGuards: true,
		guards: [],
	};
	readConfigFile(join(options.agentDir, "poise.json"), "global", state);
	if (options.projectTrusted) {
		const projectConfig = join(options.cwd, CONFIG_DIR_NAME, "poise.json");
		state.config.projectConfig = projectConfig;
		readConfigFile(projectConfig, "project", state);
	}
	state.config.guards = [...(state.defaultGuards ? DEFAULT_GUARDS : []), ...state.guards];
	return state.config;
}

/** The features `env` leaves on. A variable turns its feature off when it is `0`. */
export function readPoiseFeatures(env: NodeJS.ProcessEnv): PoiseFeatures {
	const on = (name: string) => env[name] !== "0";
	return {
		enabled: on("POISE"),
		brief: on("POISE_BRIEF"),
		gate: on("POISE_GATE"),
		planNudge: on("POISE_NUDGE_PLAN"),
		docsNudge: on("POISE_NUDGE_DOCS"),
		checks: on("POISE_CHECKS"),
		guards: on("POISE_GUARDS"),
		autoInit: on("POISE_AUTO_INIT"),
	};
}
