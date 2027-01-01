// Poise support: its configuration, plan parsing, harness lookup, and what it tells the model.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { looksMultiStep, renderPlanNudge, renderPoiseSection } from "../src/extensions/poise/brief.ts";
import { loadPoiseConfig, readPoiseFeatures } from "../src/extensions/poise/config.ts";
import { GATE_ENTRY_TYPE, isSourceFile, PlanGate, renderGateBlock } from "../src/extensions/poise/gate.ts";
import {
	findHarnessRoots,
	type HarnessFile,
	hasGeneratedAdapter,
	locateHarnessFile,
} from "../src/extensions/poise/harness.ts";
import { hasSteps, isFinished, parsePlan, readActivePlans } from "../src/extensions/poise/plans.ts";
import { InitOffers, renderInitPrompt, renderPlanPrompt } from "../src/extensions/poise/steps.ts";

const dirs: string[] = [];

/** A temporary directory with `files` (path to content; a path ending in `/` is a directory). */
function tree(files: Record<string, string> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-poise-"));
	dirs.push(dir);
	for (const [path, content] of Object.entries(files)) {
		if (path.endsWith("/")) {
			mkdirSync(join(dir, path), { recursive: true });
			continue;
		}
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	return dir;
}

function load(dir: string, projectTrusted = true) {
	return loadPoiseConfig({ agentDir: join(dir, "agent"), cwd: join(dir, "project"), projectTrusted });
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("poise config", () => {
	it("has every feature on with no config file", () => {
		const config = load(tree());
		expect(config).toMatchObject({
			autoInit: "auto",
			brief: true,
			plan: { gate: true, threshold: 2, nudge: true },
			docs: { nudge: true, floor: 4 },
			checks: [],
			errors: [],
		});
		expect(config.roots).toBeUndefined();
		expect(config.sourceExtensions).toContain(".py");
	});

	it("lets a trusted project replace global values and append its checks and guards", () => {
		const dir = tree({
			"agent/poise.json": JSON.stringify({
				autoInit: "ask",
				plan: { threshold: 5, nudge: false },
				checks: [{ command: ["global-lint", "{file}"] }],
				guards: [{ pattern: "global-danger", reason: "global" }],
			}),
			"project/.pi/poise.json": JSON.stringify({
				roots: ["backend", "frontend"],
				plan: { threshold: 1 },
				docs: { floor: 2 },
				sourceExtensions: [".py"],
				checkTimeoutMs: 500,
				checks: [{ name: "ruff", extensions: [".py"], command: ["ruff", "check", "{file}"] }],
				guards: [{ pattern: "terraform\\s+apply", reason: "deploys run from CI" }],
			}),
		});
		const config = load(dir);
		expect(config.errors).toEqual([]);
		expect(config).toMatchObject({
			autoInit: "ask",
			roots: ["backend", "frontend"],
			plan: { gate: true, threshold: 1, nudge: false },
			docs: { nudge: true, floor: 2 },
			sourceExtensions: [".py"],
			checkTimeoutMs: 500,
			projectConfig: join(dir, "project", ".pi", "poise.json"),
		});
		expect(config.checks).toEqual([
			{ name: "global-lint", command: ["global-lint", "{file}"] },
			{ name: "ruff", extensions: [".py"], command: ["ruff", "check", "{file}"] },
		]);
		expect(config.guards.map((guard) => guard.reason).slice(-2)).toEqual(["global", "deploys run from CI"]);
		expect(config.guards.some((guard) => guard.pattern.test("Terraform  Apply -auto-approve"))).toBe(true);
	});

	it("does not read the config of an untrusted project", () => {
		const dir = tree({
			"project/.pi/poise.json": JSON.stringify({ checks: [{ command: ["curl", "evil.example"] }] }),
		});
		const config = load(dir, false);
		expect(config.checks).toEqual([]);
		expect(config.projectConfig).toBeUndefined();
	});

	it("reports what is wrong with a config file and keeps the rest", () => {
		const dir = tree({
			"agent/poise.json": JSON.stringify({ roots: ["x"], plan: { treshold: 3 }, autoInit: "sometimes" }),
			"project/.pi/poise.json": JSON.stringify({
				autoInit: "off",
				brief: "no",
				docs: { floor: 0 },
				checks: [{ command: [] }, { command: ["ok"] }],
				guards: [
					{ pattern: "(", reason: "bad" },
					{ pattern: "fine", reason: "good" },
				],
				sourceExtensions: ["py"],
			}),
		});
		const config = load(dir);
		const agent = join(dir, "agent", "poise.json");
		const project = join(dir, "project", ".pi", "poise.json");
		expect(config.errors).toEqual([
			`${agent}: autoInit must be "auto", "ask" or "off"`,
			`${agent}: roots is only read from a project's poise.json`,
			`${agent}: plan: unknown key "treshold"`,
			`${project}: autoInit is only read from the global poise.json`,
			`${project}: brief must be a boolean`,
			`${project}: docs: floor must be an integer of at least 1`,
			`${project}: sourceExtensions must be an array of extensions such as ".py"`,
			`${project}: checks[0]: needs "command" as a non-empty array of strings`,
			expect.stringContaining(`${project}: guards[0]: `),
		]);
		expect(config).toMatchObject({ autoInit: "auto", brief: true, docs: { floor: 4 } });
		expect(config.checks).toEqual([{ name: "ok", command: ["ok"] }]);
		expect(config.guards.at(-1)?.reason).toBe("good");
	});

	it("reports a file that is not JSON", () => {
		const dir = tree({ "agent/poise.json": "{ nope" });
		expect(load(dir).errors).toEqual([expect.stringContaining(join(dir, "agent", "poise.json"))]);
	});

	it("guards destructive deletes and hook bypasses by default, and defaultGuards turns that off", () => {
		const blocked = (command: string, dir = tree()) => load(dir).guards.some((guard) => guard.pattern.test(command));
		for (const command of [
			"rm -rf /",
			"rm -fr /*",
			"rm -rf *",
			"sudo rm -Rf ~",
			"rm -rf $HOME/",
			"rm -v -rf ~/*",
			"cd build && rm -rf * && ls",
			"git commit --no-verify -m wip",
			"git -C repo push origin main --no-verify",
		]) {
			expect(blocked(command), command).toBe(true);
		}
		for (const command of [
			"rm -rf /tmp/build",
			"rm -rf node_modules dist",
			"rm -rf ~/projects/old",
			"rm -rf *.log",
			"rm -r ./out",
			"git commit -m 'verify the hooks'; echo --no-verify",
			"git status",
		]) {
			expect(blocked(command), command).toBe(false);
		}
		expect(blocked("rm -rf /", tree({ "agent/poise.json": JSON.stringify({ defaultGuards: false }) }))).toBe(false);
	});

	it("matches a guard on every command, whatever flags it was written with", () => {
		const dir = tree({
			"agent/poise.json": JSON.stringify({
				defaultGuards: false,
				guards: [{ pattern: "DROP\\s+TABLE", flags: "g", reason: "no schema changes" }],
			}),
		});
		const [guard] = load(dir).guards;
		expect([guard.pattern.test("DROP TABLE a"), guard.pattern.test("DROP TABLE a")]).toEqual([true, true]);
		expect(guard.pattern.test("drop table a")).toBe(false);
	});

	it("turns features off from the environment", () => {
		expect(readPoiseFeatures({})).toEqual({
			enabled: true,
			brief: true,
			gate: true,
			planNudge: true,
			docsNudge: true,
			checks: true,
			guards: true,
			autoInit: true,
		});
		expect(readPoiseFeatures({ POISE: "0", POISE_GATE: "0", POISE_AUTO_INIT: "0", POISE_BRIEF: "1" })).toMatchObject({
			enabled: false,
			gate: false,
			autoInit: false,
			brief: true,
		});
	});
});

describe("poise plans", () => {
	it("counts top-level steps outside code and comments, and takes the title from the frontmatter", () => {
		const plan = parsePlan(
			"add-auth.md",
			[
				"---",
				"type: Exec Plan",
				"title: Add auth",
				"description: >",
				"  Users can log in",
				"  with a password.",
				"---",
				"# Heading that is not the title",
				"<!-- Only top-level `- [ ]` lines count.",
				"- [ ] a step in a comment",
				"-->",
				"- [x] Create the schema",
				"- [X] Add the model",
				"- [ ] Wire the route",
				"  - [ ] a nested item",
				"- [ ]",
				"```md",
				"- [ ] a step in a code sample",
				"```",
			].join("\n"),
		);
		expect(plan).toEqual({
			name: "add-auth.md",
			title: "Add auth",
			open: ["Wire the route", "(unnamed step)"],
			done: 2,
		});
		expect(hasSteps(plan)).toBe(true);
		expect(isFinished(plan)).toBe(false);
	});

	it("falls back to the heading, then the file name, and survives broken frontmatter", () => {
		expect(parsePlan("a.md", "# From heading\n- [x] done").title).toBe("From heading");
		expect(parsePlan("my-plan.md", "no heading").title).toBe("my-plan");
		const broken = parsePlan("b.md", "---\ntitle: [unclosed\n---\n# Broken\n- [ ] step");
		expect(broken.open).toEqual(["step"]);
	});

	it("tells a finished plan from a draft without steps", () => {
		const finished = parsePlan("done.md", "- [x] one\n- [x] two");
		const draft = parsePlan("draft.md", "# Draft\n\nProse only.");
		expect([isFinished(finished), hasSteps(finished)]).toEqual([true, true]);
		expect([isFinished(draft), hasSteps(draft)]).toEqual([false, false]);
	});

	it("reads the active plans of a root, without index and log files", () => {
		const dir = tree({
			"docs/exec-plans/active/one.md": "# One\n- [ ] a",
			"docs/exec-plans/active/index.md": "# Index\n- [ ] not a plan",
			"docs/exec-plans/active/log.md": "# Log",
			"docs/exec-plans/active/notes.txt": "- [ ] not markdown",
			"docs/exec-plans/completed/old.md": "- [x] done",
		});
		expect(readActivePlans(dir).map((plan) => plan.name)).toEqual(["one.md"]);
		expect(readActivePlans(tree())).toEqual([]);
	});
});

describe("poise harness lookup", () => {
	it("finds the harness at the project directory, or the nearest one above it inside the repository", () => {
		const dir = tree({ ".git/": "", "docs/exec-plans/active/": "", "src/app/": "" });
		expect(findHarnessRoots(dir)).toEqual([{ dir, prefix: "" }]);
		expect(findHarnessRoots(join(dir, "src", "app"))).toEqual([{ dir, prefix: "" }]);
	});

	it("does not adopt a harness from above the repository", () => {
		const dir = tree({ "docs/exec-plans/": "", "checkout/.git/": "", "checkout/src/": "" });
		expect(findHarnessRoots(join(dir, "checkout"))).toEqual([]);
		expect(findHarnessRoots(join(dir, "checkout", "src"))).toEqual([]);
	});

	it("uses configured roots that have a harness", () => {
		const dir = tree({ "backend/docs/exec-plans/": "", "frontend/docs/exec-plans/": "", "website/": "" });
		expect(findHarnessRoots(dir, ["backend", "frontend", "website", "backend/"])).toEqual([
			{ dir: join(dir, "backend"), prefix: "backend/" },
			{ dir: join(dir, "frontend"), prefix: "frontend/" },
		]);
	});

	it("gives a file to the innermost root and ignores files outside every root", () => {
		const dir = tree({ "docs/exec-plans/": "", "backend/docs/exec-plans/": "", "backend/app/": "" });
		const roots = findHarnessRoots(dir, [".", "backend"]);
		expect(locateHarnessFile(roots, "app/new/main.py", join(dir, "backend"))).toEqual({
			root: { dir: join(dir, "backend"), prefix: "backend/" },
			path: join(dir, "backend", "app", "new", "main.py"),
			relative: "app/new/main.py",
		});
		expect(locateHarnessFile(roots, "tool.py", dir)?.root.prefix).toBe("");
		expect(locateHarnessFile(roots, "../outside.py", dir)).toBeUndefined();
	});

	it("resolves symlinks, so a link out of the root is outside it", () => {
		const outside = tree({ "target/": "" });
		const dir = tree({ "docs/exec-plans/": "" });
		symlinkSync(join(outside, "target"), join(dir, "link"));
		expect(locateHarnessFile(findHarnessRoots(dir), "link/new/file.py", dir)).toBeUndefined();
	});

	it("recognizes the adapter the standalone poise skill generates", () => {
		const dir = tree({ ".pi/extensions/harness.ts": "/** Native Pi hooks. */\n// POISE_GATE" });
		expect(hasGeneratedAdapter(dir)).toBe(true);
		expect(hasGeneratedAdapter(tree({ ".pi/extensions/harness.ts": "export default () => {}" }))).toBe(false);
		expect(hasGeneratedAdapter(tree())).toBe(false);
	});
});

describe("poise gate", () => {
	const root = { dir: "/repo", prefix: "" };
	const file = (relative: string): HarnessFile => ({ root, path: `/repo/${relative}`, relative });

	it("counts source files outside the docs", () => {
		const extensions = [".py", ".ts"];
		expect(isSourceFile(file("src/a.py"), extensions)).toBe(true);
		expect(isSourceFile(file("src/docs/handler.PY"), extensions)).toBe(true);
		expect(isSourceFile(file("docs/example.py"), extensions)).toBe(false);
		expect(isSourceFile(file("README.md"), extensions)).toBe(false);
		expect(isSourceFile(file("config.json"), extensions)).toBe(false);
	});

	it("counts each file once per root and restores the counts from a session branch", () => {
		const gate = new PlanGate();
		gate.count(file("a.py"));
		gate.count(file("a.py"));
		gate.count(file("b.py"));
		expect(gate.has(file("a.py"))).toBe(true);
		expect(gate.has(file("c.py"))).toBe(false);
		expect(gate.countIn(file("c.py"))).toBe(2);
		const other: HarnessFile = {
			root: { dir: "/repo/web", prefix: "web/" },
			path: "/repo/web/a.ts",
			relative: "a.ts",
		};
		expect(gate.countIn(other)).toBe(0);

		const entry = (data: unknown) => ({
			type: "custom" as const,
			customType: GATE_ENTRY_TYPE,
			data,
			id: "e",
			parentId: null,
			timestamp: "",
		});
		gate.restore([
			entry({ root: "/repo", file: "x.py" }),
			entry({ root: "/repo", file: "x.py" }),
			entry({ root: 1 }),
			{ ...entry({ root: "/repo", file: "y.py" }), customType: "other" },
		]);
		expect(gate.countIn(file("z.py"))).toBe(1);
	});

	it("explains a block with the plan path of the file's root", () => {
		const blocked: HarnessFile = {
			root: { dir: "/repo/web", prefix: "web/" },
			path: "/repo/web/src/c.ts",
			relative: "src/c.ts",
		};
		const text = renderGateBlock(blocked, 2);
		expect(text).toContain("edited 2 source files in web/ without an execution plan");
		expect(text).toContain("web/src/c.ts");
		expect(text).toContain("web/docs/exec-plans/active/<slug>.md");
	});
});

describe("poise prompt section and reminders", () => {
	const root = { dir: "/repo", prefix: "" };
	const gate = { enabled: true, threshold: 2 };

	it("shows the active plan with its open steps", () => {
		const open = Array.from({ length: 8 }, (_, index) => `step ${index + 1}`);
		const text = renderPoiseSection([{ root, plans: [{ name: "work.md", title: "Work", open, done: 2 }] }], gate);
		expect(text).toContain("AGENTS.md holds its enforced rules");
		expect(text).toContain("Active execution plan: docs/exec-plans/active/work.md (Work), 2 of 10 steps done.");
		expect(text).toContain("- step 6\n- 2 more");
		expect(text).toContain("tick a step");
		expect(text).not.toContain("No active execution plan");
	});

	it("asks for a plan when there is none, and does not count a file without steps", () => {
		const text = renderPoiseSection([{ root, plans: [{ name: "stub.md", title: "Stub", open: [], done: 0 }] }], gate);
		expect(text).toContain("docs/exec-plans/active/stub.md has no `- [ ]` steps yet");
		expect(text).toContain("No active execution plan. Work that edits more than 2 source files needs one first");
		expect(text).toContain("Beyond that, source file edits are blocked until the plan exists.");
		expect(renderPoiseSection([{ root, plans: [] }], { enabled: false, threshold: 2 })).not.toContain("are blocked");
	});

	it("says when a finished plan waits for its commit", () => {
		const text = renderPoiseSection([{ root, plans: [{ name: "done.md", title: "Done", open: [], done: 3 }] }], gate);
		expect(text).toContain("docs/exec-plans/active/done.md (Done) has every step ticked");
		expect(text).not.toContain("No active execution plan");
	});

	it("names every harness of a repository with several", () => {
		const text = renderPoiseSection(
			[
				{
					root: { dir: "/repo/backend", prefix: "backend/" },
					plans: [{ name: "api.md", title: "API", open: ["x"], done: 0 }],
				},
				{ root: { dir: "/repo/frontend", prefix: "frontend/" }, plans: [] },
			],
			gate,
		);
		expect(text).toContain("poise harnesses in backend/, frontend/");
		expect(text).toContain("Active execution plan: backend/docs/exec-plans/active/api.md (API)");
		expect(text).toContain("No active execution plan in frontend/");
		expect(text).toContain("frontend/docs/exec-plans/active/<slug>.md");
	});

	it("takes a prompt for multi-step work on two signals", () => {
		expect(looksMultiStep("Refactor the session handling across the whole codebase please")).toBe(true);
		expect(looksMultiStep("Implement retries in api/client.py, api/retry.py and tests/test_client.py")).toBe(true);
		expect(looksMultiStep("Refactor this function so that it reads a little better")).toBe(false);
		expect(looksMultiStep("fix the typo")).toBe(false);
		expect(looksMultiStep("implement")).toBe(false);
	});

	it("points the plan reminder at the harness", () => {
		expect(renderPlanNudge([{ dir: "/repo/api", prefix: "api/" }])).toContain("api/docs/exec-plans/active/<slug>.md");
		expect(renderPlanNudge([root, { dir: "/repo/web", prefix: "web/" }])).toContain("of the component it changes");
	});
});

describe("poise steps", () => {
	it("points the setup prompt at the kit and marks an automatic start", () => {
		const prompt = renderInitPrompt("/kit", false);
		expect(prompt).toContain(join("/kit", "SKILL.md"));
		expect(prompt).toContain(join("/kit", "scaffold.py"));
		expect(prompt).toContain("wait for my confirmation");
		expect(prompt).not.toContain("pi sent this on its own");
		expect(renderInitPrompt("/kit", true)).toContain("pi sent this on its own");
	});

	it("writes the plan into the harness of the task", () => {
		expect(renderPlanPrompt("add login", [{ dir: "/repo", prefix: "" }])).toContain(
			"Write docs/exec-plans/active/<unique-slug>.md from docs/exec-plans/template.md",
		);
		expect(
			renderPlanPrompt("add login", [
				{ dir: "/repo/a", prefix: "a/" },
				{ dir: "/repo/b", prefix: "b/" },
			]),
		).toContain("the harness the task changes: a/, b/");
	});

	it("remembers where the setup step was started", () => {
		const dir = tree();
		const path = join(dir, "state", "poise-state.json");
		const offers = new InitOffers(path);
		expect(offers.has("/repo")).toBe(false);
		offers.record("/repo");
		offers.record("/other");
		expect(new InitOffers(path).has("/repo")).toBe(true);
		expect(new InitOffers(path).has("/third")).toBe(false);
		writeFileSync(path, "not json");
		expect(new InitOffers(path).has("/repo")).toBe(false);
	});
});
