# Backend build plan

**Status:** built and tested on this machine, not deployed (2026-11-16). Still to run: the three checks that need PostgreSQL in Docker (§10). · **Planned:** 2026-11-14 · **Repo:** `Underrated-prompt-backend` (this folder)

This is the plan the backend was built from: the database, the API, the background job that publishes the site's data, the AWS setup, and switching the frontend from demo mode to the real thing. How it works as built is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); deploying it, in [docs/RUNBOOK.md](docs/RUNBOOK.md).

It builds on `ARCHITECTURE.md` (now `docs/ARCHITECTURE.md`). Where the two differ, §3 lists the change and the reason.

---

## 1. What gets built

**For visitors (no login)**

- The Visitors and Live counters.
- Likes (one per browser), copy counts and view counts.
- Reporting a prompt.

**For creators (Google sign-in)**

- Profile: create, edit, check whether a handle is free.
- Image uploads for example results.
- Submit a prompt; edit or withdraw it while it's waiting or rejected; delete it.
- "My submissions" with status, rejection reason and counters.

**For you (admin)**

- The review queue, with the originality check that finds similar published prompts.
- Approve, reject with a reason, remove a published prompt.
- A reports list, and banning or unbanning a creator.
- A log of every admin action.

**Behind the scenes**

- The **publisher**: a background job that turns the database into the files the site reads (feeds, trending, prompt pages, counters, creator pages, search index, link previews, sitemap) and makes approved images public.
- The AWS setup written as code (CDK): network, database, sign-in, storage, API, CDN and firewall, alarms, budget kill switch.
- A local version that starts with one command and needs no AWS account.
- Tests, GitHub Actions checks, a deploy script and a runbook.

**Frontend hookup** (in the frontend repo): replace the in-browser mock with the real API, real Google sign-in and real image uploads. Demo mode stays available behind a setting.

**Not in this build:** comments, Skills, prompt of the day, "still works?" votes, emails to creators, self-service account deletion, server-side search. The design leaves room for each of them.

---

## 2. How it stays fast and cheap as it grows

1. **Reading never touches a server.** Every page reads small files from the CDN. This is the core of `ARCHITECTURE.md` and doesn't change.
2. **Writes are tiny inserts; counting happens once a minute.** A like, copy, view or new visitor adds one small row to a "tally" table. Once a minute the publisher adds the rows up into the counters and clears them. A prompt that gets 10,000 likes in a minute causes 10,000 cheap inserts and one counter update, and no request ever waits for another.
3. **Counters live in their own small file.** Like, copy and view numbers change constantly; titles and images don't. So cards and prompt pages carry no counters and are rewritten only when content or ranking changes. All counters go into one small stats file, rewritten at most once a minute (about $0.22 a month in S3 write fees). Without this split, each like would rewrite about a dozen files, and S3 charges per write.
4. **Three separate worker pools.** Anonymous traffic (heartbeats, likes), signed-in traffic (submitting, reviewing) and the publisher each run in their own Lambda with their own cap. A flood of anonymous requests can't block creators, you, or publishing. Together the caps keep the database under 20 connections.
5. **The server sets the heartbeat pace.** Each heartbeat reply says when to send the next one. As the live audience grows, the gap stretches from 60 seconds up to 5 minutes, so heartbeat traffic stays flat however many people are online.

```mermaid
flowchart LR
  B(["Browser"])
  E["engage Lambda<br/>anonymous actions"]
  A["api Lambda<br/>creators and admin"]
  U[("Private bucket<br/>uploaded images")]
  DB[("PostgreSQL<br/>incl. tally table")]
  P["publisher Lambda<br/>every minute"]
  S[("Public bucket<br/>data files, images")]
  CDN["CloudFront"]

  B -->|"heartbeat, like, copy, report"| E -->|"small inserts"| DB
  B -->|"profile, submit, review"| A --> DB
  B -->|"image files, signed upload"| U
  P -->|"adds up tallies, reads changes"| DB
  P -->|"copies approved images"| U
  P -->|"writes only files that changed"| S
  S --> CDN -->|"all reading"| B
```

