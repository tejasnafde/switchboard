# OpenCode 2.x over its own server

Status: accepted by the owner on 2026-12-22. Slices 1 to 3 are built, slice 4 too, with the feature comparison in section 8.
Checked live against OpenCode 2.6.7 and 1.19.6 in a sandbox.

## Summary

- **Design:** for OpenCode 2.x, Switchboard starts one private `opencode serve --stdio` process per chat and talks to it over HTTP and its event stream. OpenCode 1.x keeps the ACP adapter. The installed version picks the path.
- **Why it is better:** a free limit arrives in under 0.1 s as a typed error with its reset time, and Stop ends a hung turn in under 0.1 s. In 1.x over ACP we see neither.
- **Biggest finding:** if our process dies while a turn runs, the user's own shared OpenCode service picks the turn up and runs it again when it next starts. In one test it ran a shell command whose approval was still open. A session rule stops that, except where the user once saved "always allow" for the same command.
- **So we use our own database file** (`OPENCODE_DB`). The shared service then never sees our chats (proved live), the 1.x database is never converted by us, and going back to 1.x stays possible. The cost: sign-ins made in the user's own OpenCode are not shared after the first copy.
- **First step is small and helps 1.x today:** Stop always ends the turn within about 4 seconds, and a limit shows as a limit instead of an endless spinner.
- **Six slices.** Slices 3, 5 and 6 need the owner's explicit approval and a test on an installed build.

## Map

```mermaid
flowchart TD
  subgraph reg["provider/provider-registry.ts · EDIT"]
    start["startSession(opts, onEvent)"]
  end
  subgraph disp["adapters/opencode/adapter.ts · NEW"]
    pick["adapterFor(binPath: string): ProviderAdapter"]
  end
  subgraph acp["adapters/acp/acp-adapter.ts · EDIT"]
    stop1["interruptTurn(threadId: string)"]
    watch["watchV1Status(port: number, password: string)"]
  end
  subgraph srv["adapters/opencode/server/ · NEW"]
    proc["startServer(env, cwd): ServerHandle"]
    client["OpencodeClient.request(method, path, body)"]
    map["mapEvent(event: V2Event): RuntimeEvent[]"]
    perm["answerAsk(ask: PermissionAsk, mode: RuntimeMode)"]
    adapter["OpencodeServerAdapter.sendTurn(threadId, message)"]
  end
  subgraph pol["adapters/acp/acp-permission.ts · reused"]
    decide["decideAcpPermission(mode, toolName, call, cwd)"]
  end
  v1(["opencode acp, 1.x"])
  v2(["opencode serve --stdio, 2.x"])
  db[("Switchboard's opencode.db")]
  ui(["approval card, limit row, chat"])

  start -->|"1 · binPath"| pick
  pick -->|"2a · major 1: opts"| stop1
  pick -->|"2b · major 2: opts"| adapter
  stop1 -->|"3a · cancel, then kill"| v1
  v1 -->|"4a · session.status retry"| watch
  watch -->|"5a · limit + resetAt"| ui
  adapter -->|"3b · env, cwd"| proc
  proc -->|"4b · password, OPENCODE_DB"| v2
  adapter -->|"5b · prompt text, files"| client
  client -->|"6 · HTTP body"| v2
  v2 -->|"7 · sessions"| db
  v2 -->|"8 · SSE events"| map
  map -->|"9a · permission.asked"| perm
  map -->|"9b · RuntimeEvent[]"| ui
  perm -->|"10 · action, paths, mode"| decide
  decide -->|"11 · allow, deny or prompt"| perm
  perm -->|"12a · card"| ui
  perm -->|"12b · once or reject"| client
```

Names of new functions are proposals. OpenCode paths below are under its `packages/`.

## 1. The server

| Question | Answer | Evidence |
|---|---|---|
| Start | `opencode serve --stdio --port 0`; it prints one line, `{"url": ...}` | live; `cli/src/server-process.ts:88,233` |
| Port | Chosen by the system, bound to 127.0.0.1 only | live |
| Password | Random per process, passed as `OPENCODE_PASSWORD`, sent as HTTP Basic, user `opencode`. The server removes it from its environment before tools run | live (401 without it); `server-process.ts:89` |
| Process per account or chat | **Per chat** | see below |
| Stop | Interrupt, wait for the turn's end, close stdin. It exits in about 0.1 s. SIGKILL after 2 s | live |
| Our app crashes | stdin closes, so the server exits by itself | live for a closed stdin |
| Memory | About 250 MB per process | live, one reading |

