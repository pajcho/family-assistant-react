# Issue tracker: local markdown in a shared folder

Specs and tickets for this repo are markdown files in a folder outside the repo:

`~/Desktop/Projekti/family-assistant-react-issues/`

It lives outside the checkout so every worktree of this repo (the main checkout and everything under `.claude/worktrees/`) reads and writes the same files. Always use this home-based path, never one relative to the current worktree. The folder is not under git, and cloud sessions cannot see it.

In the paths below, `<tracker>` means that folder.

## Conventions

- One feature per directory: `<tracker>/<feature-slug>/`
- The spec is `<tracker>/<feature-slug>/spec.md`
- Implementation issues are one file per ticket at `<tracker>/<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01`, never a single combined tickets file
- Triage state is a `Status:` line near the top of each issue file (see `triage-labels.md`)
- Comments and conversation history append to the bottom of the file under a `## Comments` heading

## When a skill says "publish to the issue tracker"

Create a new file under `<tracker>/<feature-slug>/` (creating the directory if needed).

## When a skill says "fetch the relevant ticket"

Read the file at the referenced path. The user will normally pass the path or the issue number directly.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a file with one **child** file per ticket.

- **Map**: `<tracker>/<effort>/map.md` (the Notes / Decisions-so-far / Fog body).
- **Child ticket**: `<tracker>/<effort>/issues/NN-<slug>.md`, numbered from `01`, with the question in the body. A `Type:` line records the ticket type (`research`/`prototype`/`grilling`/`task`); a `Status:` line records `claimed`/`resolved`.
- **Blocking**: a `Blocked by: NN, NN` line near the top. A ticket is unblocked when every file it lists is `resolved`.
- **Frontier**: scan `<tracker>/<effort>/issues/` for files that are open, unblocked, and unclaimed; first by number wins.
- **Claim**: set `Status: claimed` and save before any work.
- **Resolve**: append the answer under an `## Answer` heading, set `Status: resolved`, then append a context pointer (gist + link) to the map's Decisions-so-far in `map.md`.
- **Research findings**: write them to `<tracker>/<effort>/research/NN-<slug>.md`, the same name as the ticket file, and link that file from the ticket's `## Answer`. Give each research subagent this path in its prompt. This folder replaces the throwaway `research/<name>` git branch from `/wayfinder`, so research leaves the repo untouched.
