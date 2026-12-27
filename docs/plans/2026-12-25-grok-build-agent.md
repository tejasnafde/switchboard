# Grok Build (Cursor) as an agent

Status: waiting for the owner's choice. Nothing is built. GitHub Copilot, the other half of this work, is built and described in `src/main/provider/AGENTS.md`.

## Summary

- **Name:** the vendor now sells Cursor's coding agent as Grok Build. Its ACP page for the Cursor CLI redirects to the Grok Build docs.
- **Finding:** the Cursor CLI's ACP mode cannot keep Switchboard's permission boundary. It edits files inside the project without asking, and no setting makes it ask.
- **Proposal:** use Grok Build's own CLI, `grok agent stdio`, which also speaks ACP. It goes through the ACP adapter we have, so there is no second adapter.
- **Needed first:** the owner's OK to install the `grok-build` Homebrew cask, to check the handshake without an account.

## What was checked in the Cursor CLI

Version 2026.12.23-045d656, started with an empty home folder and no account, plus a reading of its bundled code. No turn has run, so every row but the first is from the code, not from a live chat.

| Need | Result |
|---|---|
| Handshake | Works (run here). Signed out, a new or loaded session answers "Authentication required" |
| Resume | Good enough: `session/load`, which replays the history |
| Models and modes | Good enough: both are config options; modes are agent, plan and ask |
| Stop | Good enough |
| Message during a turn | Queue only: a second prompt cancels the running turn |
| Questions | Arrive as permission requests whose options are all "allow once", so they must be recognised or auto mode would answer them |
| **Permissions** | **Not good enough**, see below |

**Permissions.** In agent mode a write or edit inside the project folder sends no permission request. Only these ask: a shell command outside the allow list, an MCP tool, the web, a path outside the project and a protected file. The code has a switch that would ask for project writes, but no setting reaches it. A hook that answers "ask" makes a card only for shell commands; for any other tool the CLI turns "ask" into a refusal. Hooks load only from the user's, the project's or the organisation's files, so Switchboard could not add a private one as it does for Copilot. A chat in sandbox mode would therefore edit files with no card.

## Options

| | 1. Grok Build CLI (proposed) | 2. Cursor CLI with a deny list | 3. Vendor SDK |
|---|---|---|---|
| Adapter | The ACP adapter we have | The ACP adapter we have | A second adapter |
| Sandbox edits | A card per edit, if its Ask mode works as documented | No edits with the edit tool at all | Not checked |
| Mode change | Not checked | Restarts the agent and loads the session again | Not checked |
| Size of the work | Smallest | Option 1 plus the restart | Largest |
| Main risk | Only its docs were read; it was never run | Edits are refused where the user expects a card | 26 MB, not under an open licence, already ruled out |

**Option 1** rests on these documented features: an Ask mode that asks for everything not already allowed, deny rules that win over allow rules, tool hooks, a plan mode, sign-in with `grok login` or `XAI_API_KEY`. Sources: <https://docs.grok.com/build/cli/headless-scripting> and <https://docs.grok.com/build/features/permissions.md>.

**Option 2** would use a private config folder with an empty allow list, and a deny rule for every write in plan and sandbox. It never gives an agent more than the chat's mode allows.

## Steps for option 1

1. Install the CLI and check, signed out: the handshake, resume, modes, how a permission request looks, and which saved approvals or project files can switch asking off. Stop here if asking can be bypassed and we cannot close the gap.
2. Add the launch config, its permission reader and its tests. Find the binary as `grok` and confirm it by its version output. Never look for `agent`: two different CLIs install a command with that name.
3. Add it everywhere agents are listed: shared lists, picker, icon, accounts and sign-in, usage if the CLI reports it, desktop, web, iOS and Android.
4. Have someone with a plan run the checklist below, on a build of the branch.
5. The owner approves the permission part before any merge.

## Checklists for someone with a paid plan

Use your own computer and your own account. Work in a new folder with one small text file under git, never in a real project. Do not send anyone a token or a login. Report only pass or fail, the CLI version and the exact error text.

### GitHub Copilot (ready to test)

Setup: `npm install -g @github/copilot`, then `copilot --version` (1.0.127 or later), then `copilot login`. Start a build of this branch and add a GitHub Copilot chat in the new folder.

1. The model picker lists your plan's models. Pick one, send "Say hi", and check the reply comes from that model.
2. If that model has an effort setting, change it and send another message.
3. Sandbox: ask it to create `a.txt`. A card appears before the file exists. Press Deny: there is no file.
4. Plan: ask it to create `b.txt`. No file is made.
5. Accept edits: ask it to create `c.txt`, then to run `ls > d.txt`. The first needs no card, the second does.
6. In a terminal, run `copilot` in that folder and approve file writes for good. Then repeat step 3 in a new sandbox chat: the card must still appear.
7. Settings > Accounts and Usage show the same Premium requests number as GitHub's own page.
8. Quit and reopen Switchboard, then ask "What was my first message?".
9. Only if you reach a limit anyway: copy the text the chat shows.
10. On Windows: steps 3, 4 and 6 matter most.

### Grok Build (after it is built)

1. Run `grok login`, start a chat, and check the model list.
2. Steps 3 to 6 and 8 of the Copilot list, with `grok` for `copilot`.
3. Ask it to ask you a question with choices. A question card appears in every mode, auto and full access included.
4. Press Stop during a long command. The turn ends and the command is gone.
5. Send a second message during a turn. Note whether it joins the turn or waits.
6. Paste an image and ask what it shows.
