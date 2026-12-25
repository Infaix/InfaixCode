# What other coding tools do better, and what we took from it

2026-12-25. Read from public source: DeepSeek Harness, Hermes Agent, OpenCode, Pi, Void and VS Code. Five haiku agents
read one part each. I then checked the table against the source, which corrected two claims about OpenCode.
Ideas only: no code was copied. Hermes was studied from the local copy, which has no `tools/` folder, so its tools are
judged by their descriptions. VS Code was read in part (tasks and problem matchers).

## Side by side

| | DeepSeek Harness | Hermes | OpenCode | Pi | Void | VS Code | InfaixCode before | now |
|---|---|---|---|---|---|---|---|---|
| "/" list with search as you type | yes | yes | yes, fuzzy | yes, fuzzy | yes | own palette | words from the start only | yes, app and CLI |
| Skills in the "/" list | yes | yes | yes | yes | yes | no | no | yes |
| Effort level per model | yes | yes | yes | yes | yes | ? | no | yes, when the provider says so |
| Write to an agent that is working | yes | yes | yes | yes | yes | ? | no | yes |
| Take back a waiting message | ? | ? | ? | yes | ? | ? | no | yes, in the app and the CLI |
| Edits forgive look-alike signs and spaces | ? | yes | yes | yes | ? | no | exact text only | yes, one place only |
| Checks the file after an edit | ? | yes, language servers | no | no | ? | on screen | no | yes, syntax and language servers |
| Build, run, test with clickable errors | no | no | no | no | ? | yes | typed into a terminal | yes |
| Requests the provider can cache | yes | yes | yes | yes | ? | ? | changed every turn | yes |
| Several steps as one line | ? | ? | reads and searches | no | yes | ? | one row each | yes |
| Drives other agents (Claude Code, Codex) | ? | ? | ? | ? | yes | extensions | no | yes |
| Sandbox | yes | yes, containers | no | no | ? | no | no | yes, off until you turn it on |

"?" means not checked, so do not read it as no.

## What they do better, and works

1. **Pi and OpenCode: the message box is the control centre.** Typing "/" finds commands, skills and values such as
   model names. The best match is a whole name, then its beginning, then the beginning of a word inside it.
2. **All five harnesses: you can talk to a working agent.** The words are read between two steps, so nothing already
   done is lost. Ours answered "busy".
3. **Void: calm transcripts.** Finished steps fold into one sentence ("Read 3 files, ran 1 command"), and the wording
   changes from "Reading" to "Read" when done.
4. **VS Code: tasks.** A project has a usual build and a usual test, output is matched against known compilers, and none
   of it runs in a folder you do not trust.
5. **Hermes: an edit gets checked at once** by a language server, so the agent does not find its own typing error ten
   steps later.
6. **DeepSeek Harness and Hermes: the start of a request stays the same**, so providers with a prompt cache charge less.

## Built from this

- **"/" commands** in the desktop app and the CLI: 32 and 30 own commands, plus yours, ECC's and all skills. Tab fills
  in, Enter runs, and `/model`, `/effort`, `/mode`, `/run`, `/open` and `/skill` list their values. The older Node CLI
  completes names, models and modes with Tab.
- **Effort**: a picker beside the model, `/effort`, one level kept per model. Levels come from the provider: OpenRouter,
  LM Studio, Ollama and DeepSeek publish them. NVIDIA and OpenCode Go do not, so there is no picker for their models.
  A high level also gets more room for the answer, and the spending check counts that room.
- **Build, run and test**: finds the tools of npm, pnpm, yarn, bun, deno, cargo, go, python, .NET, Maven, Gradle, CMake
  and make, says how to install a missing one, and lists errors under Problems. There is no compiler inside the app: like
  other editors, it uses the ones on your computer.
- **Messages during a run**, with the same hook check as any other message.
- **Agent loop**: edits forgive spaces, look-alike quotes and indentation when exactly one place fits; a broken JS, TS or
  JSON file is reported with the edit; a search says when it is incomplete; the instructions no longer change per message.
- **Design**: steps folded into sentences, permission questions in plain words with their keys, visible edges on buttons
  (3:1), green text readable on every panel, costs with two decimals.

## Not taken, and why

- **Sending a request again after a server error (Pi).** A provider may already have charged for the reply. We switch models instead.

## The second round (2026-12-25)

All six points that were still missing are built.

1. **Sandbox** (idea from DeepSeek Harness). Commands run without asking, and can write only to the project and a temp
   folder. Folders with keys are closed. Windows uses a token of low integrity, macOS sandbox-exec, Linux bubblewrap.
   Only Windows was tested. Its limits are in OD-37.
2. **Other agents in the model menu** (idea from Void): Claude Code, Codex, OpenCode, Antigravity, Gemini CLI, Cursor,
   GitHub Copilot and Hermes, each with its own login. Tested with stand-ins only. See OD-38.
3. **Taking back a waiting message** (Pi).
4. **Errors from language servers** (Hermes). Only errors the change brought in are told, silence is no verdict, and an
   edit waits 1.5 seconds at most.
5. **Reads side by side**: up to eight files, searches and pages at once.
6. **Tidying**: undo points after 30 days, long command output after 90. Chats stay.

## Still missing, in the order I would build it

1. **A real job with a real model and a real outside agent.** Everything so far ran with stand-ins.
2. **No network in the sandbox on Windows.** It needs an app container or a one-time administrator step, as Codex does.
3. **A signed installer**, before friends use it (OD-29).
4. **The browser version** shows none of this round's settings.
