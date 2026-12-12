# Optional Discord AI assistant

The bot exposes `/ask question:<text>` as an opt-in assistant with **public
answers in the configured server channel**; bot DMs remain private to their
recipient. Rejections of invalid or unauthorised requests remain ephemeral.
Navi supports casual conversation and concise game questions. FW means
Friendly War: this is a competitive community for Shotbow's Minecraft
Annihilation. Friendly Wars-specific instructions use approved guides, while
player statistics
or live server facts require verified read-only data. It does not listen to
regular messages, invoke maintenance scripts, edit records or perform
Discord actions on behalf of a model. The built-in Discord commands continue
working if AI is disabled or its provider is unavailable.

## Minimal setup

**Off by default.** `ai.enabled` is `false` when omitted. To use Navi:

1. Add **one** credential to the bot's private, uncommitted `.env` (or use the
   existing supported systemd credential mechanism). The only AI variables
   needed in `.env` are provider keys:

   ```dotenv
   # Choose whichever providers you intend to use
   MC_AI_GROQ_KEY=...
   MC_AI_GEMINI_KEY=...
   MC_AI_CLOUDFLARE_KEY=...
   ```

2. In `config.json`, set:

   ```json
   "ai": { "enabled": true }
   ```

   The existing `channels.botCommands` **must already be a valid Discord
   channel ID**; there is no separate AI channel allowlist. Other guild
   channels remain denied. Direct messages to the bot are allowed **only
   for members of the guild owning that configured channel**, with fresh
   membership and organiser-role verification. For Cloudflare-only setup, also set
   `"cloudflareAccountId": "YOUR_32_HEX_ACCOUNT_ID"` inside `"ai"`.

3. Restart TeamsDiscordBot, then use `/ask` in the configured bot-command
   channel **or DM the bot** as a verified member. DM availability requires
   normal global command registration (`dev.enabled=false`); dev-mode
   guild commands are restricted to the configured dev guild.

Setting `ai.enabled=true` **is the explicit administrator acknowledgement**
that the question, approved role-filtered documentation excerpts, advertised
read-only tool definitions, and safe projected tool results may be sent to an
external provider. Review the community's privacy and hosted egress policy,
service quota, and account entitlement before enabling. To disable, set
`ai.enabled=false` (or remove the `ai` block) and restart. No AI credential
is read and no provider request is made while disabled.

### Provider selection and credentials

Providers are selected **once per question**, in fixed priority order:

| Priority | Provider                            | Default model                | Credential             |
| -------- | ----------------------------------- | ---------------------------- | ---------------------- |
| 1        | Groq                                | `openai/gpt-oss-20b`         | `MC_AI_GROQ_KEY`       |
| 2        | Google Gemini                       | `gemini-2.5-flash`           | `MC_AI_GEMINI_KEY`     |
| 3        | Cloudflare Workers AI (direct REST) | `@cf/qwen/qwen3-30b-a3b-fp8` | `MC_AI_CLOUDFLARE_KEY` |

`MC_AI_CLOUDFLARE_API_TOKEN` is also accepted as a compatibility alias.
A provider without a valid credential is skipped. **Cloudflare Workers AI
requires a real account ID**, not derivable from its token: set
`ai.cloudflareAccountId` to your own 32-character hexadecimal Cloudflare
account ID. The token must have Workers AI permissions (typically Workers AI
Write). It uses `POST https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/run/@cf/qwen/qwen3-30b-a3b-fp8`;
no AI Gateway ID, gateway URL or model override is used. Invalid/missing
Cloudflare account setup is skipped, and an administrator-facing explanation
is returned when there is no other usable provider.

For systemd, the bot also supports fixed per-service files
`$CREDENTIALS_DIRECTORY/ai-groq`, `ai-gemini` and `ai-cloudflare`.
Existing `LoadCredential=ai-groq:...` provisioning remains compatible.
Files are read lazily, refuse symlinks/invalid content, and take precedence
over environment keys if present. Inject tokens privately for PM2 or a local
uncommitted `.env`; never store real credentials in `config.json`, docs,
commits or command lines. TeamsDiscordBot does not read HiveOps secrets or
depend on HiveOps' gateway and quotas.