---

## 3. What changes from ARCHITECTURE.md

| Topic                        | ARCHITECTURE.md                  | This plan                                                                                                                            | Why                                                                                   |
| ---------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Likes                        | signed-in only                   | anonymous, one per browser, with the limits in §8                                                                                    | your "no login until you share" rule                                                  |
| Comments                     | in v1                            | later                                                                                                                                | agreed during the feature discussion                                                  |
| Images                       | none in v1                       | up to 3 per prompt                                                                                                                   | you asked for reference images                                                        |
| Counting                     | counter updated inside each like | tally rows, counted once a minute                                                                                                    | nothing waits on a busy row                                                           |
| Where counters are published | inside feed and prompt files     | their own stats file                                                                                                                 | far fewer S3 writes                                                                   |
| Anonymous Lambda             | `presence`, heartbeats only      | `engage`: heartbeats, likes, copies, reports                                                                                         | all anonymous traffic sits in one capped pool                                         |
| Database code                | Drizzle ORM                      | plain parameterized SQL, kept in one folder                                                                                          | the busy statements need hand-written SQL anyway, and one style is easier to maintain |
| Local database               | PostgreSQL in Docker             | PGlite (real PostgreSQL that runs inside Node, nothing to install); Docker PostgreSQL only for the full test run                     | this laptop has 7 GB of RAM, and Docker Desktop is heavy for daily use                |
| Lint and format              | ESLint + Prettier                | Biome                                                                                                                                | one fast tool for both                                                                |
| Repos                        | one monorepo                     | separate frontend and backend repos; the shared rules live in this repo's `contract` folder and a script copies them to the frontend | your decision to split                                                                |
| Buckets                      | one                              | two: public (site, data, images) and private (uploads)                                                                               | images waiting for review must not be reachable through the CDN                       |
| Token sent to the API        | access token                     | Cognito ID token                                                                                                                     | the API needs the email, and can't call Cognito from inside the private network       |

`ARCHITECTURE.md` gets updated to match and moves into this repo under `docs/`.

---

## 4. Build phases

I finish and verify each phase before starting the next.

**Phase 0: Project setup.** TypeScript (strict), Biome, Vitest, the folder layout below, and a GitHub Actions workflow that runs the checks.
_Done when:_ one command (`npm run check`) runs typecheck, lint and tests, and passes.

**Phase 1: Contract.** One folder of Zod schemas and types describing every request, every reply and every public file, plus the limits and the type/tool lists that currently live in the frontend.
_Done when:_ the schemas cover everything in §5 and §7, with unit tests for the validation rules.

**Phase 2: Database.** SQL migrations for the tables in §6, a small migration runner, and one query function per database operation.
_Done when:_ migrations apply from scratch on PGlite and on PostgreSQL 17, and every query function has a test that passes on both.

**Phase 3: Anonymous actions.** Heartbeat (registers the browser, records views, returns the counters and the next interval), like and unlike, copy, report, with the limits in §8.
_Done when:_ tests cover the normal paths and every limit. On real PostgreSQL, 100 simultaneous likes from 100 browsers count as 100, and 100 from the same browser count as 1.

**Phase 4: Creators.** Sign-in check, profile, handle check, upload slots, image validation, submit, edit, withdraw, delete, "my submissions".
_Done when:_ tests cover the full submit flow, bad images, duplicate prompts and the daily limits, and prove that one creator can't read or change another's prompts.

**Phase 5: Admin.** Review queue with similarity search, approve, reject, remove, reports, bans, the action log.
_Done when:_ tests prove that a non-admin gets refused, that two approvals at once publish only once, and that a near-copy of a published prompt is flagged.

**Phase 6: Publisher.** Counting the tallies, building every file in §7, publishing and unpublishing images, writing only changed files, the schedule, the weekly full rebuild and clean-up.
_Done when:_ every generated file passes its schema. A second run with no changes writes zero files. Removing a prompt removes it from every file that showed it. A run that fails halfway is completed by the next run.

