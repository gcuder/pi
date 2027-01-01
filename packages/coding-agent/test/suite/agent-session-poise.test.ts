// Built-in poise support in a session: the prompt section, the plan gate, guards, checks, reminders, and the setup step.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionMode } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { loadPoiseConfig, type PoiseConfig } from "../../src/extensions/poise/config.ts";
import { createPoiseExtension, type PoiseExtensionOptions } from "../../src/extensions/poise/index.ts";
import { createHarness, createTestUiContext, getMessageText, getUserTexts, type Harness } from "./harness.ts";

interface StartOptions {
	/** Files of the project, path to content; a path ending in `/` is a directory. */
	files?: Record<string, string>;
	config?: Partial<PoiseConfig>;
	extension?: PoiseExtensionOptions;
	mode?: ExtensionMode;
	/** What the user picks in a selector. */
	select?: string;
	sessionManager?: SessionManager;
	/** Model responses queued before the session starts. */
	responses?: FauxResponseStep[];
	/** Runs with the project directory before the session starts. */
	prepare?: (dir: string) => void;
}

/** A tool call the model makes: the tool's name and its arguments. */
type ToolCallSpec = [name: string, args: Parameters<typeof fauxToolCall>[1]];

interface Fixture {
	harness: Harness;
	dir: string;
	notifications: string[];
}

const PLAN = "---\ntitle: Work\n---\n# Work\n\n## Steps\n\n- [x] First\n- [ ] Second\n";

