/**
 * Post-write checks: the project's formatters and linters, run on a file right after the model
 * wrote it, with what failed appended to the tool result so the model can fix it in the same turn.
 *
 * The commands come from the project's `poise.json`, which is only read for trusted projects. They
 * run from the project directory in their configured order, one file at a time, holding the file's
 * mutation queue so a formatter and the next edit of the same file do not overlap. A check that
 * passes adds nothing to the result.
 */

import { readFile } from "node:fs/promises";
import type { ExecOptions, ExecResult } from "../../core/exec.ts";
import { withFileMutationQueue } from "../../core/tools/file-mutation-queue.ts";
import type { PoiseCheck } from "./config.ts";
import type { HarnessFile } from "./harness.ts";

export interface RunChecksOptions {
	checks: PoiseCheck[];
	file: HarnessFile;
	/** Directory the commands run in: the project directory. */
	cwd: string;
	timeoutMs: number;
	signal?: AbortSignal;
	exec: (command: string, args: string[], options: ExecOptions) => Promise<ExecResult>;
}

/** Characters of one check's output that reach the model. */
const MAX_CHECK_OUTPUT = 4000;
/** Bytes of output a check may produce before it is stopped. */
const MAX_CHECK_BUFFER = 1024 * 1024;

/** Run the checks that apply to `file`. Returns the report for the model, or undefined when there is nothing to say. */
export async function runChecks(options: RunChecksOptions): Promise<string | undefined> {
	const { file } = options;
	const applicable = options.checks.filter(
		(check) => !check.extensions || check.extensions.some((extension) => file.path.endsWith(extension)),
	);
	if (applicable.length === 0) return undefined;
	return withFileMutationQueue(file.path, async () => {
		const before = await readText(file.path);
		const failures: string[] = [];
		for (const check of applicable) {
			const failure = await runCheck(check, options);
			if (failure) failures.push(failure);
		}
		const path = `${file.root.prefix}${file.relative}`;
		const lines: string[] = [];
		if (failures.length > 0) lines.push(`[poise] checks failed for ${path}:`, ...failures);
		if ((await readText(file.path)) !== before) {
			lines.push(`[poise] A check reformatted ${path}. Read it again before the next edit.`);
		}
		return lines.length > 0 ? lines.join("\n\n") : undefined;
	});
}

async function runCheck(check: PoiseCheck, options: RunChecksOptions): Promise<string | undefined> {
	const [command, ...args] = check.command.map((part) =>
		part.replaceAll("{file}", options.file.path).replaceAll("{root}", options.file.root.dir),
	);
	const result = await options.exec(command, args, {
		cwd: options.cwd,
		signal: options.signal,
		timeout: options.timeoutMs,
		maxBuffer: MAX_CHECK_BUFFER,
	});
	if (result.code === 0) return undefined;
	const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
	const status = options.signal?.aborted
		? "cancelled"
		: result.killed && !result.truncated
			? `timed out after ${Math.round(options.timeoutMs / 1000)} s`
			: `exit ${result.code}`;
	const shown = output.length > MAX_CHECK_OUTPUT ? `${output.slice(0, MAX_CHECK_OUTPUT)}\n[output truncated]` : output;
	return `${check.name} (${status}):\n${shown || "(no output)"}`;
}

async function readText(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch {
		return undefined;
	}
}
