# Changelog

## [0.2.0]

- The message picker now starts at the **latest** message (newest first) so
  long sessions don't need endless scrolling; numbering stays chronological
  (#1 = oldest).
- Entry-id tab completions also list newest ids first.

## [0.1.0]

- `/delete-message` command: pick a message interactively, or pass an entry id
  or `last`.
- Deletes the message's entire subtree from the session file on disk (history,
  TUI, exports and model context) with a timestamped backup and atomic rewrite.
- Branch-aware position restore after an in-process session reload.
- Refuses to run while the agent is busy; warns loudly if the reload is
  cancelled by another extension.
