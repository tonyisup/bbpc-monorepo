# BBPC Convex

Shared Convex backend and workspace API contract for `bbpc`, `bbpc-admin`, and
`bbpc-recording`. The pipeline in `apps/pipeline` consumes the deployed service API.

The guarded SQL production clone remains the migration source of truth until cutover.
Production-derived extracts, staging rows, backups, checkpoints, and reconciliation
details never belong in this repository.

## Foundation invariants

- Missing `systemState` denies every application/domain write.
- Raw function constructors are imported only by `convex/functions.ts`.
- Every endpoint declares its access class through an approved builder.
- Every application write supplies the pinned client API version.
- Migration, control, application, user, admin, and service writes use distinct
  boundaries.
- Clerk issuer configuration is deployment-local; no provider key is committed.
- Public functions have argument and return validators.
- CI rejects unapproved `.collect()`, `.filter()`, and unclassified endpoint exports.

## Environments

| Environment | Convex target | State |
|---|---|---|
| local | `local-tonyisup-bbpc_convex` | developer-only |
| staging | project `bbpc-convex`, reference `staging` | S4 after backup restore, writes enabled for Vercel previews |
| production | deployment `determined-wombat-872` | S4 since the 2026-08-02 cutover; serves Vercel Production |

The staging workflow requires S4 after the development backup restore. Restores copy
the lifecycle state and identity mappings; verify both before testing sign-in.

A restore from production copies production's sign-in links, so a staging sign-in
for an already linked member fails with `IDENTITY_CONFLICT`. After such a restore,
run the internal `identity/maintenance:resetStagingAuth`. It takes no arguments:
it reads the run ID and API version from the restored `systemState` and generates
a batch ID for the audit trail.

```sh
npx convex run --deployment merry-shepherd-928 identity/maintenance:resetStagingAuth
```

To pick the batch ID yourself, pass `'{"batchId":"restore-YYYYMMDD"}'`.

It deletes the `authIdentities` and `servicePrincipals` rows that staging's own
`CLERK_JWT_ISSUER_DOMAIN` did not issue and every `impersonationSessions` row, up to
500 rows per transaction. A run that returns `done: false` schedules the remaining
batches itself under the same batch ID. Members, roles and role
memberships stay, so the next staging sign-in links by verified email and keeps its
roles. It refuses every deployment but staging, and a repeat run changes nothing.
The reset removes pipeline principals copied from production but preserves those
issued by staging's issuer. Provision a staging pipeline principal afterwards only
if staging did not already have one.

The workflow uses a deployment-scoped key named
`github-actions-staging`; the key value belongs in the GitHub `staging` environment as
`CONVEX_STAGING_DEPLOY_KEY`. All Vercel Preview deployments target this staging
deployment; Vercel Production deployments retain the separate production selector.

### Production deploys

The `Deploy Convex production` workflow runs when a merge to `main` changes the
backend (or on manual dispatch from `main`). It first runs the source and
workspace contract checks without secrets, then waits on the protected
`convex-production` GitHub environment. Approving that environment is the separate
production sign-off; only then does the job receive
`CONVEX_PRODUCTION_DEPLOY_KEY`, verify that the key targets
`determined-wombat-872` and not staging, check the deployment's required
environment names and `BBPC_ENVIRONMENT`/`BBPC_API_VERSION`, deploy with
typechecking, and compare the deployed public API with `contracts/convexApi.ts`.
A newer merge waiting for approval replaces an older one, so the latest `main`
deploys. Reject the approval to skip a deploy.

Vercel deploys the apps as soon as a merge lands, so a change the current apps
cannot use must stay backward compatible or land in a backend-only merge that is
approved before the matching app change merges.

The first step refuses to continue unless `convex-production` already exists,
requires a reviewer and limits deployment branches: GitHub would otherwise create a
missing environment with no protection the first time a job uses it.

One-time setup: create the `convex-production` environment with @tonyisup as a
required reviewer and `main` as the only deployment branch, then add a
production deploy key for `determined-wombat-872` to it as
`CONVEX_PRODUCTION_DEPLOY_KEY`. The older
`deploy:production:authorization:check` guard remains for the pre-cutover
inert-deploy boundary and is not used by this workflow.

## Local development

### Movie URLs

Movie saves from web syllabus/extras and the admin catalog/episode flows fetch TMDB
details before writing. They prefer a canonical IMDb title URL, keep `tmdbId` for
the user's TMDB link preference, and fall back to TMDB only when no IMDb ID exists.
A failed detail lookup leaves the save unchanged so it can be retried.

The movie upsert matches the TMDB ID and URL aliases in one transaction, retaining
the existing movie ID and relationships. Duplicate matches or conflicting provider
IDs require administrator review. Older clients cannot replace a known IMDb link
with a TMDB fallback. Deploy the backend matching change before the updated clients.

To inventory staging without changing movie data, run from the repository root:

```sh
pnpm --dir packages/convex-backend run catalog:urls:audit --deployment merry-shepherd-928
```

The tool uses the current Convex CLI login and staging's TMDB key, checks the explicit
staging target/environment, and writes private `report.md` and `report.json` files
under the ignored `packages/convex-backend/.local-migration/movie-url-audit/` directory.
It resolves non-IMDb URLs, flags duplicate identities/destinations and title/year
mismatches, and leaves missing mappings unresolved. Existing IMDb URLs are retained;
their external mappings are not re-fetched. The tool has no apply mode and refuses
an inventory that reaches its 10,000-row limit. Keep reports and extracted rows out
of commits.

After reviewing a report, `catalog/operations:applyStagingImdbUrls` can apply up to
25 explicit movie updates in one transaction. This internal operation only accepts
the staging deployment, current API version and cutover run. It checks each original
URL, TMDB ID, title and year, rejects duplicate provider matches, patches only `url`,
and audits each change. Replaying the same batch is safe. Save a private rollback
snapshot before applying and verify the changed rows afterward.

For reviewed duplicates, `catalog/operations:mergeStagingMovies` merges one group
of 2–25 movies per transaction. It requires matching TMDB IDs, titles, years and
non-conflicting IMDb identities, plus a fingerprint of every movie and its complete
assignment, review, syllabus and ranking references (at most 100 references per
group). It redirects only `movieId`, preserves history IDs and fields, and rejects
cross-movie history/ranking collisions or changed snapshots. The survivor's URL
becomes the reviewed canonical provider URL; redundant movies are deleted only
after confirming they have no references. Each merge records an audit event and
the snapshot fingerprint. A replay fails as stale; read the result before retrying.