**Why per chat.** MCP servers belong to a folder inside a server, not to a session. Our MCP token is per chat, so two chats in one folder on one server would share a token. It is also today's model, so the idle stop for child chats works unchanged: `HubIdleReaper` (`src/main/hub/hub-stop.ts`) stops the session, and `stopSession` closes the process.

**No key leaks between accounts.** Never attach to the shared service and never use `--service`. Each process gets only its own account's environment. Remove an inherited `OPENCODE_SERVER_PASSWORD` and `OPENCODE_DB` before adding ours. `opencode models` already runs with `--standalone` (`opencode/cli-args.ts:20`); keep that and give it our `OPENCODE_DB`.

**First start.** The model list, agents and permission rules load after "ready" (1.4 s in one run). Reading them at once gives empty or incomplete lists. Wait for them before the first prompt, and refuse the turn if they never come.

## 2. What maps to what

"Live" means seen working on 2.6.7, mostly with a local fake model. "Source" means read, not run. `S` is `/api/session/:id`.

| Feature | 2.x call or event | State | Notes |
|---|---|---|---|
| Start | `POST /api/session` | works, live | folder, model, permission rules |
| Resume | `GET S` with the stored id | works, live | also after SIGKILL |
| Fork | `POST S/fork {before}` | works, live | can fork at a message, which 1.x over ACP cannot |
| Turn | `POST S/prompt`; `session.execution.*`, `text.*`, `reasoning.*` | works, live | exactly one end event per run |
| Steer | `prompt {delivery: "steer"}` | works, partly live | accepted and listed; not watched reaching the model |
| Queue | `delivery: "queue"`, inbox list, change, delete | works, live | we keep our own queue, so all agents behave the same |
| Interrupt | `POST S/interrupt` | works, live | 10 to 65 ms |
| Permissions | `permission.asked`, `POST S/permission/:id/reply` | works, live | section 3 |
| Questions | `form.created`, `POST S/form/:id/reply` | works, live | maps to the question card |
| Plan mode | agent `plan` plus our deny rules | partial, live | its plan agent blocks edits but **ran a shell command** |
| Runtime modes | decided by us per ask | works by design | no OpenCode setting to change |
| Images | `prompt.files` with a `data:` URI | works, live | the image reached the model request |
| Other files | our "saved at" text line | works | unchanged |
| Model | `POST S/model` | source | |
| Effort | `variant` on the model | works, live at create | free DeepSeek lists low, high, max |
| Model list | `GET /api/model` | works, live | 9 free models without a sign-in |
| Skills | prompt `skills`, skill endpoint | source | |
| Slash commands | `POST S/command` | works, live | |
| Compaction | `POST S/compact`, `compaction.*` | partial | started live; the fake model's summary was refused. Try with a real model |
| Usage and cost | `step.ended {tokens, cost}` | works, live | real free turn: 19,204 input tokens on step 1, cost 0 |
| Account usage | `/api/experimental/usage/limits` | works, live | with a fake Console; null without a Console sign-in |
| Todo | the todo tool | missing by default | not in the live tool list |
| Subagents | child session with a parent id | works, live | its asks arrive under the child's id |
| MCP servers | `PUT /api/experimental/mcp/:server` | works, live | lost when the folder reloads: add again on `location.shutdown` |
| System prompt | `PUT .../instructions/entries/:key` | works, live | the MCP guide text **also** reaches the model. Send only one |
| File diffs | `S/diff`, and a patch in each edit ask | partial | `diff` was empty in our test. Keep our git checkpoint diff |

MCP tools run inside a tool called `execute`, but each call asks under its own name (`switchboard_ping`, live). So our own tools can be told apart from the user's.

## 3. Permissions

By default 2.x allows almost everything without asking, shell included. So we must make it ask, then answer.

**Where.** Every `permission.asked` goes to the new `answerAsk`. It turns the action into a tool kind and calls `decideAcpPermission` (`adapters/acp/acp-permission.ts:19`), which calls `decidePermission` (`provider/policy.ts:81`). Allow sends `once`. Deny sends `reject` with a reason. Prompt opens our normal card. We never send `always`. An unknown action always gets a card. Switchboard's own MCP tools pass, because our MCP server is their gate.

**Making it ask needs both layers.** Each one alone leaves a hole. Cells marked * follow from the source and were not run alone:

| Test (live) | Session rules only | Policy file only | Both |
|---|---|---|---|
| Normal shell call asks | yes | yes | yes |
| User once saved "always allow" for it | **ran unasked** | asks* | asks |
| Project config tries to lift the gate | asks | asks* | asks |
| Turn picked up by the shared service | waits | **ran unasked** | waits, except for a saved "always allow" |

