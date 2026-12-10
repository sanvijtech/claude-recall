# recall

Persistent, per-project memory for Claude Code, in the spirit of claude-mem, built as a function-hooks mod (no worker process, no database, no MCP server).

## What it does

1. **Captures** each main-loop turn: the prompt, and one short line per tool call (file read/edited, command run, ✗ for failures with the error tail).
2. **Summarizes** a turn in the background with Haiku, only when the turn edited files, hit an error, or made 4+ tool calls. Haiku returns 0–3 durable notes (decision, bug fix, gotcha, feature, discovery…) or nothing. Read-only Q&A turns cost no model call.
3. **Injects** a compact index (the newest 25 note titles, roughly 600–900 tokens) into the first message of each new conversation and again after a compaction.
4. **Serves details on demand** through three tools: `mcp__recall__search` (keywords), `mcp__recall__get` (ids → full notes) and `mcp__recall__save` (Claude saves a fact explicitly, e.g. when you say "remember…").

The token saving comes from progressive disclosure. A new session sees titles only, and pulls a note's details when it needs them instead of re-reading files or re-debugging. Whether it saves more than it costs depends on how often you revisit the same areas. Run `/recall stats` to see what the summarizer has spent.

## recall vs claude-mem

[claude-mem](https://github.com/thedotmack/claude-mem) is the established project in this space, and recall borrows its central idea: a small index up front, details on demand. recall differs in being as light as possible. This comparison is against claude-mem 17.3.2 (December 2026) with its default settings, from its README and docs.

### Where recall is lighter

| | recall | claude-mem (defaults) |
| --- | --- | --- |
| **Model calls** | At most one Haiku call per *turn*, and only for turns that edited files, hit an error or made 4+ tool calls. Read-only turns cost nothing. | One observer call per *tool call* (batch size 1), plus a summary at the end of each turn. Its docs warn that subagent-heavy runs can produce hundreds of observations. |
| **Session-start index** | Newest 25 note titles, about 600–900 tokens. | 50 observations and 10 session summaries (its docs put an index row at 50–100 tokens). |
| **What runs** | Nothing extra. It runs inside Claude Code as a hooks module. | A background worker (Bun and Express) on a localhost port, started by hooks. |
| **What to install** | Only the plugin. | Node.js and Bun, plus uv and Python if you want Chroma vector search. |
| **Storage** | One plain JSONL file per project, easy to read, edit, grep or delete. | A SQLite database with FTS5, plus an optional Chroma vector store. |
| **Secret masking** | On: prompts and turn records pass through Claude Code's credential redactor before the model sees them. | Opt-in (`CLAUDE_MEM_REDACT_ENABLED`, off by default). Both strip `<private>…</private>`. |
| **Moving parts that can break** | No daemon, port, PATH setup or database migrations. | Its troubleshooting guide covers worker restarts, PATH and hook-launcher errors, and database size. |

In short: fewer model calls, a smaller fixed cost per session, and nothing running beside Claude Code.

### Where claude-mem is stronger

- **Search quality:** semantic (vector) search alongside full-text search. recall's search is keyword-only.
- **More tools:** a web viewer, a timeline around any observation, and code-navigation tools.
- **Wider support:** many clients (Codex, Cursor, Gemini and more) and model providers. recall supports Claude Code only, and needs a recent build.
- **Maturity:** a much longer track record and a large community.

Choose recall if you mainly want lower token spend and minimal setup in Claude Code. Choose claude-mem if you want richer search, a viewer, or memory shared across several AI clients.

## Storage

`~/.claude/recall/projects/<project-key>/memories.jsonl`, one JSON note per line. The project key comes from the git main root, so worktrees share one memory. Edit or delete the file freely. Up to 1000 notes per project are kept; the oldest are dropped first.

Text in `<private>…</private>` is dropped before anything is summarized. Credentials are masked with Claude Code's redactor (best effort).

## Commands

```
/recall               notes for this project, file path, recent titles
/recall search <q>    find by keyword
/recall show <id…>    full notes
/recall forget <id…>  delete notes
/recall stats         summarizer calls and tokens, all projects
/recall pause|resume  stop or restart automatic note-taking
```

## Tuning

Constants at the top of `hooks/register.ts`: `INDEX_SIZE`, `MIN_CALLS`, `MAX_MEMORIES`, `SUMMARY_MODEL`.

## Requirements

A Claude Code build that loads function-hooks mods (2.1.3xx or later; the VS Code extension's bundled build qualifies). Older builds ignore it: run `claude update` first.

## Install

At the prompt of a terminal session:

```
/plugin install recall --marketplace sanvijtech/claude-recall
```

Answer `y` to add the marketplace, then pick the user scope so it applies to every project.

From a shell:

```
claude plugin install recall --marketplace sanvijtech/claude-recall
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `sanvijtech/claude-recall`, then Add plugin.

## Cost

Summaries run on Haiku and are billed to whatever credentials your Claude Code session uses (API key or subscription usage). `/recall stats` shows the token counts; `/recall pause` stops automatic summaries while keeping the index and tools.

## Development

```
claude plugin validate .
claude plugin test .
```

## License

AGPL-3.0-only. See [LICENSE](LICENSE).
