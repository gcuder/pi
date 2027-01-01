/**
 * What poise tells the model about plans: the `poise` prompt section with the live plan state, and
 * the reminder to plan a prompt that looks like multi-step work.
 *
 * The section is part of the structured system prompt, so pi sends it once and again only when it
 * changed (a step was ticked, a plan appeared or was archived). The rules themselves are not
 * repeated here: `AGENTS.md` is already in the prompt as project context.
 */

import type { HarnessRoot } from "./harness.ts";
import { hasSteps, isFinished, PLAN_SECTIONS, type PoisePlan } from "./plans.ts";

/** Name of the prompt section, and of the custom messages poise adds to a session. */
export const POISE_SECTION = "poise";

export interface RootPlans {
	root: HarnessRoot;
	plans: PoisePlan[];
}

const MAX_PLANS = 2;
const MAX_STEPS = 6;

/** The `poise` prompt section for the project's harness roots. */
export function renderPoiseSection(roots: RootPlans[], gate: { enabled: boolean; threshold: number }): string {
	const single = roots.length === 1;
	const lines = [
		single
			? `This repository has a poise harness. ${roots[0].root.prefix}AGENTS.md holds its enforced rules; ${roots[0].root.prefix}docs/index.md lists the knowledge base.`
			: `This repository has poise harnesses in ${roots.map((entry) => entry.root.prefix).join(", ")}. Each has an AGENTS.md with its enforced rules, a docs/index.md listing its knowledge base, and its own execution plans.`,
	];
	for (const entry of roots) lines.push(...renderRootPlans(entry, gate));
	return lines.join("\n");
}

function renderRootPlans({ root, plans }: RootPlans, gate: { enabled: boolean; threshold: number }): string[] {
	const active = `${root.prefix}docs/exec-plans/active`;
	const lines: string[] = [];
	const usable = plans.filter(hasSteps);
	for (const plan of usable.slice(0, MAX_PLANS)) {
		const path = `${active}/${plan.name}`;
		if (isFinished(plan)) {
			lines.push(
				`Execution plan ${path} (${plan.title}) has every step ticked. Commit it so it is archived, and write a new plan before further multi-file work.`,
			);
			continue;
		}
		lines.push(
			`Active execution plan: ${path} (${plan.title}), ${plan.done} of ${plan.done + plan.open.length} steps done. Open steps:`,
			...plan.open.slice(0, MAX_STEPS).map((step) => `- ${step}`),
		);
		if (plan.open.length > MAX_STEPS) lines.push(`- ${plan.open.length - MAX_STEPS} more`);
	}
	if (usable.length > MAX_PLANS) lines.push(`${usable.length - MAX_PLANS} more active plans are in ${active}/.`);
	if (usable.some((plan) => !isFinished(plan))) {
		lines.push("Work from the plan and tick a step (`- [x]`) when it is done.");
	}
	for (const plan of plans.filter((candidate) => !hasSteps(candidate))) {
		lines.push(`${active}/${plan.name} has no \`- [ ]\` steps yet, so it does not count as a plan.`);
	}
	if (usable.length === 0) {
		lines.push(
			`No active execution plan${root.prefix ? ` in ${root.prefix}` : ""}. Work that edits more than ${gate.threshold} source files needs one first: write ${active}/<slug>.md from ${root.prefix}docs/exec-plans/template.md, then work from it.${
				gate.enabled ? " Beyond that, source file edits are blocked until the plan exists." : ""
			}`,
		);
	}
	return lines;
}

const MULTI_STEP_VERBS =
	/\b(refactor|implement|migrate|rewrite|rebuild|redesign|introduce|add (a|the) new|build (a|the) new|set up|overhaul|port)\b/i;
const CROSS_CUTTING =
	/\b(across|throughout|everywhere|all files|whole codebase|every module|all of|each of|wide(-| )?ranging)\b/i;
const FILE_REFERENCE = /[\w./-]+\.(py|ts|tsx|js|jsx|go|rs|java|kt|rb|md|yml|yaml|toml|json)\b/g;
const MANY_FILES = 3;
const LONG_PROMPT = 600;

/**
 * Whether `prompt` reads like work that touches several files: two of a multi-step verb, a
 * cross-cutting word, three file references, and a long prompt. The repository's
 * `scripts/nudge_plan.py` uses the same signals for other agents.
 */
export function looksMultiStep(prompt: string): boolean {
	if (prompt.trim().length < 40) return false;
	const signals = [
		MULTI_STEP_VERBS.test(prompt),
		CROSS_CUTTING.test(prompt),
		(prompt.match(FILE_REFERENCE)?.length ?? 0) >= MANY_FILES,
		prompt.length > LONG_PROMPT,
	];
	return signals.filter(Boolean).length >= 2;
}

/** The reminder sent with a multi-step prompt while no plan is active. */
export function renderPlanNudge(roots: HarnessRoot[]): string {
	const where =
		roots.length === 1
			? `${roots[0].prefix}docs/exec-plans/active/<slug>.md`
			: `docs/exec-plans/active/<slug>.md of the component it changes (${roots.map((root) => root.prefix).join(", ")})`;
	return [
		`This task looks multi-step. Before editing any file, write an execution plan to ${where}, starting from docs/exec-plans/template.md there.`,
		`Fill its sections: ${PLAN_SECTIONS.join(", ")}. Decide before you code: every row in Decisions names the option turned down, Open questions is empty or each item is marked \`assumed: ...\`, and each \`- [ ]\` step has \`files:\` and \`done when:\` sub-bullets.`,
		"Then work from the plan and tick each step when it is done.",
	].join("\n");
}