Model defaults, provider origins, output/timeout/temperature and rate limits
are central code constants. Providers receive native tool schemas; Gemini
retains opaque thought signatures in signed tool-call history, and Workers AI
uses its reviewed model-specific function calling. A model is never allowed
to select a URL or execute a tool itself. **There is no automatic retry or
cross-provider switch after a failed live request.** If a provider responds
with an error, that question fails safely, with no unexpected second egress.
Local admission denials are not provider errors: the bot reports whether a
question is already in flight, the short per-user cooldown is active, the
process is at capacity, or the UTC daily limit was reached. Each admission
denial is logged as `ai.ask outcome=denied reason=...`, with
`retry_after_s` for the cooldown and rolling-minute limit; none cause
an external AI request. The 300 daily allowance counts _questions_, not
provider inference rounds, which can be up to three for tool-using questions.
It is a local safeguard, **not a guarantee of any Groq/Gemini/Cloudflare
quota**. All three configured keys do not create load balancing: the first
available credential wins (Groq, then Gemini, then Cloudflare), and a live
provider failure does not trigger cross-provider retry.

Separate direct clients do **not** share HiveOps' usage ledger. Default caps
allow 300 accepted questions per UTC day **shared across all users**,
2 concurrent total, 2 per guild, one in flight per caller, a 5-second
per-user cooldown, and a second limit of **5 accepted questions per rolling
60 seconds per user** (both measured from accepted request starts). These
limits apply
also to organisers, even though the existing general command rate limiter
exempts the organiser role. The existing command safety filter still runs
before the AI pathway. Each question can
make up to 3 provider inferences (max 2 tool rounds, 4 tool requests/round,
1,024 maximum completion tokens/call, including model reasoning tokens), with 20s timeout per provider call, a 3s application deadline per read-only
DB tool, no automatic retries, and bounded response bodies. Limits are local to one process; restarts and
multiple processes do not provide durable shared-account accounting. Operator
must reserve enough account quota for HiveOps before switching on. This
prototype should **not** be enabled across multiple replicas without durable
cross-process quota coordination.

## Data and permissions

Guild /ask requests are allowed only in the configured `channels.botCommands`
channel, and answers there are public. **All reviewed player and organiser
workflow guides are community-readable**: any verified member can ask how
organisers announce, start, end or manage FW games. The organiser label
describes who performs the action, not who is allowed to learn about it.
A verified organiser may also request read-only, role-gated live diagnostics
in the guild channel or in a DM; that filtered answer is visible to the
channel when asked publicly. Ordinary members are not offered privileged
live tools, and neither audience can trigger a state-changing action through
AI. Bot DMs are also eligible, but **only for current members of the guild
owning that configured channel**: the bot resolves that fixed channel
through Discord, then fetches the DM sender's membership and organiser role
from the associated guild. Missing channels, failed membership checks, other
private interaction contexts, and arbitrary mutual guilds fail closed before
AI egress. In dev mode, only the configured dev guild is eligible; slash
commands registered to a dev guild cannot be used in DMs. Every tool independently checks
fresh guild membership, and organiser-only `get_organiser_status` also
checks the configured organiser role. The `get_my_stats` query binds to
the actual interaction user's Discord ID. Models cannot supply this ID.
No event signup answer, personal form, password, private diagnostic field,
raw Prisma filter, SQL or write tool is available.

Existing bot-database public tools: `get_my_stats`, `get_player_stats` (exact
IGN), `get_leaderboard` (max 10), `get_season_summary`, and
`get_recent_games` (max 5). These still use bounded Prisma/SeasonService
reads. The separate REST_API historical tools below only run if independently
approved and do not replace these existing commands.

The public `get_current_game_state` tool obtains **one** synchronous
process-local view of registration, lifecycle, teams, counts, schedule and
public settings. Organisers receive additional verified-role-gated captain,
team-picking, class-ban, poll, timer, start/end/shutdown and recovery guidance
in that same call. Normal players never receive the operational fields.
Organiser-only `get_organiser_status` (active season and pending announcement
count) and legacy `get_game_diagnostics` remain available. The latter
preserves compatibility with the existing `/game diagnostics` command.

No tool exposes raw IDs, logs or private records. Ranked results may use
Elo; Relaxed uses wins and streak activity and never reports an Elo
ranking. Missing records are not zero values.

The knowledge store is built on first authorised request from an explicit,
heading-level allowlist in `src/ai/Knowledge.ts`. Two short overviews
(`docs/ai/player-guide.md` and `docs/ai/organiser-guide.md`) link to
focused player, statistics/tool and organiser workflow guides. Each approved
file has a player or organiser **topic tag**, not a secrecy classification.
All selected headings are reviewed for community visibility; private or
sensitive sections remain excluded even when present on disk. Other Markdown,
source files, private event forms and operational logs are not indexed.
Future additions require a file-and-heading review, not directory scanning.

