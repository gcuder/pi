/**
 * Built-in poise support.
 *
 * Poise (https://github.com/gcuder/poise) gives a repository a harness: an `AGENTS.md` with enforced
 * rules, a knowledge base in `docs/`, execution plans in `docs/exec-plans/`, and linters whose
 * messages say how to fix what they found. This extension is the agent's side of it. In a project
 * with a harness (a directory with `docs/exec-plans/`, see harness.ts) it
 *
 * - keeps the plan state in the `poise` prompt section (brief.ts) and reminds the model to plan a
 *   prompt that looks multi-step,
 * - blocks `write` and `edit` of further source files once a session has edited more than a few
 *   without a plan (gate.ts),
 * - runs the project's formatters and linters after each `write` and `edit` and appends what failed
 *   to the tool result (checks.ts, trusted projects only),
 * - blocks `bash` and `powershell` commands that match a guard pattern (config.ts),
 * - and says at the end of a run when a finished plan waits for its commit, or when many source
 *   files changed and no doc did.
 *
 * In a git repository without a harness, interactive pi starts the setup step once (steps.ts).
 * `/poise` shows the state and starts the steps by hand.
 *
 * Everything it does can be turned off: `--no-poise` or `POISE=0` for a run, `builtin:poise` under
 * Built-in in `pi config` for good, `/poise off` for the session, and single features in
 * `poise.json` or with the `POISE_*` variables (config.ts).
 *
 * A project that loads the adapter the standalone poise skill generates (`.pi/extensions/harness.ts`)
 * keeps using it: this extension stands down there and `/poise upgrade` moves the project over.
 */

import { join } from "node:path";
import { getAgentDir, getPoiseKitPath } from "../../config.ts";
import {
	type CustomMessageEntryDraft,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	isEditToolResult,
	isToolCallEventType,
	isWriteToolResult,
	type ToolCallEvent,
} from "../../core/extensions/types.ts";
import { looksMultiStep, POISE_SECTION, type RootPlans, renderPlanNudge, renderPoiseSection } from "./brief.ts";
import { runChecks } from "./checks.ts";
import { loadPoiseConfig, type PoiseConfig, type PoiseFeatures, readPoiseFeatures } from "./config.ts";
import { GATE_ENTRY_TYPE, type GateEntryData, isSourceFile, PlanGate, renderGateBlock } from "./gate.ts";
import {
	findHarnessRoots,
	type HarnessFile,
	type HarnessRoot,
	hasGeneratedAdapter,
	isRepositoryTop,
	locateHarnessFile,
} from "./harness.ts";
import { hasSteps, isFinished, readActivePlans } from "./plans.ts";
import {
	hasKit,
	InitOffers,
	renderInitPrompt,
	renderPlanPrompt,
	renderSyncPrompt,
	renderUpgradePrompt,
} from "./steps.ts";

export interface PoiseExtensionOptions {
	/** Defaults to reading `poise.json` from the agent directory and the trusted project. */
	loadConfig?: (ctx: ExtensionContext) => PoiseConfig;
	/** Environment read for the `POISE_*` switches. Default: `process.env`. */
	env?: NodeJS.ProcessEnv;
	/** Directory of the generator kit. Defaults to the one shipped with pi. */
	kitDir?: string;
	/** File recording where the setup step was started automatically. Defaults to `poise-state.json` in the agent directory. */
	statePath?: string;
	/**
	 * Whether pi was started with a prompt of the user's. The automatic setup step then does not
	 * start, so it cannot take the place of what the user asked for. Default: no prompt.
	 */
	startedWithPrompt?: () => boolean;
}

/** What poise knows about the project of the current session. */
interface Project {
	dir: string;
	config: PoiseConfig;
	roots: HarnessRoot[];
	/** The project loads a generated adapter, which does this extension's work. */
	generatedAdapter: boolean;
}

/** What poise remembers about the current session. */
interface Session {
	/** Turned off with `/poise off`. */
	off: boolean;
	gate: PlanGate;
	/** Source files `write` and `edit` changed, by harness root directory. */
	editedSource: Map<string, Set<string>>;
	/** Harness roots in which `write` or `edit` changed a doc. */
	editedDocs: Set<string>;
	/** Harness roots whose docs reminder was given. */
	remindedDocs: Set<string>;
	/** Finished plans (by path) whose commit reminder was given. */
	remindedPlans: Set<string>;
}

const COMMANDS = [
	{ name: "status", description: "Show the harness, the active plans and what is on" },
	{ name: "init", description: "Set up a poise harness for this repository" },
	{ name: "upgrade", description: "Upgrade the harness to the poise version shipped with pi" },
	{ name: "plan", description: "Write an execution plan for a task: /poise plan <task>" },
	{ name: "sync", description: "Audit the docs for drift (read-only)" },
	{ name: "on", description: "Turn poise back on for this session" },
	{ name: "off", description: "Turn poise off for this session" },
];

