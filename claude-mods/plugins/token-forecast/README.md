# token-forecast

`/estimate <task>` prints a boxed forecast in the terminal before you start a long Claude Code session or workflow: phases, requests, time, tokens, and the share of your weekly (and 5-hour) limit it will likely use, with a range and a bar.

Run `/estimate` with nothing after it to estimate the plan you just discussed in the conversation.

How it estimates:
- **Breakdown**: a Sonnet call splits the task into phases and counts model requests, including parallel subagents.
- **Your averages**: `scripts/scan.awk` reads your last 8 days of transcripts under `~/.claude/projects` to get seconds and tokens per request.
- **Limit %**: your local token use since the weekly window reset, divided by the % used, gives tokens per 1%. The last reading is saved, so it works at session start too.

Limits: it is an estimate. Usage on claude.ai or other devices is not in local history, so % can be off. Weighting is input 1, cache-write 1.25, cache-read 0.1, output 5.