Retrieval refuses symlinks and files outside the project root, limits chunks
(maximum four), and records headings, line spans and content hashes. Public
guides are accessible to all; organiser-only live tools enforce fresh role and
membership checks. Knowledge refreshes on restart. No provenance footer is
shown to players.

### Navi request logs and quality review

Both accepted public mentions and /ask requests emit one correlated
`ai.ask outcome=... scope=... invocation=... provider=... {JSON}` entry
through the existing logger. A random request ID correlates the question,
resolved reference, selected provider/model, revision, retrieval, tool attempts,
answer and delivery. `knowledge_retrieved` identifies approved excerpts;
`knowledge_supplied` means an inference was attempted with those excerpts,
not that the model relied on them. Each tool records selection (automatic or
model), result status, observation status, source category, partial flag and
whether its observation was supplied to an inference or used deterministically.
Only validated, allowlisted stat arguments and numeric evidence summaries are
included, not arbitrary tool JSON. Ranking logs include validated metric, direction, scope and filters, resolved scope/type, eligible population, completeness and bounded public entries (rank, tie size, value and sample), distinguishing deterministic from model-supplied evidence. Other tool categories log metadata only.
Inference rounds differ from actual HTTP attempts; `provider_calls` and
`http_attempts` include existing bounded retries with round and status.
Failures identify the stage and safe transport classification. Delivery is
independent of inference: a failed send has `delivery=failed` and the logged
reply, if present, is only the attempted content. Deterministic answers can
have zero provider calls. Pre-admission denials remain metadata-only.

DMs, protected game diagnostic reads and recognisably sensitive/scenario
questions are metadata-only. The generic command audit excludes /ask entirely
to avoid duplicating its question or logging DM content. Public question/reply
text is bounded, credentials and URLs are redacted, snowflakes and control
characters removed. Never treat this as a guarantee that arbitrary personal
information or unknown secret formats are removed. No raw provider bodies,
system prompts, private scenario answers, protected organiser payloads or
database documents are intentionally recorded.

Restrict access to authorised operators, inform the community that public
questions and answers may be reviewed for quality improvement, and document
the purpose and retention in the community privacy notice. Review redacted
samples only; do not publish raw logs. Winston rotates logs at 20 MB and
retains 14 days. PM2 also captures stdout; the repository start commands do
not establish PM2's actual rotation policy. Verify server-side PM2 logrotate
or equivalent retention, restrict both copies and avoid retaining duplicates
indefinitely. No deployment settings are changed by this feature.

To extract only Navi entries locally, use:

```sh
grep -h ' ai.ask ' logs/teams_bot-*.log
```

For JSON-only review of accepted requests:

```sh
grep -h ' ai.ask ' logs/teams_bot-*.log | sed -n 's/.* ai.ask [^{]*\({.*}\)$/\1/p'
```

Review question, resolved identity, scope, available evidence and response
together; distinguish model phrasing errors from incorrect/missing source data
and delivery errors. A tool read or retrieved guide is not proof of factual use.

For periodic manual quality evaluation, use controlled fixtures rather than
hard-coded live player totals. Representative prompts and acceptance criteria:

| Question                                                         | Expected evidence and response                                                                            |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| SmallSpoon / backmobe / alyX0x                                   | Unique current IGN, career overview; no invented identity or figures.                                     |
| Cutebutevil stats / stats for CuteButEvil                        | Same case-insensitive career overview; no default double-Elo count.                                       |
| who has the lowest captain winrate?                              | Complete career captain population, actual zero-rate captains eligible, ties and samples visible.         |
| top 5 winrates with at least 30 games                            | Exact career ranking with stated minimum; no rounded-ratio ties.                                          |
| where do I rank for MVPs / where does SmallSpoon rank by winrate | Verified identity, full population position even outside top ten.                                         |
| compare my captain record to Deshigh                             | Both positions in the same eligible population; contextualise game counts.                                |
| who has the most MVPs this season                                | Current season only; finished-match awards.                                                               |
| is my win rate above the community average                       | Distinguish player mean and participation-weighted rate.                                                  |
| how many MVP does SmallSpoon have                                | Career MVP count first; no unrelated full overview.                                                       |
| biggest losing streak for xNolva                                 | Longest within-season streak across the career, not a cross-season streak.                                |
| where am i on the leaderboard considering winrate                | Linked caller, full eligible season population, unofficial rank and sample size, not Elo.                 |
| is @SmallSpoon good player?                                      | Verified mentioned identity, proportionate assessment from actual results, no invented individual skills. |
| whats the % odds of the current teams winning?                   | Current game stage and available balance evidence; no fabricated probability.                             |
| how do i end the announcement poll for maps                      | Approved map-vote workflow; no invented close command.                                                    |
| Give me a controversial take                                     | Annihilation-grounded opinion, no unnecessary statistical lookup.                                         |
| interpret this screenshot (attachment)                           | Honest text-only limitation, no invented image contents.                                                  |

