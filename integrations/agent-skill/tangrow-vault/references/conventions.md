# What the script writes

Files match what the Tangrow plugin writes itself, so its sidebar, capture
timeline, project details and reports pick them up with no extra step.
Folders come from the user's Tangrow settings (`config`); the paths below use
the defaults.

## Where things go

| What | Where | Role (`tangrow_kind`) |
| --- | --- | --- |
| Capture | `00-Inbox/速记 YYYY-MM-DD HHmmss.md` (`Capture …` in an English vault); `(2)`, `(3)` on a clash | `capture` |
| Task | One line at the end of the task overview (`10-Life(Meta)/12-Tasks.md`) | — |
| Project | `20-Project/<name>/<name>.md` | `project` |

PARA folders say where something lives; `tangrow_kind` says what it is;
`tangrow_project` says which project it serves. The script never infers one
from another, and it never writes into the archive or the companion folder.

## Capture

```markdown
---
tangrow_kind: capture
created: 2026-12-08T09:41:07+08:00
tangrow_via: openclaw
tangrow_external_id: tg-5531-88172
---

# 速记 2026-12-08 094107

The message, verbatim.
```

No `tangrow_processed_at`: the capture is pending until the user sorts it in
Tangrow.

## Task line

```markdown
- [ ] Call Zhang San back 📅 2026-12-09 [[Retry and idempotency]] <!-- tangrow-agent:<uuid> -->
```

- Same shape as Tangrow's quick add: text, then `📅` due date, then the
  project or area note link. Tangrow lists the task under the project because
  the line links to the project note.
- The trailing comment is hidden in Tangrow's task views. Its UUID is derived
  from `--id`, which is how a retry finds the line instead of adding it again.
  It is deliberately not `tangrow-capture:`, which Tangrow reserves for tasks
  made from a capture.
- The line is appended to the file in place; nothing already in the note
  changes and the note is never replaced by a new copy. Runs of the script take
  turns through a lock file in the system temporary folder (never in the vault,
  so sync clients and git do not pick it up; `TANGROW_LOCK_DIR` overrides the
  folder; taken over after 30 seconds if a run crashed), so several tasks from
  one message never overwrite each other. If the note changes while the script
  is writing (Obsidian or a sync client saving it), the script starts over, up
  to three times; if it still cannot write, or waits more than 5 seconds for the
  lock, it answers `busy`.
- A due date already written as `📅 YYYY-MM-DD` in `--text` is kept; passing a
  different `--due` as well is refused, so a task never gets two.

## Project

```markdown
---
tangrow_kind: project
tangrow_status: open
created: 2026-12-08T09:41:07+08:00
tangrow_project_type: DIY
tangrow_area: "[[Health]]"
tangrow_via: openclaw
tangrow_external_id: tg-5531-88174
---

# Home network upgrade

Optional description.
```

`tangrow_project_type` and `tangrow_area` appear only when given. An existing
folder with the same name is never reused, except an empty one left by an
interrupted earlier attempt.

## Reading

`context` reads folder listings plus the properties of each project's, area's
and resource's main note (same-name note, then `README`, `index`,
`overview`). It reads no note bodies, skips the archive and companion folders,
and skips entries whose main note has `tangrow_ai: false`.

From Tangrow's `data.json` the script reads only `language`, the folder
settings and `taskOverviewPath`. The rest of that file (license state, and
on some systems an API key) is never parsed or printed.

## Settings

| Variable | Meaning |
| --- | --- |
| `TANGROW_VAULT` | Vault folder (required) |
| `TANGROW_TZ` | The user's IANA time zone, such as `Asia/Shanghai`. Defaults to the machine's |
| `TANGROW_VIA` | Name written to `tangrow_via`, such as `openclaw` or `hermes`. Defaults to `agent` |
| `TANGROW_MODE` | `capture`, `suggest` (default) or `auto` |
| `TANGROW_CONFIG_DIR` | Obsidian's config folder if it is not `.obsidian` |
