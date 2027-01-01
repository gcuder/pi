// The poise kit's plan gate, nudges and the two linter templates, as they run in a harnessed repository.

import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hasPython, type RunOptions, type Workspace, workspace } from "./support.ts";

const PLAN_SCRIPTS = ["_okf.py", "_plans.py", "require_plan.py", "nudge_plan.py", "nudge_docs.py"];
const LINT_SCRIPTS = ["check_architecture.py", "check_style.py"];
const PLAN = "# Plan\n\n- [ ] first\n";

describe.skipIf(!hasPython)("poise kit: plan gate, nudges and linters", () => {
	/** The edit-time gate for one file of one session: the script's exit status. */
	function edit(w: Workspace, session: string, path: string, options: RunOptions = {}) {
		const payload = JSON.stringify({ session_id: session, tool_input: { file_path: path } });
		return w.py(["scripts/require_plan.py", "--pretooluse"], { input: payload, ...options });
	}

	it("the edit gate blocks the third source file; counted files stay editable and a blocked attempt is not counted", async () => {
		const w = await workspace(PLAN_SCRIPTS);
		const session = randomUUID();
		expect(edit(w, session, "src/a.py").status).toBe(0);
		expect(edit(w, session, join(w.root, "src/b.ts")).status).toBe(0);
		const blocked = edit(w, session, "src/c.go");
		expect(blocked.status).toBe(2);
		expect(blocked.stderr).toMatch(/POISE PLAN GATE/);
		expect(blocked.stderr).toMatch(/docs\/exec-plans\/active\/<slug>\.md/);
		// Still the same two files: editing them again is a two-file change.
		expect(edit(w, session, "src/a.py").status).toBe(0);
		expect(edit(w, session, "src/d.rs").status).toBe(2);
		expect(edit(w, randomUUID(), "src/c.go").status, "another session has its own count").toBe(0);
		expect(edit(w, session, "src/c.go", { env: { POISE_GATE: "0" } }).status).toBe(0);
	});

	it("only the harness docs/ is exempt: a docs directory elsewhere in the path is source", async () => {
		// The harness sits below a directory named docs, as a checkout in ~/docs would.
		const w = await workspace(PLAN_SCRIPTS, {}, { harness: "docs/checkout" });
		const session = randomUUID();
		for (const path of ["docs/notes.py", "docs/exec-plans/active/plan.md", "config.json", "README.md"]) {
			expect(edit(w, session, path).status, path).toBe(0);
		}
		expect(edit(w, session, "src/docs/a.py").status).toBe(0);
		expect(edit(w, session, join(w.root, "src/docs/b.py")).status).toBe(0);
		expect(edit(w, session, "src/docs/c.py").status, "src/docs/ is source, and so is everything below ~/docs").toBe(
			2,
		);
		expect(edit(w, session, "../outside.py").status, "files outside the harness are not its business").toBe(0);
	});

	it("a plan opens the gate only once it has steps; steps in code samples and comments do not count", async () => {
		const w = await workspace(PLAN_SCRIPTS);
		const third = () => {
			const session = randomUUID();
			edit(w, session, "a.py");
			edit(w, session, "b.py");
			return edit(w, session, "c.py").status;
		};
		await w.put("docs/exec-plans/active/draft.md", "# Draft\n\n<!-- - [ ] example -->\n```md\n- [ ] sample\n```\n");
		expect(third(), "a draft without steps is not a plan").toBe(2);
		await w.put("docs/exec-plans/active/draft.md", PLAN);
		expect(third()).toBe(0);
	});

	it("the gate finds the plans from a subdirectory and does not need an environment variable", async () => {
		const w = await workspace(PLAN_SCRIPTS);
		await w.put("docs/exec-plans/active/plan.md", PLAN);
		await mkdir(join(w.root, "src/deep"), { recursive: true });
		const session = randomUUID();
		const cwd = join(w.root, "src/deep");
		for (const name of ["a.py", "b.py", "c.py"]) {
			const result = w.py([join(w.root, "scripts/require_plan.py"), "--pretooluse"], {
				cwd,
				input: JSON.stringify({ session_id: session, tool_input: { file_path: join(cwd, name) } }),
			});
			expect(result.status, result.stderr).toBe(0);
		}
	});

	it("the commit gate counts staged source files, and lets a merge commit through", async () => {
		const w = await workspace(PLAN_SCRIPTS);
		const staged = (env = {}) => w.py(["scripts/require_plan.py", "--staged"], { env });
		// The harness scripts are source too: they are committed first, as the generator's handoff does.
		w.git("add", "-A");
		w.git("commit", "-q", "-m", "add harness");
		for (const name of ["a.py", "b.py", "docs/c.py", "notes.md"]) await w.put(name, "x = 1\n");
		w.git("add", "-A");
		expect(staged().status, "two source files and docs need no plan").toBe(0);
		await w.put("c.py", "x = 1\n");
		w.git("add", "-A");
		const blocked = staged();
		expect(blocked.status).toBe(1);
		expect(blocked.stderr).toMatch(/POISE PLAN GATE/);
		expect(staged({ POISE_GATE: "0" }).status).toBe(0);
		await w.put("docs/exec-plans/active/plan.md", PLAN);
		expect(staged().status, "a plan opens the gate").toBe(0);

		// The same staged files while a merge is being finished.
		const m = await workspace(PLAN_SCRIPTS);
		await m.put("base.txt", "base\n");
		m.git("add", "-A");
		m.git("commit", "-q", "-m", "base");
		m.git("checkout", "-q", "-b", "feature");
		for (const name of ["a.py", "b.py", "c.py"]) await m.put(name, "x = 1\n");
		await m.put("base.txt", "feature\n");
		m.git("add", "-A");
		m.git("-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "feature");
		m.git("checkout", "-q", "main");
		await m.put("base.txt", "main\n");
		m.git("commit", "-q", "-am", "main");
		m.git("merge", "feature");
		await m.put("base.txt", "merged\n");
		m.git("add", "-A");
		expect(m.git("status").stdout).toMatch(/All conflicts fixed|merging/i);
		expect(
			m.py(["scripts/require_plan.py", "--staged"]).status,
			"merged files were planned where they were written",
		).toBe(0);
	});

	it("the plan nudge reads the prompt only, and the docs nudge describes the branch", async () => {
		const w = await workspace(PLAN_SCRIPTS);
		const nudge = (payload: Record<string, string>) =>
			w.py(["scripts/nudge_plan.py"], { input: JSON.stringify(payload) }).stdout;
		expect(nudge({ prompt: "Refactor the session handling across the whole codebase" })).toMatch(/looks multi-step/);
		// An envelope without a prompt carries paths and ids that look like file references.
		expect(nudge({ transcript_path: "/x/a.json", cwd: "/y/b.py", hook: "refactor.ts across all files c.md" })).toBe(
			"",
		);

		await w.put("README.md", "x\n");
		w.git("add", "-A");
		w.git("commit", "-q", "-m", "init");
		for (const name of ["a.py", "b.py", "c.ts", "d.go"]) await w.put(`src/${name}`, "x\n");
		const docs = () => w.py(["scripts/nudge_docs.py"]).stdout;
		expect(docs(), "untracked files count").toMatch(/this branch changes 4 source files/);
		await w.put("docs/quality.md", "# Quality\n");
		expect(docs(), "a doc change silences it").toBe("");
	});

	it("the architecture check finds layers inside a package, from absolute paths and dotted imports", async () => {
		const w = await workspace(LINT_SCRIPTS);
		const check = (...files: string[]) => w.py(["scripts/check_architecture.py", ...files]);
		await w.put("src/app/primitive/model.py", "from app.service.users import load\n");
		await w.put("src/app/primitive/fine.py", "import os\nfrom app.core import config\nfrom . import helpers\n");
		await w.put("src/app/service/users.py", "from app.primitive import model\nfrom ..primitive import fine\n");
		await w.put(
			"src/app/service/storage.py",
			"from google.cloud.storage import Client\nimport forbidden_sdk.client\n",
		);
		await w.put("src/app/service/relative.py", "from .. import primitive\n");

		const upward = check(join(w.root, "src/app/primitive/model.py"));
		expect(upward.status).toBe(1);
		expect(upward.stdout).toMatch(/'primitive\/' imports from 'service\/' \(downstream\)/);
		expect(upward.stdout).toMatch(/REMEDIATION/);
		expect(check("src/app/primitive/fine.py").status).toBe(0);
		expect(check("src/app/service/users.py", "src/app/service/relative.py").status).toBe(0);

		const packages = check("src/app/service/storage.py");
		expect(packages.stdout).toMatch(/'google\.cloud\.storage' used in layer 'service'/);
		expect(packages.stdout).toMatch(/Forbidden import: 'forbidden_sdk'/);

		const whole = check();
		expect(whole.status).toBe(1);
		expect(whole.stdout).toMatch(/3 violation\(s\)/);
	});

	it("a directory above the harness that is named like a layer does not move every file into it", async () => {
		const w = await workspace(LINT_SCRIPTS, {}, { harness: "service/checkout" });
		await w.put("primitive/a.py", "from service import b\n");
		await w.put("primitive/b.py", "import os\n");
		const upward = w.py(["scripts/check_architecture.py", join(w.root, "primitive/a.py")]);
		expect(upward.stdout).toMatch(/'primitive\/' imports from 'service\/'/);
		expect(w.py(["scripts/check_architecture.py", join(w.root, "primitive/b.py")]).status).toBe(0);
	});

	it("the checkers skip the same files when named as when scanning, and do not claim to have checked other languages", async () => {
		const w = await workspace(LINT_SCRIPTS);
		await w.put("tests/test_x.py", 'import forbidden_sdk\nprint("fine in tests")\n');
		await w.put("web/app.ts", 'console.log("x")\n');
		const named = w.py(["scripts/check_architecture.py", "tests/test_x.py", "web/app.ts"]);
		expect(named.status).toBe(0);
		expect(named.stdout).toMatch(/nothing to check/);
		expect(named.stdout).not.toMatch(/passed/);
		expect(w.py(["scripts/check_architecture.py"]).status).toBe(0);
		expect(w.py(["scripts/check_style.py", "tests/test_x.py"]).stdout).toMatch(/passed \(0 files\)/);
	});

	it("style rules match their glob at any depth, and the size and logging checks report a remediation", async () => {
		const naming = `{"glob": "schemas/**/*.py", "symbol_regex": r"^[A-Z]\\w*Schema$", "check": "class", "hint": "Schema classes end with Schema."},`;
		const component = `{"glob": "routers/*.py", "required": r"router\\s*=", "hint": "Router modules define router."},`;
		const w = await workspace(LINT_SCRIPTS, {
			NAMING_RULES_LIST: naming,
			COMPONENT_RULES_LIST: component,
			MAX_FILE_LINES: "5",
		});
		const style = (...files: string[]) => w.py(["scripts/check_style.py", ...files]).stdout;
		for (const path of [
			"schemas/user.py",
			"schemas/v1/user.py",
			"schemas/v1/deep/user.py",
			"src/app/schemas/user.py",
		]) {
			await w.put(path, "class User:\n    pass\n");
			expect(style(path), path).toMatch(/Class 'User' does not match/);
		}
		await w.put("other/user.py", "class User:\n    pass\n");
		expect(style("other/user.py")).toMatch(/passed/);
		await w.put("src/routers/users.py", "x = 1\n");
		expect(style("src/routers/users.py")).toMatch(/Required pattern missing/);
		await w.put("src/routers/nested/users.py", "x = 1\n");
		expect(style("src/routers/nested/users.py"), "* stays inside one directory").toMatch(/passed/);

		await w.put("src/long.py", "x = 1\n".repeat(6) + 'print("é")\n');
		const long = style(join(w.root, "src/long.py"));
		expect(long).toMatch(/File is 7 lines, ceiling is 5/);
		expect(long).toMatch(/Banned logging call: print\(\)/);
		expect(long).toMatch(/REMEDIATION: use structured logging/);
	});
});