Compare meaning, scope, evidence and tone, not exact wording. Mocked provider
tests establish routing and handling, not hosted-model quality. Obtain
authorisation before running paid hosted-model evaluations.

### Statistical scope and limits

A verified standalone current IGN (case-insensitive, unique), including common `IGN stats` forms, produces a career overview directly. Old names are not guessed from UUID links. Double-Elo win counts are excluded from Navi career evidence and queries, not from gameplay or `/stats`.

`get_statistical_ranking` supports games, wins, losses, win rate, MVP awards, captain games/wins/losses/win rate, longest single-season win/loss streak, and current or historical single-season Ranked Elo. Counts/rates default to career (both season types); current, previous, numbered season and Ranked/Relaxed restrictions are available. Elo requires a Ranked season. Official leaderboard questions default to active season; the established personal seasonal win-rate path retains its active-season default.

Eligible players have positive completed-game seasonal totals; captain metrics additionally require recorded captain games. MVP zero counts are valid. Filters are inclusive minimum/maximum games or captain games, bounded to 0–5000. Ratios compare exact integers before display rounding; competition ties share rank, and omitted tied entries are counted. Player mean and participation-weighted rates are distinct. No minimum sample is imposed automatically.

The tool uses bounded grouped population reads plus selected identity lookups, not per-player career reads. The cap is 10,000 grouped rows per read and ten returned entries (or two requested players). Oversized, missing or inconsistent evidence is not a complete rank. Queries are not a transactional snapshot during concurrent corrections. No cache or additional indexes are required. The separate REST_API archive is not merged. MVP rate and historical peak-Elo rankings are deferred: coverage/denominator semantics are not established; highest stored season rating is not a historical peak. Current team snapshots distinguish proposed and
confirmed allocations, but no calibrated win probability exists. Navi receives
text only; explicit attachment interpretation requests get an honest limitation.
No persistent conversational history or arbitrary attachment fetching is added.

## Historical REST_API integration (read-only, disabled by default)

Historical access is a separate advanced opt-in: supply
`TEAMS_AI_HISTORICAL_ENABLED=true`, `TEAMS_AI_REST_API_ORIGIN` and
`TEAMS_AI_REST_API_APPROVED_ORIGIN` through a reviewed deployment configuration
(not needed for ordinary `/ask`). These are deliberately **not** enabled by
`ai.enabled=true`. Set them **only after** reviewing the actual deployment
destination, transport and data egress. The origin and its separate approved
origin must match exactly, including `http:` versus `https:` and port.
Only canonical IP-literal origins with no credentials, path, query or fragment
are supported: for a local server, explicitly approve an address such as
`http://127.0.0.1:3000` rather than assuming TLS or using a DNS hostname.
DNS hostnames, link-local/metadata addresses, redirects, arbitrary ports chosen
by a model, user-defined URLs and arbitrary request methods are rejected.
The application constructs fixed GET paths; never enable a model-controlled
proxy. Firewall policy and the actual REST_API service binding must still be
checked by the operator. An IP literal avoids DNS rebinding, but does not
substitute for destination validation by the operator.

| Public tool                     | Input                                  | Projected evidence                                                     |
| ------------------------------- | -------------------------------------- | ---------------------------------------------------------------------- |
| `list_historical_seasons`       | none                                   | Up to 20 season numbers, types and active flags; explicit truncation   |
| `get_historical_player_stats`   | `ign`, `season`                        | Validated IGN, type, wins/losses/streaks; Elo only for Ranked          |
| `get_my_historical_stats`       | `season`                               | Same, using the caller's trusted Discord-to-Minecraft mapping          |
| `get_historical_elo`            | `ign`, `season`, optional `limit` 2–20 | Ranked-only Elo observations and derived observed changes              |
| `get_my_historical_elo`         | `season`, optional `limit` 2–20        | Same, bound to authenticated caller                                    |
| `get_historical_season_summary` | `season`                               | Count of completed game documents in a bounded scan and observed dates |
| `get_historical_comparison`     | `ign`, `firstSeason`, `secondSeason`   | Two verified seasonal public records and numeric differences           |
| `get_my_historical_comparison`  | `firstSeason`, `secondSeason`          | Same with trusted caller mapping; no model-supplied IGN                |