**Phase 7: Local environment and scale rehearsal.** `npm run dev` starts the database, API and publisher with the 24 demo prompts loaded. A load-test script. A rehearsal with 10,000 prompts and millions of tally rows on Docker PostgreSQL.
_Done when:_ I've measured and reported request times, publisher run time and files written per run. Targets: anonymous requests under 50 ms for 95% of calls at 200 requests a second, and a publisher run under 10 seconds at 10,000 prompts.

**Phase 8: AWS setup as code.** CDK stacks for everything in `ARCHITECTURE.md` plus the uploads bucket, the Lambda entry points, password-free database login, a deploy script with safety checks, a smoke-test script, the runbook.
_Done when:_ the CDK code builds the full template, and automated checks confirm: no NAT gateway, the database is private and protected from deletion, both buckets are private, and each Lambda has only the permissions it uses.

**Phase 9: Frontend hookup** (frontend repo). Real API calls with the counters merged in from the stats file, the two-file image upload, Google sign-in through Cognito (a dev sign-in locally), and the admin screens for remove, reports and bans.
_Done when:_ the browser run I did for the frontend passes against the local backend: sign in → create profile → submit with an image → approve → it appears in the feed → like it → the counter updates after the publisher runs.

Then I report back. Deploying to AWS is separate (§11) and happens only when you say so.

**Folder layout**

```text
Underrated-prompt-backend/
├── src/
│   ├── contract/     # schemas and types shared with the frontend
│   ├── core/         # rules with no I/O: ranking, limits, IDs, image checks
│   ├── db/           # database adapter and query functions
│   ├── services/     # the actions: engagement, prompts, profiles, moderation
│   ├── http/         # routes and middleware (Hono)
│   ├── publisher/    # counting and file builders
│   ├── storage/      # file storage: S3, or a local folder in dev
│   ├── lambda/       # entry points: engage, api, publisher, migrate, ops
│   └── dev/          # local server, dev sign-in, demo data
├── migrations/       # numbered .sql files
├── infra/            # AWS CDK
├── scripts/          # deploy, smoke test, load test
├── test/
└── docs/             # ARCHITECTURE.md, RUNBOOK.md
```

---

## 5. API

Anonymous routes identify the browser by an `X-Visitor-Id` header. Signed-in routes need the Cognito token.

| Route                                                            | Who     | What it does                                                                                         |
| ---------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------- |
| `POST /api/presence`                                             | anyone  | heartbeat: registers the browser, records viewed prompts, returns the counters and the next interval |
| `PUT /api/prompts/:id/like` · `DELETE /api/prompts/:id/like`     | anyone  | like / unlike                                                                                        |
| `POST /api/prompts/:id/copy`                                     | anyone  | count a copy                                                                                         |
| `POST /api/reports`                                              | anyone  | report a prompt                                                                                      |
| `GET /api/me`                                                    | creator | my profile (or none yet), and whether I'm an admin                                                   |
| `POST /api/me` · `PATCH /api/me`                                 | creator | create / edit my profile                                                                             |
| `GET /api/handles/:handle`                                       | creator | is this handle free?                                                                                 |
| `POST /api/uploads`                                              | creator | a 15-minute upload slot for one image (full size + card size)                                        |
| `POST /api/prompts`                                              | creator | submit a prompt                                                                                      |
| `PATCH /api/prompts/:id`                                         | author  | edit while pending or rejected; it goes back to review                                               |
| `DELETE /api/prompts/:id`                                        | author  | withdraw or delete                                                                                   |
| `GET /api/me/prompts`                                            | creator | my submissions with status, reason and counters                                                      |
| `GET /api/admin/queue`                                           | admin   | pending prompts, oldest first, each with similar published prompts                                   |
| `POST /api/admin/prompts/:id/approve` · `/reject` · `/remove`    | admin   | moderation                                                                                           |
| `GET /api/admin/reports` · `POST /api/admin/reports/:id/resolve` | admin   | handle reports                                                                                       |
| `POST /api/admin/users/:handle/ban` · `/unban`                   | admin   | block or unblock a creator                                                                           |
| `GET /api/health`                                                | anyone  | "is the API up" check                                                                                |

