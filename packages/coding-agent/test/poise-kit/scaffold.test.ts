// The poise kit's scaffold script and the Pi adapter template.

import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { hasPython, kit, render } from "./support.ts";

const MACHINERY = [
	"_okf.py",
	"_plans.py",
	"archive_plans.py",
	"check_okf.py",
	"gc_static.py",
	"migrate_okf.py",
	"require_plan.py",
];
const AGENT_HOOKS = ["capture_plan.py", "nudge_docs.py", "nudge_plan.py", "session_brief.py"];

describe.skipIf(!hasPython)("poise kit: scaffold", () => {
	async function target(files: Record<string, string> = {}) {
		const root = await mkdtemp(join(tmpdir(), "pi poise scaffold ' "));
		onTestFinished(() => rm(root, { recursive: true, force: true }));
		for (const [path, content] of Object.entries(files)) {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), content);
		}
		const scaffold = (...args: string[]) =>
			spawnSync("python3", [join(kit, "scaffold.py"), "--repo", root, "--name", "fixture", ...args], {
				encoding: "utf8",
			});
		const py = (...args: string[]) => spawnSync("python3", args, { cwd: root, encoding: "utf8" });
		const read = (path: string) => readFile(join(root, path), "utf8");
		return { root, scaffold, py, read };
	}

	it("the scaffold writes a conformant bundle and working scripts, with nothing left to fill", async () => {
		const w = await target();
		const result = w.scaffold();
		expect(result.status, result.stderr).toBe(0);
		expect((await readdir(join(w.root, "scripts"))).sort()).toEqual(MACHINERY);
		for (const path of [
			"docs/index.md",
			"docs/exec-plans/template.md",
			"docs/exec-plans/index.md",
			"docs/product-specs/template.md",
			"docs/references/index.md",
			"docs/exec-plans/active/.gitkeep",
			"docs/exec-plans/completed/.gitkeep",
			"docs/decisions/.gitkeep",
		]) {
			await access(join(w.root, path));
		}
		expect(await w.read("scripts/_plans.py")).toMatch(/Shared active-plan helpers for fixture\./);
		expect(await w.read("docs/index.md")).toMatch(/# fixture knowledge base/);
		expect(await w.read(".gitignore")).toBe("docs/.gc-report-*.md\n");
		expect(await w.read(".gitattributes")).toMatch(/docs\/exec-plans\/log\.md merge=union\n/);
		expect(result.stdout).toMatch(/created\s+scripts\/require_plan\.py/);
		expect(result.stdout).toMatch(/Left for the agent.*AGENTS\.md.*scripts\/check_architecture\.py/);
		for (const name of MACHINERY) expect(await w.read(`scripts/${name}`)).not.toMatch(/\{\{[A-Z_]+\}\}/);

		expect(w.py("scripts/check_okf.py", "--write-index").status).toBe(0);
		const conformance = w.py("scripts/check_okf.py", "--fail-on-any");
		expect(conformance.status, conformance.stdout).toBe(0);
		expect(conformance.stdout).toMatch(/conformant/);
		expect(w.py("scripts/require_plan.py", "--staged").status).toBe(0);
		expect(w.py("scripts/gc_static.py").stdout).toMatch(/Total findings: 0/);

		// The index listings were regenerated since, so those files now differ from their templates.
		const again = w.scaffold();
		expect(again.stdout, "a second run writes nothing").not.toMatch(/^(created|updated)/m);
		expect(again.stdout).toMatch(/kept\s+docs\/index\.md/);
	});

	it("the scaffold keeps existing files, and --upgrade refreshes scripts but never docs", async () => {
		const w = await target({
			"scripts/_plans.py": "# an older poise\n",
			"scripts/nudge_plan.py": "# an older hook script\n",
			"scripts/check_architecture.py": "# repo rules\n",
			"docs/index.md": "# Our own index\n",
			"docs/decisions/001-x.md": "---\ntype: Decision\n---\n",
			".gitignore": "node_modules",
		});
		const first = w.scaffold();
		expect(first.stdout).toMatch(/kept\s+scripts\/_plans\.py/);
		expect(first.stdout).toMatch(/kept\s+docs\/index\.md/);
		expect(first.stdout).toMatch(/2 file\(s\) kept as they are/);
		expect(await w.read("scripts/_plans.py")).toBe("# an older poise\n");
		expect(await w.read(".gitignore")).toBe("node_modules\ndocs/.gc-report-*.md\n");
		await expect(
			access(join(w.root, "docs/decisions/.gitkeep")),
			"a directory with files needs no keep file",
		).rejects.toThrow();
		await expect(access(join(w.root, "scripts/session_brief.py")), "hook scripts are opt-in").rejects.toThrow();

		const upgraded = w.scaffold("--upgrade");
		expect(upgraded.stdout).toMatch(/updated\s+scripts\/_plans\.py/);
		expect(upgraded.stdout, "a hook script the repository has is refreshed").toMatch(
			/updated\s+scripts\/nudge_plan\.py/,
		);
		expect(upgraded.stdout).toMatch(/kept\s+docs\/index\.md/);
		expect(await w.read("scripts/_plans.py")).toMatch(/Shared active-plan helpers/);
		expect(await w.read("docs/index.md")).toBe("# Our own index\n");
		expect(await w.read("scripts/check_architecture.py")).toBe("# repo rules\n");
		await expect(access(join(w.root, "scripts/session_brief.py"))).rejects.toThrow();
		expect(await w.read(".gitignore")).toBe("node_modules\ndocs/.gc-report-*.md\n");
	});

	it("--agent-hooks adds the scripts other agents call, and --dry-run writes nothing", async () => {
		const w = await target();
		const dry = w.scaffold("--agent-hooks", "--dry-run");
		expect(dry.stdout).toMatch(/created\s+scripts\/session_brief\.py/);
		expect(dry.stdout).toMatch(/Dry run: nothing was written/);
		expect(await readdir(w.root)).toEqual([]);
		expect(w.scaffold("--agent-hooks").status).toBe(0);
		expect((await readdir(join(w.root, "scripts"))).sort()).toEqual([...MACHINERY, ...AGENT_HOOKS].sort());
		const brief = w.py("scripts/session_brief.py");
		expect(brief.stdout).toMatch(/POISE HARNESS BRIEF/);
		expect(brief.stdout).toMatch(/No active execution plan/);
	});

	it("the scaffold refuses a target that is not a directory", async () => {
		const w = await target({ "file.txt": "x" });
		const result = spawnSync(
			"python3",
			[join(kit, "scaffold.py"), "--repo", join(w.root, "file.txt"), "--name", "x"],
			{ encoding: "utf8" },
		);
		expect(result.status).toBe(2);
		expect(result.stderr).toMatch(/is not a directory/);
	});

	it("the Pi adapter is one JSON file of checks and guards", async () => {
		const checks = [{ name: "ruff check", extensions: [".py"], command: ["ruff", "check", "{file}"] }];
		const guards = [{ pattern: "\\bterraform\\s+apply\\b", reason: "deploys run from CI" }];
		const text = await render(join(kit, "templates/agents/pi/.pi/poise.json.tmpl"), {
			PI_CHECKS_JSON: JSON.stringify(checks),
			PI_GUARDS_JSON: JSON.stringify(guards),
		});
		expect(JSON.parse(text)).toEqual({ checks, guards });
		expect((await readdir(join(kit, "templates/agents/pi"), { recursive: true })).sort()).toEqual([
			".pi",
			".pi/poise.json.tmpl",
			"ADAPTER.md",
		]);
	});

	it("frontmatter with block scalars, quoted commas and nested values survives a rewrite", async () => {
		const w = await target();
		expect(w.scaffold().status).toBe(0);
		const doc = [
			"---",
			"type: Exec Plan",
			'title: "Add: auth"',
			"description: >",
			"  Users can log in",
			"  with a password.  # kept",
			"# a comment",
			'tags: [api, "a, b"]',
			"generated:",
			"  by: human:dev@example.com",
			"  at: 2026-01-31T14:05:00Z",
			"  note: |",
			"    line one",
			"    line two",
			"extra: {a: 1, b: [x, y]}",
			"---",
			"",
			"# Body — with an em dash",
			"",
		].join("\n");
		await mkdir(join(w.root, "docs/exec-plans/active"), { recursive: true });
		await writeFile(join(w.root, "docs/exec-plans/active/plan.md"), doc);
		const code = [
			"import sys, json",
			'sys.path.insert(0, "scripts")',
			"import _okf",
			"from pathlib import Path",
			'path = Path("docs/exec-plans/active/plan.md")',
			"before, _ = _okf.read(path)",
			'assert _okf.update_file(path, status="stable")',
			"after, body = _okf.read(path)",
			"print(json.dumps([before, after, body], ensure_ascii=False))",
		].join("\n");
		const result = w.py("-c", code);
		expect(result.status, result.stderr).toBe(0);
		const [before, after, body] = JSON.parse(result.stdout);
		expect(before.description).toBe("Users can log in with a password.  # kept");
		expect(before.tags).toEqual(["api", "a, b"]);
		expect(before.generated.note).toBe("line one\nline two");
		expect(before.extra).toEqual({ a: "1", b: ["x", "y"] });
		expect(after).toEqual({ ...before, status: "stable" });
		expect(body).toMatch(/# Body — with an em dash/);
		expect(await w.read("docs/exec-plans/active/plan.md")).toMatch(/# Body — with an em dash/);
		expect(w.py("scripts/check_okf.py").stdout.includes("OKF_BAD_FRONTMATTER")).toBe(false);
	});
});