/** Docs a source change may need to go with; an edit of one silences the docs reminder. */
function isDocFile(file: HarnessFile): boolean {
	return file.relative.startsWith("docs/") || ["AGENTS.md", "README.md"].includes(file.relative);
}

function newSession(): Session {
	return {
		off: false,
		gate: new PlanGate(),
		editedSource: new Map(),
		editedDocs: new Set(),
		remindedDocs: new Set(),
		remindedPlans: new Set(),
	};
}

export function createPoiseExtension(options: PoiseExtensionOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		const features: PoiseFeatures = readPoiseFeatures(options.env ?? process.env);
		const kitDir = options.kitDir ?? getPoiseKitPath();
		let project: Project | undefined;
		let session = newSession();
		// Set by the `/poise` steps that prompt about planning themselves, for the prompt they send.
		let skipPlanNudge = false;

		const loadProject = (ctx: ExtensionContext): Project => {
			const config =
				options.loadConfig?.(ctx) ??
				loadPoiseConfig({ agentDir: getAgentDir(), cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() });
			return {
				dir: ctx.cwd,
				config,
				roots: findHarnessRoots(ctx.cwd, config.roots),
				// An untrusted project's extensions are not loaded, so its adapter does nothing.
				generatedAdapter: ctx.isProjectTrusted() && hasGeneratedAdapter(ctx.cwd),
			};
		};

		/** The project, when poise is at work in it. */
		const activeProject = (): Project | undefined =>
			features.enabled && !session.off && project && project.roots.length > 0 && !project.generatedAdapter
				? project
				: undefined;

		const readPlans = (active: Project): RootPlans[] =>
			active.roots.map((root) => ({ root, plans: readActivePlans(root.dir) }));

		const startInit = (ctx: ExtensionContext, automatic: boolean): void => {
			if (!hasKit(kitDir)) {
				if (ctx.hasUI) ctx.ui.notify(`poise: the generator kit is missing at ${kitDir}`, "error");
				return;
			}
			skipPlanNudge = true;
			pi.sendUserMessage(renderInitPrompt(kitDir, automatic));
		};

		/** Start the setup step in a fresh interactive session of a repository without a harness. */
		const maybeAutoInit = async (ctx: ExtensionContext, current: Project): Promise<void> => {
			if (!features.autoInit || current.config.autoInit === "off") return;
			if (ctx.mode !== "tui" || !ctx.model || options.startedWithPrompt?.()) return;
			if (current.roots.length > 0 || current.generatedAdapter || !isRepositoryTop(current.dir)) return;
			if (ctx.sessionManager.getBranch().some((entry) => entry.type === "message")) return;
			const offers = new InitOffers(options.statePath ?? join(getAgentDir(), "poise-state.json"));
			if (offers.has(current.dir)) return;
			if (current.config.autoInit === "ask") {
				const setUp = "Set it up now";
				const never = "Not for this repository";
				const choice = await ctx.ui.select("This repository has no poise harness.", [setUp, "Not now", never]);
				if (choice === never) offers.record(current.dir);
				if (choice !== setUp) return;
			} else {
				ctx.ui.notify(
					"poise: no harness in this repository, starting the setup step. It asks before it writes; Esc stops it. /poise init starts it again later.",
					"info",
				);
			}
			offers.record(current.dir);
			startInit(ctx, true);
		};

		pi.on("session_start", async (event, ctx) => {
			project = loadProject(ctx);
			session = newSession();
			session.gate.restore(ctx.sessionManager.getBranch());
			if (!features.enabled) return;
			if (ctx.hasUI) {
				for (const error of project.config.errors) ctx.ui.notify(`poise: ${error}`, "warning");
				if (project.generatedAdapter && project.roots.length > 0) {
					ctx.ui.notify(
						"poise: this project loads the generated adapter .pi/extensions/harness.ts, so built-in poise support is off here. /poise upgrade moves it over.",
						"info",
					);
				}
			}
			if (event.reason === "startup") await maybeAutoInit(ctx, project);
		});

		pi.on("session_tree", (_event, ctx) => {
			session.gate.restore(ctx.sessionManager.getBranch());
		});

		pi.on("before_agent_start", (event) => {
			const { sections } = event.systemPromptOptions;
			const active = activeProject();
			const nudge = !skipPlanNudge;
			skipPlanNudge = false;
			if (!active) {
				delete sections[POISE_SECTION];
				return;
			}
			const { config } = active;
			const plans = readPlans(active);
			if (features.brief && config.brief) {
				sections[POISE_SECTION] = renderPoiseSection(plans, {
					enabled: features.gate && config.plan.gate,
					threshold: config.plan.threshold,
				});
			} else delete sections[POISE_SECTION];
			if (!nudge || !features.planNudge || !config.plan.nudge || event.messageType !== "user") return;
			if (plans.some((entry) => entry.plans.some(hasSteps)) || !looksMultiStep(event.prompt)) return;
			return { message: { customType: POISE_SECTION, content: renderPlanNudge(active.roots), display: false } };
		});

		const guardCommand = (active: Project, event: ToolCallEvent) => {
			if (!features.guards) return;
			const command = isToolCallEventType("bash", event)
				? event.input.command
				: isToolCallEventType("powershell", event)
					? event.input.command
					: undefined;
			if (command === undefined) return;
			const guard = active.config.guards.find((candidate) => candidate.pattern.test(command));
			if (!guard) return;
			// The reason names the rule, never the command: it may hold a literal secret.
			return { block: true, reason: `Blocked by a poise guard: ${guard.reason}.` };
		};

		pi.on("tool_call", (event, ctx) => {
			const active = activeProject();
			if (!active) return;
			const guarded = guardCommand(active, event);
			if (guarded) return guarded;
			if (!isToolCallEventType("write", event) && !isToolCallEventType("edit", event)) return;
			const { config } = active;
			if (!features.gate || !config.plan.gate) return;
			const file = locateHarnessFile(active.roots, event.input.path, ctx.cwd);
			if (!file || !isSourceFile(file, config.sourceExtensions)) return;
			if (readActivePlans(file.root.dir).some(hasSteps)) return;
			if (session.gate.has(file)) return;
			// No await between reading the count and adding to it: parallel edits cannot both pass as the last free one.
			if (session.gate.countIn(file) >= config.plan.threshold) {
				return { block: true, reason: renderGateBlock(file, session.gate.countIn(file)) };
			}
			session.gate.count(file);
			pi.appendEntry<GateEntryData>(GATE_ENTRY_TYPE, { root: file.root.dir, file: file.relative });
		});

		pi.on("tool_result", async (event, ctx) => {
			const active = activeProject();
			if (!active || event.isError || (!isWriteToolResult(event) && !isEditToolResult(event))) return;
			// Tool arguments are model output: a result can follow a call without a usable path.
			const path = event.input.path;
			if (typeof path !== "string") return;
			const file = locateHarnessFile(active.roots, path, ctx.cwd);
			if (!file) return;
			const { config } = active;
			if (isDocFile(file)) session.editedDocs.add(file.root.dir);
			if (!isSourceFile(file, config.sourceExtensions)) return;
			const edited = session.editedSource.get(file.root.dir) ?? new Set<string>();
			session.editedSource.set(file.root.dir, edited.add(file.relative));
			if (!features.checks || config.checks.length === 0) return;
			const report = await runChecks({
				checks: config.checks,
				file,
				cwd: active.dir,
				timeoutMs: config.checkTimeoutMs,
				signal: ctx.signal,
				exec: (command, args, execOptions) => pi.exec(command, args, execOptions),
			});
			if (!report) return;
			// The edit happened, so the result stays a success; the structured content still matches it.
			return {
				content: [...event.content, { type: "text", text: report }],
				structuredContent: event.structuredContent,
			};
		});

		pi.on("agent_before_settle", (event) => {
			const active = activeProject();
			if (!active || event.outcome !== "completed") return;
			const reminders: string[] = [];
			for (const { root, plans } of readPlans(active)) {
				for (const plan of plans.filter(isFinished)) {
					const path = `${root.prefix}docs/exec-plans/active/${plan.name}`;
					if (session.remindedPlans.has(path)) continue;
					session.remindedPlans.add(path);
					reminders.push(
						`${path} has every step ticked. Commit it: the repository's pre-commit hook moves a finished plan to completed/ in that commit (without the hook, move it there yourself and set \`status: stable\`).`,
					);
				}
				const sources = session.editedSource.get(root.dir)?.size ?? 0;
				if (!features.docsNudge || !active.config.docs.nudge || sources < active.config.docs.floor) continue;
				if (session.editedDocs.has(root.dir) || session.remindedDocs.has(root.dir)) continue;
				session.remindedDocs.add(root.dir);
				reminders.push(
					`This session edited ${sources} source files${root.prefix ? ` in ${root.prefix}` : ""} and no doc. Check whether ${root.prefix}docs/quality.md should record what was fixed, ${root.prefix}docs/decisions/ needs an ADR, the active plan needs an update, or ${root.prefix}docs/conventions.md needs an example. Bump \`generated.at\` in the frontmatter of a doc you edit.`,
				);
			}
			if (reminders.length === 0) return;
			// Kept for the next run: a reminder alone is not worth another model request.
			const entry: CustomMessageEntryDraft = {
				type: "custom_message",
				customType: POISE_SECTION,
				content: reminders.map((reminder) => `[poise] ${reminder}`).join("\n"),
				display: true,
			};
			return { entries: [...event.entries, entry] };
		});

		const describeStatus = (ctx: ExtensionContext): string => {
			if (!features.enabled) return "poise is off for this run (POISE=0).";
			const current = project ?? loadProject(ctx);
			if (current.roots.length === 0) {
				return "No poise harness in this project. /poise init sets one up.";
			}
			if (current.generatedAdapter) {
				return "This project loads the generated adapter .pi/extensions/harness.ts, so built-in poise support is off here. /poise upgrade moves it over.";
			}
			const { config } = current;
			const state = (on: boolean) => (on ? "on" : "off");
			const lines = [session.off ? "poise is off for this session (/poise on turns it back on)." : "poise is on."];
			for (const { root, plans } of readPlans(current)) {
				const usable = plans.filter(hasSteps);
				lines.push(
					`Harness ${root.prefix || "./"}: ${
						usable.length === 0
							? "no active plan"
							: usable
									.map((plan) => `${plan.name} (${plan.done}/${plan.done + plan.open.length} steps)`)
									.join(", ")
					}`,
				);
			}
			lines.push(
				`Plan section ${state(features.brief && config.brief)}, plan gate ${state(features.gate && config.plan.gate)} (more than ${config.plan.threshold} source files need a plan), plan reminder ${state(features.planNudge && config.plan.nudge)}, docs reminder ${state(features.docsNudge && config.docs.nudge)}.`,
				`Checks ${state(features.checks)}: ${config.checks.length === 0 ? "none configured" : config.checks.map((check) => check.name).join(", ")}${config.projectConfig ? "" : " (the project's poise.json is not read: the project is not trusted)"}.`,
				`Guards ${state(features.guards)}: ${config.guards.length}.`,
				...config.errors.map((error) => `Config problem: ${error}`),
			);
			return lines.join("\n");
		};

		pi.registerCommand("poise", {
			description: "Poise harness: status, setup, upgrade, plans and docs audit",
			getArgumentCompletions: (prefix) => {
				const [action, ...rest] = prefix.trimStart().split(/\s+/);
				if (rest.length > 0) return null;
				const items = COMMANDS.filter((command) => command.name.startsWith(action ?? ""));
				return items.length > 0
					? items.map((command) => ({
							value: command.name === "plan" ? "plan " : command.name,
							label: command.name,
							description: command.description,
						}))
					: null;
			},
			handler: async (args, ctx) => {
				const [action = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
				const argument = rest.join(" ");
				project ??= loadProject(ctx);
				const current = project;
				const needsHarness = (): boolean => {
					if (current.roots.length > 0) return true;
					ctx.ui.notify("No poise harness in this project. /poise init sets one up.", "warning");
					return false;
				};
				switch (action) {
					case "status":
						ctx.ui.notify(describeStatus(ctx), "info");
						return;
					case "on":
					case "off":
						session.off = action === "off";
						ctx.ui.notify(describeStatus(ctx), "info");
						return;
					case "init":
						if (current.roots.length > 0) {
							ctx.ui.notify("This project already has a poise harness. /poise upgrade refreshes it.", "warning");
							return;
						}
						startInit(ctx, false);
						return;
					case "upgrade":
						if (!needsHarness()) return;
						if (!hasKit(kitDir)) {
							ctx.ui.notify(`poise: the generator kit is missing at ${kitDir}`, "error");
							return;
						}
						skipPlanNudge = true;
						pi.sendUserMessage(renderUpgradePrompt(kitDir, current.generatedAdapter));
						return;
					case "plan":
						if (!needsHarness()) return;
						if (!argument) {
							ctx.ui.notify("Usage: /poise plan <task>", "warning");
							return;
						}
						skipPlanNudge = true;
						pi.sendUserMessage(renderPlanPrompt(argument, current.roots));
						return;
					case "sync":
						if (!needsHarness()) return;
						skipPlanNudge = true;
						pi.sendUserMessage(renderSyncPrompt(argument, current.roots));
						return;
					default:
						ctx.ui.notify(`Usage: /poise [${COMMANDS.map((command) => command.name).join("|")}]`, "warning");
				}
			},
		});
	};
}

export default createPoiseExtension();
