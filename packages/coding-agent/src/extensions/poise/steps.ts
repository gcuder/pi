/**
 * The steps poise hands to the agent as prompts: setting a harness up (`/poise init`, and on its own
 * when pi starts in a repository without one), upgrading it, planning a task, and auditing the docs.
 *
 * Setup and upgrade follow the generator kit shipped with pi: `SKILL.md` is the protocol,
 * `templates/` its sources and `scaffold.py` the script that copies the files needing no judgment.
 * The kit is pi's edition of the poise generator, kept in this package (its `SOURCE` file says where
 * it came from).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stripBom } from "../../utils/text.ts";
import type { HarnessRoot } from "./harness.ts";
import { PLAN_SECTIONS } from "./plans.ts";

/** Whether `kitDir` holds the generator kit. */
export function hasKit(kitDir: string): boolean {
	return existsSync(join(kitDir, "SKILL.md"));
}

/** The prompt that starts harness setup. `automatic`: pi started it, not the user. */
export function renderInitPrompt(kitDir: string, automatic: boolean): string {
	return [
		...(automatic
			? [
					"(pi sent this on its own: this repository has no poise harness yet. If I answer that I do not want one, stop; nothing is written before I confirm.)",
					"",
				]
			: []),
		"Set up the poise harness for this repository.",
		"",
		`Read ${join(kitDir, "SKILL.md")} and follow it from Phase 1. Its templates are in ${join(kitDir, "templates")} and its scaffold script is ${join(kitDir, "scaffold.py")}.`,
		"The coding agent here is Pi with built-in poise support, so generate the Pi adapter (.pi/poise.json) and no other agent's adapter unless I ask for one.",
		"Begin with discovery, show me the discovery summary, and wait for my confirmation before you write any file.",
	].join("\n");
}

/** The prompt that starts a harness upgrade. `generatedAdapter`: the project still has `.pi/extensions/harness.ts`. */
export function renderUpgradePrompt(kitDir: string, generatedAdapter: boolean): string {
	return [
		"Upgrade this repository's poise harness.",
		"",
		`Read ${join(kitDir, "SKILL.md")} and follow Phase U. Its templates are in ${join(kitDir, "templates")} and its scaffold script is ${join(kitDir, "scaffold.py")}.`,
		...(generatedAdapter
			? [
					"This project still has the generated Pi adapter .pi/extensions/harness.ts. While it is loaded, pi's built-in poise support stays off here. Port its checks and command patterns to .pi/poise.json as Phase U describes, then delete it together with .pi/prompts/plan.md and .pi/prompts/sync-docs.md.",
				]
			: []),
		"Show me what will change and wait for my confirmation before you write any file.",
	].join("\n");
}

/** The prompt that has the agent write an execution plan for `task`. */
export function renderPlanPrompt(task: string, roots: HarnessRoot[]): string {
	const where =
		roots.length === 1
			? roots[0].prefix
			: `<component>/ (the harness the task changes: ${roots.map((root) => root.prefix).join(", ")}) `;
	return [
		`Create an execution plan before implementing this task: ${task}`,
		"",
		`Read ${where}AGENTS.md, ${where}docs/architecture.md, ${where}docs/quality.md and the relevant ADRs in ${where}docs/decisions/. Check ${where}docs/exec-plans/active/ for a plan that already covers it.`,
		`Write ${where}docs/exec-plans/active/<unique-slug>.md from ${where}docs/exec-plans/template.md:`,
		"- OKF frontmatter: `type: Exec Plan`, `title`, a one-line `description`, `status: draft`, `affects` (modules), `tags` (reuse tags already used in docs/), and `generated: {by: pi/poise-plan, at: <UTC ISO timestamp>}`",
		`- every section filled: ${PLAN_SECTIONS.join(", ")}`,
		"- decisions made now, each row naming the option turned down",
		"- open questions answered, or each marked `assumed: ...`",
		"- steps as short `- [ ]` lines, each with indented `files:` and `done when:` sub-bullets",
		"Then summarise the approach and wait for my approval before implementing. Work from the plan and tick a step only when it is done.",
	].join("\n");
}

/** The prompt that has the agent audit the docs for drift. */
export function renderSyncPrompt(focus: string, roots: HarnessRoot[]): string {
	const scope =
		roots.length === 1
			? roots[0].prefix
				? ` of ${roots[0].prefix}`
				: ""
			: ` of each harness (${roots.map((root) => root.prefix).join(", ")})`;
	return [
		`Audit the docs${scope} for drift. This is read-only: change neither code nor docs.`,
		"",
		"1. Run `python3 scripts/gc_static.py` where it exists, for the deterministic baseline.",
		"2. Compare the actual modules with docs/architecture.md and its layer model.",
		"3. Spot-check recent changes against docs/conventions.md and the package boundaries.",
		"4. Review docs/quality.md for stale debt and recurring failures it does not record.",
		"5. Review docs/exec-plans/active/ for plans that look complete.",
		"6. Check docs/decisions/ for references to moved or deleted modules.",
		"7. Review docs/product-specs/ and docs/references/ for stale pointers.",
		"8. docs/ is an OKF bundle: flag frontmatter `description`s and `tags` that no longer match their content, one thing tagged differently across docs, unverified documents that are relied on, and edited files without a newer `generated.at`.",
		"",
		"Report what you found with file and line: module mismatches, convention violations, stale quality entries, plans that look complete, broken links, stale knowledge, and the actions you recommend, most important first. Use the baseline as evidence, not in place of the passes that need judgment.",
		...(focus ? ["", `Additional focus: ${focus}`] : []),
	].join("\n");
}

/**
 * The repositories where the setup step was already started on pi's own, kept in a file in the
 * agent directory. It starts once per repository; after that the user asks with `/poise init`.
 */
export class InitOffers {
	private path: string;

	constructor(path: string) {
		this.path = path;
	}

	has(repository: string): boolean {
		return this.read()[repository] !== undefined;
	}

	record(repository: string): void {
		const offered = this.read();
		offered[repository] = new Date().toISOString();
		mkdirSync(dirname(this.path), { recursive: true });
		writeFileSync(this.path, `${JSON.stringify({ initOffered: offered }, null, "\t")}\n`);
	}

	private read(): Record<string, string> {
		if (!existsSync(this.path)) return {};
		try {
			// The file is user-editable: keep only well-formed entries.
			const parsed: unknown = JSON.parse(stripBom(readFileSync(this.path, "utf8")));
			const offered =
				typeof parsed === "object" && parsed !== null && "initOffered" in parsed ? parsed.initOffered : {};
			if (typeof offered !== "object" || offered === null) return {};
			return Object.fromEntries(
				Object.entries(offered).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
			);
		} catch {
			return {};
		}
	}
}