---

## 6. Database tables

| Group      | Table                                       | Holds                                                                                                                                                 |
| ---------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Content    | `users`                                     | creators: Cognito ID, private email, handle, display name, bio, links, ban flag                                                                       |
|            | `prompts`                                   | every prompt with its status (`pending`, `published`, `rejected`, `removed`), text fields, type, tools, tags, and a hash that blocks exact duplicates |
|            | `prompt_images`                             | up to 3 images per prompt: where they're stored, their size, result or input                                                                          |
|            | `uploads`                                   | upload slots handed to a creator, so a prompt can only attach its author's own files                                                                  |
| Engagement | `likes`                                     | one row per prompt and browser; the primary key makes double likes impossible                                                                         |
|            | `tallies`                                   | likes, unlikes, copies, views and new visitors waiting to be counted                                                                                  |
|            | `seen_today`                                | "this browser already viewed or copied this prompt today"; emptied daily                                                                              |
|            | `prompt_stats`                              | the counters per prompt: likes, copies, views                                                                                                         |
|            | `prompt_stats_hourly`, `prompt_stats_daily` | the same counts per hour (kept 8 days) and per day, for the Trending windows                                                                          |
| Visitors   | `visitors`                                  | one row per browser ever seen                                                                                                                         |
|            | `presence`                                  | the last heartbeat per browser; rows older than 10 minutes are deleted                                                                                |
|            | `site_stats`                                | one row: total visitors, live now                                                                                                                     |
|            | `rate_counters`                             | short-lived counters behind the limits in §8                                                                                                          |
| Moderation | `reports`                                   | reports and their status                                                                                                                              |
|            | `admin_log`                                 | who approved, rejected, removed or banned what, and when                                                                                              |
| Publishing | `outbox`                                    | content changes waiting to be published (approval, removal, profile edit)                                                                             |
|            | `published_files`                           | every public file with a hash of its content, so unchanged files aren't rewritten                                                                     |
|            | `prompt_related`                            | the "More like this" list per prompt                                                                                                                  |
|            | `app_state`                                 | the publisher's bookmarks and the daily salt for IP hashes                                                                                            |

---

## 7. Files the publisher writes

| File                                           | Contents                                                                                             | Rewritten                                                                          |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `data/feed/<sort>/<type>/<page>.json`          | 20 cards a page, up to 5 pages, for each sort (trending, underrated, copied, top, new) and each type | at once on publish or removal; rankings every 5 minutes, only if the order changed |
| `data/trending/<window>.json`                  | the top 15 for today, this week, this month, all time                                                | every 5 minutes, if changed                                                        |
| `data/p/<id>.json`                             | one prompt in full, plus its "More like this" cards                                                  | when the prompt, its author or its related list changes                            |
| `data/stats/prompts.json`                      | likes, copies and views for every published prompt                                                   | at most once a minute                                                              |
| `data/stats/site.json`                         | visitors, live                                                                                       | once a minute                                                                      |
| `data/u/<handle>.json`                         | a profile and that creator's cards                                                                   | when the profile or their prompts change                                           |
| `data/search/index.json`                       | every card, for search and Saved                                                                     | on publish or removal                                                              |
| `og/<id>.html`                                 | the link-preview page: title, description, image                                                     | on publish or removal                                                              |
| `sitemap.xml`                                  | every prompt and creator URL                                                                         | hourly, if changed                                                                 |
| `img/<promptId>/<imageId>.webp` and `…-t.webp` | approved images, full size and card size, cached for a year                                          | once, on approval                                                                  |

**Schedule.** One run a minute does the counting, the stats files and any content changes. Every 5th run recomputes rankings. Hourly: related prompts, sitemap, clean-up. Daily: empty `seen_today`, rotate the IP salt, re-check like counts against the `likes` table. Weekly: rebuild everything in small batches and delete files that should no longer exist.

**Rankings**

