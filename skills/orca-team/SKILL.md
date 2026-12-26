---
name: orca-team
description: torisKR's rules for splitting work across agents in Orca - who does what (Claude, Codex, agy), how many run at once on this 24 GB Mac, what a task spec must say, how results are checked, which tool looks at a running app (emulator, simulator, browser, orca-computer-use), and what "finished" means - plus the Orca command for each Herdr (hc) command, so skills written for Herdr (store-play-deploy, store-appstore-deploy, store-qa) work here. Use together with Orca's orchestration skill whenever you start, brief or check a worker in Orca, are asked to split work or have another agent review something ("코덱스한테 리뷰 맡겨", "나눠서 해줘"), or follow a skill that says hc while $HC_TERMINAL_ID is not set. In Herdr use herdr-orchestration.
---

# Leading agents in Orca, torisKR's way

The commands are in `orca skills get orchestration`: read it first. This adds what Orca does not know.

## How much to split

- Small (a fix, a rename, a config or doc change): do it yourself.
- Moderate (a feature, an integration, a review): you and one worker.
- Complex (several modules, an audit): a task DAG with `--deps`.

## Who does what

| Work | First choice | Else |
|---|---|---|
| planning, UI and structure, specs, app code | codex | claude |
| engine and rendering code, refactors, hard debugging | codex | claude |
| images and game assets (`$imagegen`, `$sprite-gen`) | codex | antigravity |
| review of a change | an agent that did not write it | |

Claude never draws images itself. The owner's standing choice for new Orca workers is `--agent codex --model gpt-6.3-astra`. Keep explicit choices and use Claude for independent review of Codex work. Omit the Astra flag for other agents. Set effort only on request. When an agent is out of quota, give the role to the next one and say so.

## Limits

- At most **3 working agents** on this Mac, you and Herdr's included, and **one** build, simulator, emulator or device test at a time.
- Count before each start: `orca agent list | grep -c '· working$'`. An idle chat does not count. Do not count processes: Orca's own helpers carry the agents' names. Agents in Herdr are not in this list (`hc ls --table`, when Herdr runs).
- Over the limit because of the owner's other sessions: leave the item waiting and tell them the number. They may say to start anyway.
- Start nothing new when `memory_pressure | tail -1` shows under 25% free. Never stop a process you did not start.
- Reuse installed simulators and emulators. Creating one, or downloading a runtime, needs the owner's yes.

## The task spec

Write it to a file and pass `--spec-file`:

```text
# <objective>
Project: <repo>   App folder: <path>
Context: <what it needs to know; result files of the tasks it depends on>
May change: <files or folders>. Nothing else. No push, branch, stash or store upload. Commit only your own paths, by name.
Do not start other agents. If a permission prompt or a hook refuses something, report it; do not work around it.
Done when: <command> passes, and <screen> looks right in <the tool from "Look at the running app">.
Report: files changed, commands run with their results, what was not checked.
```

Two workers never change the same file at once.

## Check, then finish

A report is not proof. Look at `git diff --stat`, run the check yourself, and look at the screenshots. A failed check goes back to the same worker with what failed.

Work in a worktree is finished when its branch is merged into `main`, the tests pass there, it is pushed without force, and the worktree is gone (`orca worktree rm --worktree <selector>`). Stop and tell the owner if the merge or a test fails. Never use `--force` to get rid of unmerged work.

## Look at the running app

Tests and command-line checks come first. Look at the screen for what they cannot show, with the first tool that reaches it:

| What runs | Tool |
|---|---|
| Android app or game | `orca-emulator-android` skill, on the installed emulator |
| iOS app or game | `orca-emulator` skill, on the installed simulator |
| website or web service | Orca's own browser (`orca-cli` skill); `aside-browser` when the page needs the owner's login |
| macOS app, or a window nothing above reaches (Godot, Xcode, Blender, a system dialog of your own app) | `orca-computer-use` skill |

- See what is there first: `orca emulator devices --json`. Use a device nobody else is using, never create one, and leave it running if you found it running. A real phone in that list is the owner's: use it only when the task names it.
- `orca-computer-use` works in the background. Never add `--restore-window`: it takes over the owner's screen and keyboard, so ask first. Name one app and read only its window; never open the owner's messages, mail, password or banking apps.
- With any of these tools: no sending, buying, submitting, deleting or changing account settings, and never answer a permission, trust or approval dialog - Orca's and Neon's included. Report it.
- An action that comes back `unverified` has not been shown to work. Read the screen again before you say it did.
- Keep the screenshot as proof, with the device, screen size and language.

## Herdr skills in Orca

When a skill says `hc` and `$HC_TERMINAL_ID` is not set, use:

| Herdr | Orca |
|---|---|
| `hc run --bg … <agent> "<task>"` | `orca orchestration worker-start --environment local --worktree current --agent <agent> --spec '…'` |
| `hc run --bg … <command>` (emulator, dev server) | `orca terminal create --title <name> --command '<command>'` |
| `hc wait` | end your turn; Orca wakes you |
| `hc send <t> "…"` to a worker | `orca orchestration send --to dispatch:<id> --subject '…' --body '…'` |
| `hc send $HC_TERMINAL_ID …` (a worker's report) | nothing: the worker's own `worker_done` |
| `hc read <t>` | `orca orchestration worker-read --dispatch <id>`, or `orca terminal read --terminal <handle>` |
| `hc ls --table` | `orca orchestration worker-list` and `orca worktree ps` |
| `@@bot …` | `@bot` in a chat, or `orca orchestration send --to bot:<name> --type question` |

The `dag-*` templates, which start agents with every permission already granted, have no counterpart here: workers use the permission mode the owner set in Orca. The `nv-*.mjs` tools under `~/.config/herdr-app/bin` are plain Node scripts and need no change.
