// The poise kit's OKF scripts: conformance, index listings, plan capture and archival, the gc sweep, migration.

import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { core, hasPython, renderLoosely, type Workspace, workspace } from "./support.ts";

const SCRIPTS = [
	"_okf.py",
	"_plans.py",
	"check_okf.py",
	"archive_plans.py",
	"capture_plan.py",
	"migrate_okf.py",
	"gc_static.py",
	"session_brief.py",
	"nudge_plan.py",
];

describe.skipIf(!hasPython)("poise kit: OKF scripts", () => {
	async function freshBundle(w: Workspace): Promise<void> {
		const values = {
			REPO_NAME: "fixture",
			POISE_VERSION: "1.1.0",
			GENERATED_AT: "2026-01-31T14:05:00Z",
			QUALITY_STALE_AFTER: "2999-01-01T00:00:00Z",
			ONE_LINE_SUMMARY: "Use the approved SDK only.",
			NUMBER: "001",
			TITLE: "Approved SDK",
		};
		const files = {
			"docs/index.md": "docs/index.md.tmpl",
			"docs/architecture.md": "docs/architecture.md.tmpl",
			"docs/conventions.md": "docs/conventions.md.tmpl",
			"docs/workflows.md": "docs/workflows.md.tmpl",
			"docs/quality.md": "docs/quality.md.tmpl",
			"docs/decisions/001-approved-sdk.md": "docs/decisions/ADR-template.md",
			"docs/exec-plans/index.md": "docs/exec-plans/index.md",
			"docs/exec-plans/template.md": "docs/exec-plans/template.md",
			"docs/product-specs/index.md": "docs/product-specs/index.md",
			"docs/product-specs/template.md": "docs/product-specs/template.md",
			"docs/references/index.md": "docs/references/index.md",
		};
		for (const [dest, source] of Object.entries(files))
			await w.put(dest, await renderLoosely(join(core, source), values));
		await mkdir(join(w.root, "docs/exec-plans/active"), { recursive: true });
		await mkdir(join(w.root, "docs/exec-plans/completed"), { recursive: true });
	}

	it("a freshly generated docs/ tree is a conformant OKF bundle", async () => {
		const w = await workspace(SCRIPTS);
		await freshBundle(w);
		const before = w.py(["scripts/check_okf.py", "--fail-on-any"]);
		expect(before.status).toBe(1);
		expect(before.stdout).toMatch(/OKF_INDEX_STALE: docs\/index.md/);
		expect(before.stdout).not.toMatch(/OKF_(NO_|BAD_|LEGACY)/);
		w.py(["scripts/check_okf.py", "--write-index"]);
		const after = w.py(["scripts/check_okf.py", "--fail-on-any"]);
		expect(after.status, after.stdout).toBe(0);
		expect(after.stdout).toMatch(/conformant/);
		for (const doc of ["architecture", "conventions", "workflows", "quality", "decisions/001-approved-sdk"]) {
			expect(await w.read(`docs/${doc}.md`), doc).toMatch(/^---\n[\s\S]*\ntags: \[filled-tags\]\n[\s\S]*?\n---\n/);
		}
		const root = await w.read("docs/index.md");
		expect(root).toMatch(/^---\nokf_version: "0.2"\n---/);
		expect(root).toMatch(/- \[Architecture\]\(architecture.md\) — Layer model/);
		expect(root).toMatch(/- \[decisions\/\]\(decisions\/index.md\)/);
		expect(await w.read("docs/references/index.md")).toMatch(
			/^# References[\s\S]*External pointers[\s\S]*<!-- okf:listing -->/,
		);
	});

	it("frontmatter round-trips, keeps unknown keys, and derives trust and staleness per OKF", async () => {
		const w = await workspace(SCRIPTS);
		const out = JSON.parse(
			w.okf(`
text = """---
type: Metric
title: "Revenue: net"
tags: [finance, kpi]
custom_key: keep me
generated:
  by: poise/1.1.0
  at: 2026-01-31T14:05:00Z
verified:
  by: human:dev@example.com
  at: 2026-02-01T00:00:00Z
stale_after: 2000-01-01T00:00:00Z
---

# Body
"""
meta, body = _okf.split(text)
again, body2 = _okf.split(_okf.join(meta, body))
print(json.dumps({
  "same": again == meta and body2 == body,
  "tags": meta["tags"], "custom": meta["custom_key"], "title": meta["title"],
  "events": _okf.verified_events(meta), "tier": _okf.trust_tier(meta),
  "machine": _okf.trust_tier({"verified": [{"by": "ci/1.0", "at": "x"}]}),
  "none": _okf.trust_tier({}), "stale": _okf.is_stale(meta),
  "fresh": _okf.is_stale({"stale_after": "2999-01-01T00:00:00Z"}),
}))`),
		);
		expect(out.same).toBe(true);
		expect(out.tags).toEqual(["finance", "kpi"]);
		expect(out.custom).toBe("keep me");
		expect(out.title).toBe("Revenue: net");
		expect(out.events).toEqual([{ by: "human:dev@example.com", at: "2026-02-01T00:00:00Z" }]);
		expect(out.tier).toBe("human-reviewed");
		expect(out.machine).toBe("machine-confirmed");
		expect(out.none).toBe("unverified");
		expect(out.stale).toBe(true);
		expect(out.fresh).toBe(false);
	});

	it("approved plan is captured as a human-verified draft exec plan", async () => {
		const w = await workspace(SCRIPTS);
		await freshBundle(w);
		w.py(["scripts/check_okf.py", "--write-index"]);
		await w.put(
			"plan-src.md",
			"# Ship the Widget API\n\n## Context\n\nCustomers need widgets.\n\n## Steps\n- [ ] build\n",
		);
		const result = w.py(["scripts/capture_plan.py", "--source", "plan-src.md", "--by", "claude-code/plan-mode"]);
		expect(result.stdout).toMatch(/active plan: docs\/exec-plans\/active\/ship-the-widget-api.md/);
		expect(result.stdout).toMatch(/add `tags: \[\.\.\.\]` to its frontmatter/);
		expect(result.stdout).toMatch(/plan is missing: Summary, Approach, Decisions, Verification\./);
		expect(result.stdout).not.toMatch(/open question/);
		const plan = await w.read("docs/exec-plans/active/ship-the-widget-api.md");
		expect(plan).toMatch(
			/^---\ntype: Exec Plan\ntitle: Ship the Widget API\ndescription: Customers need widgets.\nstatus: draft\n/,
		);
		expect(plan).toMatch(/generated:\n {2}by: claude-code\/plan-mode\n {2}at: \d{4}-\d{2}-\d{2}T/);
		expect(plan).toMatch(/verified:\n {2}- by: human:dev@example.com\n/);
		expect(plan).toMatch(/\n# Ship the Widget API\n/);
		expect(await w.read("docs/exec-plans/index.md")).toMatch(
			/## active\n- \[Ship the Widget API\]\(active\/ship-the-widget-api.md\)/,
		);
		const brief = w.py([
			"-c",
			'import sys; sys.path.insert(0, "scripts"); import _plans; print(_plans.brief_active())',
		]);
		expect(brief.stdout).toMatch(
			/- Ship the Widget API \(docs\/exec-plans\/active\/ship-the-widget-api.md\) — 0\/1 done/,
		);
	});

	it("a decision-first plan passes the section check and counts only top-level steps", async () => {
		const w = await workspace(SCRIPTS);
		await freshBundle(w);
		await w.put(
			"plan-src.md",
			[
				"# Add search",
				"",
				"## Summary",
				"",
				"Users can search posts.",
				"",
				"## Approach",
				"",
				"Postgres full-text index.",
				"",
				"## Decisions",
				"",
				"| Question | Choice | Why | Rejected |",
				"|---|---|---|---|",
				"| Engine | Postgres | in stack | Elastic: new service |",
				"",
				"## Open questions",
				"",
				"<!-- resolve before approval -->",
				"- assumed: English only",
				"- Paginate results?",
				"",
				"## Steps",
				"",
				"- [x] Add index",
				"  - files: `db/schema.sql`",
				"  - done when: migration runs",
				"- [ ] Add endpoint",
				"  - files: `api/search.py`",
				"  - done when: `make test` passes",
				"",
				"## Verification plan",
				"",
				"- `make test`",
				"",
			].join("\n"),
		);
		const result = w.py(["scripts/capture_plan.py", "--source", "plan-src.md"]);
		expect(result.stdout).not.toMatch(/plan is missing/);
		expect(result.stdout).toMatch(/1 open question\(s\) unresolved/);
		const brief = w.py([
			"-c",
			'import sys; sys.path.insert(0, "scripts"); import _plans; print(_plans.brief_active())',
		]);
		expect(brief.stdout).toMatch(/— 1\/2 done\n {4}\[ \] Add endpoint\n?$/);
	});

	it("plan mode gets the template shape; other prompts stay quiet", async () => {
		const w = await workspace(SCRIPTS);
		const planning = w.py(["scripts/nudge_plan.py"], {
			input: JSON.stringify({ permission_mode: "plan", prompt: "fix the typo" }),
		});
		expect(planning.stdout).toMatch(
			/POISE: you are planning\. Write the plan with these sections from docs\/exec-plans\/template\.md: Summary, Context, Scope, Approach, Decisions, Open questions, Changes, Steps, Risks, Verification, Decision log\./,
		);
		const normal = w.py(["scripts/nudge_plan.py"], {
			input: JSON.stringify({ permission_mode: "default", prompt: "fix the typo" }),
		});
		expect(normal.stdout).toBe("");
	});

	it("finished plans are archived as stable with a log entry; legacy plans gain frontmatter", async () => {
		const w = await workspace(SCRIPTS);
		await freshBundle(w);
		w.py(["scripts/check_okf.py", "--write-index"]);
		await w.put(
			"docs/exec-plans/active/okf.md",
			"---\ntype: Exec Plan\ntitle: OKF plan\nstatus: draft\n---\n\n# OKF plan\n- [x] done\n",
		);
		await w.put(
			"docs/exec-plans/active/legacy.md",
			"**Status**: active\n**Created**: 2026-01-02\n\n# Legacy plan\n\n## Steps\n- [x] done\n",
		);
		await w.put("docs/exec-plans/active/pending.md", "---\ntype: Exec Plan\n---\n\n# Pending\n- [x] a\n- [ ] b\n");
		const result = w.py(["scripts/archive_plans.py"]);
		expect(result.stdout).toMatch(/archived completed plan to docs\/exec-plans\/completed\/okf.md/);
		const done = await w.read("docs/exec-plans/completed/okf.md");
		expect(done).toMatch(/status: stable\n/);
		expect(done).toMatch(/completed_at: \d{4}-\d{2}-\d{2}T/);
		const legacy = await w.read("docs/exec-plans/completed/legacy.md");
		expect(legacy).toMatch(/^---\ntype: Exec Plan\ntitle: Legacy plan\n/);
		expect(legacy).not.toMatch(/\*\*Status\*\*/);
		expect(legacy).toMatch(/# Legacy plan\n\n## Steps\n- \[x\] done\n$/);
		expect(await w.read("docs/exec-plans/active/pending.md")).toBeTruthy();
		const log = await w.read("docs/exec-plans/log.md");
		expect(log).toMatch(/^# Exec plan log\n\n## \d{4}-\d{2}-\d{2}\n- \*\*Completion\*\*: \[/);
		expect(log).toMatch(/\[OKF plan\]\(completed\/okf.md\)/);
		expect(await w.read("docs/exec-plans/index.md")).toMatch(
			/## completed\n[\s\S]*\[OKF plan\]\(completed\/okf.md\)/,
		);
		const check = w.py(["scripts/check_okf.py", "--fail-on-any"]);
		expect(check.status, check.stdout).toBe(0);
	});

	it("gc sweep reports expired stale_after and resolves bundle-absolute links", async () => {
		const w = await workspace(SCRIPTS);
		await freshBundle(w);
		await w.put(
			"docs/references/old.md",
			"---\ntype: Reference\ntitle: Old\nstale_after: 2001-01-01T00:00:00Z\n---\n\n# Old\n\n[arch](/architecture.md) [gone](/missing.md)\n",
		);
		w.py(["scripts/check_okf.py", "--write-index"]);
		const result = w.py(["scripts/gc_static.py"]);
		expect(result.status).toBe(0);
		expect(result.stdout).toMatch(/OKF_STALE: docs\/references\/old.md/);
		expect(result.stdout).toMatch(/BROKEN_LINK: docs\/references\/old.md → \/missing.md/);
		expect(result.stdout).not.toMatch(/→ \/architecture.md/);
	});

	it("gc sweep ignores link-shaped text inside code", async () => {
		const w = await workspace(SCRIPTS);
		await freshBundle(w);
		await w.put(
			"docs/references/code.md",
			"---\ntype: Reference\ntitle: Code\n---\n\n# Code\n\n```python\nreturn BUILDERS[body.name](body)\n```\n\nInline `f[x](y)` too. [gone](missing.md)\n",
		);
		w.py(["scripts/check_okf.py", "--write-index"]);
		const result = w.py(["scripts/gc_static.py"]);
		expect(result.status).toBe(0);
		expect(result.stdout).toMatch(/BROKEN_LINK: docs\/references\/code.md → missing.md/);
		expect(result.stdout).not.toMatch(/→ body/);
		expect(result.stdout).not.toMatch(/→ y/);
	});

	it("index regeneration keeps the hand-written intro above the listing marker", async () => {
		const w = await workspace(SCRIPTS);
		await freshBundle(w);
		await w.put(
			"docs/product-specs/index.md",
			"# Product Specs\n\nOur custom intro.\n\n<!-- okf:listing -->\n\nstale listing\n",
		);
		await w.put(
			"docs/product-specs/widgets.md",
			"---\ntype: Product Spec\ntitle: Widgets\ndescription: Widget CRUD.\n---\n\n# Widgets\n",
		);
		w.py(["scripts/check_okf.py", "--write-index"]);
		const index = await w.read("docs/product-specs/index.md");
		expect(index).toMatch(/^# Product Specs\n\nOur custom intro.\n\n<!-- okf:listing -->\n\n## Files\n/);
		expect(index).toMatch(/- \[Widgets\]\(widgets.md\) — Widget CRUD./);
		expect(index).not.toMatch(/stale listing/);
	});

	it("the commit that ticks the last box carries the move, the log entry and the index line", async () => {
		const w = await workspace(SCRIPTS);
		await freshBundle(w);
		await w.put(
			"docs/exec-plans/active/done.md",
			"---\ntype: Exec Plan\ntitle: Done\nstatus: draft\n---\n\n# Done\n- [ ] step\n",
		);
		w.py(["scripts/check_okf.py", "--write-index"]);
		w.git("add", "-A");
		w.git("commit", "-qm", "docs");
		await w.put(
			"docs/exec-plans/active/done.md",
			"---\ntype: Exec Plan\ntitle: Done\nstatus: draft\n---\n\n# Done\n- [x] step\n",
		);
		const result = w.py(["scripts/archive_plans.py", "--stage"]);
		expect(result.status, result.stderr).toBe(0);
		const staged = w.git("diff", "--cached", "--name-status", "--no-renames").stdout;
		expect(staged).toMatch(/D\tdocs\/exec-plans\/active\/done.md/);
		expect(staged).toMatch(/A\tdocs\/exec-plans\/completed\/done.md/);
		expect(staged).toMatch(/M\tdocs\/exec-plans\/index.md/);
		expect(staged).toMatch(/A\tdocs\/exec-plans\/log.md|M\tdocs\/exec-plans\/log.md/);
		expect(w.git("diff", "--name-only").stdout).toBe("");
		expect(w.git("ls-files", "--others", "--exclude-standard", "docs/exec-plans").stdout).toBe("");
	});

	it("staging picks up a plan move left uncommitted, so the index never links to a missing file", async () => {
		const w = await workspace(SCRIPTS);
		await freshBundle(w);
		w.py(["scripts/check_okf.py", "--write-index"]);
		w.git("add", "-A");
		w.git("commit", "-qm", "docs");
		await w.put(
			"docs/exec-plans/completed/left.md",
			"---\ntype: Exec Plan\ntitle: Left\nstatus: stable\n---\n\n# Left\n",
		);
		w.py(["scripts/archive_plans.py", "--stage"]);
		const staged = w.git("diff", "--cached", "--name-only").stdout;
		expect(staged).toMatch(/docs\/exec-plans\/completed\/left.md/);
		expect(staged).toMatch(/docs\/exec-plans\/index.md/);
	});

	it("archiving never overwrites a completed plan with the same name", async () => {
		const w = await workspace(SCRIPTS);
		await freshBundle(w);
		await w.put("docs/exec-plans/active/same.md", "# New\n- [x] done\n");
		await w.put("docs/exec-plans/completed/same.md", "# Historical\n");
		const result = w.py(["scripts/archive_plans.py"]);
		expect(result.stdout).toMatch(/both plans were preserved/);
		expect(await w.read("docs/exec-plans/completed/same.md")).toBe("# Historical\n");
		expect(await w.read("docs/exec-plans/active/same.md")).toBeTruthy();
	});

	it("--check names a finished plan and moves nothing", async () => {
		const w = await workspace(SCRIPTS);
		await freshBundle(w);
		await w.put("docs/exec-plans/active/done.md", "---\ntype: Exec Plan\ntitle: Done\n---\n\n# Done\n- [x] step\n");
		await w.put(
			"docs/exec-plans/active/open.md",
			"---\ntype: Exec Plan\ntitle: Open\n---\n\n# Open\n- [x] a\n- [ ] b\n",
		);
		const result = w.py(["scripts/archive_plans.py", "--check"]);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/active\/done.md has every box ticked/);
		expect(result.stdout).not.toMatch(/open.md/);
		expect(await w.read("docs/exec-plans/active/done.md")).toBeTruthy();
	});

	it("index listings skip dotfiles such as gitignored gc reports", async () => {
		const w = await workspace(SCRIPTS);
		await freshBundle(w);
		await w.put("docs/.gc-report-2026-10-19.md", "# GC report\n");
		w.py(["scripts/check_okf.py", "--write-index"]);
		expect(await w.read("docs/index.md")).not.toMatch(/gc-report/);
		const after = w.py(["scripts/check_okf.py", "--fail-on-any"]);
		expect(after.status, after.stdout).toBe(0);
	});

	it("session brief reports live findings, not a saved gc report", async () => {
		const w = await workspace(SCRIPTS);
		await freshBundle(w);
		w.py(["scripts/check_okf.py", "--write-index"]);
		await w.put("docs/.gc-report-20261021.md", "## OKF conformance\n- OLD_FINDING: docs/a.md\n");
		const clean = w.py(["scripts/session_brief.py"]);
		expect(clean.status, clean.stderr).toBe(0);
		expect(clean.stdout).not.toMatch(/Doc-gardening|OLD_FINDING/);

		await w.put("docs/exec-plans/active/done.md", "---\ntype: Exec Plan\ntitle: Done\n---\n\n# Done\n- [x] step\n");
		const found = w.py(["scripts/session_brief.py"]);
		expect(found.stdout).toMatch(/Doc-gardening findings \(\d+\)/);
		expect(found.stdout).toMatch(/PLAN_COMPLETE: docs\/exec-plans\/active\/done.md/);
	});

	async function legacyTree(w: Workspace): Promise<void> {
		await w.put("docs/architecture.md", "# Architecture\n\n## Overview\n\nA web app.\n");
		await w.put("docs/quality.md", "# Quality\n\nCurrent state of the codebase.\n");
		await w.put(
			"docs/decisions/001-no-orm.md",
			"# ADR 001: No ORM\n\n**Date**: 2025-05-01\n**Status**: superseded\n\n---\n\n## Context\n\nWe used raw SQL.\n",
		);
		await w.put("docs/exec-plans/README.md", "# Execution Plans\n\nPlans are first-class repository artifacts.\n");
		await w.put(
			"docs/exec-plans/template.md",
			"# <Title>\n\n**Status**: active\n**Created**: <date>\n**Affects**: <modules>\n\n## Goal\n",
		);
		await w.put(
			"docs/exec-plans/active/auth.md",
			"**Status**: active\n**Created**: 2026-03-04\n\n# Add auth\n\n**Affects**: api, db\n\n## Goal\n\nUsers can log in.\n\n## Steps\n- [x] schema\n- [ ] routes\n",
		);
		await w.put(
			"docs/exec-plans/completed/search.md",
			"**Completed**: 2026-02-10\n**Status**: active\n**Created**: 2026-01-20\n\n# Search\n\n## Steps\n- [x] index\n",
		);
		await w.put("docs/product-specs/README.md", "# Product Specs\n\nFeature specifications.\n");
		await w.put("docs/references/README.md", "# References\n\nExternal pointers.\n");
		await w.put("docs/notes/random.md", "# Random notes\n");
		w.git("add", "-A");
		w.git("commit", "-qm", "legacy docs");
	}

	const snapshot = async (root: string) => {
		const out: Record<string, string> = {};
		const walk = async (dir: string) => {
			for (const entry of await readdir(dir, { withFileTypes: true })) {
				const path = join(dir, entry.name);
				if (entry.isDirectory()) await walk(path);
				else out[path.slice(root.length)] = await readFile(path, "utf8");
			}
		};
		await walk(join(root, "docs"));
		return out;
	};

	it("legacy docs migrate to OKF: dry run is read-only, apply is conformant and idempotent", async () => {
		const w = await workspace(SCRIPTS);
		await legacyTree(w);
		const legacyCheck = w.py(["scripts/check_okf.py"]);
		expect(legacyCheck.status).toBe(0);
		expect(legacyCheck.stdout).toMatch(
			/OKF_LEGACY: docs\/exec-plans\/active\/auth.md[^\n]*REMEDIATION: run `make migrate-docs`/,
		);

		const before = await snapshot(w.root);
		const dry = w.py(["scripts/migrate_okf.py"]);
		expect(dry.status, dry.stderr).toBe(0);
		expect(dry.stdout).toMatch(/\+\+\+ b\/docs\/exec-plans\/active\/auth.md/);
		expect(dry.stdout).toMatch(/UNCLASSIFIED: docs\/notes\/random.md/);
		expect(dry.stdout).toMatch(/Dry run — nothing written/);
		expect(await snapshot(w.root)).toEqual(before);

		const applied = w.py(["scripts/migrate_okf.py", "--apply"]);
		expect(applied.status, applied.stderr).toBe(0);
		const plan = await w.read("docs/exec-plans/active/auth.md");
		expect(plan).toMatch(
			/^---\ntype: Exec Plan\ntitle: Add auth\ndescription: Users can log in.\nstatus: draft\naffects:\n {2}- api\n {2}- db\ngenerated:\n {2}by: process:poise-migrate\n {2}at: 2026-03-04T00:00:00Z\n---\n/,
		);
		expect(
			plan.endsWith("# Add auth\n\n## Goal\n\nUsers can log in.\n\n## Steps\n- [x] schema\n- [ ] routes\n"),
		).toBeTruthy();
		expect(plan).not.toMatch(/verified/);
		const done = await w.read("docs/exec-plans/completed/search.md");
		expect(done).toMatch(/status: stable\n/);
		expect(done).toMatch(/completed_at: 2026-02-10T00:00:00Z/);
		const adr = await w.read("docs/decisions/001-no-orm.md");
		expect(adr).toMatch(/decision_status: superseded\nstatus: deprecated\n/);
		expect(adr).toMatch(/at: 2025-05-01T00:00:00Z/);
		expect(await w.read("docs/architecture.md")).toMatch(/^---\ntype: Architecture\n[\s\S]*at: \d{4}-\d{2}-\d{2}T/);
		expect(await w.read("docs/exec-plans/index.md")).toMatch(
			/^# Execution Plans\n\nPlans are first-class repository artifacts.\n\n<!-- okf:listing -->/,
		);
		await expect(stat(join(w.root, "docs/exec-plans/README.md"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(w.git("status", "--short").stdout).toMatch(
			/R[ M] docs\/exec-plans\/README.md -> docs\/exec-plans\/index.md/,
		);
		expect(await w.read("docs/exec-plans/log.md")).toMatch(
			/## 2026-02-10\n- \*\*Completion\*\*: \[Search\]\(completed\/search.md\)/,
		);
		expect(await w.read("docs/index.md")).toMatch(/^---\nokf_version: "0.2"\n---/);

		// Only the unclassified file remains; classify it and the bundle conforms.
		const check = w.py(["scripts/check_okf.py", "--fail-on-any"]);
		expect(check.stdout).toMatch(/OKF_NO_FRONTMATTER: docs\/notes\/random.md/);
		await w.put("docs/notes/random.md", "---\ntype: Note\n---\n\n# Random notes\n");
		w.py(["scripts/check_okf.py", "--write-index"]);
		const final = w.py(["scripts/check_okf.py", "--fail-on-any"]);
		expect(final.status, final.stdout).toBe(0);

		const settled = await snapshot(w.root);
		const again = w.py(["scripts/migrate_okf.py", "--apply"]);
		expect(again.status, again.stderr).toBe(0);
		expect(again.stdout).toMatch(/Migrated 0 concept\(s\), 0 index file\(s\)/);
		expect(await snapshot(w.root)).toEqual(settled);
	});
});
