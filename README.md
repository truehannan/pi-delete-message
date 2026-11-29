# pi-delete-message

A [pi](https://github.com/earendil-works/pi) extension that adds a `/delete-message`
command: delete a message from the session tree **together with the entire
conversation after it** — not just from the model context, but from the session
file on disk.

## What it does

Pi stores a session as an append-only tree of entries (JSONL, linked by
`id`/`parentId`). Built-in navigation (`/tree`) only *moves* within that tree,
and `context_edit` can hide a single entry from the model — but nothing in pi
actually *deletes* history, because `SessionManager` is append-only.

This extension performs real surgery:

1. **Pick a message** (any user / assistant / extension message, from any branch).
2. It computes the message's **entire subtree** — every descendant entry on every
   branch below it: replies, tool results, compactions, summaries, usage records.
3. It **rewrites the session JSONL** without that subtree (atomic temp-file +
   rename, after writing a timestamped backup next to the session file).
4. It **reloads the session in-process** by switching to the same file, and
   restores the exact conversation position: the parent of the deleted message.
5. The model context is rebuilt from the rewritten file, so the deleted
   conversation is gone from history, from the TUI, from `/tree`, from exports —
   and from the LLM context.

```
[user] q1 ── [assistant] a1 ── [user] q2 ── [assistant] a2 ── …
                                └── delete q2 ──►  everything from q2 on is gone;
                                                    the session continues after a1
```

## Usage

In an interactive pi session:

```
/delete-message              # pick a message from a list; confirm; done
/delete-message <entryId>    # delete a specific entry by id
/delete-message last         # delete the latest message (and anything after it)
```

- The picker lists user, assistant and extension messages with previews, ids,
  and an `[other branch]` marker for messages that are not on the active branch.
  It starts at the **latest** message and scrolls up toward older ones, so long
  sessions don't need endless scrolling; the `#N` numbering stays chronological
  (#1 = oldest).
- A confirmation dialog shows how many entries will be removed before anything
  is written.
- Without a UI (`-p` print mode, JSON mode), the picker/confirm are skipped:
  pass an explicit entry id (or `last`). RPC mode supports the dialogs.

## Safety

- **Backups**: before every rewrite, the current session file is copied to
  `<session>.jsonl.<ISO-timestamp>.bak` next to it. Restore = quit pi, copy the
  `.bak` over the `.jsonl`. Old backups accumulate; delete them when you're
  confident. (The `.bak` suffix keeps them out of `/resume`.)
- **Busy sessions are refused**: the command waits for the agent to settle and
  refuses to run while a response, compaction or queued work is active.
- **Orphan-proof**: deletion is a full-subtree operation. Surviving entries whose
  parent would be deleted are impossible by construction, and the plan is
  validated before anything is written. Unparseable lines are preserved verbatim.
- **Reload cancelled**: if another extension's `session_before_switch` handler
  cancels the post-rewrite reload, you are warned loudly to `/resume` before
  continuing (appending to the stale in-memory tree would orphan new entries).
- Micro-race: an idle background cache-warm usage entry appended in the exact
  split-second of the rewrite can be lost (it survives in the backup). This only
  skews session token totals.

## Install

As a pi package (recommended — managed, updatable, no manual copying):

```bash
pi install git:github.com/truehannan/pi-delete-message
```

- Global by default (written to `~/.pi/agent/settings.json`).
- Add `--local` / `-l` to install into the current project's `.pi/settings.json`
  (loads after project trust).
- Update later with `pi update --extensions` (or `pi update git:github.com/truehannan/pi-delete-message`).
- Remove with `pi remove git:github.com/truehannan/pi-delete-message`.

Or the manual way — symlink/clone straight into the extensions directory:

```bash
git clone https://github.com/truehannan/pi-delete-message ~/.pi/agent/extensions/pi-delete-message
# or, project-local:
git clone https://github.com/truehannan/pi-delete-message .pi/extensions/pi-delete-message
```

Try it once without installing anything:

```bash
pi -e git:github.com/truehannan/pi-delete-message
```

Restart pi (or run `/reload`) after installing. No build step and no runtime
dependencies — the extension runs from TypeScript via jiti (`npm install` is
only needed for running the tests).

## Development

```bash
npm install        # dev-only: pi package for tests, typescript
npm test           # 33 tests: core logic + real SessionManager integration + extension harness
npm run typecheck
```

- `src/core.ts` — dependency-free session-file surgery: parse, plan, validate,
  backup, atomic rewrite. Fully unit-tested.
- `src/index.ts` — the pi extension: command registration, picker/confirm UI,
  session reload and leaf restoration.
- `test/integration.test.ts` — rewrites files produced by the real pi
  `SessionManager` and verifies entries, leaf and `buildSessionContext()` after
  reopening with `SessionManager.open()`.
- `test/extension.test.ts` — runs the actual extension module against a fake pi
  context (backed by the real SessionManager) covering the whole command flow,
  including the reload-cancellation and cross-branch edge cases.

## Notes

- Deleting is branch-aware: deleting a message on *another* branch prunes only
  that branch and leaves your current position untouched.
- System messages and tool results are not offered as targets (they carry prompt
  state / tool-call pairing), but they are removed as descendants like everything
  else.
- Session replacement invalidates captured extension contexts by design (same as
  `/resume`). Extensions that hold onto an old `ctx` across async boundaries may
  report errors after a delete-triggered reload — that's a bug in those
  extensions, not in this flow.