`catalog/operations:repairStagingMovieIdentity` separately repairs verified provider
IDs and placeholder URLs. It preserves a known IMDb identity, checks the complete
movie snapshot and destination uniqueness, and changes only `tmdbId` and `url`.
Both maintenance operations enforce the same explicit staging target, API version,
cutover run and application write gate. Before applying, save a private staging
export and a manifest containing the original movies, full references and provider
evidence. After applying, verify deleted IDs, unchanged history, corrected identities
and audits. Ambiguous identities remain for review; shared placeholder URLs are
never evidence that two films are duplicates.

Production cleanup has a separate, disabled-by-default internal entry point bound
to an explicitly approved manifest and exact operation digests. Follow
[the production catalog cleanup runbook](PRODUCTION_CATALOG_CLEANUP_RUNBOOK.md);
the staging maintenance entry points continue to reject production.

### Development commands

1. Use Node 22.6.0 or newer and run `pnpm install --frozen-lockfile` at the monorepo root.
2. Copy `.env.example` to `.env.local` or configure a Convex local deployment.
3. Set `CLERK_JWT_ISSUER_DOMAIN`, `CLERK_M2M_AUDIENCE`,
   `BBPC_ENVIRONMENT`, `BBPC_API_VERSION`, and `TMDB_API_KEY` on that
   deployment. The M2M audience is the Clerk machine ID for the scoped
   `BBPC Convex` receiver.
4. Run `pnpm run check && pnpm run package:check`.

Useful commands:

```sh
pnpm run dev
pnpm run check
pnpm run package:check
pnpm run migration:test:extractor
pnpm run migration:rehearse:local -- --help
pnpm run migration:backup:local -- --help
pnpm run migration:restore:local -- --help
pnpm run performance:benchmark:public
pnpm run performance:benchmark:authenticated -- \
  --local-config .convex/local/default/config.json \
  --admin-identity .local-migration/performance/admin-identity.json \
  --member-identity .local-migration/performance/member-identity.json \
  --pipeline-identity .local-migration/performance/pipeline-identity.json
pnpm run staging:test
pnpm run contract:generate
pnpm run contract:build
```

`contract:generate` uses Convex’s beta multi-repository API generator and excludes
internal functions. The package compiles that generated spec to ordinary JavaScript and
declarations; backend source and schema are not shipped.

## Identity migration rehearsal

The first checkpointed migration slice covers `User`, `Role`, and `UserRole` with
synthetic fixtures:

1. initialize the backend and enter S1;
2. create a fingerprinted identity migration run;
3. import raw users and roles into the deployment-local staging tables;
4. transform roles and users in bounded, resumable batches;
5. transform user-role links only after both parent checkpoints complete;
6. verify expected counts and mark the slice transformed.

Every transform function is internal-only and accepts writes only in S1/S2 for the
matching cutover run. Legacy IDs and normalized keys make retries idempotent; a mismatch,
duplicate normalized key, missing parent, stale checkpoint, or source-fingerprint drift
rolls back the entire batch. Legacy `impersonatedUserId` is checked only by the
aggregate probe and is never extracted or staged. Auth.js accounts, sessions,
verification tokens, and provider tokens are not staged at all.

One fingerprinted global migration run owns independent per-domain run records and
checkpoints. Completing the identity domain therefore does not incorrectly mark the
full migration transformed; later catalog, episode, review, game, ranking, and archive
domains join the same cutover run.

Identity also has an independent post-transform reconciliation pass. It re-normalizes
emails and role keys, re-derives administrator permissions, resolves both user-role
parents again, and compares canonical documents without repairing them. Only exact
field, relationship, and source-count agreement marks the identity domain reconciled.

## Catalog migration rehearsal

The second checkpointed slice covers `Movie`, `Show`, and `Tag`. It preserves every
legacy UUID and deliberately does not merge movies or shows whose normalized
title/year values match. Tags use the approved-candidate normalized key and fail the
transaction on a collision. SQL smallint/int ranges, UUIDs, and tag timestamps are
validated before canonical insertion.

Catalog transforms are internal-only, bounded to 100 rows per invocation, resumable by
legacy-ID checkpoint, and idempotent against matching canonical documents. Finishing
the catalog slice marks only its domain transformed while the shared migration run
remains open. Synthetic tests cover duplicate preservation, retries, rollback,
conflicts, corrupt state, and count reconciliation.

After transformation, a separate read/compare pass rescans every raw catalog row and
checks every canonical scalar and normalized key without repairing data. Its own
resumable checkpoints and expected counts must complete before the catalog domain moves
from `transformed` to `reconciled`; detected drift rolls back the verification batch.

## Episode migration rehearsal

The third checkpointed slice covers `Episode`, `Link`, `Banger`, and
`AudioEpisodeMessage` after the identity domain is transformed. It preserves SQL
calendar dates as `YYYY-MM-DD`, keeps external media as metadata, resolves every
non-null relationship through indexed legacy IDs, and rolls back a batch when a parent
is missing.

Episode slugs preserve their display value and add a normalized key to enforce the
source database’s case-insensitive uniqueness. UUID and SQL integer bounds, real
calendar dates, finite audio timestamps, dependency checkpoints, and final source
counts are validated transactionally. Numeric audio-message IDs use resumable numeric
cursors encoded in the shared checkpoint format.

The independent episode reconciliation pass rechecks every scalar, normalized slug,
and resolved user/episode relationship. Missing parents or canonical drift roll back
the verification batch, and exact per-table counts are required before the episode
domain becomes reconciled.

Production-derived staging is local-only and must be removed before the portable
canonical backup. Cloud staging continues to use synthetic fixtures only.

The local staging command verifies immutable manifests, checksums, row hashes, exact
field/table allowlists, unique legacy IDs, row counts, and private filesystem modes. It
is hard-wired to the Convex `local` deployment and requires explicit acknowledgement
before replacing the allowlisted `migrationRaw*` tables. This makes interrupted staging
repeatable without permitting an accidental cloud import.

## Assignment migration rehearsal