- **Trending** (home page): likes and copies received in the last 7 days, recent days weighted more, with a short boost for brand-new prompts. A copy counts double a like.
- **Trending page windows:** likes and copies received inside that window.
- **Underrated:** the best likes-and-copies-per-view among prompts with fewer views than most. New prompts start at the site average, so one lucky like can't win.
- **Most copied**, **Top** (likes) and **New** are plain orderings.

**Images.** The browser makes two WebP files per image: card size (about 600 px) and full size (up to 1600 px). They go straight to the private bucket through an upload slot that fixes the file type and the maximum size. On submit, the server checks that each file really is a WebP of the allowed dimensions. You see the images in the review queue through short-lived private links. They become public only on approval.

---

## 8. Limits and abuse controls

Likes need no login, so the protection is layered. Per-IP limits use a scrambled form of the address whose scrambling key changes every day. Raw IP addresses are never stored.

| What                                    | Limit                                             | When it's exceeded                      |
| --------------------------------------- | ------------------------------------------------- | --------------------------------------- |
| New browsers from one IP address        | 60 an hour, 300 a day                             | can browse and like, but aren't counted |
| Likes per browser                       | one per prompt; 30 a minute, 300 a day            | refused                                 |
| Counted likes from one IP on one prompt | 5 a day                                           | the like is saved but not counted       |
| Counted likes from one IP in total      | 200 a day                                         | saved but not counted                   |
| Copies and views                        | once per browser per prompt per day               | ignored                                 |
| Heartbeats per browser                  | 20 seconds apart at least; 20 views per heartbeat | ignored                                 |
| Reports                                 | one per browser per prompt; 5 a day               | refused                                 |
| Upload slots per creator                | 20 an hour, 60 a day                              | refused                                 |
| Submissions per creator                 | 5 a day; 3 waiting for review                     | refused, with the reason                |
| Handle changes                          | once every 14 days                                | refused                                 |
| Request size                            | 64 KB                                             | refused                                 |
| Anonymous routes in total               | 100 requests a second (bursts to 200)             | throttled; the app retries quietly      |
| Signed-in routes in total               | 20 requests a second (bursts to 40)               | throttled                               |
| Any one IP, site-wide (firewall)        | about 2,000 requests per 5 minutes                | blocked for a few minutes               |

Other protections:

- Likes, copies and reports are accepted only from browsers that have sent a heartbeat.
- Known bots aren't counted as visitors.
- Other websites can't trigger likes from your visitors' browsers.
- Banned creators can't submit.
- Pending images are private.
- Link-preview pages escape all user text.
- Every limit is one setting in one config file.

---

## 9. How it scales

These are estimates. Phase 7 measures the real numbers.

| Stage           | Roughly                            | What you change                                                                                                | Extra cost      |
| --------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------- | --------------- |
| As built        | up to ~25,000 visits a month       | nothing                                                                                                        | none            |
| More traffic    | up to ~250,000 visits a month      | CloudFront Pro plan (10M requests)                                                                             | $15/month       |
| Busy write path | thousands of people online at once | raise the Lambda caps; database to `db.t4g.small`                                                              | about $12/month |
| Large catalog   | past ~3,000 published prompts      | split the stats and search files into several; add a server-side search endpoint (PostgreSQL full-text search) | about $0        |
| Very large      | millions of visits a month         | move heartbeats and tallies to DynamoDB; standby database; RDS Proxy                                           | varies          |

Reading (the CDN), Lambda and S3 need no changes at any stage.

The first row is lower than the 40,000 I gave you earlier. With images, a visit makes about 40 requests to the CDN, and the free CloudFront plan allows 1 million a month. That allowance is soft: there are no charges past it, AWS tolerates a first spike of up to 3×, and the fix is the $15 plan.

---

## 10. How I'll verify it

**Proven on this machine**

