/**
 * Where a project's poise harnesses are and which one a file belongs to.
 *
 * A harness root is a directory with `docs/exec-plans/`. A repository usually has one, at its top;
 * `roots` in the project's `poise.json` names several for a repository with separately harnessed
 * components. Without it, the nearest root at or above the project directory is used.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { CONFIG_DIR_NAME } from "../../config.ts";
import { isPathWithin } from "../../utils/paths.ts";
import { PLANS_DIR } from "./plans.ts";

export interface HarnessRoot {
	/** Canonical absolute directory. */
	dir: string;
	/** Prefix for the root's paths in messages: empty for the project directory, else `backend/`. */
	prefix: string;
}

/** A file inside a harness root. */
export interface HarnessFile {
	root: HarnessRoot;
	/** Canonical absolute path. */
	path: string;
	/** Path relative to the root, with forward slashes. */
	relative: string;
}

/** The project's harness roots. `configured` are the `roots` of its `poise.json`; entries without a harness are skipped. */
export function findHarnessRoots(projectDir: string, configured?: string[]): HarnessRoot[] {
	const project = canonicalize(projectDir);
	if (configured) {
		const roots: HarnessRoot[] = [];
		for (const entry of configured) {
			const dir = canonicalize(resolve(project, entry));
			if (isHarnessRoot(dir) && !roots.some((root) => root.dir === dir)) roots.push(createRoot(project, dir));
		}
		return roots;
	}
	for (let dir = project; ; dir = dirname(dir)) {
		if (isHarnessRoot(dir)) return [createRoot(project, dir)];
		// A harness belongs to one repository: do not adopt one from a directory above its top.
		if (isRepositoryTop(dir) || dirname(dir) === dir) return [];
	}
}

/** Whether `dir` is the top of a git repository or worktree. */
export function isRepositoryTop(dir: string): boolean {
	return existsSync(join(dir, ".git"));
}

/** The harness file `path` names, resolved against `cwd`. Undefined outside every root. */
export function locateHarnessFile(roots: HarnessRoot[], path: string, cwd: string): HarnessFile | undefined {
	const canonical = canonicalize(resolve(cwd, path));
	// The innermost root owns the file, so a component inside a harnessed repository keeps its own plans.
	const root = roots
		.filter((candidate) => isPathWithin(candidate.dir, canonical))
		.sort((a, b) => b.dir.length - a.dir.length)[0];
	if (!root) return undefined;
	return { root, path: canonical, relative: relative(root.dir, canonical).split(sep).join("/") };
}

/**
 * Whether the project still loads an adapter that an earlier poise generated into
 * `.pi/extensions/harness.ts`. It runs the same hooks through the repository's scripts, so the
 * built-in support stands down instead of enforcing everything twice.
 */
export function hasGeneratedAdapter(projectDir: string): boolean {
	const path = join(projectDir, CONFIG_DIR_NAME, "extensions", "harness.ts");
	try {
		return /poise/i.test(readFileSync(path, "utf8"));
	} catch {
		return false;
	}
}

function isHarnessRoot(dir: string): boolean {
	return existsSync(join(dir, PLANS_DIR));
}

function createRoot(project: string, dir: string): HarnessRoot {
	const label = relative(project, dir).split(sep).join("/");
	// A root above the project directory is the repository's own; its paths are shown from its top.
	return { dir, prefix: label === "" || label.startsWith("..") ? "" : `${label}/` };
}

/** Real path of `path`; for a file that does not exist yet, the real path of its nearest existing parent plus the rest. */
function canonicalize(path: string): string {
	for (let parent = path; ; parent = dirname(parent)) {
		try {
			return resolve(realpathSync(parent), relative(parent, path));
		} catch {
			if (dirname(parent) === parent) return path;
		}
	}
}