The fourth checkpointed slice covers `Assignment`, `AudioMessage`,
`AssignmentPoints`, and `Syllabus`. It starts only after identity, catalog, and
episodes are reconciled. Assignment, audio-message, and syllabus checkpoints form the
assignment-core barrier consumed by the later reviews slice.

Assignment point links intentionally wait for the `games.points` checkpoint. The
assignments domain remains `running` between those barriers, which breaks the broad
domain cycle without temporary IDs or nullable canonical relationships: reviews can
create assignment reviews, games can then create points, and assignment point links
can finally resolve both parents.

Display slugs are preserved with a normalized uniqueness key. Syllabus owner/order and
assignment/user/point relationship duplicates are rejected transactionally. The
independent reconciliation pass re-resolves every parent and compares every scalar
without repairing drift. The production-derived rehearsal reconciled all 709 assignment
domain rows.

## Review migration rehearsal

The fifth checkpointed slice covers `Rating`, `Review`, `AssignmentReview`, and
`ExtraReview`. It requires the assignment-core checkpoint rather than a finished
assignments domain, allowing review relationships to exist before game points unblock
assignment-point links.

The guarded aggregate probe found 981 movie reviews and 8 show reviews, with no missing
or dual targets and no duplicate assignment-review or extra-review relationships. The
transformer enforces those invariants and preserves both `ReviewdOn` and `reviewedOn` in
raw evidence. Canonical `reviewedAt` uses the approved
`reviewedOn ?? ReviewdOn` precedence; a conflicting pair fails the batch.

Review reconciliation independently re-resolves every user, movie/show, rating,
assignment, review, and episode parent. The production-derived rehearsal reconciled all
1,958 review domain rows.

## Game migration rehearsal

The game slice transforms `GameType`, `GamePointType`, `Season`, `Point`, `Guess`,
`GamblingType`, `GamblingPoints`, `TagVote`, and `QuoteSubmission` after identity and
reviews reconcile. Normalized lookup IDs remain unique, SQL numeric bounds are
enforced, season dates remain calendar strings, and nullable point adjustments stay
distinct from zero.

Completing `games.points` deliberately leaves the games domain `running`. That
checkpoint unlocks `AssignmentPoints`; the remaining five game checkpoints then
resolve assignment-review, point, season, episode, and user relationships. Historical
tag-vote award UUIDs that no longer reference a point become explicit
`legacyAwardTombstone` values during transform and reconciliation. The private source
archive retains the original UUIDs. The final portable scrub removes the UUID values
from canonical documents while retaining the non-rewardable tombstone marker.

An independent pass re-resolves every relationship and compares every mapped scalar
without repairing drift before the domain becomes reconciled. The guarded games
extractor reads all nine source tables in one serializable transaction and emits one
immutable local-only manifest. The production-derived rehearsal reconciled all 3,925
game domain rows.

## Ranking migration rehearsal

The ranking slice transforms `RankedListType`, `RankedList`, and `RankedItem` after
identity, catalog, and episodes reconcile. It accepts only the existing
`MOVIE`/`SHOW`/`EPISODE` type contract and `DRAFT`/`PUBLISHED` statuses, requires every
item to have exactly one target matching its owning list type, and enforces unique
list/rank slots within `1..maxItems`.

Independent reconciliation re-resolves every user, type, list, movie, show, and episode
relationship and detects scalar or ordering drift without repair. The guarded ranking
extractor captures all three tables in one serializable local-only snapshot. The
production-derived rehearsal reconciled all 23 ranking rows.

## Archive migration rehearsal

The archive slice preserves all 433 `Archive.Posts` rows after episodes reconcile,
including 327 nullable episode relationships and 106 intentionally unlinked posts.
Legacy SQL integer IDs remain indexed, `PostedOn` uses the approved UTC conversion
rule as other legacy timestamps, and empty content or title strings are retained
without normalization.

Its bounded transform and independent reconciliation pass detect missing episode
parents, source-count drift, invalid cursors, and canonical scalar or relationship
changes. The guarded extractor reads the archive table in one serializable local-only
snapshot. The production-derived rehearsal reconciled all 433 rows. Approved canonical
retention is backup-only, with no product-facing archive query.

## Durable external side effects

UploadThing deletion is modeled as a canonical `sideEffectIntents` record created in
the same Convex transaction that removes episode or assignment audio metadata or
replaces a profile image. A scheduled action claims each intent with a lease, calls the
documented
`POST /v6/deleteFiles` REST endpoint using the API key decoded from
`UPLOADTHING_TOKEN`, and records only a redacted error code. The provider SDK is not a
runtime dependency.

Dispatch is idempotent by operation and canonical resource ID. Transient failures use
bounded 1-minute, 5-minute, 30-minute, and 2-hour delays before reaching a terminal
state on the fifth failed attempt. Administrator reads omit provider keys;
compare-and-swap redrive supports terminal recovery and intentional remote-state
reconciliation. The application write gate is checked before a provider call, and the
final portable scrub refuses unresolved pending, processing, retry-scheduled, or
terminal intents.

Profile uploads check the authenticated action gate before UploadThing accepts a file.
The owner then atomically adopts the new URL/key and queues the prior UploadThing key.
If adoption fails, the client attempts to queue the unadopted file through the same
durable cleanup path and explicitly directs the user to operator recovery if that
second write is unavailable. New image keys and opaque upload IDs are stored only on
the canonical user document and are omitted from profile reads. The admin consumer
exposes redacted native pagination plus compare-and-swap retry/reconciliation at
`/admin/side-effects`.

## Feedback email alerts

Each accepted `feedback.member.submit` schedules `feedback/alerts:sendFeedbackAlert`
in the same transaction, so only saved feedback is emailed. The action sends a
plain-text email through Resend's `POST /emails` REST endpoint with the category,
message, page, sender and a reply-to of the sender's address. Subjects outside
production start with the environment, such as `[staging]`.

Set these Convex deployment environment variables to turn alerts on:

- `RESEND_API_KEY`: a Resend API key with sending access.
- `FEEDBACK_ALERT_EMAIL_TO`: the recipient, or several separated by commas.
- `FEEDBACK_ALERT_EMAIL_FROM` (optional): defaults to Resend's
  `onboarding@resend.dev`, which delivers only to the Resend account's own address.
  To alert anyone else, verify a domain in Resend and set a sender on it.

