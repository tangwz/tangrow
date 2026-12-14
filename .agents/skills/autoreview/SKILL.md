---
name: autoreview
description: Structured independent code review for Tangrow via the shared OpenClaw autoreview skill.
---

# Auto Review (Tangrow)

Use the canonical [autoreview skill](https://github.com/openclaw/agent-skills/tree/main/skills/autoreview).
Read the complete installed `~/.agents/skills/autoreview/SKILL.md` and the references
it requires before reviewing. If installed at another operator-selected location,
use that installation. This repository entrypoint contains no review implementation.

Run the shared executable from the Tangrow repository root. Follow the repository
checklist and `AGENTS.md` alongside the canonical skill.

The examples use the default POSIX path. The upstream script needs Python 3.10+.
Check `/usr/bin/env python3 --version` in the review shell. If macOS selects
Python 3.9, put an installed compatible Python first on `PATH` for that command.
On Windows use `python` with the canonical script or `scripts/autoreview.ps1`.

## Missing or outdated installation

Review commands never update the shared skill. If installation is authorized
and the skill is missing, run `python3 scripts/install-skills autoreview` from
the [shared checkout](https://github.com/openclaw/agent-skills#shared-autoreview).

For configuration errors on workspace paths containing dots, check that the
shared checkout includes [the upstream fix](https://github.com/openclaw/agent-skills/pull/429).
Compare the installed helper's `--version` with `skills/autoreview/scripts/autoreview --version`
in that checkout. Both print the SHA-256 of the executing script.

Wait for active reviews to finish before an authorized update. **Symlinks**
follow the updated checkout. **Copies** require a separate
[replacement](https://github.com/openclaw/agent-skills/blob/main/docs/RELEASING.md#upgrade-and-rollback)
at the original target. Back up local edits first. Preview with
`python3 scripts/install-skills --mode copy --force --dry-run autoreview`,
preserving any custom `--target`. Omitting `--dry-run` replaces the whole entry.

## Tangrow defaults

Always pass the repository checklist via `--prompt-file .agents/skills/autoreview/review-checklist.md`.
Preserve any explicit user-selected `--engine`, `--model`, `--thinking`,
`--codex-speed`, or `--max-priority`.

Use P0–P2 for routine uncommitted changes.

```bash
"$HOME/.agents/skills/autoreview/scripts/autoreview" \
  --mode local \
  --max-priority P2 \
  --prompt-file .agents/skills/autoreview/review-checklist.md
```

Use P0–P3 for a branch touching licensing, access coordination, packaging,
persistence or draft recovery. Add the relevant context files below.
For a [release](../tangrow-release/SKILL.md), use the previous release tag as
`--base` to avoid reviewing an empty range on `main`.

```bash
"$HOME/.agents/skills/autoreview/scripts/autoreview" \
  --mode branch --base origin/main \
  --max-priority P3 \
  --prompt-file .agents/skills/autoreview/review-checklist.md
```

To include uncommitted changes in a high-risk PR review, pin the merge base.

```bash
merge_base=$(git merge-base HEAD origin/main)
"$HOME/.agents/skills/autoreview/scripts/autoreview" \
  --mode local --base "$merge_base" \
  --max-priority P3 \
  --prompt-file .agents/skills/autoreview/review-checklist.md
```

If the default CLI is unavailable, follow the installed skill's engine selection
rules before launch. Preserve the requested scope and priority. If no route is
available, report that the review could not run. Never switch hosts to retry a
failed review or bypass isolation.

## Supplying unchanged context

The reviewer starts in an empty sandbox. Use `--dataset <path>` for unchanged
files in local mode. In branch or commit mode, use repeatable
`--source-context <path>` for the relevant frozen contracts.

| Touched area | Recommended `--source-context` files |
| --- | --- |
| Licensing, trial, activation, access gating | `docs/ACCESS-CONTRACT.md`, `docs/PURCHASE-ACTIVATION.md`, `src/types.ts` |
| Reporting, cards, knowledge workbench | `docs/REPORTING.md`, `CONTEXT.md`, `src/report-contract.ts`, `src/types.ts` |
| Writing drafts, capture, IME, folders | `docs/DESIGN.md`, `docs/NATIVE-IME-ACCEPTANCE.md`, `src/types.ts` |
| Build flags, release packaging, notices | `scripts/plugin-build.mjs`, `scripts/package.mjs`, `docs/LICENSING.md` |

## Runtime and repository hygiene

- Keep `--output`, `--json-output`, and `--status-output` outside this repository.
- On macOS, do not override `TMPDIR`/`TMP`/`TEMP` to shared `/tmp` or `/var/tmp`
  paths; let Codex preflight use the private temporary directory.
- Do not commit real credentials, signing seeds, or local machine paths; avoid
  naming new test fixtures with credential-matching filenames such as
  `access-token.json` or `device-secret.json`.
- Verify every finding against the actual code and tests before acting. Fix real
  defects and data-loss, security, or licensing risks; decline unlikely low-value
  edge cases with a one-line reason. Never rerun purely for a nicer verdict.
- Keep shared helper fixes upstream in `openclaw/agent-skills`. Do not add
  repository-local helper or test copies.