1. **Session rules:** the agent's own rules with every `allow` changed to `ask`. The user's own denies stay. A plain "ask for everything" rule loses them (live).
2. **A policy file** that Switchboard writes and names in `OPENCODE_CONFIG`: `experimental.tool.auto` deny for `*`. It must be this file. The same policy in `OPENCODE_CONFIG_CONTENT` was lifted by a project config (live), because policies loaded earlier win (`core/src/config.ts`, `load`). If the user already sets `OPENCODE_CONFIG`, merge their file into ours. A user's own global config still outranks the file; the start check below catches that.
3. **Our own database** closes the last row, because the shared service cannot see the chat.

**Checks that the gate holds:**

- At start, ask the server what it would do with a harmless shell request. Anything but `ask` means the chat does not start.
- If a tool runs with no ask before it, stop the turn and say so.
- Plan mode adds real `deny` rules for shell and the rest, and does not rely on the plan agent.
- A subagent gets the parent's rules on top of its own. A read-only `explore` agent could therefore ask to write a file (live). `answerAsk` must read the subagent's own rules and reject what they deny.

**Lost event stream while a permission is open: it is never allowed.** The ask waits in the server with no time limit, and only an explicit reply releases it (`core/src/permission.ts:334,369`). Live: the stream was closed for 6 s with an ask open, the command did not run, and the ask was still listed after reconnecting. The adapter will:

1. reconnect and read open asks, open questions, the running state and the messages again, because events sent meanwhile are lost;
2. close our card if the ask is gone;
3. after 10 s without a connection, end the turn and stop the process.

Stop with an open ask sends no "replied" event (live), so we must expire our card ourselves.

**Limits of this gate.** A plugin in the user's or project's OpenCode config is code inside the server and can bypass any rule. It protects against an agent's mistakes, not against a hostile repository.

## 4. Limits

| Case | Event | Seen |
|---|---|---|
| Free limit | `session.execution.failed`, type `provider.free-limit`, `retryAfterMs` | live with a fake 429: 65 ms, no waiting |
| Go, budget, ChatGPT or quota limit | same event, other `provider.*` types | source: `core/src/session/to-session-error.ts:83,199` |
| Short rate limit | `session.retry.scheduled` with `at` | live |
| Long rate limit | same, but each wait is cut to 15 minutes while `retryAfterMs` keeps the real time | live: 4000 s given, 15 min scheduled |

- Limit types become `turn.completed.limit` (`usage_limit`, reset = now + `retryAfterMs`) and `error.usageLimitRow`. The existing limit row, the queue hold and auto-resume then work with **no new UI**. OpenCode has no classifier for this today.
- A scheduled retry with `retryAfterMs` of 60 s or more is treated as a limit: interrupt and end the turn. Shorter ones keep running.
- With no reset time, show the plain error. `shouldArm` already refuses to resume without one.

The real free limit did not answer in our one real prompt. The sample comes from a fake server that returns the error type OpenCode's source looks for.

## 5. Stop always ends the turn

The same rule for both versions:

1. Hold the queue and expire open cards at once, as today.
2. Send the interrupt or ACP cancel.
3. If no end arrives within **3 s**, SIGTERM the process, and SIGKILL it 0.5 s later.
4. Publish `turn.completed` and the stopped status ourselves, exactly once. Ignore any late end.
5. Keep the session id. The next message starts a new process and resumes.

Live on 2.x: with the server frozen, the interrupt got no answer, SIGTERM did nothing and SIGKILL ended it, 3.5 s in total. The session then resumed.

**1.x, small first step.** `interruptTurn` (`acp-adapter.ts:1554`) sends the cancel and waits forever. Add steps 3 to 5.

**1.x limit notice.** The server inside `opencode acp` can be reached. The command takes `--port` and `--hostname`, and `OPENCODE_SERVER_PASSWORD` protects it (source; we run it without a password today). So: pick a free port, set a random password, and listen to `GET /event` for `session.status` of type `retry`. If the next try is 60 s or more away, publish the limit and cancel the turn. If no port is free or the stream fails, the chat works as today and Stop still works.

Cheaper alternative: no server, only a "no news for N minutes" note. It cannot know the reset time, so it cannot resume by itself. Not recommended.

**One 1.x risk:** unlike 2.x, a tool's shell may inherit the server password. Today there is no password at all, so this is not worse.

## 6. Upgrade and going back

What OpenCode 2.x does to a shared `opencode.db` (source: `core/src/database/v1-migration.bun.ts`):

