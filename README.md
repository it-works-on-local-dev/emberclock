# Emberclock

A Claude Code mod for the desktop app's Code tab. It shows how fast you're spending your plan limits, whether you'll hit them before they reset, and when the prompt cache goes cold, without leaving the conversation.

Everything comes from Claude Code itself: Emberclock makes no network calls and needs no API key.

## What it shows

**A band above the prompt**, one line:

```text
◆ ctx 42% 84k · 5h 37% ⚠ full in 1h12m · wk 12% ✓ · cache 3:41 · ~$1.23 · ⚙2
```

- `ctx`: how full the main conversation's context window is.
- `5h` and `wk`: the 5-hour and weekly plan limits, with a prediction. The 5-hour one projects the last 15 minutes' pace; the weekly one projects the week's average pace. Both say `measuring…` until there are two readings at least 3 minutes apart. A gateway's spend limit shows as a third meter.
- `cache`: time left before the prompt cache goes cold. It says `warm` while a turn runs, turns amber in the last minute (5-minute cache) or last 5 minutes (1-hour cache), and says `cold` after. A `~` means it is estimated from the last response, because Claude Code gave no expiry.
- `~$1.23`: the session's estimated cost, subagents included. It is an estimate, not a bill; a `*` means a model's price was unknown.
- `⚙2`: subagents running.

Colours: red at 90% or more, amber when a limit is predicted to run out before it resets, green otherwise. A narrow band drops `⚙`, the cost, the context token count, the weekly meter and then the 5-hour prediction, in that order.

Hover the band for token counts, burn rates, reset times and running subagents. Its **Details** button opens the pane.

**A pane** with the full breakdown: limits, context, tokens (by type, main conversation and subagents, with per-minute rates), the cache, and every subagent, running and finished.

**Toasts** when a limit crosses 80% and 95% (once per limit window, across all your sessions), and when the cache is about to go cold with at least 20k tokens to re-cache.

## Install

No clone needed: this repository is its own plugin marketplace. Install with any one of these:

At the prompt of a Claude Code session in a terminal:

```text
/plugin install emberclock --marketplace it-works-on-local-dev/emberclock
```

From a shell:

```bash
claude plugin install emberclock --marketplace it-works-on-local-dev/emberclock
```

In the desktop app, where `/plugin` doesn't run: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `it-works-on-local-dev/emberclock`, then **Add plugin**.

Answer `y` to add the marketplace, then pick the user scope so Emberclock loads in every session, the desktop app's Code tab included. It is active as soon as it installs.

### Update

Every commit to `main` is a new version. To get the latest, fetch the marketplace, then update the plugin and restart the session:

```bash
claude plugin marketplace update emberclock
```

```bash
claude plugin update emberclock
```

## Commands

| Command | What it does |
| --- | --- |
| `/emberclock` | Prints the breakdown as text |
| `/emberclock pane` | Opens the pane |
| `/emberclock off` | Hides the band in every session (toasts and the pane keep working) |
| `/emberclock on` | Shows the band again |
| `/emberclock toasts off` / `on` | Mutes or unmutes every Emberclock toast |
| `/emberclock toasts cache off` / `on` | Mutes or unmutes only the cache-cold toast |

The band's `[-]` collapses it for the current session only.

## Turn it off or remove it

- To hide the band: `/emberclock off`.
- To turn Emberclock off without removing it: `claude plugin disable emberclock`, and `claude plugin enable emberclock` to turn it back on.
- To remove Emberclock: `claude plugin uninstall emberclock`, then `claude plugin marketplace remove emberclock` to drop its marketplace too.

## Developing

To run Emberclock from a clone instead of the installed plugin, uninstall the plugin first so the two don't both load. Then add the clone's folder to the `env` block of `~/.claude/settings.json` and restart the session: Claude Code reads that setting when a session starts.

```json
{
  "env": {
    "CLAUDE_CODE_PLUGIN_DIRS": "~/Projects/emberclock"
  }
}
```

Checks:

```bash
claude plugin validate .
npx -y -p typescript tsc -p .
claude plugin test .
```

`tsc` needs Claude Code's type declarations in `.claude-plugin/types/`, which Claude Code writes (git-ignored) the first time it loads the mod from this folder, so it runs locally only. The review's checks run `validate`, which reports type errors as warnings, and `test`. The mod targets Claude Code 2.1.341 or newer.

## License

MIT, see [LICENSE](LICENSE).
