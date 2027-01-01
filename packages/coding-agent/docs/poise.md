# Poise Harness

Pi has [poise](https://github.com/gcuder/poise) built in. Poise gives a repository a harness for coding agents: an `AGENTS.md` with enforced rules, a knowledge base in `docs/`, execution plans in `docs/exec-plans/`, and linters whose messages say how to fix what they found. Pi is the agent's side of it: it keeps the plan in front of the model, holds multi-file work until a plan exists, and runs the repository's checks after every edit.

The support is a built-in extension named `poise`. It does nothing in a project without a harness, except offer to set one up.

## Quick start

Start Pi in a git repository:

```bash
cd my-repo
pi
```

If the repository has no harness, Pi starts the setup step on its own. The agent reads the repository, shows a discovery summary (layer model, restricted packages, style rules, checks) and waits for your confirmation before it writes any file. Answer that you do not want one, or press Escape, and nothing is written.

Pi starts the step once per repository. Start it again later with `/poise init`.

After setup, `/poise` shows what is active:

```text
poise is on.
Harness ./: add-auth.md (2/5 steps)
Plan section on, plan gate on (more than 2 source files need a plan), plan reminder on, docs reminder on.
Checks on: ruff format, ruff check, architecture, style.
Guards on: 3.
```

## What Pi does in a harnessed project

A directory with `docs/exec-plans/` is a harness. Pi looks for one in the project directory, then in the directories above it up to the top of the repository.

| What | Behavior |
|---|---|
| Plan state | The system prompt gets a `poise` section: the active plans with their open steps, or the instruction to write a plan first. Pi sends it once and again only when it changed, for example after a step was ticked. |
| Plan reminder | A prompt that looks like multi-step work, while no plan is active, gets one hidden message asking for a plan before any edit. |
| Plan gate | A session may edit two source files without a plan. `write` and `edit` of a further source file are blocked until `docs/exec-plans/active/` holds a plan with `- [ ]` steps. Files under `docs/` are never blocked, and the two files already edited stay editable. |
| Post-write checks | After a successful `write` or `edit` of a source file, Pi runs the project's checks on that file. What failed is appended to the tool result; a check that passes adds nothing. When a check reformatted the file, the result says so. |
| Command guards | A `bash` or `powershell` command that matches a guard is blocked, with the guard's reason and without repeating the command. |
| End of a run | Pi says once when a plan with every step ticked waits for its commit, and once when the session edited four or more source files and no doc. |

The rules in `AGENTS.md` reach the model as project context, as in every project. The `poise` section adds only what changes while you work: the plan.

A step is a top-level `- [ ]` or `- [x]` line of a plan, outside code blocks and comments. A file without steps is a draft and does not open the gate. The count of files edited without a plan belongs to the session, so it follows `/resume` and `/fork`; start a new session for unrelated work.

## Commands

| Command | What it does |
|---|---|
| `/poise` | Shows the harness, the active plans and which features are on |
| `/poise init` | Starts the setup step for a project without a harness |
| `/poise upgrade` | Upgrades the harness to the poise version shipped with Pi, and moves a project off a generated adapter |
| `/poise plan <task>` | Has the agent write an execution plan for the task and wait for your approval |
| `/poise sync [focus]` | Has the agent audit the docs for drift, read-only |
| `/poise off`, `/poise on` | Turns poise off or back on for the current session |

Setup and upgrade follow the generator kit shipped with Pi in the `poise` directory of the package: `SKILL.md` is the protocol, `scaffold.py` copies the files that are the same in every harness, and `templates/` holds the rest. It is Pi's own edition of the poise generator: for Pi it writes `.pi/poise.json` and no extension. The kit needs Python 3.10 or newer in the repository.

## Configure checks and guards

The project's checks and guards live in `.pi/poise.json`. The setup step writes it; you can edit it by hand. Run `/reload` after a change.

```json
{
  "checks": [
    { "name": "ruff format", "extensions": [".py"], "command": ["ruff", "format", "{file}"] },
    { "name": "ruff check", "extensions": [".py"], "command": ["ruff", "check", "{file}"] },
    { "name": "architecture", "extensions": [".py"], "command": ["python3", "scripts/check_architecture.py", "{file}"] },
    { "name": "style", "command": ["python3", "scripts/check_style.py", "{file}"] }
  ],
  "guards": [
    { "pattern": "\\bterraform\\s+(apply|destroy)\\b", "reason": "infrastructure changes run from CI, see docs/workflows.md" }
  ]
}
```

A check is a command as an argument array, run without a shell from the project directory. `{file}` is the absolute path of the edited file and `{root}` the harness root that owns it. `extensions` limits a check to those file types. Checks run in order, one file at a time, each with a time limit.

A guard is a regular expression over the command text, matched case-insensitively unless `flags` says otherwise, with the reason shown to the model. Two guards are built in: a recursive forced delete of `/`, the home directory or `*`, and `--no-verify` on a git command.

All keys are optional:

| Key | Default | Description |
|---|---|---|
| `checks` | `[]` | Commands run after each `write` and `edit` of a source file |
| `guards` | `[]` | Command patterns to block, in addition to the built-in ones |
| `defaultGuards` | `true` | Whether the two built-in guards apply |
| `plan.gate` | `true` | Whether source edits are blocked without a plan |
| `plan.threshold` | `2` | Number of source files a session may edit without a plan |
| `plan.nudge` | `true` | Whether a multi-step prompt gets the plan reminder |
| `docs.nudge` | `true` | Whether the end-of-run docs reminder is given |
| `docs.floor` | `4` | Number of edited source files from which the docs reminder is given |
| `brief` | `true` | Whether the system prompt gets the `poise` section |
| `sourceExtensions` | common languages | File extensions that count as source |
| `checkTimeoutMs` | `60000` | Time limit of one check |
| `roots` | nearest harness | Harness roots relative to the project directory, for a repository with several |
| `autoInit` | `"auto"` | Global file only: `"auto"` starts the setup step, `"ask"` asks first, `"off"` never starts it |

Pi also reads `poise.json` in the agent directory (`~/.pi/agent/poise.json`) for values that apply to every project. A project value replaces the global one; checks and guards of both apply, the global ones first. `autoInit` is read from the global file only, and `roots` from the project file only.

### Several harnesses in one repository

A repository whose components each have their own `AGENTS.md` and `docs/exec-plans/` lists them:

```json
{ "roots": ["backend", "frontend"] }
```

Each root has its own plans and its own gate count. A file belongs to the innermost root that contains it; files outside every root are left alone.

## Project trust

`.pi/poise.json` names commands, so it is protected by [project trust](security.md#project-trust). Pi asks before it loads a project with that file, and reads the file only for a trusted project. In an untrusted project the plan section, the plan gate, the built-in guards and the reminders still work; the project's checks and guards do not.

The setup step writes files only after you confirm its summary. Pi records the repositories where it started the step in `poise-state.json` in the agent directory.

## Turn it off

| Scope | How |
|---|---|
| One run | `pi --no-poise`, or `POISE=0` in the environment |
| For good | Disable `poise` under Built-in in `pi config`, for the user or for one project, or set `"extensions": ["-builtin:poise"]` in [settings](settings.md#resources) |
| The current session | `/poise off` |
| The automatic setup step | `"autoInit": "off"` in `~/.pi/agent/poise.json`, or `POISE_AUTO_INIT=0` |
| One feature | The matching key in `poise.json`, or `POISE_BRIEF=0`, `POISE_GATE=0`, `POISE_NUDGE_PLAN=0`, `POISE_NUDGE_DOCS=0`, `POISE_CHECKS=0`, `POISE_GUARDS=0` |

`--no-extensions` disables built-in extensions too, so it turns poise off as well.

The setup step starts only in interactive mode, in a new session, at the top of a git repository, and not when you pass a prompt on the command line. Print, JSON and RPC modes never start it.

## Projects with a generated adapter

Repositories harnessed for Pi with the standalone poise skill carry a generated extension, `.pi/extensions/harness.ts`, which runs the same hooks through the repository's scripts. While a trusted project loads it, the built-in support stands down there, so nothing is enforced twice. `/poise upgrade` ports its checks and patterns to `.pi/poise.json` and removes it.

## Limits

Poise guards a workflow. It is not a sandbox.

- The gate and the checks cover the built-in `write` and `edit` tools. A shell command, a custom tool or an MCP tool can change files without passing them. The repository's commit-time gate (`scripts/require_plan.py --staged`, run by its git hooks) covers those changes.
- Guards match the text of a command. A differently spelled command passes.
- Calls made in one model message are checked together: a plan written in the same message as a blocked edit does not unblock that edit. The model repeats the edit in its next message.
- The architecture checker the kit generates reads Python imports. Other languages need their own checker; until then their boundaries are not checked at edit time.

For how Pi limits what tools can reach, see [Run Pi Safely](security.md).