- It copies 1.x chats into new tables **with the same ids** and keeps the old tables.
- It empties the `event` table and copies sign-ins from `auth.json` into the database.
- It imports once. Chats made later in 1.x are not imported.
- 1.19.6 would probably still open the file, but would not see chats from 2.x. Not tested.

**With our own file:**

1. On the first 2.x start, copy the user's `opencode.db` with SQLite's backup function to `<userData>/opencode/opencode.db`, mode 0600. The original is only read.
2. 2.x converts our copy. Wait until `GET /api/experimental/migration/v1` says `completed` before resuming.
3. A stored `ses_...` id resumes with `GET /api/session/:id`. If it is missing, start a new session with the visible history, as we do for other agents.
4. Going back to 1.x: old chats are intact in the user's own file. Only work done in 2.x is missing there; Switchboard still shows it and hands it over as text.

**If the user already converted the shared file with their own 2.x,** copying it still works, but the return path to 1.x is their own.

**What to tell the user, once:** "OpenCode 2 chats in Switchboard use their own history file. Your OpenCode 1 chats are copied in. Chats you make here do not show in the OpenCode terminal app."

**Sign-ins.** Changed after the fourth review: a sign-in with a refresh token is never kept in our copy, since each program that renews it can sign the other out. API keys are. Later sign-ins in the user's own OpenCode will not reach ours, so the sign-in command we offer must set our `OPENCODE_DB`. Keys stored in Switchboard are unaffected. Our test with a fake key in `auth.json` and an empty database did **not** show that provider's models, so slice 2 must prove the sign-in copy with a real converted file.

## 7. The `opencode_v2_acp` code

**Replace, then delete.**

- **Keep:** version detection and the refusal of 3.x and later (`opencode/version.ts`), binary lookup, `opencodeModelsArgs`.
- **Delete in slice 6:** the flag and its Labs row (`shared/labs.ts:82`, `settings-rows.ts:539`), the 2.x branch of `opencodeAcpArgs`, `effortConfigId` and the 2.x tests. `isChildSessionText` goes only if no 1.x or other ACP path needs it.
- Until then the old flag stays off. The new path gets its own flag, `opencode_v2_server`.

ACP in 2.6.7 is better than in the 2.0.29 we tested before. The server is still the better choice, because the gate in section 3, reconnecting and typed limits need it.

## 8. Slices

Sizes are rough lines, tests included. Each slice ships alone.

| # | Slice | Files | Size | Owner approval |
|---|---|---|---|---|
| 1 | **1.x: Stop always ends, limit notice** | `acp/acp-adapter.ts`, `acp/launch-config.ts`, `opencode-acp-adapter.ts`, new `opencode/v1-status.ts`, tests | 500 | no |
| 2 | **2.x text chat behind the flag, all tools denied:** process, client, own database, resume, Stop, limits, usage | new `opencode/adapter.ts`, `opencode/server/{process,client,events,database}.ts`, `provider-registry.ts:725`, `shared/labs.ts`, fixtures | 1300 | no, flag off |
| 3 | **Permissions:** both layers, start check, `answerAsk`, cards, reconnect, plan mode, subagent rules | new `opencode/server/permissions.ts`, `server/events.ts`, reuse `acp-permission.ts` | 800 | **yes, and installed build** |
| 4 | **Parity:** questions, images, model and effort, skills, commands, steer, compaction, MCP, guide text | `opencode/server/*`, `catalog-probe.ts`, `ipc/provider-instances.ts` | 900 | MCP exposure: **yes** |
| 5 | **Upgrade:** one-time notice, sign-in command, failed-copy handling, 1.x to 2.x on a real history | `opencode/server/database.ts`, sign-in command, notice row | 350 | **yes, and installed build** |
| 6 | **On by default; delete the ACP 2.x path** | `opencode/version.ts`, `cli-args.ts`, `labs.ts`, `settings-rows.ts`, `cli-updater.ts`, docs | 300, mostly removed | **yes** |

The installed-build test: [steps](2026-12-22-opencode2-installed-test.md).

The optional parts (native fork at a message, subagent rows, account usage) were built in slice 4.

Every slice adds or updates `docs/feature-parity/opencode-v2-server.json`. Phones need no change: they get the same runtime events. Slice 1 also covers other ACP agents for Stop, so test Antigravity there.

**Main risks**

| Risk | Answer |
|---|---|
| Many endpoints are marked experimental and may change in a minor release | Accept only tested 2.x versions, keep fixtures, and run the start check every time |
| A turn is run twice after a crash | Own database; and always interrupt before closing |
| A user's MCP server is also named `switchboard` | Refuse to start, or use a unique name for ours |
| Memory with many chats | Same model as today; measure against 1.x in slice 2 |
| Database copy is large | Measure first, check free space, show progress |
| Windows is untested on 2.x | The owner's machine stays on 1.x until slice 5 is tested there |

