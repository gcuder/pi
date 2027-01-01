// Support for the tests of the poise generator kit (packages/coding-agent/poise): throwaway git repositories with the
// kit's script templates rendered in, and the real Python scripts run there.

import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { onTestFinished } from "vitest";
import { getPoiseKitPath } from "../../src/config.ts";

export const kit = getPoiseKitPath();
export const core = join(kit, "templates", "core");

/** The kit's scripts need Python 3; where it is missing their tests are skipped. */
export const hasPython = spawnSync("python3", ["--version"]).status === 0;

export interface RunOptions {
	cwd?: string;
	input?: string;
	env?: Record<string, string>;
}

export interface Workspace {
	/** Top of the git repository. */
	top: string;
	/** The harness root: the repository top, or the `harness` subdirectory asked for. */
	root: string;
	put(path: string, content: string): Promise<void>;
	read(path: string): Promise<string>;
	git(...args: string[]): SpawnSyncReturns<string>;
	/** Run python3 in the harness root. */
	py(args: string[], options?: RunOptions): SpawnSyncReturns<string>;
	/** Run Python code with `_okf` imported; returns what it printed. */
	okf(code: string): string;
}

/** A template with every `{{PLACEHOLDER}}` filled from `replacements`; an unfilled one is an error. */
export async function render(source: string, replacements: Record<string, string> = {}): Promise<string> {
	const text = await readFile(source, "utf8");
	return text.replace(/\{\{([A-Z_]+)\}\}/g, (_match, name: string) => {
		if (!(name in replacements)) throw new Error(`Unfilled placeholder ${name} in ${source}`);
		return replacements[name];
	});
}

/** A template with every placeholder filled, from `values` or with a stand-in: what an agent's filled-in doc looks like. */
export async function renderLoosely(source: string, values: Record<string, string> = {}): Promise<string> {
	const text = await readFile(source, "utf8");
	return text
		.replace(/\{\{proposed \| accepted \| superseded\}\}/g, "accepted")
		.replace(/\{\{([A-Z_]+)\}\}/g, (_match, name: string) => values[name] ?? `filled-${name.toLowerCase()}`);
}

/** Values for the two linter templates: layers `primitive → service`, one forbidden and one restricted package. */
const LINTER_VALUES: Record<string, string> = {
	REPO_NAME: "fixture",
	LAYER_MODEL_COMMENT: "primitive → service",
	CROSS_CUTTING_LIST: "core",
	LAYERS_LIST: "'primitive', 'service',",
	CROSS_CUTTING_SET: "'core',",
	FORBIDDEN_PACKAGES_DICT: "'forbidden_sdk': 'Use the approved SDK; see docs/conventions.md#dependencies',",
	RESTRICTED_PACKAGES_DICT:
		"'google.cloud.storage': {'allowed_layers': {'primitive'}, 'remediation': 'Call primitive/storage.py instead.'},",
	FILE_EXTENSION: "py",
	MAX_FILE_LINES: "400",
	BANNED_LOGGING_CALLS_LIST: '(r"\\bprint\\s*\\(", "print()"),',
	LOGGER_HINT: "use structured logging",
	NAMING_RULES_LIST: "",
	COMPONENT_RULES_LIST: "",
	SOURCE_EXTENSIONS_SET: '".py", ".ts"',
};

/**
 * A throwaway git repository with the named kit scripts rendered into `scripts/`, removed when the test ends. Its
 * path has a space and an apostrophe: nothing may depend on shell quoting. `options.harness` puts the harness in that
 * subdirectory of the repository.
 */
export async function workspace(
	scripts: string[],
	values: Record<string, string> = {},
	options: { harness?: string } = {},
): Promise<Workspace> {
	const top = await mkdtemp(join(tmpdir(), "pi poise kit ' "));
	onTestFinished(() => rm(top, { recursive: true, force: true }));
	const root = join(top, options.harness ?? ".");
	await mkdir(root, { recursive: true });
	const put = async (path: string, content: string) => {
		await mkdir(dirname(join(root, path)), { recursive: true });
		await writeFile(join(root, path), content);
	};
	for (const name of scripts) {
		await put(
			`scripts/${name}`,
			await render(join(core, "scripts", `${name}.tmpl`), { ...LINTER_VALUES, ...values }),
		);
	}
	const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
	spawnSync("git", ["init", "-q", "-b", "main"], { cwd: top });
	git("config", "user.email", "dev@example.com");
	git("config", "user.name", "Dev");
	git("config", "commit.gpgsign", "false");
	// Without the POISE_* switches and project overrides of the machine running the tests: the scripts find the
	// harness root from their own location.
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith("POISE") && key !== "CLAUDE_PROJECT_DIR"),
	);
	const py = (args: string[], run: RunOptions = {}) =>
		spawnSync("python3", args, {
			cwd: run.cwd ?? root,
			encoding: "utf8",
			input: run.input ?? "",
			env: { ...env, ...run.env },
		});
	const okf = (code: string) => {
		const result = py(["-c", `import sys, json; sys.path.insert(0, "scripts"); import _okf\n${code}`]);
		if (result.status !== 0) throw new Error(result.stderr);
		return result.stdout.trim();
	};
	return { top, root, put, read: (path) => readFile(join(root, path), "utf8"), git, py, okf };
}
