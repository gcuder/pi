/**
 * The plan gate: a session may edit a few source files without an execution plan, and no more.
 *
 * It counts the distinct source files a session edited in a harness root while that root had no
 * plan with steps. At the threshold, a source file that was not counted yet is blocked there until a
 * plan exists; the files already counted stay editable, since a change of that size needs no plan.
 * Files under `docs/` never count, so writing the plan is always possible. The count is kept in the
 * session (one custom entry per file), so it follows resume, fork and tree navigation.
 *
 * This guards the workflow of the built-in `write` and `edit` tools; a shell command can still
 * change files, which the repository's commit-time gate (`scripts/require_plan.py --staged`) covers.
 */

import { extname } from "node:path";
import type { SessionEntry } from "../../core/session-manager.ts";
import type { HarnessFile } from "./harness.ts";

/** Custom entry type recording one counted file. */
export const GATE_ENTRY_TYPE = "poise-gate";

/** Data of a {@link GATE_ENTRY_TYPE} entry. */
export interface GateEntryData {
	/** Harness root directory. */
	root: string;
	/** File path relative to the root. */
	file: string;
}

/** Whether a harness file counts for the gate and gets post-write checks: source code outside the docs. */
export function isSourceFile(file: HarnessFile, sourceExtensions: string[]): boolean {
	if (file.relative === "docs" || file.relative.startsWith("docs/")) return false;
	return sourceExtensions.includes(extname(file.relative).toLowerCase());
}

export class PlanGate {
	private counted = new Map<string, Set<string>>();

	/** Replace the counts with those recorded on a session branch. */
	restore(branch: SessionEntry[]): void {
		this.counted.clear();
		for (const entry of branch) {
			if (entry.type !== "custom" || entry.customType !== GATE_ENTRY_TYPE) continue;
			// Session files are read back from disk: check the shape this module wrote.
			const data = entry.data as Partial<GateEntryData> | undefined;
			if (typeof data?.root === "string" && typeof data.file === "string") this.files(data.root).add(data.file);
		}
	}

	/** Whether `file` was counted. */
	has(file: HarnessFile): boolean {
		return this.files(file.root.dir).has(file.relative);
	}

	/** Count `file` as edited without a plan. */
	count(file: HarnessFile): void {
		this.files(file.root.dir).add(file.relative);
	}

	/** Number of files counted in the root that owns `file`. */
	countIn(file: HarnessFile): number {
		return this.files(file.root.dir).size;
	}

	private files(root: string): Set<string> {
		let files = this.counted.get(root);
		if (!files) {
			files = new Set();
			this.counted.set(root, files);
		}
		return files;
	}
}

/** Why the gate blocked an edit and what to do, for the model. `edited`: the number of files counted. */
export function renderGateBlock(file: HarnessFile, edited: number): string {
	const prefix = file.root.prefix;
	return [
		`Blocked by the poise plan gate: this session has edited ${edited} source ${edited === 1 ? "file" : "files"}${prefix ? ` in ${prefix}` : ""} without an execution plan, and ${prefix}${file.relative} would be one more.`,
		`Write ${prefix}docs/exec-plans/active/<slug>.md first, from ${prefix}docs/exec-plans/template.md, with the work as \`- [ ]\` steps. Then repeat this edit and work from the plan. Files under ${prefix}docs/ are never blocked.`,
	].join("\n");
}