- Typecheck, lint and unit tests.
- Every database query and every API route, tested on PGlite and on real PostgreSQL 17 in Docker.
- Every reply and every public file checked against the contract schemas.
- The publisher's output, its "nothing changed, nothing written" behavior and its recovery from a failed run.
- The load test and scale rehearsal from Phase 7.
- The full browser flow from Phase 9, on dev and production builds of the frontend.
- The AWS template builds and passes the safety checks from Phase 8.

**Only AWS can prove** (checked during deploy, with a checklist and a smoke-test script)

- Google sign-in through Cognito.
- The password-free database login, and Lambdas reaching the database and S3 inside the private network.
- CloudFront routing, caching, the firewall rules and the free plan's restrictions.
- Real uploads to S3, alarms, the budget kill switch.

My report will list what passed and what didn't, phase by phase.

---

## 11. Deploying (later, only when you say so)

The steps:

1. **Read-only checks:** which AWS account, whether it's on the Paid plan (the free CloudFront plan needs it), its Lambda limit, and what already exists in it.
2. **You create a Google sign-in client** in Google Cloud Console. It takes about 10 minutes and is free; I'll write out the clicks.
3. **Deploy** with one script: network and database, database setup, then everything else. About 25 minutes, mostly waiting for the database.
4. **Finish by hand:** switch the CloudFront distribution to the free flat-rate plan and make your account the admin. The runbook covers both.
5. **Smoke test,** then deploy the frontend to the site bucket.

What I'll need from you then:

- **Your OK to spend.** The database costs about $0.48 a day from the moment it exists. Sign-up credits cover it while they last.
- **An email address** for alarms and the daily "prompts waiting" note.
- **A domain,** if you want one from day one. The site also works on the address CloudFront assigns.

Your AWS CLI already has access keys saved on this machine. I haven't used them and won't until you approve this step.

---

## 12. Cost after this plan

Once sign-up credits are used up:

| Item                                                                | Per month                 |
| ------------------------------------------------------------------- | ------------------------- |
| Database: `db.t4g.micro`, 20 GB storage                             | ~$14.00                   |
| Two stored secrets: database master password, Google sign-in secret | ~$0.80                    |
| S3 writes and reads, API Gateway requests                           | under $1 at 25,000 visits |
| CloudFront (free plan), Lambda, Cognito, alarms                     | $0                        |
| **Total**                                                           | **about $15–16**          |

That's about $1 more than `ARCHITECTURE.md`, from the second secret and the image traffic.

---

## 13. Risks

| Risk                                                                                                              | What I do about it                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The AWS-only parts can't be tested until deploy                                                                   | Automated checks on the template, a smoke-test script, and a deploy checklist                                                                                                           |
| PGlite differs from PostgreSQL in small ways                                                                      | The whole test suite runs on both. If PGlite can't run part of the schema, local development falls back to Docker PostgreSQL                                                            |
| The free CloudFront plan has restrictions I can only confirm on AWS (5 routing rules, AWS's preset policies only) | The design uses 2 of the 5 rules and only preset policies. The one open point is whether the API can be locked to CloudFront-only traffic; if it can't, the API keeps its own throttles |
| Someone with many IP addresses can still inflate likes                                                            | The limits in §8 make it slow and expensive. If it becomes a problem, likes can be switched to signed-in only                                                                           |
| New AWS accounts can start with a Lambda limit of 10                                                              | The deploy script detects it and skips the per-pool caps until AWS raises the limit. With a limit of 10 the database can't be overloaded anyway                                         |
| This is a large build                                                                                             | One phase at a time, each verified before the next. The report says what passed and what didn't                                                                                         |

---

## 14. Decisions to confirm

I'll go ahead with these unless you say otherwise:

1. Likes stay anonymous, with the limits in §8.
2. Comments, Skills and prompt of the day come later.
3. The browser makes the card-size image; the server checks it but doesn't resize.
4. Plain SQL in place of Drizzle, and Biome in place of ESLint + Prettier.
5. Phase 9 changes the frontend repo. Demo mode stays available.
6. I commit each finished phase locally and push only when you tell me to.
7. I start Docker Desktop on this machine for the real-PostgreSQL test runs.
8. Nothing is deployed to AWS without your explicit OK.
