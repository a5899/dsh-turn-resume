# dsh-turn-resume

A [DeepSeek Harness (DSH)](https://github.com/deepseek-ai) plugin that treats **leaked tool calls**.

Models occasionally write a tool call **as text** (`antml:invoke`, `DSML`, a JSON envelope) or say
"let me check…" without emitting a single tool-call block. The assistant message then carries no
tool call, `agent-loop` declares the turn completed, and the conversation simply **stalls** until
you nudge it with another message.

This plugin intercepts at three layers and keeps a resume fallback. 中文说明见 [README.md](README.md).

## Four layers

| Layer | When | What it does | Switch |
|---|---|---|---|
| 1 Rules | every request | Appends a section to the system prompt: tools may only be invoked through the real tool-call channel; no XML/DSML/JSON impersonation; no invented tool results; no "done" without a tool result | `guardSystemPrompt` |
| 2 Per-step nudge | after every tool call | Inspects the latest assistant message; on a leak it appends a user reminder **after that tool result** (`tools/post-execute` → `additionalContexts`), so the next request sees it | `injectReminder` / `avoidInArgs` / `maxRemindersPerSession` |
| 3 Resume notice | session restore | If the previous turn is unfinished (an `interrupted` / `forked` tail), the next turn is told to check the real tool results before continuing | follow the main switch |
| 4 Resume fallback | turn about to end | On a detected leak it pushes one message into `next-step` and **re-opens the same turn** (no extra turns) | `maxResumesPerTurn` / `maxResumesPerSession` / `graceResumes` |

Layers 3–4 hook `agent/turn-stopping` (fires right before the loop breaks because the inbox is
empty) and `agent/created`; layer 2 uses the public `tools/post-execute` waterfall; layer 1 uses
`systemPrompt.section()`. If a layer cannot attach it logs one warning and the others keep working.

## Install

The plugin loads as a cordis plugin — a junction plus one profile entry:

```powershell
# 1. keep the sources anywhere, e.g. D:\dsh-plugins\dsh-turn-resume
git clone https://github.com/a5899/dsh-turn-resume.git D:\dsh-plugins\dsh-turn-resume

# 2. link it into the profile (a junction means source edits apply directly)
New-Item -ItemType Junction `
  -Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@dsh-external\dsh-turn-resume" `
  -Target "D:\dsh-plugins\dsh-turn-resume"
```

Then append to `~/.dsh/profiles/desktop/cordis.patch.yml`:

```yaml
- insert:
    - id: '@dsh-external/dsh-turn-resume'
      name: './node_modules/@dsh-external/dsh-turn-resume/index.js'
      config:
        enabled: true
        detectIntents: false
```

Restart DSH. `id` is the full package name; `name` is a **relative** path (relative to the profile
directory).

## Config

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | master switch |
| `detectIntents` | `false` | Also treat "let me look…"-style promises as leaks and resume them. **Aggressive**: a false positive costs one extra request. Set `true` to restore the classic behaviour |
| `maxResumesPerTurn` | `2` | max resumes inside one turn |
| `maxResumesPerSession` | `20` | max resumes per agent |
| `graceResumes` | `2` | extra resumes allowed after the turn already ended (loop guard) |
| `noticeLimit` | `1500` | max chars of text quoted in an injected notice |
| `guardSystemPrompt` | `true` | layer 1 |
| `injectReminder` | `true` | layer 2 |
| `avoidInArgs` | `true` | a marker fragment inside tool arguments also triggers a nudge |
| `profileEvery` | `0` | when >0, add a channel reminder every N tool calls (0 = off) |
| `maxRemindersPerSession` | `40` | layer-2 budget per session |

## What counts as a leak

- **Marker leak** (deterministic): `antml:invoke`, `antml:parameter`, `<function_calls`,
  `<parameter name=`, DSML pipe syntax, `{"type":"tool-call"...}`, `"tool_calls": [`, and friends.
- **Intent leak** (only when `detectIntents`): a promise like "let me / I'll first + verb" in a
  message that has **no** real tool-call block, is not a question, and is not a code block.
- Messages with a real tool-call block, questions, and pure conclusions are never flagged.

## Development

Four offline suites, pure Node (Node 22+; you can also run them with DSH's bundled Node via
`ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness.exe>" tools/<suite>.mjs`):

```powershell
node tools/turn-resume-selfcheck.mjs             # detection (20 checks)
node tools/turn-resume-interceptor-selfcheck.mjs # interceptor wording/decisions/injection (48 checks)
node tools/turn-resume-sim.mjs                   # in-memory turn simulation (9 checks)
node tools/turn-resume-wiring.mjs                # plugin wiring: switch combos, injection path
```

`detect.js` and `interceptor.js` are pure modules (no plugin API imports), so they are unit-testable;
`index.js`'s `@deepseek-ai/*` imports are replaced by loader stubs in the tests.

## Known limits

- Resuming can only **append** messages: committed history is immutable
  (`session.deriveMessages()` is deep-frozen), so "interception" means "correct the model on the
  next request", not "rewrite the previous output".
- Decisions are made from the last assistant message; both false positives and false negatives are
  possible, which is why every layer has a budget.
- It only covers "looks stuck" situations; genuinely failing tools are the harness's own retry logic.

## License

MIT