### Feature comparison (2026-12-22)

What a full OpenCode 2 client offers, against ours with the flag on. "Better" means ours does more.

| Feature | Ours | How, or why not |
|---|---|---|
| Start, resume, folder per chat | done | one private server per chat |
| Model and effort change in a chat | done | |
| Mode change in a chat, without a restart | better | also in the middle of a turn |
| Text and thinking as they arrive | done | |
| Stop, also when OpenCode hangs | better | the turn always ends in about 3 s and the session goes on |
| Reconnect and catch up on missed events | done | from OpenCode's own session log |
| Steer into the running turn | done | without interrupting it |
| Queued messages | better | send now, cancel, hold after Stop, on the phones too |
| Approvals, subagents' included | better | every shell command asks, and a server that would skip an ask is not started |
| "Always allow" on a card | left out | the chat's mode is the only rule (section 9, decision 2) |
| Questions | done | the question card |
| Images and files | done | |
| Commands, skills, `/compact` | done | a compaction that succeeds still needs a try with a real model |
| Skills switched on or off per chat | left out | we have no such switch for any agent |
| User's MCP servers, and ours | done | the user's global ones; a project's own are off for safety (section 3) |
| Subagent rows and tree | done | |
| A chat of its own for a subagent | left out | our tree shows subagents inside their chat |
| Background jobs | partly | they show in the tree and keep the server open; moving a running command to the background has no place in our UI |
| Command output while it runs | left out | our tool rows show output at the end, for every agent |
| Todo list | left out | the tool was not offered to the model on 2.6.7 |
| Goals | left out | Switchboard has no goal feature |
| Usage limit notice with the reset | better | the chat can also resume by itself after it |
| Notice for a short automatic retry | left out | the chat just shows as running; a wait of a minute or more is a limit |
| Account limits and budgets | done | in Usage, Accounts and the chat's Details |
| Tokens, cost and context meter | done | |
| Automations (timers that run a prompt or a command) | left out | the user's own OpenCode runs them; our servers must not, or each would run twice and without a card |
| Native fork at a message | done | behind any finished reply, in the same folder; a fork into a new worktree carries the visible conversation |
| Roll the conversation back in place | left out | fork from the message instead; file changes can be undone per hunk |
| Hand a chat to another agent | done | same as for every agent |
| Model list with refresh | done | |
| Titles written by the model | left out | ours come from the first message, for every agent |
| Connect to a server run elsewhere | left out | its approvals would not be ours, so the start check could not hold |
| Path of the binary as a setting | left out | the newest installed copy is found, for every agent |

## 9. Decisions for the owner

1. **Own database file for Switchboard's 2.x chats?** Recommended: yes. No means sharing history with the OpenCode app, but a crash can then let the shared service repeat a turn, and a saved "always allow" can run a command whose card is still open.
2. **Ignore "always allow" choices saved in OpenCode itself?** Recommended: yes. Switchboard's runtime mode stays the only rule.
3. **Build slice 1 now, before the rest?** Recommended: yes. It fixes the endless spinner on today's version.
4. **Order after that:** 2 to 6 as listed, with 2.x staying refused by default until slice 6.

## 10. How sure we are

**Proved live on 2.6.7** (private HOME, macOS arm64): start, password, exit on closed stdin; allow, reject, lost stream; the section 3 table except the cells marked *; the user's denies; plan agent running shell; subagent asks; questions; MCP call; guide text; image; fork; queue; limits from a fake server; Stop when hung, waiting, asking and frozen; resume after SIGKILL; the shared service repeating a turn, also **while our server was still alive**; no repeat with our own database; one real free-model turn with a shell approval.

**Proved live on 1.19.6** while building slice 1: port and password on `opencode acp`, the retry event with its reset time, cancel during the wait (it settles as a normal `end_turn`), a frozen process killed, resume with the history on the next message.

**Proved live on 2.6.7 with a fake Console** (2026-12-22): account usage with a plan and a budget, with no sign-in, and with the Console down. A real plan was not tried.

**Only read in the source:** the database conversion, model switch, skills.

**Assumed, to check in the named slice:** 1.x starts with a chosen port on Windows, and `taskkill` ends it there (1); sign-in copy (2); steer reaches a running reply (4); compaction with a real model (4); a 1.x chat resumes after conversion (5).

Raw event samples, with paths removed, are on the owner's Mac in the ignored folder `.switchboard/review/opencode2/samples/`. Slice 2 should copy the useful ones into `tests/fixtures/`.