Without the key or a recipient, submissions still save and appear in the admin inbox,
with no email. Timeouts, 408, 429 and 5xx responses retry after 1 and then 5 minutes,
three attempts in all. A Resend idempotency key per feedback row prevents duplicates.
Other failures are logged by outcome only, never with the message or sender.

## Raw-staging and portable scrubs

After identity, catalog, and episodes are each independently reconciled, an internal
`foundation-v1` scrub may remove their raw staging and migration checkpoints in bounded
batches. It records per-scope deletion totals, refuses to finish while any raw row or
checkpoint from any run remains, and retains canonical data, domain/run records, scrub
state, and audit evidence.

This is an intermediate data-minimization milestone, not the portable-backup gate.
The final `portable-v1` scrub requires all eight domains reconciled. It records a
zero-or-greater deletion result for every domain, removes all 31 raw staging tables
across every run, strips archive-only legacy tag-award UUIDs while retaining their
non-rewardable marker, then removes checkpoints, migration/domain/scrub records,
impersonation sessions, and service principals in bounded batches. Its final atomic
step writes audit evidence, removes its own scrub record, and deletes the local
`systemState`, restoring the backend's default-deny state before backup.

The 51-table portable allowlist is schema-tested: canonical domain tables, approved
auth identities, durable side-effect intents, recording data, and audit evidence are
retained. The independently reconciled public recording catalogs may be populated in
S1, while session/history tables remain a fail-closed blocker until their separate
source disposition is approved and reconciled. Every other current table is explicitly
classified for deletion, and adding an unclassified table fails tests. The portable scrub is
intentionally one-way once `systemState` is removed and must not be executed until the
runbook's production-derived rehearsal and backup gate are approved.

The guarded local rehearsal is specified in
[`MIGRATION_REHEARSAL_RUNBOOK.md`](./MIGRATION_REHEARSAL_RUNBOOK.md). Its manifest-derived
86-step plan is checked against real function exports, initializes S1 before staging so
interruptions remain resumable, preserves raw document IDs after checkpoints begin, and
uses persisted domain/checkpoint progress to skip completed work. It stops with all
eight domains reconciled and raw evidence intact.

The first production-derived local result is recorded in
[`MIGRATION_REHEARSAL_RESULT_2026-07-24.md`](./MIGRATION_REHEARSAL_RESULT_2026-07-24.md).
It reconciled all 9,283 migrated rows across 62 completed checkpoints and records only
aggregate counts, timings, and defect dispositions.

The one-way scrub, guarded backup, exact disposable restore, and zero-insert
reconciliation replay have passed twice against private local targets; the second
target also passed the explicit S2 rollback. The second production-derived result is
recorded in
[`MIGRATION_REHEARSAL_RESULT_2026-07-27.md`](./MIGRATION_REHEARSAL_RESULT_2026-07-27.md).
The aggregate SQL-to-Convex latency and migration-throughput result is in
[`PERFORMANCE_ACCEPTANCE_RESULT_2026-07-27.md`](./PERFORMANCE_ACCEPTANCE_RESULT_2026-07-27.md),
and the unsigned production operator record is
[`CUTOVER_GO_NO_GO.md`](./CUTOVER_GO_NO_GO.md).

The performance command is deliberately localhost-only. It mirrors the anonymously
comparable SQL workflow baseline with matching warm-up, sequential, and concurrency
sample counts, writes only aggregate evidence to the private `.local-migration`
directory, and fails if a Convex p95 exceeds the SQL baseline by more than 20%.

The authenticated performance command is reserved for an identity-bearing rehearsal
target. It requires the mode-`0600` local Convex configuration plus three distinct,
mode-`0600` identity files containing only `issuer`, `subject`, and
`tokenIdentifier`. It uses local admin impersonation to exercise the already-linked
administrator, member, and pipeline principals. Neither the admin key nor identity
claims are written to its aggregate output.

## Public episode read API

The first consumer-facing domain slice exposes anonymous, read-only episode functions:

- `episodes.public.latestPublished` takes an explicit `YYYY-MM-DD` bound so cached
  Convex queries never depend on the server wall clock, and explicitly supports the
  preserved `published`/`Published` spellings that SQL compared case-insensitively;
- `episodes.public.nextScheduled` chooses the highest-numbered `next` or `recording`
  episode through a compound index;
- `episodes.public.getBySlug` applies the approved trim/NFKC/lowercase lookup rule; and
- `episodes.public.getByLegacyId` supports the temporary SQL-UUID adapter path;
- `episodes.public.search` performs bounded full-text matching across episode and
  assigned-movie titles, de-duplicates canonical IDs, and preserves date-desc order; and
- `episodes.public.listPage` passes native Convex pagination options through unchanged;
  and
- `episodes.public.results` returns only the public winning-gamble and correct-guess
  fields needed by an episode page, with independent 50-row assignment, review, guess,
  and winner limits. For an episode that is not published it returns both lists empty.

The shared episode DTO contains the episode display fields, assignments, public user
name/image, movies, extras, shows, and links needed by the primary site. It deliberately
limits users to public name/image fields; the prior broad Prisma include also returned
identity fields such as email. The results DTO similarly omits notes, emails, losing
wagers, and incorrect guesses. Relationship fanout is bounded and missing canonical
parents fail closed instead of returning a partial graph.

`games.gambling.hasWonForEpisode` derives the member from Clerk and returns only the
boolean needed by the primary home-page banner. It inspects at most 25 episode
assignments and applies the existing 500-entry per-user/assignment gambling bound. It
returns `false` until the episode is published.

Authenticated episode audio operations replace the primary app's owner-scoped Prisma
routes. `episodes.audio.listMine` uses native pagination over a compound
user/episode/created-at index, and `usageForEpisode` enforces the bounded 50-message
domain cap. `updateMine` and `deleteMine` derive ownership from Clerk identity, return
the same `NOT_FOUND` result for absent and non-owned rows, require S3 plus the pinned
client API version, and write cutover-scoped audit evidence.

