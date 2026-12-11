# iwol config for this repository

## Checks

The orchestrator runs these itself; sub-agents never do.

- **Full check:** `claude plugin validate . && claude plugin test .`
- **Finding every failure:** the full check stops at the first failing command; run `claude plugin validate .` and `claude plugin test .` each on its own to see every failure.
- **Local typecheck:** `npx -y -p typescript tsc -p .`, run locally only, once Claude Code has loaded the mod from this folder and written its type declarations to the git-ignored `.claude-plugin/types/`. It isn't part of the full check: CI has no way to lay those files, so `claude plugin validate` stands in there, reporting type errors as warnings.
- **Format:** none
- **Format check:** none
- **Post-wave refresh:** none

The format and refresh lines run once after changes land, in the order listed, before the checks.

## Generated files

None.

## Local services

None.

## Files to leave alone

Always untracked here. Never stage them: `plans/`.

## Review

- **Reviewer:** the shared review workflow, called from `.github/workflows/code-review.yml`, whose job is named `Reviewer`, posting as `iwol-reviewer[bot]` (GraphQL login `iwol-reviewer`). "Reviewer" always means that stub job and the bot; the engine, Claude, Codex or Antigravity, is what runs a review, and shows only in the review check's name, the failure reply and the summary footer.
- **Review workflow ref:** `v2`. The ref the stub calls the workflow at: `v2` moves to each compatible 2.x release of `code-review.yml`; `v1` is frozen at 1.2.1, the last release of the workflow as `claude-code-review.yml`.
- **When it reviews:** by itself when a PR opens ready or is marked ready (not drafts, fork PRs or PRs opened by bots); after that only on request, so every later push needs a request.
- **Requesting a review:** comment a line starting `/review` on the PR, optionally `/review [claude|codex|antigravity] [model] [effort] [sub|api]` in any order, each optional. A model implies its engine (`gpt-...` is Codex; `gemini-...` is Antigravity; `opus`, `sonnet`, `haiku`, `fable`, `best` and `claude-...` are Claude); with neither an engine nor a model, the engine is the stub's `default-reviewer`, `claude` here. Defaults: Claude `opus` at `xhigh` on `sub`. `opus` is an alias for the newest Opus model the workflow's Claude Code knows. Codex and Antigravity can't be used here: the stub passes none of their secrets, so a request naming either, or one of their models, gets a request-failure reply. Efforts are `low`, `medium`, `high`, `xhigh` and `max`, and Codex also takes `ultra`. `sub` and `api` name the engine's own credential: for Claude `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_API_KEY`; they apply to the engine the request names or implies, else to the `default-reviewer`'s. The stub passes `CLAUDE_CODE_OAUTH_TOKEN`. A request that doesn't parse gets a bot reply starting "Review request failed:" and doesn't count: two engines or models, an engine that contradicts the model, `ultra` on a Claude or Antigravity review, a Gemini model with an effort on the end plus a different effort word, the old words `oauth` and `api-key` (the reply says they are now `sub` and `api`), an engine with neither of its secrets passed (the reply names both), or a credential the stub doesn't pass (here `api`). An automatic review (a PR opened ready or marked ready) reads the last line starting `/review` in the PR description the same way, engine, model, effort and credential included, except that a description line that doesn't parse, or names an engine with no secret passed, just means all the defaults, and a credential it names that isn't passed is ignored and the engine's default used.
- **In progress:** a running `Reviewer / Claude` check for an automatic review (GitHub's UI shows it as `Code Review / Reviewer / Claude`; match on `Reviewer / Claude`), or a 👀 on the request comment for a requested one. The 👀 stays, so only a later summary, failure reply or withheld notice ends a round; only bot comments newer than the request count. An automatic review also leaves a 👀 on the PR description, which stays from the first review on, so it never marks a review in progress.
- **Clean:** a summary comment from the bot that starts with the heading `### No issues found! 🚀`, then, each after a blank line, the reviewer's short note, one line per check result from the workflow's checks job, and `Reviewed by Claude with ... effort` followed by a last line `Reviewed head: <sha>` naming the PR's head by its full 40-character SHA, bare (no backticks). Summaries from before the engine names have a `Reviewed with ... effort` footer instead, and older ones still start with the plain line `No issues found.` (no heading and no note, and a `Requested ... effort` footer); all count as clean. A summary naming an older head, or saying the review was partial, isn't clean: the workflow adds a line starting `Partial review:` when the reviewer didn't cover every changed file, and an older summary says so in the reviewer's own words. With the stub's `approve: true`, a clean review whose checks all passed, run while every review thread the bot started was resolved, also submits a GitHub approval on the reviewed head, and a later review that isn't clean dismisses it; the summary stays the clean signal, and a PR can count as clean with no formal GitHub approval: when it's clean only because its findings were resolved, since the review that raised them gave none and dismissed any earlier one, when its summary lists a check as unavailable, since the workflow approves only when every check passed, or when its review ran while a review thread the bot started was still unresolved, since that review gave none even if the thread is resolved afterwards.
- **Findings:** inline comments from the bot, one per finding. The summary starts with an `### N issue(s) found` heading (`### 1 issue found`, `### 2 issues found`) in place of the clean heading, then lists each finding as one `- ` line; an older summary lists them with no heading, in place of "No issues found.". No priority badges; take priority from the wording. A summary line with no inline comment is still a finding.
- **Counting review rounds:** count the bot's summary comments, the ones with a `Reviewed head: ` line. GitHub records an empty `COMMENTED` review per inline comment, so GitHub's review count overcounts.
- **Resolved findings count as clean:** yes. A review on the head commit counts as clean once every thread from it has an outcome reply and is resolved, but never a review that requests changes or says it was partial.
- **Usage limit:** no message of its own. A failed, timed-out or cancelled review gets a bot comment starting "Review didn't finish" for a requested review, or a red `Reviewer / Claude` check for an automatic one. When Claude's run itself ended in an error, such as a usage limit or "Credit balance is too low", which a retry won't fix, the comment goes on "Claude stopped with an error:" and quotes it, and the check carries it as a `Claude review failed` annotation (`gh run view <run-id>` lists it); without one, the comment says the review may have hit the 60-minute limit or a newer review replaced it. A red `Reviewer / request` check with a skipped review check also means the automatic review failed. A red `Reviewer / checks` stays out of it: the review still runs and reports the checks as unavailable. When the review's summary held a credential-shaped string (a JSON Web Token, an `sk-`, `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` or `github_pat_` key, or a Google `AIza` API key, `ya29.` access token or `1//` refresh token), the summary isn't posted and the bot comments a notice starting "Review output withheld:" with a run link and no `Reviewed head:` line; it ends the round and isn't clean. A requested review gets it in place of "Review didn't finish", an automatic one gets it plus a red `Reviewer / Claude` check. Each run, a failed one included, uploads the artifact `code-review-pr<PR>-<sha>-attempt<n>` with the check output, the diffs it read and an execution log, kept for 14 days, except when the summary was withheld or one of those files holds a credential-shaped string. Retry an automatic review with `gh run rerun <run-id>` (all jobs, so every job runs again); retry a requested one with a new `/review`.
- **Review rules:** generic rules live in the workflow's prompt; this repository has no repository-specific rules.

## CI

CI: none.

## Git and GitHub

- **Base branch:** `main`. The skills use it wherever they say `main`.
- **Worktrees:** `.claude/worktrees/`, which must be listed in the tracked `.gitignore` so fresh clones ignore it too.
- **Worktree setup:** none. `/iwol:implement` and `/iwol:beads-implement` follow it in each worktree they create. Clean-up needs no pointer: `/iwol:ship` removes a merged PR's worktree itself.
- **Merge method:** `squash`; the skill passes `--delete-branch`.
- **PR title format:** `conventional commit`. Keep `@word` out of PR titles: release-please links every `@word` in a title to that GitHub user's profile, which leaves a bogus link in the changelog.
- **Merge order:** none
- **Auto-merge:** never. The skills merge PRs themselves and never enable GitHub's auto-merge.

## Releases

Releases: none.
