/**
 * Execution plans of a poise harness: the Markdown files in `docs/exec-plans/active/` and their steps.
 *
 * A step is a top-level `- [ ]` or `- [x]` line outside fenced code and HTML comments. The poise
 * scripts in a repository (`scripts/_plans.py`) count steps the same way, so the edit-time gate
 * here and the commit-time gate there agree on whether a plan is active and whether it is finished.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "../../utils/frontmatter.ts";

export interface PoisePlan {
	/** File name in `active/`. */
	name: string;
	title: string;
	/** The unticked steps, in file order. */
	open: string[];
	/** Number of ticked steps. */
	done: number;
}

/** Directory of a harness root that marks it as one, and holds its plans. */
export const PLANS_DIR = join("docs", "exec-plans");

/** The sections of `docs/exec-plans/template.md`, in order. */
export const PLAN_SECTIONS = [
	"Summary",
	"Context",
	"Scope",
	"Approach",
	"Decisions",
	"Open questions",
	"Changes",
	"Steps",
	"Risks",
	"Verification",
	"Decision log",
];

/** Files in a plans directory that are not plans. */
const RESERVED = new Set(["index.md", "log.md"]);
const FENCED_CODE = /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[`~]*[ \t]*$/gm;
const HTML_COMMENT = /<!--[\s\S]*?-->/g;
const STEP = /^- \[([ xX])\]\s*(.*)$/;
const HEADING = /^#\s+(.*\S)\s*$/;

/** Parse one plan file's text. `name` is its file name. */
export function parsePlan(name: string, text: string): PoisePlan {
	let title: string | undefined;
	let body = text;
	try {
		const parsed = parseFrontmatter(text);
		body = parsed.body;
		if (typeof parsed.frontmatter.title === "string" && parsed.frontmatter.title.trim()) {
			title = parsed.frontmatter.title.trim();
		}
	} catch {
		// Malformed frontmatter: the steps still count; the title falls back to the heading.
	}
	const open: string[] = [];
	let done = 0;
	for (const line of body.replace(FENCED_CODE, "").replace(HTML_COMMENT, "").split("\n")) {
		title ??= HEADING.exec(line)?.[1];
		const step = STEP.exec(line.trimEnd());
		if (!step) continue;
		if (step[1] === " ") open.push(step[2].trim() || "(unnamed step)");
		else done++;
	}
	return { name, title: title ?? name.replace(/\.md$/, ""), open, done };
}

/** The plans in `<root>/docs/exec-plans/active/`, most recently changed first. Empty when unreadable. */
export function readActivePlans(root: string): PoisePlan[] {
	const active = join(root, PLANS_DIR, "active");
	if (!existsSync(active)) return [];
	const plans: Array<{ plan: PoisePlan; changed: number }> = [];
	try {
		for (const name of readdirSync(active)) {
			if (!name.endsWith(".md") || RESERVED.has(name)) continue;
			const path = join(active, name);
			const stats = statSync(path);
			if (!stats.isFile()) continue;
			plans.push({ plan: parsePlan(name, readFileSync(path, "utf8")), changed: stats.mtimeMs });
		}
	} catch {
		return [];
	}
	return plans
		.sort((a, b) => b.changed - a.changed || a.plan.name.localeCompare(b.plan.name))
		.map((entry) => entry.plan);
}

/** A plan lets edits through the gate once it has steps; a file without any is not a plan yet. */
export function hasSteps(plan: PoisePlan): boolean {
	return plan.done + plan.open.length > 0;
}

/** Every step is ticked, so the plan waits for the commit that archives it. */
export function isFinished(plan: PoisePlan): boolean {
	return plan.done > 0 && plan.open.length === 0;
}