Administrator episode operations provide exact ID/number reads, create/update
lifecycle mutations, bounded native audio-message pagination, link add/remove, and
administrator-authored audio metadata. Slugs use the legacy-compatible normalized
algorithm with bounded collision allocation, optional metadata can be explicitly
cleared, and transitions to `recording` or `published` transactionally lock pending
gambling entries. Setting an episode to `published` is also what releases its game
results to listeners (see [Result hold](#result-hold)). All writes require
administrator access, S3/S4 application writes,
and the pinned client API version, and emit PII-free audit evidence. Hard episode
deletion remains deferred until its relationship-cascade contract is verified; remote
audio-file deletion remains deferred until it can use a durable external-effect intent.

## Public catalog read API

The local catalog read slice exposes anonymous exact-ID reads, bounded full-text title
search, exact four-digit year matching for movies, and native title/year pagination for
movies and shows. Search limits are validated from 1 through 20, blank searches return
no rows, and year/title matches are de-duplicated by canonical Convex ID without merging
the intentionally preserved catalog duplicates.

These functions read only the migrated local catalog.

Authenticated `catalog.external` actions provide bounded TMDB movie/show search and
detail lookups without depending on application write state. Searches normalize at most
200 characters, accept pages 1 through 500, return at most 20 typed results, and skip
the upstream call for a blank query. Requests use an eight-second timeout and translate
missing configuration, transport failures, rate limits, HTTP failures, invalid JSON,
TMDB error envelopes, and malformed records into bounded domain errors without exposing
the API key. Set `TMDB_API_KEY` as a Convex deployment environment variable; it is never
committed or returned to clients. An internal-only smoke action returns just page,
result-count, and first-ID-presence evidence, allowing upstream validation without a
linked Clerk subject or changes to preserved rehearsal data.

Authenticated `catalog.write` mutations preserve the legacy ranked-list workflow:
movie and show inputs are validated and upserted by an exact indexed URL match. Existing
imported duplicate URLs remain separate; an upsert updates one deterministic match and
never collapses rows. Administrator mutations can edit shows or delete unreferenced
movies and shows. Deletes inspect every canonical assignment, syllabus, review, and
ranked-list relationship through indexes and fail closed instead of orphaning data. All
writes require S3/S4, the pinned API version, and emit catalog-value-free audit evidence.

## Administrator identity read API

The admin slice now exposes administrator-only exact user and role reads, native
name-ordered user pagination, and the complete bounded role list. User DTOs include
admin-safe identity fields, resolved role memberships, the derived `isAdmin` flag, and
the highest unassigned syllabus entry with its movie title. `identity.roles.mine`
separately gives any authenticated user their own resolved memberships without exposing
the broader administrator surface.

Role membership hydration is limited to 50 entries per user and syllabus hydration to
100 entries per user; missing referenced roles or movies fail closed. Role summaries
inspect at most 101 memberships and return a capped `userCount` plus
`userCountIsExact`, so consumers never mistake a bounded count for an exact total.

Administrator mutations create and update normalized user profiles, switch users
between `active` and `disabled`, create/update/delete unassigned roles, and assign or
remove role memberships. The legacy hard user delete maps to `setUserStatus("disabled")`
so authentication stops without orphaning domain history, Clerk links, or immutable
audit evidence. Normalized email and role-name collisions fail transactionally, role
permissions are derived from the admin flag, and changes that would remove the final
active administrator are rejected. All identity mutations require administrator access,
S3/S4 application writes, and the pinned client API version, and emit PII-free audit
evidence.

## Clerk identity linking

The first-use Clerk mutation is deliberately unavailable until S3/S4 application writes
are enabled. A verified email can claim exactly one active, unlinked migrated user; zero
matches creates a new ordinary canonical user. Unverified email, duplicate migrated
candidates, disabled users, reused subjects, and already-claimed users fail closed.
Repeated calls from the same Clerk identity are idempotent and refresh only the
deployment-local last-seen evidence. Link audits contain the canonical user ID and link
mode, never email, subject, or token values.

Separate internal migration mutations pre-provision the approved member/admin smoke
identities and least-privilege pipeline principal during S1/S2. User provisioning
requires an exact migrated legacy ID plus matching normalized verified email. Pipeline
permissions are bounded, normalized capability names. Both operations are run-scoped,
idempotent, conflict-safe, and emit value-free audit evidence without enabling ordinary
first-use linking before S3.

## Pipeline content API

The least-privilege pipeline principal uses authenticated Convex functions instead of
direct database access. Its JWT must resolve to an active, pre-provisioned service
principal with `pipeline:publish`; the configured Convex auth provider also requires
the token audience to contain the scoped receiver machine ID in
`CLERK_M2M_AUDIENCE`. Human Clerk sessions continue to use the separate `convex`
audience. Read access is available only to that registered principal, while
mutations additionally require S3/S4 application writes and the pinned client API
version.

The content surface provides exact episode and episode-context reads by date or ID,
native paginated movie-catalog and episode-date scans, and poster lookup for at most 50
distinct movie IDs. Catalog and date pages are limited to 100 rows, episode assignment
and extra-review hydration is limited to 50 relationships of each kind, and duplicate
episode dates or broken relationships fail closed.

`publishEpisodeSeo` uses an exact previously-read SEO snapshot for optimistic
concurrency. A retry whose desired state is already present succeeds without writing a
second audit event; otherwise stale state conflicts. `upsertEpisodeFromAudio` is
idempotent for an existing date with identical number and title, allocates the slug on
the server for a new published episode, and rejects metadata drift. Operation IDs are
bounded value-free labels and appear only in audit metadata.

## Result hold

Points are awarded at the recording, but listeners see a result only once its episode
is published (status `published` or `Published`). `convex/games/resultEmbargo.ts`
works out which points and wagers belong to unpublished episodes, and every
listener-facing read leaves them out:

- `games.public.currentPerformance` and the totals, standings, and point pages in
  `games.member` omit points awarded for an unpublished episode.
  `myLatestPointChange` skips them too.
- `episodes.public.results` returns no winners, and `games.gambling.hasWonForEpisode`
  returns `false`.
- A listener's own wagers (the `games.gambling.mineFor*` queries and
  `games.member.mySeasonWagers`) show a settled wager as `locked` with no
  `awardPoint`.
- A listener's own guesses (`games.guesses.mineForAssignment`, `mineForAssignments`,
  and the `submit` response) carry no `point`, host `rating`, or `reviewedAt`.
- A listener's own quote entry reads `placement: null` and `scored: false`.
- `reviews.public.listMovieReviewsForYear` omits a review until every episode it is
  linked to is published.

Available points follow the same rule. Awards from an unpublished episode are not
counted and settled wagers on it keep their stake reserved, so winnings cannot be
wagered until the episode is published. Administrator and recording reads are not
held. The hold is computed at read time from the episode's status, so an administrator
setting it to `published` releases the results. Reads that total or page points fail
with `CONFLICT` once more than 200 episodes are unpublished.