describe("built-in poise support", () => {
	const harnesses: Harness[] = [];
	const dirs: string[] = [];
	let nextCallId = 0;

	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function tempDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "pi-poise-suite-"));
		dirs.push(dir);
		return dir;
	}

	function put(dir: string, files: Record<string, string>): void {
		for (const [path, content] of Object.entries(files)) {
			if (path.endsWith("/")) {
				mkdirSync(join(dir, path), { recursive: true });
				continue;
			}
			mkdirSync(dirname(join(dir, path)), { recursive: true });
			writeFileSync(join(dir, path), content);
		}
	}

	async function start(options: StartOptions = {}): Promise<Fixture> {
		const notifications: string[] = [];
		const harness = await createHarness({
			sessionManager: options.sessionManager,
			extensionFactories: [
				createPoiseExtension({
					env: {},
					statePath: join(tempDir(), "poise-state.json"),
					// No files of the machine running the tests: defaults, then what the test sets.
					loadConfig: (ctx) => ({
						...loadPoiseConfig({
							agentDir: join(ctx.cwd, "no-agent-dir"),
							cwd: ctx.cwd,
							projectTrusted: ctx.isProjectTrusted(),
						}),
						...options.config,
					}),
					...options.extension,
				}),
			],
		});
		harnesses.push(harness);
		put(harness.tempDir, options.files ?? {});
		options.prepare?.(harness.tempDir);
		harness.setResponses(options.responses ?? []);
		await harness.session.bindExtensions({
			mode: options.mode,
			uiContext: createTestUiContext({
				notify: (message) => notifications.push(message),
				select: async () => options.select,
			}),
		});
		return { harness, dir: harness.tempDir, notifications };
	}

	/** Run one prompt in which the model makes `calls` (all in one message), then answers. Returns the tool results in call order. */
	async function run(harness: Harness, calls: ToolCallSpec[]): Promise<ToolResultMessage[]> {
		const toolCalls = calls.map(([name, args]) => fauxToolCall(name, args, { id: `call_${nextCallId++}` }));
		harness.setResponses([fauxAssistantMessage(toolCalls, { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
		await harness.session.prompt("go");
		const results = harness.session.messages.filter(
			(message): message is ToolResultMessage => message.role === "toolResult",
		);
		return toolCalls.map((call) => {
			const result = results.find((candidate) => candidate.toolCallId === call.id);
			if (!result) throw new Error(`No result for ${call.name}`);
			return result;
		});
	}

	const write = (path: string, content = "x\n"): ToolCallSpec => ["write", { path, content }];

	/** The system prompt of each model request made while `prompts` run. */
	async function promptsSeen(harness: Harness, prompts: string[], between?: () => void): Promise<string[]> {
		const seen: string[] = [];
		const record = (context: TranscriptContext) => {
			seen.push(getCurrentSystemPrompt(context.messages));
			return fauxAssistantMessage("ok");
		};
		for (const [index, prompt] of prompts.entries()) {
			if (index > 0) between?.();
			harness.setResponses([record]);
			await harness.session.prompt(prompt);
		}
		return seen;
	}

	describe("prompt section", () => {
		it("carries the plan state and follows the plan file", async () => {
			const { harness, dir } = await start({ files: { "docs/exec-plans/active/work.md": PLAN } });
			const seen = await promptsSeen(harness, ["one", "two"], () =>
				writeFileSync(join(dir, "docs/exec-plans/active/work.md"), PLAN.replace("- [ ] Second", "- [x] Second")),
			);
			expect(seen[0]).toContain("<poise>\nThis repository has a poise harness.");
			expect(seen[0]).toContain("docs/exec-plans/active/work.md (Work), 1 of 2 steps done. Open steps:\n- Second");
			expect(seen[1]).toContain("docs/exec-plans/active/work.md (Work) has every step ticked");
			expect(seen[1]).not.toContain("Open steps");
		});

		it("is sent once while the plan does not change", async () => {
			const { harness } = await start({ files: { "docs/exec-plans/active/work.md": PLAN } });
			await promptsSeen(harness, ["one", "two", "three"]);
			const patches = harness.session.messages.filter(
				(message) => message.role === "system" && message.sections?.poise !== undefined,
			);
			expect(patches).toHaveLength(1);
		});

		it("is absent without a harness, with the section turned off, and with poise off", async () => {
			const bare = await start();
			expect((await promptsSeen(bare.harness, ["one"]))[0]).not.toContain("<poise>");
			const files = { "docs/exec-plans/active/": "" };
			const noBrief = await start({ files, config: { brief: false } });
			expect((await promptsSeen(noBrief.harness, ["one"]))[0]).not.toContain("<poise>");
			const off = await start({ files, extension: { env: { POISE: "0" } } });
			expect((await promptsSeen(off.harness, ["one"]))[0]).not.toContain("<poise>");
		});

		it("reminds the model to plan a multi-step prompt while there is no plan", async () => {
			const { harness, dir } = await start({ files: { "docs/exec-plans/active/": "" } });
			const task = "Refactor the session handling across the whole codebase";
			harness.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
			const nudges = () =>
				harness.session.messages.filter((message) => message.role === "custom" && message.customType === "poise");
			await harness.session.prompt("fix the typo");
			expect(nudges()).toHaveLength(0);
			await harness.session.prompt(task);
			expect(nudges()).toHaveLength(1);
			expect(getMessageText(nudges()[0])).toContain("write an execution plan to docs/exec-plans/active/<slug>.md");
			put(dir, { "docs/exec-plans/active/work.md": PLAN });
			await harness.session.prompt(task);
			expect(nudges()).toHaveLength(1);
		});
	});

	describe("plan gate", () => {
		it("blocks the third source file without a plan, never the docs, and lets it through once a plan exists", async () => {
			const { harness, dir } = await start({ files: { "docs/exec-plans/active/": "" } });
			const [a, b, c, d, config, doc] = await run(harness, [
				write("src/a.ts"),
				write("src/b.py"),
				write("src/c.go"),
				write("src/d.rs"),
				write("config.json"),
				write("docs/notes.md"),
			]);
			expect([a, b, config, doc].map((result) => result.isError)).toEqual([false, false, false, false]);
			expect([c, d].map((result) => result.isError)).toEqual([true, true]);
			expect(getMessageText(c)).toContain("Blocked by the poise plan gate");
			expect(getMessageText(c)).toContain("docs/exec-plans/active/<slug>.md");
			expect(existsSync(join(dir, "src/c.go"))).toBe(false);

			// Editing a file that already counted stays possible; a file without steps is not a plan.
			const [again, stub, stillBlocked] = await run(harness, [
				write("src/a.ts", "y\n"),
				write("docs/exec-plans/active/plan.md", "# Plan\n\nTo be written.\n"),
				write("src/c.go"),
			]);
			expect([again.isError, stub.isError, stillBlocked.isError]).toEqual([false, false, true]);

			// The plan has to be on disk before the edit is requested: calls of one message are checked together.
			const [plan] = await run(harness, [write("docs/exec-plans/active/plan.md", "# Plan\n- [ ] Write c\n")]);
			const [allowed] = await run(harness, [write("src/c.go")]);
			expect([plan.isError, allowed.isError]).toEqual([false, false]);
			expect(existsSync(join(dir, "src/c.go"))).toBe(true);
		});

		it("does not count files edited while a plan was active", async () => {
			const { harness, dir } = await start({ files: { "docs/exec-plans/active/work.md": PLAN } });
			const planned = await run(harness, [write("a.py"), write("b.py"), write("c.py"), write("d.py")]);
			expect(planned.every((result) => !result.isError)).toBe(true);
			rmSync(join(dir, "docs/exec-plans/active/work.md"));
			const after = await run(harness, [write("e.py"), write("f.py"), write("g.py")]);
			expect(after.map((result) => result.isError)).toEqual([false, false, true]);
		});

		it("keeps its count in the session", async () => {
			const { harness } = await start({ files: { "docs/exec-plans/active/": "" } });
			await run(harness, [write("a.py"), write("b.py")]);
			// A session start begins the extension's state anew, as a resume does: the count comes from the session.
			await harness.session.bindExtensions({});
			const [third, first] = await run(harness, [write("c.py"), write("a.py")]);
			expect([third.isError, first.isError]).toEqual([true, false]);
		});

		it("follows the configured threshold, and is off with plan.gate false, POISE_GATE=0 or /poise off", async () => {
			const files = { "docs/exec-plans/active/": "" };
			const three = [write("a.py"), write("b.py"), write("c.py")];
			const blocked = async (fixture: Fixture) =>
				(await run(fixture.harness, three)).map((result) => result.isError);

			const plan = { gate: true, threshold: 0, nudge: true };
			expect(await blocked(await start({ files, config: { plan } }))).toEqual([true, true, true]);
			expect(await blocked(await start({ files, config: { plan: { ...plan, gate: false } } }))).toEqual([
				false,
				false,
				false,
			]);
			expect(await blocked(await start({ files, extension: { env: { POISE_GATE: "0" } } }))).toEqual([
				false,
				false,
				false,
			]);

			const session = await start({ files });
			await session.harness.session.prompt("/poise off");
			expect(await blocked(session)).toEqual([false, false, false]);
			await session.harness.session.prompt("/poise on");
			// The three files written meanwhile were not counted: the count starts where it stood.
			expect((await run(session.harness, [write("d.py"), write("e.py"), write("f.py")])).at(-1)?.isError).toBe(true);
		});

		it("gates each harness of a repository on its own plans", async () => {
			const { harness } = await start({
				config: { roots: ["backend", "frontend"] },
				files: {
					"backend/docs/exec-plans/active/api.md": PLAN,
					"frontend/docs/exec-plans/active/": "",
				},
			});
			const results = await run(harness, [
				write("backend/a.py"),
				write("backend/b.py"),
				write("backend/c.py"),
				write("frontend/a.ts"),
				write("frontend/b.ts"),
				write("frontend/c.ts"),
				write("scripts/outside.py"),
			]);
			expect(results.map((result) => result.isError)).toEqual([false, false, false, false, false, true, false]);
			expect(getMessageText(results[5])).toContain("frontend/docs/exec-plans/active/<slug>.md");
		});

		it("leaves a project to the adapter the standalone poise skill generates", async () => {
			const { harness, notifications } = await start({
				files: { "docs/exec-plans/active/": "", ".pi/extensions/harness.ts": "// POISE hooks" },
			});
			expect(notifications).toEqual([expect.stringContaining("/poise upgrade moves it over")]);
			const results = await run(harness, [write("a.py"), write("b.py"), write("c.py")]);
			expect(results.every((result) => !result.isError)).toBe(true);
		});
	});

	describe("guards", () => {
		it("block matching commands without repeating them, and leave other commands alone", async () => {
			const { harness } = await start({
				files: { "docs/exec-plans/active/": "" },
				config: {
					guards: [
						...loadPoiseConfig({ agentDir: tempDir(), cwd: tempDir(), projectTrusted: false }).guards,
						{ pattern: /terraform\s+apply/i, reason: "deploys run from CI" },
					],
				},
			});
			const [bypass, deploy, fine] = await run(harness, [
				["bash", { command: "git commit --no-verify -m 'token=VERY_SECRET'" }],
				["bash", { command: "terraform apply -auto-approve" }],
				["bash", { command: "echo fine" }],
			]);
			expect(bypass.isError).toBe(true);
			expect(getMessageText(bypass)).toContain("Blocked by a poise guard: skipping git hooks");
			expect(getMessageText(bypass)).not.toContain("VERY_SECRET");
			expect(getMessageText(deploy)).toContain("Blocked by a poise guard: deploys run from CI.");
			expect(fine.isError).toBe(false);
			expect(getMessageText(fine)).toContain("fine");
		});

		it("are off without a harness and with POISE_GUARDS=0", async () => {
			const command: ToolCallSpec = ["bash", { command: "echo git commit --no-verify" }];
			const bare = await start();
			expect((await run(bare.harness, [command]))[0].isError).toBe(false);
			const off = await start({
				files: { "docs/exec-plans/active/": "" },
				extension: { env: { POISE_GUARDS: "0" } },
			});
			expect((await run(off.harness, [command]))[0].isError).toBe(false);
		});
	});

	describe("post-write checks", () => {
		const node = (script: string, ...args: string[]) => [process.execPath, "-e", script, ...args];
		const failing = {
			name: "lint",
			extensions: [".py"],
			command: node(
				"console.log('LINT ' + process.argv[1] + ' REMEDIATION: use the logger'); process.exit(1)",
				"{file}",
			),
		};

		it("append what failed to the result and say nothing when all pass", async () => {
			const { harness, dir } = await start({
				files: { "docs/exec-plans/active/work.md": PLAN },
				config: {
					checks: [
						{ name: "passes", command: node("console.log('all fine')") },
						failing,
						{ name: "only-ts", extensions: [".ts"], command: node("process.exit(1)") },
					],
				},
			});
			const [source, other, doc] = await run(harness, [write("src/a.py"), write("src/b.rs"), write("docs/a.py")]);
			expect(source.isError).toBe(false);
			const text = getMessageText(source);
			expect(text).toContain("[poise] checks failed for src/a.py:");
			expect(text).toContain(`lint (exit 1):\nLINT ${join(dir, "src/a.py")} REMEDIATION: use the logger`);
			expect(text).not.toContain("all fine");
			expect(text).not.toContain("only-ts");
			expect(getMessageText(other)).not.toContain("[poise]");
			expect(getMessageText(doc)).not.toContain("[poise]");
		});

		it("tell the model when a check changed the file", async () => {
			const { harness, dir } = await start({
				files: { "docs/exec-plans/active/work.md": PLAN },
				config: {
					checks: [
						{
							name: "format",
							command: node("require('fs').appendFileSync(process.argv[1], '# formatted\\n')", "{file}"),
						},
					],
				},
			});
			const [result] = await run(harness, [write("a.py", "x = 1\n")]);
			expect(getMessageText(result)).toContain(
				"[poise] A check reformatted a.py. Read it again before the next edit.",
			);
			expect(getMessageText(result)).not.toContain("checks failed");
			expect(readFileSync(join(dir, "a.py"), "utf8")).toBe("x = 1\n# formatted\n");
		});

		it("report a command that cannot run or runs too long, and are off with POISE_CHECKS=0", async () => {
			const files = { "docs/exec-plans/active/work.md": PLAN };
			const checks = [
				{ name: "missing", command: ["pi-poise-no-such-command", "{file}"] },
				{ name: "slow", command: node("setTimeout(() => {}, 30000)") },
			];
			const { harness } = await start({ files, config: { checks, checkTimeoutMs: 200 } });
			const text = getMessageText((await run(harness, [write("a.py")]))[0]);
			expect(text).toContain("missing (exit 1):");
			expect(text).toContain("slow (timed out after 0 s):");

			const off = await start({ files, config: { checks: [failing] }, extension: { env: { POISE_CHECKS: "0" } } });
			expect(getMessageText((await run(off.harness, [write("a.py")]))[0])).not.toContain("[poise]");
		});
	});

	describe("end of a run", () => {
		const reminders = (harness: Harness) =>
			harness.session.messages
				.filter((message) => message.role === "custom" && message.customType === "poise")
				.map((message) => getMessageText(message));

		it("says once that a finished plan waits for its commit", async () => {
			const { harness } = await start({
				files: { "docs/exec-plans/active/done.md": "# Done\n- [x] one\n", "docs/exec-plans/active/open.md": PLAN },
			});
			harness.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
			await harness.session.prompt("one");
			await harness.session.prompt("two");
			expect(reminders(harness)).toEqual([
				expect.stringContaining("[poise] docs/exec-plans/active/done.md has every step ticked. Commit it"),
			]);
			expect(reminders(harness)[0]).not.toContain("open.md");
		});

		it("says once when a session changed many source files and no doc", async () => {
			const files = { "docs/exec-plans/active/work.md": PLAN };
			const docs = { nudge: true, floor: 2 };
			const { harness } = await start({ files, config: { docs } });
			await run(harness, [write("a.py")]);
			expect(reminders(harness)).toEqual([]);
			await run(harness, [write("b.py")]);
			await run(harness, [write("c.py")]);
			expect(reminders(harness)).toEqual([
				expect.stringContaining("This session edited 2 source files and no doc."),
			]);

			const withDoc = await start({ files, config: { docs } });
			await run(withDoc.harness, [write("a.py"), write("b.py"), write("docs/quality.md", "# Quality\n")]);
			expect(reminders(withDoc.harness)).toEqual([]);

			const off = await start({ files, config: { docs }, extension: { env: { POISE_NUDGE_DOCS: "0" } } });
			await run(off.harness, [write("a.py"), write("b.py")]);
			expect(reminders(off.harness)).toEqual([]);
		});
	});

	describe("setup step", () => {
		function kit(): string {
			const dir = tempDir();
			put(dir, { "SKILL.md": "# harness-generator\n" });
			return dir;
		}

		const setupPrompts = (harness: Harness) =>
			getUserTexts(harness).filter((text) => text.includes("Set up the poise harness for this repository."));

		async function startInRepository(options: StartOptions = {}): Promise<Fixture> {
			return start({
				mode: "tui",
				files: { ".git/": "" },
				responses: [fauxAssistantMessage("Here is what I found.")],
				...options,
				extension: { kitDir: kit(), ...options.extension },
			});
		}

		it("starts on its own in a repository without a harness, once", async () => {
			const statePath = join(tempDir(), "state.json");
			const kitDir = kit();
			const { harness, dir, notifications } = await startInRepository({ extension: { statePath, kitDir } });
			await vi.waitFor(() => expect(setupPrompts(harness)).toHaveLength(1));
			expect(setupPrompts(harness)[0]).toContain("pi sent this on its own");
			expect(setupPrompts(harness)[0]).toContain(join(kitDir, "SKILL.md"));
			expect(notifications).toEqual([expect.stringContaining("starting the setup step")]);
			await vi.waitFor(() => expect(harness.getPendingResponseCount()).toBe(0));
			expect(JSON.parse(readFileSync(statePath, "utf8")).initOffered).toHaveProperty(dir);

			// A later start in a repository where it was started before.
			const again = await startInRepository({
				extension: { statePath, kitDir },
				prepare: (repository) =>
					writeFileSync(statePath, JSON.stringify({ initOffered: { [repository]: "2027-01-01T00:00:00.000Z" } })),
			});
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(setupPrompts(again.harness)).toEqual([]);
		});

		it("does not start where it has nothing to do or would be in the way", async () => {
			const quiet = async (options: StartOptions) => {
				const fixture = await startInRepository(options);
				await new Promise((resolve) => setTimeout(resolve, 20));
				expect(setupPrompts(fixture.harness)).toEqual([]);
				expect(fixture.harness.getPendingResponseCount()).toBe(1);
			};
			await quiet({ mode: "print" });
			await quiet({ mode: "rpc" });
			await quiet({ files: {} });
			await quiet({ files: { ".git/": "", "docs/exec-plans/active/": "" } });
			await quiet({ config: { autoInit: "off" } });
			await quiet({ extension: { env: { POISE_AUTO_INIT: "0" } } });
			await quiet({ extension: { env: { POISE: "0" } } });
			await quiet({ extension: { startedWithPrompt: () => true } });
			await quiet({ extension: { kitDir: tempDir() } });
		});

		it("does not start in a session that already has messages", async () => {
			const sessionManager = SessionManager.inMemory();
			const first = await start({ sessionManager, files: { ".git/": "" } });
			first.harness.setResponses([fauxAssistantMessage("ok")]);
			await first.harness.session.prompt("hello");
			const resumed = await startInRepository({ sessionManager });
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(setupPrompts(resumed.harness)).toEqual([]);
		});

		it("asks first when autoInit is ask", async () => {
			const statePath = join(tempDir(), "state.json");
			const ask = { autoInit: "ask" as const };
			const later = await startInRepository({ config: ask, select: "Not now", extension: { statePath } });
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(setupPrompts(later.harness)).toEqual([]);
			expect(existsSync(statePath)).toBe(false);

			const never = await startInRepository({
				config: ask,
				select: "Not for this repository",
				extension: { statePath },
			});
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(setupPrompts(never.harness)).toEqual([]);
			expect(JSON.parse(readFileSync(statePath, "utf8")).initOffered).toHaveProperty(never.dir);

			const now = await startInRepository({ config: ask, select: "Set it up now" });
			await vi.waitFor(() => expect(setupPrompts(now.harness)).toHaveLength(1));
		});
	});

	describe("/poise", () => {
		it("shows the state of the harness", async () => {
			const bare = await start();
			await bare.harness.session.prompt("/poise");
			expect(bare.notifications).toEqual(["No poise harness in this project. /poise init sets one up."]);

			const { harness, notifications } = await start({
				files: { "docs/exec-plans/active/work.md": PLAN },
				config: { checks: [{ name: "ruff", command: ["ruff"] }], errors: ["poise.json: plan must be an object"] },
			});
			notifications.length = 0;
			await harness.session.prompt("/poise status");
			expect(notifications).toHaveLength(1);
			expect(notifications[0]).toContain("poise is on.");
			expect(notifications[0]).toContain("Harness ./: work.md (1/2 steps)");
			expect(notifications[0]).toContain("plan gate on (more than 2 source files need a plan)");
			expect(notifications[0]).toContain("Checks on: ruff.");
			expect(notifications[0]).toContain("Config problem: poise.json: plan must be an object");
			await harness.session.prompt("/poise off");
			expect(notifications.at(-1)).toContain("poise is off for this session");
			await harness.session.prompt("/poise nonsense");
			expect(notifications.at(-1)).toContain("Usage: /poise [status|init|upgrade|plan|sync|on|off]");
		});

		it("starts the setup, upgrade, plan and audit steps", async () => {
			const kitDir = tempDir();
			put(kitDir, { "SKILL.md": "# harness-generator\n" });
			const bare = await start({ extension: { kitDir } });
			bare.harness.setResponses([fauxAssistantMessage("ok")]);
			await bare.harness.session.prompt("/poise init");
			await vi.waitFor(() => expect(bare.harness.getPendingResponseCount()).toBe(0));
			expect(getUserTexts(bare.harness)[0]).toContain("Set up the poise harness for this repository.");
			expect(getUserTexts(bare.harness)[0]).not.toContain("pi sent this on its own");
			await bare.harness.session.prompt("/poise plan add login");
			expect(bare.notifications.at(-1)).toBe("No poise harness in this project. /poise init sets one up.");

			const { harness, notifications } = await start({
				extension: { kitDir },
				files: { "docs/exec-plans/active/": "" },
			});
			harness.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
			await harness.session.prompt("/poise init");
			expect(notifications.at(-1)).toContain("already has a poise harness");
			await harness.session.prompt("/poise plan");
			expect(notifications.at(-1)).toBe("Usage: /poise plan <task>");
			await harness.session.prompt("/poise plan Refactor the login flow across the whole codebase");
			await vi.waitFor(() => expect(harness.getPendingResponseCount()).toBe(2));
			await harness.session.prompt("/poise sync the auth docs");
			await vi.waitFor(() => expect(harness.getPendingResponseCount()).toBe(1));
			await harness.session.prompt("/poise upgrade");
			await vi.waitFor(() => expect(harness.getPendingResponseCount()).toBe(0));
			const [plan, sync, upgrade] = getUserTexts(harness);
			expect(plan).toContain("Create an execution plan before implementing this task: Refactor the login flow");
			expect(sync).toContain("Audit the docs for drift.");
			expect(sync).toContain("Additional focus: the auth docs");
			expect(upgrade).toContain("follow Phase U");
			expect(upgrade).not.toContain(".pi/extensions/harness.ts");
			// The plan step asks for the plan itself: no separate reminder on top.
			expect(harness.session.messages.some((message) => message.role === "custom")).toBe(false);

			const legacy = await start({
				extension: { kitDir },
				files: { "docs/exec-plans/active/": "", ".pi/extensions/harness.ts": "// poise" },
			});
			legacy.harness.setResponses([fauxAssistantMessage("ok")]);
			await legacy.harness.session.prompt("/poise upgrade");
			await vi.waitFor(() => expect(legacy.harness.getPendingResponseCount()).toBe(0));
			expect(getUserTexts(legacy.harness)[0]).toContain("Port its checks and command patterns to .pi/poise.json");
		});
	});
});
