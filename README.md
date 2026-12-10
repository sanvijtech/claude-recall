# recall

Persistent, per-project memory for Claude Code, in the spirit of claude-mem, built as a function-hooks mod (no worker process, no database, no MCP server).

## What it does

1. **Captures** each main-loop turn: the prompt, and one short line per tool call (file read/edited, command run, ✗ for failures with the error tail).
2. **Summarizes** a turn in the background with Haiku, only when the turn edited files, hit an error, or made 4+ tool calls. Haiku returns 0–3 durable notes (decision, bug fix, gotcha, feature, discovery…) or nothing. Read-only Q&A turns cost no model call.
3. **Injects** a compact index (the newest 25 note titles, roughly 600–900 tokens) into the first message of each new conversation and again after a compaction.
4. **Serves details on demand** through three tools: `mcp__recall__search` (keywords), `mcp__recall__get` (ids → full notes) and `mcp__recall__save` (Claude saves a fact explicitly, e.g. when you say "remember…").

The token saving comes from progressive disclosure. A new session sees titles only, and pulls a note's details when it needs them instead of re-reading files or re-debugging. Whether it saves more than it costs depends on how often you revisit the same areas. Run `/recall stats` to see what the summarizer has spent.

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