## Quotabunga API

Authenticated members read their entry for any one episode with
`games.quotes.mineForEpisode` (`NOT_FOUND` for an unknown episode). `currentForMe` still
resolves the newest `next` or `recording` episode and stays deployed only for web clients
released before `mineForEpisode`. Entries stay attached to the episode they were
submitted for, so an aired episode shows the member's entry locked. Entries follow the
same round window as predictions and wagers: a `next` episode accepts writes, and a
`recording` episode accepts them until its `predictionClosesAt` deadline, so all three
lock together. `submitMine`, `withdrawMine`, and `checkPossibleDuplicate` take an
optional `episodeId` naming the episode, falling back to the current one. Writes judge
the window on the server clock; `submitMine`'s optional `now` only stamps the entry. A
write outside the window fails with `CONFLICT` (`ROUND_LOCKED`), and a write naming an
unknown episode is `NOT_FOUND`. `mineForEpisode` requires the client's `now` (epoch
milliseconds) for its `isOpen` flag; `currentForMe` accepts it and, without one, reports
only a `next` episode as open. Ownership is always derived from the linked Clerk
identity, and the mutation upserts at most one submission per user and episode. Scored
submissions cannot be edited or withdrawn. Member responses expose the public quote
fields and score state but never administrator notes. Until the entry's episode is
published, `placement` reads `null`, `scored` reads `false`, and `updatedAt` equals
`createdAt` (see [Result hold](#result-hold)).

A submission may carry a clip range. `clipStartSeconds` and the optional
`clipEndSeconds` accept finite seconds from 0 through 86400, fractions included. An end
also needs a `clipUrl` and must be greater than the start, or the write fails with
`VALIDATION_FAILED`. Explicit `null` clears the end. A write that omits
`clipEndSeconds`, as clients released before clip ranges do, keeps the saved end only
while the URL and start are unchanged. Member and administrator responses return
`clipEndSeconds`, or `null` for rows saved without one, and administrator
`createForUser` and `updateContent` follow the same rules.

While a member enters a quote, `games.quotes.checkPossibleDuplicate` performs a bounded
full-text candidate search and returns only whether a similar prior submission may
exist. The advisory check accepts an optional source title, excludes the member's own
submission for that episode, and never prevents a submission when it finds a possible
match or is temporarily unavailable. The same check searches public transcript passages and
returns up to three published episodes whose transcript contains a close match, with
the passage timestamp and a short excerpt. Transcripts are already public, so these
matches name the episode; other listeners' submissions stay a yes/no answer. Quotes of
fewer than four words need a near-exact transcript match.

Before the web app calls YouTube for the Quote Finder, authenticated
`games.quotes.reserveVideoSearch` spends one search. It takes only the client API
version and returns `{ ok: true }` or `{ ok: false, scope, retryAt }`, where `scope` is
`user` or `site` and `retryAt` is epoch milliseconds. Two convex-helpers token buckets
in the `rateLimits` table hold the budget: a burst of 6, then 12 searches a day per
member, and a burst of 45, then 50 a day across the site. A bucket admits at most its
burst plus its daily rate in any 24 hours, so the site stays under the API key's
default quota of 100 searches a day. Both buckets are checked before either is spent,
so a refusal costs nothing. The limits live in `convex/games/limits.ts`.

The Quote Finder assistant spends from its own budget. At the start of each assistant
run, before it looks up the candidate videos or calls Gemini, the web app calls
authenticated `games.quotes.reserveQuoteLocate`. It returns the same shapes as
`reserveVideoSearch` and also takes `serverKey`, which must match the deployment's
optional `QUOTE_LOCATE_SERVER_KEY` environment variable. Only the web server holds that
value, so a signed-in listener calling the mutation directly can't spend runs. Without the
variable, or with a key that doesn't match, it refuses with `FORBIDDEN` and spends
nothing. Its token buckets allow a burst of 5, then 2 runs a day
per member, and a burst of 30, then 2 a day across the site. That is at most 90 runs in
30 days, which keeps the assistant under its $5 monthly limit even when every run uses
a full 3-minute video and the whole output cap. Search and assistant budgets are
separate, and a refusal from either bucket spends nothing.

`games.quotes.getAdminReuseReport` estimates how likely a submission's quote was
already used, for administrators. It compares the quote with similar submissions and
with all transcript passages from episodes numbered before the submission's own
episode, and returns each episode's evidence with a 0–1 likelihood. Within an episode
the strongest evidence counts. Across episodes, clear matches combine as independent
chances, while near-misses and short everyday phrases count only once, so many weak
hits cannot add up to a confident result. Included or placed submissions and matching
source titles weigh more; rejected submissions and short transcript phrases weigh
less. Transcript matching uses at most a quote's first 60 words. Candidate searches
are bounded, and `limited` reports when a search stopped at its limit while its last
result was still relevant. The number is a heuristic estimate, not a calibrated
probability.

Administrator operations provide bounded episode selectors, exact and per-episode reads,
submission creation and correction, moderation, seeded bracket ordering, placement
awards, and deletion. Only `INCLUDED` submissions can be randomized or awarded.
Randomization is deterministic for a caller-supplied normalized seed; placements are
unique and map to 40, 20, and 10 point events. Award creation, recalculation, clearing,
and quote updates happen atomically, and a quote refuses to alter or delete a point
shared by another relationship or owned by a different user or season.

Aggregate-only rehearsal inspection found two source submissions. Both are
`SUBMITTED`/`MOVIE` rows with clip metadata and listener notes, neither has a point, and
there are no duplicate user/episode or bracket/placement keys and no invalid placement
or clip-start values. Synthetic tests cover access/write gates, open-round ownership,
normalization, deterministic brackets, award recalculation and cleanup, relationship
corruption, audit privacy, and bounded reads.

### Public archive

Two anonymous queries back the public Quotabunga page at `/game/quotabunga`. `today` is
the caller's `YYYY-MM-DD` date.

- `games.public.quotabungaSeasons({ today })` lists every season with a quote
  submission, plus the current season, newest start date first. Each row carries
  `id`, `title`, `startedOn`, `endedOn`, and `isCurrent`. It inspects at most 100
  seasons and fails with `CONFLICT` beyond that.
- `games.public.quotabungaSeason({ seasonId, today, now })` returns that season's
  `rounds` and `listeners`, or `null` for an unknown season. A round is one episode,
  highest episode number first, with a `state` of `open`, `locked`, or `revealed`.
  Only a `revealed` round, one whose episode is published, returns `entries` (quote,
  source, clip link and range, `inBracket`, `placement`, and the listener's `id` and
  `name`) and the episode `slug`. Until then a round returns its episode and
  `entryCount` but no entries.
  Rejected entries, listener notes, and administrator notes are never returned.
  `listeners` tallies each listener's `wins` (first places), placement `points`, and
  `entryCount` across revealed rounds. `now` (epoch milliseconds) only decides whether
  an unrevealed round reads as `open` or `locked`. More than 2000 submissions in one
  season fail with `CONFLICT`.

### Public standings

Two anonymous queries back the public standings page at `/game/standings`. `today` is
the caller's `YYYY-MM-DD` date.

- `games.public.standingsSeasons({ today })` lists every season with a point, plus the
  current season, newest start date first, in the same row shape as
  `quotabungaSeasons`. It inspects at most 100 seasons and fails with `CONFLICT`
  beyond that.
- `games.public.seasonStandings({ seasonId, today })` returns that season's standings
  in the same shape as `currentPerformance`, or `null` for an unknown season. Points
  for unpublished episodes are left out, as they are from `currentPerformance`, and
  more than 2000 points in one season fail with `CONFLICT`.

## Season progress API

A season can declare an optional `episodeCount`, a whole number from 1 through 500.
Administrator `games.seasons.create` and `update` accept it, `null` leaves it unset or
clears it, and every season DTO returns it or `null`.

`games.public.currentPerformance` also returns `recordedEpisodeCount`. Episodes are not
linked to seasons, so it counts dated episodes of any status from the season's start
through `today` or the season's end date, whichever is earlier, and stops counting at
500. It is `null` when the season has no episode count or start date. The standings
and points `currentPerformance` returns leave out results for unpublished episodes (see
[Result hold](#result-hold)).

Authenticated `games.member.myLatestPointChange` takes the caller's `YYYY-MM-DD` date
and returns `seasonId`, `lastScoredAt` (the season's latest point time), and the
signed-in member's `points` (`earnedAt`, `pointValue`) from the 36 hours up to it.
Points from 08:00 UTC on the day after `today`, the end of a Pacific standard-time day,
are ignored so a mistyped future date cannot pin the result. Clients sum the points
on the latest point's Pacific day as the last-episode change. It returns `null` when
there is no current season or no season point dated through today, and more than 200
matching points fail with `CONFLICT`. Points for unpublished episodes are skipped, both
when finding the latest point and in the member's `points`.

Administrator `games.points.listForSeasonPage` items carry an `episode` (`id`,
`number`, `title`) resolved through the point's assignment link, guess, or wager
assignment, falling back to its quote's episode. It is `null` for manual adjustments or
when the chain has no episode.

Administrator `games.seasons.getEpisodeTimeline` takes a `seasonId` and the caller's
`YYYY-MM-DD` `today`, and returns the season's episodes so far, newest first: dated
episodes of any status from the season's start through `today` or its end date,
whichever is earlier. It is empty when the season has no start date. Each item has the
`episode` (`id`, `number`, `title`, `date`, `status`, `slug`) and a summary of the
season's activity for it: `points` (`total`, `count`), `guesses` (`count`, `scored`),
`wagers` (`count`, `pointsWagered` excluding rejected wagers, `won`, `lost`),
`quotes` (`count`), and `players` (`user`, `total`), highest total first, covering
everyone with activity on that episode. Points resolve to episodes the same way as in
`listForSeasonPage`; manual adjustments appear in no episode. More than 100 episodes,
25 assignments per episode, 200 point links per assignment, 2,000 season points,
guesses, or wagers, or 2,000 season quotes fail with `CONFLICT`. Unlike the public
standings it includes results for unpublished episodes.

## Member season API

Authenticated members read their own season history through `games.member`. `today` is
the caller's `YYYY-MM-DD` date, and every function that takes a `seasonId` returns
`NOT_FOUND` for an unknown season. Every function here applies the
[result hold](#result-hold): totals, `available`, standings, and point pages leave out
points for unpublished episodes, and `mySeasonWagers` shows a settled wager on one as
`locked` with no award.

- `mySeasons({ today })` lists the seasons the caller has scored in, plus the current
  season even before their first point, current season first and then newest start
  date. Each row carries the season, `isCurrent`, the caller's `total` and
  `pointCount`, and, for the current season only, `available` points (earned minus
  pending and locked wagers), `recordedEpisodeCount`, and `standing` (`rank` among
  every scoring player and `playerCount`, equal totals sharing a rank). Past seasons
  return `null` for those three, and the current season's `standing` is also `null`
  before the caller's first point. It inspects at most 100 seasons and fails with
  `CONFLICT` beyond that. Each season is its own bounded read; more than 2000 points
  for one member in one season fail with `CONFLICT`, and a season with more than 2000
  points in total has no `standing`.
- `mySeasonOverview({ seasonId, today })` returns the same summary for any one season,
  with `available`, `recordedEpisodeCount`, and `standing` resolved, plus every
  player's `userSummary` and season `points` in the `currentPerformance` shape. A
  season with more than 2000 points keeps the member's own totals but returns
  `rankingAvailable: false`, `null` standing, and empty `userSummary` and `points`.
- `mySeasonPointsPage({ seasonId, paginationOpts })` pages the caller's points in that
  season, newest first, at most 100 per page. Each item is a point plus its
  `assignment` (with movie and episode) and `episode` (`id`, `number`, `title`,
  `status`, `slug`), resolved through the point's assignment link, guess, or wager,
  falling back to its quote's episode. Manual adjustments carry `null` for both.
- `mySeasonStanding({ seasonId })` returns the caller's `standing` in any one season, or
  `null` before their first point there or when the season is too large to rank. The
  profile asks it once per past season.
- `mySeasonWagers({ seasonId })` returns the caller's wagers in that season, newest
  first, as `games.gambling` entries. More than 500 wagers in one season fail with
  `CONFLICT`.

## Ranked-list API

Authenticated users can list their own ranked lists, filter by target kind, read a list
they own, and create or edit lists through their Clerk-derived identity. Administrators
retain explicit oversight of any list, including filtered native pagination and owner
transfer. Type discovery is authenticated; type creation, constraint changes, and
deletion are administrator-only. A referenced type cannot change target kind, shrink
below an existing item, or be deleted.

Each item has exactly one movie, show, or episode target matching its list type. Ranks
and targets are unique per list and bounded by a 1–100 type capacity. Upserting an
existing target moves it and swaps an occupied destination back to the prior rank;
upserting a new target into an occupied rank replaces that slot. Single-item moves
shift the intervening range, while bulk reorder requires the complete, duplicate-free
current item set and writes dense ranks atomically. List deletion cascades through its
bounded items in the same transaction.

Aggregate-only rehearsal inspection found one movie-list type, three lists owned by
three users, and 19 movie items. The configured and observed maximum is 10 items; there
are no invalid statuses, target shapes, target/type combinations, ranks, duplicate
list/rank keys, or duplicate list/target keys. Synthetic tests cover owner/admin access,
write gates, target hydration, all ordering modes, filtering/pagination, type
constraints, capacity, cascade deletion, broken relationships, and audit privacy.

## Recording API

The shared recording namespace owns sessions, invite capabilities, participants, RTC
presence/signals, events, manifests, session favorites, segment templates, sounders,
and upload metadata. Audio blobs remain in Azure storage.

A linked Clerk user with the normalized Host role, or an administrator, creates a
session. Guest participation is a separate capability boundary and never creates or
inherits BBPC account privileges. Invite and participant access tokens are stored only
as SHA-256 digests and are never returned by the backend. All capability mutations
still require S3/S4 plus the pinned client API version; reads require a valid
session/client/token tuple. Session ownership, canonical episode links, upload host and
episode fields, owner-only manifests, and participant-scoped event identities are
derived or checked server-side.

Every collection, payload, cleanup, and retention operation is bounded. Public catalog
reads remain anonymous, while template/sounder replacement and destructive cleanup are
administrator-only and audited. Session capabilities are not part of the reusable
account identity model and will be regenerated rather than copied as plaintext during
recording-source reconciliation.

The sounder catalog is bounded at 1,000 entries to cover the observed source inventory.
Template sounder references retain their bounded Azure blob paths. The run-scoped
`migration:recording-catalogs` command reads only the standalone deployment's public
catalog queries, normalizes and hashes the payload, imports it atomically through the
S1 migration gate, and verifies aggregate counts plus the SHA-256 digest. It is
idempotent and writes one value-free audit event on the first import. A mode-`0600`,
value-free reconciliation manifest binds those counts and digest into the guarded
portable-backup expectation; session/history tables remain required to be empty.

The old standalone recording history is retained as backup-only rather than imported
into the shared namespace. `migration:recording-archive -- --dry-run` pins the exact
source deployment by a value-free SHA-256 fingerprint without reading rows.
After the separate private-backup approval, the execute form exports the eleven-table
standalone snapshot into `.local-migration/`, checks the strict table allowlist and
reconciled public-catalog counts, and records only aggregate table counts and hashes.
The snapshot is explicitly labeled as containing private values and plaintext legacy
capabilities and must never be imported into shared Convex.
`migration:recording-archive:restore` restores it only into an isolated disposable
local backend, compares every canonical table hash, deletes that backend, and retains
only value-free restore evidence.

## Workspace consumers

TypeScript consumers use the private pnpm workspace package:

```ts
import { api } from "@tonyisup/bbpc-convex-api";
import {
  BBPC_API_VERSION,
  type DomainErrorData,
} from "@tonyisup/bbpc-convex-api/contracts";
```

The workspace dependency version must exactly match `package.json`. Staging deploy CI
verifies that the deployed public contract is semantically identical to the committed
artifact. The comparison canonicalizes generated property and union ordering because
Convex can return equivalent function metadata in a different order across deployments.
Signature changes still fail closed. Previous compatible backend functions remain
deployed until every consumer has moved off the prior contract.

## Deployment safety

`master` deploys only to the isolated staging reference after all checks pass. Production
has no workflow or key yet. Before any staging deploy, CI parses the deploy-key header
without printing secret material and requires the exact staging deployment
`merry-shepherd-928`, while explicitly forbidding production
`determined-wombat-872`. It then requires all four backend environment-variable names,
requires `BBPC_ENVIRONMENT=staging`, and requires `BBPC_API_VERSION` to match the
package version. The post-deploy contract generator follows that already-verified
deploy-key target rather than selecting production by flag. Creating production,
initializing `systemState`, or entering S1–S4 requires the migration runbook and its
explicit backup/reconciliation gates.

Immediately after deployment, CI also calls the staged backend through its canonical
deployment URL. The value-free invariant gate requires the expected API version, the
explicit lifecycle state committed in the workflow, application writes disabled,
successful anonymous sounder/template reads, authentication denials for
member/administrator/pipeline reads, and a `WRITE_DISABLED` denial from a dedicated
mutation whose handler always fails without writing. The initial publication required
an uninitialized target; after synthetic acceptance the workflow requires S2, no first
application write, and writes still disabled. It reports only aggregate counts and
never sends or prints the deploy key.

The separate staging acceptance procedure is defined in
`STAGING_ACCEPTANCE_RUNBOOK.md`. It creates a deterministic private fixture with two
synthetic users, one synthetic administrator membership, and one publish-only pipeline
principal. The initializer refuses a nonempty target, reconciles identity data, enters
write-disabled S2, and records only aggregate evidence. The authenticated gate then
reads four distinct compact JWTs from private files, proves administrator/member/pipeline
reads and unlinked-identity denial, and calls actor-specific mutations that can never
write even if the write gate is accidentally enabled.

Staging acceptance run `staging-acceptance-20260727-01` completed on 2026-07-28.
The fresh-target check found zero nonempty tables; synthetic initialization reconciled
two human principals and one publish-only pipeline principal in S2 with zero production
rows. The authenticated gate passed three reads, one unlinked denial, and three blocked
writes. Its three temporary human sessions were revoked and all four token files were
removed immediately afterward.

All third-party GitHub Actions are pinned to verified full commit SHAs, and a
repository test rejects mutable remote action references. `CODEOWNERS` assigns the
workflow and deployment-checker controls to `@tonyisup`. Local security reports under
`.gstack/` are ignored and must not be published.