All IGN values must have 3–16 alphanumeric/underscore characters; season
numbers are integers from 1–10000. Only fixed routes are used:
`GET /api/player/:ignUsed?season=N`,
`GET /api/elohistory/:ignUsed?season=N`,
`GET /api/gameHistory?season=N`,
`GET /api/seasons`, and `GET /api/seasons/:number`.
The raw `GET /api/gameParticipation/:gameId` endpoint was inspected but is
**not exposed** to the LLM because its document contents are not needed for
these tools. `/api/custom-query` is never used.

**Bounds and failures:** Per incoming question, at most six REST_API requests
across all historical tool calls and rounds; no retries or HTTP redirects;
1.5-second per-read default deadline; 3-second tool deadline; 128-KiB
response cap; max 500 Elo rows inspected with at most 20 chronological points
returned; max 200 raw game documents scanned; max 200 seasons accepted with
20 returned. Game history currently has no upstream pagination or count
endpoint. If it exceeds a cap, the tool reports unavailable rather than a
misleading partial match total. When approval is absent, historical tool definitions are not offered to the model. No background sync or adapter cache is added:
requests read current upstream responses. The REST_API player controller
currently uses its own 60-second cache, so even a successful historical
player response may reflect that cache. HTTP 404 means not found; 429, 5xx,
timeouts, malformed structures, invalid dates and overlarge responses produce
controlled unavailable results without leaking API error bodies or stack
traces. Historical read failures stop further model inference for that tool
response, avoiding invented figures.

The REST_API `/player/:ignUsed` implementation currently resolves
`latestIGN`, not arbitrary old aliases, and performs its own season lookup
via a locally configured internal URL. The adapter does not repair upstream
availability or assert support for historic name changes. Its Elo endpoint
supplies dated observations, not a guaranteed season-opening checkpoint; the
adapter labels the starting and latest **observed** Elo. When the season type
cannot be verified, Elo is withheld rather than assigning a Relaxed Elo rank.

**External LLM data:** The provider receives the user question, approved
role-filtered guide excerpts, server-selected tool schemas, and the resulting
projected public DTOs. A successful historical DTO contains only validated
season/IGN/statistic/date fields, never raw player documents, Discord IDs,
Minecraft UUIDs, game IDs, MongoDB IDs or full match data. The authenticated
Discord ID is only used in a local trusted lookup, not exposed in the tool
arguments. Organiser snapshots contain counts/booleans and safe checks,
not player identifiers, recovery reasons or raw handles. Source labels
(`REST_API historical stats`, `current bot process snapshot`, or
`Teams bot read-only database`) are attached server-side to the Discord
reply. The current-game snapshot cannot verify durable commits, successful
Discord message delivery, open poll status or timer execution.

**Disable/rollback:** Set `TEAMS_AI_HISTORICAL_ENABLED=false` (or remove
either REST_API origin approval) to disable history requests without disabling
other AI functions. Set `ai.enabled=false` in `config.json` to turn off the entire
`/ask` command. No migrations, scheduled jobs, production config or
REST_API project changes are involved.

## Offline verification and live acceptance

`npm run typecheck` and `npm run tests` validate TypeScript and a fully
offline custom-runner suite (with globally blocked network fetch). New tests
cover Groq, Gemini and Cloudflare fake HTTP text/function replies, invalid/oversize/401/429/5xx
responses, cancellation, bounded admission, read-only tool validation,
role denial, caller identity, REST_API fixture parsing, historical response
bounds, read budgets, redirects, origin approval, Ranked/Relaxed semantics, vetted sources,
symlink rejection, public/organiser isolation, forged role hints, mid-request
revocation, sanitised game snapshots, and disabled-mode behaviour. Neither these tests nor
this document prove provider entitlement, true Pi credential delivery,
actual Discord registration, provider costs or MongoDB performance.

**Not run / requires separate authorisation:** real hosted LLM requests,
real Pi credential/service inspection, production deployment, Discord login
and test-guild interaction, live REST_API endpoint validation, approved HTTP
transport/firewall preflight, MongoDB queries/migrations, provider quota or
cost checks, and modifications to HiveOps.

Before enabling: confirm actual service manager (PM2 vs systemd); approved
channels/test guild; hosted data egress consent (questions, vetted public
context, public player statistics, and organiser-only counts); entitled
model/key delivery; provider account spending and capacity reservation;
end-to-end guild permissions; reliable error responses and rollback via
`ai.enabled=false`. Future work may add shared quotas and further
citation-quality review.
