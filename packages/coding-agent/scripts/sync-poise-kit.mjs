#!/usr/bin/env node
/**
 * Refresh the poise generator kit shipped with pi (`packages/coding-agent/poise/`) from a checkout
 * of https://github.com/gcuder/poise.
 *
 * The kit is that repository's `poise/` directory, unchanged: `SKILL.md`, `scaffold.py` and
 * `templates/`. `/poise init` and `/poise upgrade` point the agent at it. Only files git tracks
 * are copied; `SOURCE` records the commit they came from.
 *
 * Usage: node packages/coding-agent/scripts/sync-poise-kit.mjs <path to the poise checkout>
 */

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const checkout = process.argv[2];
if (!checkout) {
	console.error("Usage: node packages/coding-agent/scripts/sync-poise-kit.mjs <path to the poise checkout>");
	process.exit(2);
}

const source = resolve(checkout);
const target = resolve(dirname(fileURLToPath(import.meta.url)), "..", "poise");
const git = (...args) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();

if (git("status", "--porcelain", "--", "poise")) {
	console.error(`${source}/poise has uncommitted changes: commit them first, so SOURCE names what was copied.`);
	process.exit(1);
}

const files = git("ls-files", "--", "poise").split("\n").filter(Boolean);
rmSync(target, { recursive: true, force: true });
for (const file of files) {
	const destination = join(target, file.slice("poise/".length));
	mkdirSync(dirname(destination), { recursive: true });
	cpSync(join(source, file), destination);
}
writeFileSync(join(target, "SOURCE"), `https://github.com/gcuder/poise ${git("rev-parse", "HEAD")}\n`);
// This repository ignores `.claude/` and `.opencode/` everywhere; the kit's templates for those agents live in such
// directories and belong in git.
writeFileSync(join(target, ".gitignore"), "!.claude/\n!.opencode/\n");
console.log(`Copied ${files.length} files to ${target}`);
