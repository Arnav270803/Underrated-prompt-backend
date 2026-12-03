# Underrated Prompt — Architecture

**Status:** v1 deployed to AWS (pre-launch) · **Last updated:** 2026-12-02

This document started as the proposal in the project folder and now lives in the backend repo. §0 lists what changed while building it; [BACKEND_PLAN.md](../BACKEND_PLAN.md) has the build plan and [RUNBOOK.md](RUNBOOK.md) the operating steps.

Underrated Prompt is a website where anyone can share a creative AI prompt. Every submission is reviewed by the site owner before it goes live. Published prompts collect impressions, uses, likes and copies, and the best ones rise to the top.

Three constraints drive every decision in this document:

1. **As close to $0 a month as possible.** The database is the one fixed cost (about $14/month once sign-up credits run out). Everything else is free or pennies, and no traffic spike or attacker can run up a bill.
2. **Survive a spike.** 20–30k visitors in a day (one good Reddit, X or Hacker News post) must not slow the site down or take it offline.
3. **Feel instant**, including on a mid-range phone.

---

## TL;DR

- **Static-first: publish, don't query.** Reading a page never touches a server or the database. A background Lambda turns the database into small JSON files (feeds, prompt pages) and puts them on the CDN. 30,000 visitors means 30,000 CDN cache hits, not 30,000 database queries.
- **Only writes reach compute.** Anonymous ones (the heartbeat behind the **Visitors** and **Live** counters, which also carries impressions and uses; likes, copies, reports) go to one capped Lambda, `engage`; signed-in ones (profile, image uploads, submitting, reviewing) to another, `api`. A like is one small insert into a tally table; the publisher adds tallies up once a minute, so nothing waits on a busy row ([§4.3](#43-liking)).
- **Frontend:** Vite + React + TypeScript + Tailwind CSS v4 + Motion, built to static files.
- **Hosting:** one CloudFront distribution on the **flat-rate Free plan** ($0/month, never any overage charges, WAF and DDoS protection included) serves the app, the data files and the API from one domain. Not Vercel or Amplify; see [§16](#16-alternatives-considered).
- **Database:** Amazon RDS for PostgreSQL (`db.t4g.micro`) in private subnets. The Lambdas reach it from inside a VPC with no NAT gateway, which on its own would cost more than the database.
- **Auth:** Amazon Cognito (Lite tier) with "Sign in with Google" only. 10,000 monthly active users free.
- **Infrastructure as code:** AWS CDK (TypeScript). **CI/CD:** GitHub Actions with OIDC, so no AWS keys exist anywhere.
- **Cost:** about $15/month once sign-up credits run out, almost all of it the database, which bills by the hour whether or not anyone visits. Traffic-driven costs stay under $1/month at 30k visitors. Plus a domain (~$10–15/year).
- **The one trade-off:** other people's likes appear within 1–2 minutes. Your own appear instantly.

---

## 0. As built: changes from the proposal

| Topic | Proposal | As built | Why |
|---|---|---|---|
| Likes | signed-in only | anonymous, one per browser, with layered limits: per browser, and per IP through a daily-rotating HMAC of the address (never the address itself); over a per-IP limit a like is saved but not counted | "no login until you share" |
| Comments | in v1 | later | agreed during the feature discussion |
| Images | none in v1 | up to 4 per prompt or skill: the browser makes a full-size and a card-size WebP and uploads both straight to a private bucket; the server checks what they are; approval copies them to the public one. The admin can change those of whatever is published ([§4.11](#411-example-images)) | reference images matter for image prompts; the owner's brief (2026-12-01) |
| Counting | counter updated inside each like | tally rows (a like or a copy each) and tally batches (up to 50 impressions or uses each), added up once a minute in one statement | nothing waits on a busy row |
| Views | a view per opened prompt page | **Impressions** (its card was really seen) and **used** (opened, copied, or opened in an AI tool), each once per browser per prompt per day; a view became a use ([§4.7](#47-impressions-and-used)) | the owner's brief (2026-11-29) |
| Counters on the site | inside feed and prompt files | one stats file (`data/stats/prompts.json`), so content files change only when content or ranking does | far fewer S3 writes |
| Anonymous Lambda | `presence`, heartbeats only | `engage`: heartbeats, likes, copies, reports | one capped pool for all anonymous traffic |
| Heartbeat pace | fixed 60 s | set by the server: 60 s, plus 60 s per 1,000 people online, up to 5 min | heartbeat traffic stays flat as the audience grows |
| Rankings | Trending, Top week/month/all, New | Popular (the default: impressions + 50 × used + 150 × likes), Trending (impressions + 50 × used, 7 days, decayed), Underrated (likes and copies per person who saw it, less-seen prompts first), Most copied, Top, New; the Trending page has day/week/month/all windows. Every sort lists every live prompt (All: all of them; a type: all of that type), on as many pages as it takes | the site's name; the owner's rule (2026-11-28): All shows every approved prompt, most popular first |
| Database code | Drizzle ORM | plain parameterized SQL in `src/db/sql/*` | the hot statements are hand-written anyway |
| Local database | PostgreSQL in Docker | PGlite (PostgreSQL in WebAssembly, nothing to install); Docker PostgreSQL for the full test run | 7 GB of RAM on the dev machine |
| Lint and format | ESLint + Prettier | Biome | one fast tool |
| Repos | one pnpm monorepo | separate frontend and backend repos; the shared contract lives in `src/contract` and is copied to the frontend | your decision to split |
| Buckets | one | public (site, data, approved images) and private (uploads, notes for the ops Lambda) | pending images must not be reachable through the CDN |
| Token sent to the API | access token | Cognito ID token | the API needs the email and can't call Cognito from inside the VPC |
| Daily review email | a Lambda outside the VPC invokes one inside it | the publisher drops a note in the private bucket; the `ops` Lambda (outside the VPC) emails it | no cross-VPC invoke needed |
| Publishing an approval | files written when the outbox is read | a prompt becomes **live** (`prompts.live_at`) only after its images are copied; lists never show a half-published prompt | correct under concurrency |
| Who is an admin | the Cognito `admin` group | an **admin list** of emails (SSM → the `api` Lambda's `ADMIN_EMAILS`): a verified email on the list, any letter case; the group only mirrors it | the owner is the only reviewer, enforced by the server; works before their first sign-in |
| Rejecting | with a reason | the reason is optional | quick reviews |
| Visitors total | a tally per new browser, added up once a minute; the ID in `localStorage` alone | one row per browser ID, and the total kept in the same transaction; the ID in `localStorage` and a cookie the server sets; a browser that keeps neither isn't counted ([§4.6](#46-visitor-counters-total-and-live)) | refreshing or reopening the site must never count again: the owner's brief (2026-11-29) |
| Profiles | a header with three totals; avatars generated from the handle | a **creator pass** (totals, what they make, badges) and a photo of one's own, or a generated mark in the logo's geometry ([§4.8](#48-the-creator-pass-and-photos)) | the owner's brief (2026-11-29) |
| Somebody else's work | not planned | a **credit** on it (authors, exact source, licence and its notice), and an **Admin choice** badge and list for what the admin picks; posted by the site's own account ([§4.9](#49-credits-admin-choice-and-the-import)) | the owner's brief (2026-11-29) |
| Skills | "coming next" | a list and a page each, in a table of their own, counted like prompts; creators share them as they share prompts, with the same review ([§4.10](#410-skills)) | the owner's briefs (2026-11-29, 2026-12-01) |
| The domain's DNS | a Route 53 hosted zone | stays at the registrar (GoDaddy): `www` is a CNAME to CloudFront, the bare domain forwards to it ([§3](#the-sites-addresses)) | free, and nothing has to move |
| Deleting | an author's deletion marks the row as removed | whoever posted something, or an admin, deletes it for good: its row, everything that hangs on it and its files ([§4.12](#412-deleting)) | the owner's brief (2026-12-02): deleted means deleted |

---

## 1. Why static-first

Most visitors only read, and what they read is identical for everyone: the front page, a prompt page. So the backend builds those pages once, when data changes, instead of once per visitor, and stores them as files that CloudFront serves from an edge location near the visitor.

This matters even more with RDS. A `db.t4g.micro` is a small server of fixed size; it can't grow during a spike. If every page view ran a query, a viral day would overwhelm it. With static-first it only sees signed-in writes, small visitor heartbeats and one publisher run per minute.

What a 30k-visitor day does to each part:

| Component | What reaches it | Result |
|---|---|---|
| CloudFront | every request (~10 per visit) | absorbed; this is what a CDN is for |
| S3 | cache misses only: each file at most about once per 30 s per edge location | trivial |
| `api` Lambda | signed-in actions (profile, uploads, submissions, review) | a few requests per second at peak |
| `engage` Lambda | heartbeats (one per visible minute per visitor at most), likes, copies, reports | a few to ~20 per second at a big spike; capped at 10 copies |
| PostgreSQL | those writes and heartbeats + one publisher run per minute | a few dozen tiny queries per second |
| Publisher Lambda | one run per minute, however many likes arrive | constant |

The usual design (every page view calls an API that queries a database) puts the database in the path of every visitor, and that's the part that falls over under load. Static-first takes it out of the read path; the price is the 1–2 minute staleness above. It also means that if the database is down (maintenance, an outage), the site stays browsable and only writes pause.

---

## 2. Tech stack

### Frontend (frontend repo)

| Concern | Choice | Why |
|---|---|---|
| Build | Vite | fast dev server, plain static output |
| UI | React 19 + TypeScript (strict) | React 19 renders `<title>`/`<meta>` from components, so no extra head library |
| Styling | Tailwind CSS v4 via `@tailwindcss/vite` | tiny CSS output |
| Animation | Motion (`motion/react`), using `LazyMotion` + `m` components | animation features load lazily, keeping the first bundle small |
| Routing | React Router v7 (data mode, lazy routes) | familiar, route-level code splitting |
| Server state | TanStack Query v5 | caching, prefetch on hover, optimistic updates |
| Auth client | `react-oidc-context` (on `oidc-client-ts`) | standard OIDC + PKCE against Cognito; lighter than Amplify JS |
| Validation | Zod, shared with the backend | one schema for the form and the API |
| Search | MiniSearch over a prebuilt index file | full-text search with no search server |

### Backend (this repo)

| Concern | Choice | Why |
|---|---|---|
| CDN + hosting | CloudFront (flat-rate Free plan) + one private S3 bucket | $0, no overages, WAF included |
| Edge logic | CloudFront Functions | SPA routing and link-preview pages; included in the plan |
| API | API Gateway HTTP API with a JWT authorizer | bad or missing tokens are rejected before any Lambda runs; built-in throttling |
| Compute | Lambda, Node.js 24, arm64, TypeScript, Hono: `engage` (anonymous), `api` (signed in), `publisher` (every minute), `migrate`, and `ops` outside the VPC | scales to zero; separate caps per pool |
| Database | Amazon RDS for PostgreSQL 18 or newer, `db.t4g.micro`, Single-AZ, 20 GB gp3 | standard PostgreSQL: relational data, joins, window functions, full-text search when needed |
| Database access | plain parameterized SQL over node-postgres (`pg`), IAM database authentication | no ORM to fight on the hot paths; no database password in code or config |
| Network | VPC with private subnets in 2 Availability Zones, no NAT gateway, free S3 gateway endpoint | keeps the database off the internet without paying for internet access |
| Auth | Cognito user pool, Lite tier, Google sign-in only | 10k MAU free; no passwords, no emails to send |
| Background work | EventBridge Scheduler → publisher Lambda every minute, fed by an outbox table | rebuilds only when something changed |
| Alerts | CloudWatch alarms, AWS Budgets, SNS email | within free tiers |
| Logging | JSON log lines; publisher metrics through CloudWatch's embedded metric format | no extra library; metrics without API calls from inside the VPC |

### Tooling

| Concern | Choice |
|---|---|
| Repos | two: `underrated-prompt-frontend` and `Underrated-prompt-backend`; the contract (`src/contract`) is copied to the frontend by `npm run sync:contract` |
| Infrastructure as code | AWS CDK v2 (TypeScript), `infra/` |
| Local database | PGlite (PostgreSQL in WebAssembly); Docker PostgreSQL for the full test run |
| Migrations | numbered SQL files in `migrations/`, applied by a small runner that refuses edited files |
| CI | GitHub Actions: typecheck, lint, tests (also against a PostgreSQL 18 service container), Lambda bundles, `cdk synth` |
| Tests | Vitest, on PGlite and on real PostgreSQL |
| Lint / format | Biome |
| Bundling | esbuild, one ESM file per Lambda |

**Region: `us-east-1`.** CloudFront's TLS certificate and WAF have to live there anyway, so one region keeps the CDK app simple. Reads come from edge locations near each visitor whatever the region; only writes travel to Virginia.

---

## 3. System overview

```mermaid
flowchart LR
  B(["Browser"])
  CF["CloudFront + WAF<br/>one domain, edge cache"]
  S3[("S3 bucket<br/>app files, data/*.json, og/*.html")]
  GW["API Gateway HTTP API<br/>JWT check, throttling"]
  COG["Cognito<br/>Sign in with Google"]
  SCH["EventBridge Scheduler<br/>every minute"]

  subgraph VPC["VPC: private subnets, no internet access"]
    API["Lambda: api"]
    PRES["Lambda: presence"]
    PUB["Lambda: publisher"]
    DB[("RDS PostgreSQL<br/>db.t4g.micro")]
  end

  B -->|"pages, assets, data (all reads)"| CF
  CF -->|"cache misses only"| S3
  B -->|"/api/* (signed-in writes, heartbeat)"| CF
  CF --> GW --> API -->|"SQL + outbox row"| DB
  GW -->|"/api/presence"| PRES -->|"visitor ID, last seen"| DB
  SCH --> PUB
  PUB -->|"read outbox, query"| DB
  PUB -->|"write JSON + HTML via S3 gateway endpoint"| S3
  B -->|"sign in (OAuth + PKCE)"| COG
  GW -.->|"validates tokens"| COG
```

### CloudFront: one domain, two behaviors

| Path | Origin | Policies (AWS-managed; the Free plan doesn't allow custom ones) |
|---|---|---|
| `/api/*` | API Gateway | `CachingDisabled` + `AllViewerExceptHostHeader` (forwards the `Authorization` header, never caches) |
| everything else | S3 (private bucket, Origin Access Control) | `CachingOptimized`: the cache TTL comes from each file's `Cache-Control`, and query strings are ignored |

The bucket holds three kinds of files, each with exactly one writer:

| Files | Written by | `Cache-Control` |
|---|---|---|
| `index.html`, `robots.txt`, favicon | CI deploy | `no-cache` (revalidated every time) |
| `assets/*` (hashed JS, CSS, font) | CI deploy | `max-age=31536000, immutable` |
| `data/feed/*`, `data/trending/*` (the lists) | publisher Lambda | `max-age=0, s-maxage=10, stale-while-revalidate=20` |
| other `data/*`, `og/*`, `sitemap.xml` | publisher Lambda | `max-age=10, s-maxage=30, stale-while-revalidate=60` (search index: 5 min) |

The bucket policy also lets CloudFront list the bucket, so a missing file returns 404 rather than 403 and the app can show a proper "not found" page.

A **CloudFront Function** on the default behavior routes each request:

- `/assets/*`, `/data/*`, `/og/*`, `/page/*` and anything with a file extension → served as-is.
- Everyone (people, search engines, link-preview bots) requesting `/p/<slug>-<id>` or `/skills/<slug>-<id>` → `/page/<id>.html`, that item's own page: title, description, canonical link, preview tags and its text in plain HTML, which then loads the app (see **Item pages** below). The original address is kept as a query string (`item`), because in the response the request URI has already become `/page/<id>.html`.
With `?app=1` → `/index.html`.
- A second function, on the response: when there is no `/page/<id>.html` (pending, removed, a wrong ID), people are sent to the same address with `?app=1`, so the app handles it as before; bots get the 404, so search engines drop removed items.
- Everything else → `/index.html`. The React app handles routing and shows its own 404 page.

Two non-obvious choices:

- **No CloudFront "custom error responses" for SPA fallback.** They apply to the whole distribution, so they would also turn the API's 404 and 403 responses into `index.html`.
- **The API sits behind the same domain.** Writes need no CORS preflight (one fewer round trip), and WAF rate limits cover the API too. CloudFront adds a secret origin header and the Lambda rejects requests without it, so nobody can skip WAF by calling the raw `execute-api` URL.

### The site's addresses

With a domain ([RUNBOOK.md](RUNBOOK.md#a-domain-of-your-own)) the site answers at it (`www.uprompt.in`), at its other names, and still at its CloudFront address: a fallback that needs no DNS. The domain is the one it goes by: link previews, the sitemap and the review email lead there (`PUBLIC_BASE_URL`, and `VITE_SITE_URL` in the frontend's build).

The app itself knows none of them. It asks whatever address it is on for files and the API, and comes back from signing in to where it left, so one build works at all of them. What has to know them:

- **Cognito's return and sign-out addresses, and the uploads bucket's CORS,** from one list (`appOrigins` in `infra/app-stack.ts`). Google isn't among them: it sends people back to Cognito, whose address a domain doesn't change.
- **The API has no list.** A page calls it at its own address, so it needs no CORS and approves none. A page at one of the addresses can't call the API at another, as no other site can.

What a browser keeps belongs to one address: its visitor ID ([§4.6](#46-visitor-counters-total-and-live)), what it saved and liked, its sign-in. At a new address everybody starts over, once.

---

## 4. Request flows

### 4.1 Browsing — no compute for page content

1. `GET /` returns `index.html` (~2 KB) from the edge.
2. The hashed JS bundle (cached for a year) starts React.
3. Feeds and prompt pages come from `/data/...` JSON on the edge. The home page is All, by popularity (`/data/feed/popular/all/1.json`, more pages as you scroll). The app always asks the CDN for the current version of a file (a tiny 304 when nothing changed), so the browser never shows an older copy than the CDN has.
4. Hovering a prompt card prefetches `/data/p/<id>.json`, so opening it feels instant.

### 4.2 Signing in

Cognito managed login with Google, using Authorization Code + PKCE (no client secret in the browser). The first sign-in leads to onboarding, where the user picks a public handle (unique and case-insensitive, enforced by a unique index). Emails are stored privately and never published.

### 4.3 Liking

```mermaid
sequenceDiagram
  autonumber
  actor U as Visitor
  participant W as Web app
  participant E as engage Lambda
  participant D as PostgreSQL
  participant P as Publisher
  participant C as S3 + CloudFront

  U->>W: taps Like
  W->>W: heart fills and count +1 immediately (optimistic)
  W->>E: PUT /api/prompts/{id}/like with X-Visitor-Id
  E->>D: one transaction: limits, insert like row, one tally row
  E-->>W: 200 (also 200 if it was already liked)
  Note over P: every minute
  P->>D: add up and delete the waiting tallies (one statement)
  P->>C: rewrite data/stats/prompts.json
  Note over W,C: Everyone sees the new count within about a minute.<br/>Your browser keeps its +1 until the stats file includes it.
```

- One like per browser: the `likes` primary key is `(prompt_id, visitor_id)` and the insert uses `ON CONFLICT DO NOTHING`, so double taps, two tabs and retries can't double-count.
- Only browsers that have sent a heartbeat can like (`unknown_visitor` otherwise), so made-up IDs can't like. (One that keeps no ID can while it's live: [§4.6](#46-visitor-counters-total-and-live).)
- Limits per browser (30 a minute, 300 a day) refuse; limits per IP (5 counted likes per prompt a day, 200 a day in total) save the like but don't count it. The IP is never stored: limits use an HMAC of it whose key changes daily.
- The counters are re-derived from the `likes` table once a day, in the same snapshot as the counting, so they can't drift.
- Copies count once per browser per prompt per day (`seen_today`). A copy is also a use ([§4.7](#47-impressions-and-used)).

### 4.4 Submitting and reviewing

```mermaid
stateDiagram-v2
  [*] --> pending: user submits
  pending --> published: admin approves
  pending --> rejected: admin rejects (reason optional)
  published --> removed: admin takes it down, with a reason
  pending --> [*]: deleted
  rejected --> [*]: deleted
  published --> [*]: deleted
  removed --> [*]: deleted
```

1. `POST /api/prompts` validates the input with Zod, checks the user's limits, rejects exact duplicates (a unique index on a hash of the normalized text) and stores the prompt as `pending` (also the column's default, migration 0003). A pending or rejected prompt is on no public file: not in a feed, a category, search, the sitemap, a creator page or a link preview, and its images stay in the private bucket. Only its author (on their own profile) and the admin see it.
2. You review at `/admin` (the **Admin** link, shown only to admins), a lazy-loaded screen with keyboard shortcuts (approve / reject with an optional reason / next). The server checks the admin list on every admin route (verified email on the list, any letter case; signed out 401, anyone else 403); hiding the page in the UI is not the protection. RUNBOOK.md, "Making someone an admin", sets the list.
3. Approving sets `published` and adds an outbox row. Within a minute the publisher writes the prompt's data file, its link-preview page and the updated feeds.
4. Published prompts can't be edited, which blocks "get approved, then edit it into spam". Waiting and rejected prompts can be edited; an edit sends them back to the queue. In any state, whoever posted it (or an admin) can delete it for good ([§4.12](#412-deleting)).
5. A daily email tells you how many prompts are waiting. Lambdas inside the VPC can't reach SNS without a paid endpoint, so the publisher drops a small note in the private bucket and the `ops` Lambda, outside the VPC, sends the email.
6. The review queue shows, for each prompt, the most similar published prompts (trigram similarity), so near-copies stand out, and every image it came with, large on a click.
7. Skills go the same way (`POST /api/skills`, [§4.10](#410-skills)) and wait in the same queue, oldest first, marked as skills: with the whole text, since an agent does what it says, and the command, since people run it.

### 4.5 Comments

Not in this build. The design leaves room: a `comments` table, a route on the `api` Lambda, and the newest comments in each prompt's file.

### 4.6 Visitor counters: total and live

The header shows two numbers: **Visitors** (unique visitors: browsers, each counted once, ever) and **Live** (people on the site right now). They animate when they change, with a pulsing dot next to Live; people who prefer reduced motion get a plain update.

**How visitors are counted**

1. On the first visit, the browser creates a random anonymous ID (`crypto.randomUUID()`, or the same from `crypto.getRandomValues` on browsers without it) and keeps it, in `localStorage` with a cookie as the fallback (below). It isn't linked to the account, and no IP address is stored with it.
2. Once a tab has been visible for about 3 seconds, the app sends `POST /api/presence` with that ID, then again after the number of seconds the reply asks for (60, growing by a minute per 1,000 people online, up to 5 minutes), while a tab stays visible. Background tabs, prerendered pages and instant bounces send nothing.
3. **One heartbeat per browser per interval.** The time of the last heartbeat, the pace and the counters it returned are shared by all of the browser's tabs through `localStorage`, so reloading, opening more tabs or clicking around sends nothing until the interval is up, and then only one tab sends it (a Web Lock where the browser has them; the server ignores a rare second one). Other tabs show the counters from that reply.
4. What the browser saw and used since the last heartbeat rides along, so impressions and uses cost no requests of their own while someone is on the site ([§4.7](#47-impressions-and-used)).
5. The first time the server sees an ID, one transaction inserts it into `visitors` with the time it was first seen (the ID is the primary key: `ON CONFLICT DO NOTHING`) and adds 1 to the total. Every later heartbeat looks that row up and leaves it alone; it only sets the ID's `last_seen` in `presence`. Heartbeats less than 20 seconds apart leave that alone too (what they carry still counts).

- **Visitors** = `site_stats.unique_visitors`: how many `visitors` rows have a `counted_at`. It is kept, not counted: +1 in the transaction that adds the row, so nothing ever scans the table to show it, and it is right at once. The reply to a browser's first heartbeat already includes that browser. (It used to show up a minute later: typically when the visitor opened the site again, as if reopening it had counted.) Once a day the publisher checks it against the table, so it can't drift from the rows behind it.
- **Live** = IDs with a heartbeat within twice the current interval plus 30 seconds: a short window, counted apart from the total. The app never shows less than 1, because you're there.

**How a browser keeps its ID** (frontend `src/lib/visitor.ts`, `visitor-id.ts`)

| The browser | Its ID | Counts |
|---|---|---|
| keeps `localStorage` (nearly all of them) | from `up:vid` there | once |
| lost `localStorage` (Safari deletes it after a week without a visit, storage cleaners), or can't use it (some in-app browsers) | from the cookie `up_vid`, which also puts it back | once |
| lost or refuses cookies | from `localStorage`; the next heartbeat sets the cookie again | once |
| refuses both (all site data blocked) | made up for the page it's on | never |
| cleared both, or is a private window, another browser or another device | a new one | as a new visitor |

- The cookie holds the same ID (first-party, `Path=/; SameSite=Lax; Secure`, 400 days). **The server sets it, with every heartbeat reply,** because Safari limits what scripts set (cookies too) to a week, and leaves alone what a server set. The app sets it itself only where `localStorage` can't be used at all. It reads it, so it isn't `HttpOnly`; nothing on the server does. Every request still says who it's from by itself (`X-Visitor-Id`), so a cookie alone can do nothing.
- **A browser that refuses both** has a new ID on every page, so counting it would count every refresh, as the old total did. It finds out by reading back what it wrote, and its heartbeats say `temporary`. The server shows it as live and counts nothing else of it: no `visitors` row, no impressions or uses. It can like, copy and report while its page is open (it is known by its `presence` row). When the page goes away, a beacon takes it off Live, so refreshing isn't one more person there either.
- An address or a fingerprint doesn't stand in for a missing ID: people share addresses, addresses change, and this site doesn't track people.

**What a visitor writes.** A new browser: its `visitors` row (about 115 bytes with its index), the total, and two rate-limit counters, once, ever. After that: its `presence` row, at most once per heartbeat interval, plus what it saw and used (§4.7). A reload, another tab or a click writes nothing and, normally, sends nothing.

**Example: 40,000 visitors.** Each browser counts once, the first time it shows up. Refreshing, opening more pages or tabs, and coming back next week or next year all reuse the same ID, so they don't add to the count. Because the ID is the table's primary key, a retried request can't count twice, and thousands of people arriving in the same second can't lose a count: the total is `unique_visitors + 1` in the database, not a read-then-write of a shared number. New arrivals wait for each other only while one of them commits (measured on PostgreSQL 18 on a laptop, with 10 connections: about 550 new browsers a second, 1,200 known ones; 30k visitors within three hours are 3 new ones a second). 40,000 different browsers show 40,000.

The limit is that it counts browsers, not people. One person on a phone and a laptop counts as 2, and a private window or cleared site data counts as new. So does everyone, once, if the site moves to another address (browsers keep both stores per address). Every counter without a sign-in has this limit, and it's accurate enough for a public number.

**The total from before (migration 0006, 2026-11-29).** Until then a browser that kept no ID, or lost it, was a new visitor on every load or visit, and test browsers of our own were in it too. Those rows look like any other, so that total (12 on that day) couldn't be corrected, and wasn't kept as if it were one of unique visitors: the new one started at 0. A browser counted before is in it from the first time it comes back with its ID, once; an ID nobody comes back with never is. The old number stays in `site_stats.visitors`, unread.

**Keeping it cheap and spike-proof**

- Anonymous requests have their own `engage` Lambda capped at 10 copies (at most 10 database connections), plus route throttling. In an extreme spike some heartbeats are dropped and the counters lag; browsing and signed-in actions are unaffected.
- About 2–3 requests per typical visit (a heartbeat or two, and a beacon on the way out). 30k visitors a month add roughly 75k requests.
- Every minute the publisher counts recent `presence` rows, saves that in the one-row `site_stats` table (where the total is already), and writes `data/stats/site.json` with both. The page shows that file from the CDN immediately, and each heartbeat response carries the latest numbers, so there's no extra polling.
- `presence` is an UNLOGGED table: it holds throwaway data, so it skips PostgreSQL's write-ahead log. The publisher deletes rows older than 10 minutes.

**Bots and abuse**

- Only browsers that run the app's JavaScript send heartbeats, so most crawlers and link-preview bots never count. The server also ignores known bot user agents (without catching people in in-app browsers: Telegram's link-preview bot is matched by "bot", not "telegram") and scripts, command-line tools and health checks (`curl/…`, `python-requests/…`, `ELB-HealthChecker/…`), and the app skips automated browsers (`navigator.webdriver`).
- The project's own smoke test says so in its user agent (`underrated-smoke`). The server registers its browser, so the like and copy routes can be tried, but never counts it as a visitor, as live, or in a prompt's impressions, uses and copies. Running the smoke test against the live site leaves the counters alone.
- A script could invent IDs to inflate the count. WAF limits plus a cap on new counted IDs per IP address (60 an hour, 300 a day, keyed by an HMAC of the IP whose key changes daily) keep that bounded. Over the cap, the browser still works, and it is counted when it checks in again and there is room (schools, offices and mobile networks put many people behind one address). It's a vanity number, so approximate is acceptable.
- The path is deliberately neutral: ad blockers block URLs containing words like `track` or `analytics`.

**Privacy:** the privacy policy must mention the anonymous ID, in `localStorage` and in the cookie. In the EU, storing even an anonymous ID on a device can require consent; if EU traffic matters, ask first and count only after consent. Clearing the site's data forgets it: that removes both.

### 4.7 Impressions and used

Two numbers for every published prompt, each counted **once per browser per prompt per UTC day**:

| | Counts when | Shown as |
|---|---|---|
| **Impression** | its card was at least half on screen for a second without a break, in a visible tab (the part under the top bar and the phone's tab bar doesn't count) | "Impressions", an eye |
| **Used** | its page was opened, it was copied, or it was opened in an AI tool. All of them on one day are one use | "People used", a person with a check mark |

They replaced **views** on 2026-11-29. A view was "its page was opened", which is one of the ways to use a prompt, so views became uses: migration 0004 set `used` to the larger of views and copies (the least it can have been), and impressions started at 0. The old `views` columns stay in the database, unread. Likes, copies and saves work as before.

**In the browser** (frontend `src/lib/impressions.ts`, `dwell.ts`, `event-log.ts`, `metrics.ts`)

1. One `IntersectionObserver` watches every card on the page; a card that stays half visible for a second is seen. Only what is on screen has a timer. A hidden tab pauses them.
2. What was seen and used goes into one `localStorage` entry (`up:events`), shared by all tabs: today's counted IDs and the ones still to send, 10 characters each (a few KB on a busy day; a new day starts it over). It keeps repeats from being sent at all.
3. The heartbeat (§4.6) carries them, at most 50 at a time. With 50 waiting it goes out early, at least 5 seconds after the last one. A page that is hidden or closes sends what is left with `navigator.sendBeacon` (a `keepalive` request where there are no beacons). A beacon can't carry headers, so the visitor ID is in its body; it doesn't make the browser live. Before a browser's first heartbeat nothing is sent: a bounce isn't a visit, and its events wait for the next one. A heartbeat the API turns away at its cap (§4.6) loses nothing; a beacon does, so in an extreme spike both numbers run a little low.
4. Automated browsers (`navigator.webdriver`) and prerendered pages record nothing.

**On the server** (`recordEvents` in `src/db/sql/engagement.ts`, one statement however big the batch)

1. The request is validated: well-formed IDs, at most 50 together. Only published prompts count, and only from browsers that count as visitors (so made-up IDs can't inflate anything). Bots and the smoke test are left out, as for visitors.
2. `counted_today` has **one row per browser per day** with two compact sets: 32-bit hashes of the prompts it was already counted for (4 bytes each), seen and used. The row is updated and locked in one go and the statement learns which IDs were new, so retries, two tabs and a heartbeat crossing a beacon can't count twice. A batch with nothing new writes nothing. The table is unlogged and the daily job empties it. At most 2,000 items count per browser per day.
3. What is new becomes **one waiting row per kind** in `tally_batches` (the IDs in an array). The publisher adds the batches up together with the like and copy tallies, once a minute, and deletes them. No row per event is kept anywhere.
4. A copy (`POST /api/prompts/:id/copy`) counts as a use in the same transaction, through the same set.

**Stored:** `impressions` and `used` on `prompt_stats` (all time), `prompt_stats_daily` (kept) and `prompt_stats_hourly` (2 days; only the last 24 hours are read). Per prompt, hour and day, never per event.

30,000 visitors in a day, each seeing 40 cards and using 3 prompts (measured on PGlite): 30,000 rows of 260 bytes in `counted_today`, about 20 MB on disk with the room updates leave behind, gone the next day. A row per event, as views had, would be 1.3 million rows and 180 MB. The batches waiting in between are deleted every minute.

**On the site:** the prompt page always shows both. Cards are clean until someone presses **Show stats** (in the filter row, and above every other grid); then every card everywhere shows them, remembered in this browser (`up:show-stats`). Trending and Popular are ranked by them ([§5](#ranking)).

**Skills** are counted by the same code, since everything here goes by item ID, whatever the item is: a skill's card has `useImpression(id)`, its page and its copy buttons call `recordUsed(id)`, and the statement that records a batch accepts the IDs of live prompts and live skills. The publisher adds each to the table of its own kind ([§4.10](#410-skills)).

### 4.8 The creator pass and photos

A creator's page (`/u/<handle>`) and your own (`/profile`) show a **pass**: photo or mark, name, handle, bio, "Creator since", a bar of what they make, up to three badges, and their totals, impressions and people used first. It turns over; the back says how each badge is earned.

**What it says** is worked out by pure functions in the contract (`src/contract/creator.ts`), from the creator's approved prompts alone:

| | Rule |
|---|---|
| Totals | prompts, likes, copies, impressions and uses, added up over every live prompt of theirs |
| Makes | each category's share of their prompts, in whole percent that make 100 |
| Hidden gem | a prompt seen by 20 to 1,000 people (seen by = impressions, or uses if more), with likes and copies of at least a fifth of that |
| Crowd favorite | their prompts were used 100 times or more |
| Fill-in maker | 3 or more prompts with {{blanks}}, and at least half of all |
| All-rounder | prompts in 3 or more categories, none over 75% |
| Specialist | 5 or more prompts in one category, and at least 80% of all (so never an All-rounder too) |
| Show-and-tell | 3 or more prompts, every one with a result image or a sample output |

A pass shows the first three earned, in this order. The **publisher** computes all of it into the creator's file (`data/u/<handle>.json`); no request ever does. The file is rewritten with any change to the creator or a prompt of theirs, and once an hour if their counters moved (one query finds whose did; cards and counters are read 100 creators at a time). The counters file beside it is a minute old at most, so the page shows each total from the file or as the sum of its cards, whichever is higher: the pass is never behind the cards. On `/profile` the same functions run in the browser, over the list of your own prompts that page reads anyway. That list also has what is waiting, turned down or taken down, with the reason; the public page and file never do.

**A photo**, step by step:

1. The browser opens the file, lets you cut a square out of it, and draws that as 256 × 256 WebP (JPEG where the browser can't make WebP), lowering the quality until it is under 50 KB. Drawing it anew leaves behind whatever else the file carried, such as a GPS location.
2. `POST /api/me/avatar` returns a signed S3 form (POST policy) that fixes the object's name, its type and its size (1 to 60,000 bytes) for 15 minutes: `uploads/<user ID>/avatar/incoming.webp` in the private bucket. The name is built from the signed-in user's own ID, so nobody can name anyone else's file, and an abandoned upload is simply replaced by the next one.
3. `PUT /api/me/avatar` reads that file and checks the bytes: a still WebP or JPEG of the announced kind, whole (nothing cut off or added behind it), at most 60,000 bytes, exactly 256 × 256. It stores those bytes under a new random name that no form can write to (so a form that is still valid can't swap the picture afterwards), sets `users.avatar`, deletes the upload and the picture before, and queues an `author` event. You see the new photo at once, through a short-lived private link until it's out.
4. The publisher copies it to `img/avatars/<folder>/<name>` on the public bucket, deletes whatever else is in that folder, sets `users.avatar_live`, and rewrites the creator's page and every card and page of theirs. Public files only ever show `avatar_live`, so nothing links to a picture that isn't there yet. The folder is a one-way hash: no internal ID goes public.

There is one photo per creator. `DELETE /api/me/avatar` goes back to the mark. A photo is on the site only while something of theirs is: it comes with their first live prompt and leaves with the last. Limits per creator: 6 forms and 6 changes an hour, 15 of each a day; banned creators can't upload.

**Moderation.** Photos go live without a review, within a minute or two. The admin sees them all, newest first, under Admin → Photos (`GET /api/admin/avatars`) and takes one down there or on the creator's page (`POST /api/admin/users/:handle/remove-avatar`, in `admin_log`); the CDN is told to forget the folder at once. The creator can choose another photo, unless banned. Photos that are replaced or removed by their creator are deleted but not invalidated: they have new names, the CDN keeps a picture for an hour at most, and invalidations cost money past 1,000 a month, which a script could use.

**Without a photo**, everyone sees the **mark** made from the handle (frontend `src/lib/avatar-mark.ts`): four pieces cut like the logo's "uP", turned around a centre, in warm colours on a dark tile. It is drawn in the browser, from the handle alone. Pieces with arms may only be turned so that the result can't be a hooked cross; a test covers every combination.

### 4.9 Credits, Admin choice and the import

**A credit** says who made a prompt or a skill, when that isn't whoever posted it. It is a few nullable columns on both tables (migration 0007): the authors (a name or account each, with a link if there is one), the exact source (on GitHub: the file at one commit), the licence (its SPDX name) and where its text is, what differs from the source, and the notice the licence asks to be kept with a copy (copyright line, permission text, NOTICE file). `src/contract/credit.ts` puts it into words, the same on cards, pages and link previews: "Originally by @danielmiessler in danielmiessler/Fabric on GitHub, MIT licence".

- Beside what it does on its page (under it on a phone) hangs a **provenance tag** (2026-12-03, frontend `components/detail/ProvenanceTag.tsx`, words from `src/lib/provenance.ts`): a small paper luggage tag with the authors' GitHub faces (initials where there is no GitHub account, or the picture does not load) and "No. <id> · MIT". Turned over (a click, Enter or Space; a cross-fade where less motion is asked for), its back has everything: "Written by @danielmiessler", "Published in danielmiessler/Fabric on GitHub · path/to/file.md @ 77d64de", "Curated by Underrated Prompts @underrated · 3 days ago" (anybody but the site's own account "Posted by"), what differs from the source, *View source*, the licence by name, and its notice in full, one click away. A creator's own work has the same tag with their picture or initials, and on its back who posted it, when, and what their page knows of them. The faces come from `github.com/<handle>.png` (the content policy allows it and `avatars.githubusercontent.com`). The link preview's body keeps the credit in one line ("Originally by … · danielmiessler/Fabric on GitHub · MIT licence", then "Posted by …"). A card names the original author instead of the poster. The search finds authors and repositories.
- Whoever posted it stays its `author`. Their totals are of everything they posted; what they "make" and their badges are of their own work only (`CreatorItem.credited`).
- Cards carry the authors, the source and the licence. The rest is only in the page's own file.

**Admin choice** is a flag on both tables (`admin_choice`). It puts a badge on the card and the page, and the prompt on one more list, `data/feed/<sort>/choice/<page>.json`, written with all the others. Nothing leaves All or its type. On the site it's a chip before the types (`?choice=1`) that goes together with a type, a sort, the finder and a search; that list covers every type, so the browser picks the type out of it.

The admin switches the flag and edits or removes a credit on the item's own page, or under **Admin → Admin choice**, which lists whatever is picked or credited and finds anything published by its title or ID. Each change is one transaction with its outbox event and an `admin_log` row (`curate`); the publisher then rewrites the item's page, the lists, and every page whose "More like this" shows its card. Only the admin can: the share form and the creators' own API know neither field.

**The site's own account**, `@underrated` ("Underrated Prompts", `src/services/official.ts`), posts what the import brings. It is a row in `users` like any other, with a subject that no sign-in can have (`site:underrated`; Cognito's are UUIDs), an address that can't exist (`.invalid`) and a handle that was always reserved. Nobody can sign in as it, so nothing can be shared, edited or deleted as it through the API. The first import creates it.

**The import** (`scripts/import-admin-choice.ts`; how to run it is in the [runbook](RUNBOOK.md#importing-admin-choice-content)) has two halves:

1. *On the machine that runs it.* It reads the catalogs (`scripts/admin-choice/catalogs`, byte for byte as they were handed over) and `sources.ts`, which says where exactly each text is and how it's cut out: a whole file, a CSV row, a notebook cell, a list item, a section. It fetches every text, and the licence file beside it, from GitHub at one pinned commit. **The licence gate** (`gate.ts`, `src/core/licences.ts`) refuses what isn't clearly allowed: four names never, whatever their licence says; whatever the catalog says to skip; no licence; a licence that is unknown or forbids it. The licence file at that commit decides. Texts are never retyped: a file's YAML header may be left out, and where a prompt is a Python template its slots are written as `{{blanks}}`; either is said in the credit and in the manifest, next to the text's SHA-256.
2. *Where the database can be reached.* `importItems` (`src/services/imports.ts`) checks every item again (a source, a licence that allows posting) and writes it. In AWS the only way in is the `migrate` Lambda (action `import`, invoked with IAM, database role `migrator`); locally it's called directly, or through the dev server.

It can be run again at any time. An item is known by its `import_key` (where it's from, without the commit), and `import_hash` says whether anything about it changed since: a new key is created, a changed one updated, an equal one left alone. What was taken down stays down, and what was deleted stays away. The flag, and the publish date, are never touched again; a credit the admin edited stays, unless the source itself changed. A text that is on the site already, posted by somebody else, isn't posted twice. The outcome of each is in the manifest (`scripts/admin-choice-import-manifest.json`, and `.md` for reading).

### 4.10 Skills

A **skill** is instructions for an AI agent: a `SKILL.md`, posted whole, word for word. It has a table of its own (`skills`) rather than being a kind of prompt: it has install steps, requirements and caveats, and neither blanks nor tools or a sample output. The import posts them, and creators share their own.

- **By creators** (`/share/skill`): a name, a category, one sentence, the `SKILL.md` (up to 16,000 characters), an install command and what it needs if there are any, and up to 4 images ([§4.11](#411-example-images)). Sign-in, profile, bans, limits (3 waiting and 5 a day, prompts and skills together) and review are those of prompts (§4.4); the same text isn't taken twice. Without a command, its page says how to save it by hand. Characters nobody sees (zero-width ones, text direction overrides, control characters) are left out of what is stored, so the admin reads everything an agent would. Waiting and rejected ones can be edited or withdrawn; published ones can't be edited. Their creator sees them on their own profile (`GET /api/me/skills`), with the reason if one was turned down.
- **The list** (`/skills`) is one file, `data/skills/index.json`: a card each, without the text (about 620 bytes, plus about 200 for each image, so a thousand skills without any are 620 KB before compression; past that it would need pages, as the feeds have). Most popular first, by the points prompts have: impressions + 50 × used. The browser filters it by category and by Admin choice; the filter is in the address (`?type=`, `?choice=1`). The site's search looks through it too.
- **The page** (`/skills/<slug>-<id>`) reads `data/skills/<id>.json`: what it does, the credit, what to know before, every way to install it with a button to copy, what it needs, and the whole text.
- **Counting:** IDs come from the prompts' generator, and no prompt and skill have the same one. Impressions and uses go through the same heartbeat, the same once-per-browser-per-day sets and the same batches as prompts' (§4.7), and are added up in `skill_stats`. A use is opening the page, or copying a command or the text. The counters are in `data/stats/skills.json`, apart from the prompts'.
- Likes, copies, saves and reports are for prompts only: those routes answer 404 for a skill.
- Link previews and the sitemap have them: the router in front of the site sends preview bots from `/skills/<slug>-<id>` to `/og/<id>.html`, as from `/p/…`.
- The admin takes one down with a reason, on its page or in the list (`POST /api/admin/skills/:id/remove`, in `admin_log` as `remove`), or deletes it ([§4.12](#412-deleting)).

### 4.11 Example images

A prompt or a skill has **up to 4 images** of what it makes, in an order; none is fine. Each is a result or an input, and the first result is the cover. (Of a prompt, one of each makes the before/after slider.) Each can say what it shows, for people who can't see it.

**From the form to the site:**

1. The browser opens each picked file (JPEG, PNG or WebP, 20 MB at most), turns it the right way up and draws it anew in two sizes: full (longest side 1600 px) and card size (640 px), as WebP, or JPEG where it can't make WebP. Drawing it anew leaves behind whatever else the file carried, such as a GPS location. A fifth one is refused.
2. When the form is sent, `POST /api/uploads` returns two signed S3 forms (POST policies) per image. Each fixes the object's name (`uploads/<user ID>/<upload ID>/full.webp` in the private bucket), its type and its size (1 byte to 1.5 MB, or 300 KB for the card size) for 15 minutes. 20 an hour and 60 a day per creator. An upload that isn't put to use within a day is deleted.
3. `POST /api/prompts` or `/api/skills` names the uploads, 4 at most. The server reads the files and checks **the bytes**, not what they're called (`src/core/item-images.ts`): a whole, still WebP or JPEG of the announced kind, every part of it where the format says up to the last byte; no more bytes and no longer side than allowed; both of the same shape. The upload must be this creator's, unused and less than a day old. Whatever isn't the picture is left out (EXIF, XMP, IPTC, comments, anything behind its end: `src/core/clean.ts`), and the rest is stored under a new name, `uploads/items/<item ID>/<image ID>.webp`, which no form can write to: a form that is still valid can't swap an image after it was checked, or approved. The files are there before the row that names them is; what isn't needed is deleted after the transaction, and the new files if it fails (`withImages` in `src/services/images.ts`).
4. While it waits, its images have no public address. Its creator and the admin see them through private links that work for an hour.
5. After the approval the publisher copies both files of each to `img/<item ID>/` on the public bucket, marks the image as published, and then writes the page, the lists and the link preview. Cards and pages only have images that are out, so nothing links to one that isn't there yet.

**On the site** a card shows the cover in a box whose shape is fixed (11:8 for a prompt, 16:9 for a skill), with "+N" if there are more; a page shows all of them, large on a click, with the keyboard and by swiping. They load as they come into view. Without images nothing changes: a skill's file has no `images` at all then, a prompt's has the empty list it always had, and cards and pages look as they did before there were images.

**The admin changes the images of whatever is published**, whoever posted it, on its page or under **Admin → Admin choice** (*Without images* lists what has none): adds, replaces, reorders, describes and removes them. `PUT /api/admin/{prompts|skills}/:id/images` takes all of them at once, new uploads and the IDs of those it keeps; what is left out is deleted. `before` says which it had when the editor opened: if it has others by now, nothing changes (409). It is one transaction with the publisher's event and an `admin_log` row (`images`). The admin's uploads belong to the site's own account, so they need no profile, and creators' limits don't apply; the files are checked all the same. The publisher copies new images out, rewrites the page, the lists and every page that shows its card, and only then deletes the old files and has the CDN forget the folder.

**From the command line**, many at once: `npm run images` ([runbook](RUNBOOK.md#example-images)). Both sizes are made on the machine that runs it (`scripts/images/prepare.ts`, sharp), and the `api` Lambda is invoked directly, with IAM: `{ "action": "images", "command" }` (`src/services/image-commands.ts`), because that Lambda has the database and the uploads already. Everything that comes through the site arrives in an API Gateway event, which always has a `requestContext`; an event with one is never taken for a command. The server does the same checks and the same transaction as for the admin's editor. Each image remembers the SHA-256 of the file it was made from (`source_hash`), so running it again adds nothing twice.

**Once an hour** the publisher checks that the images of everything live are out, and copies those that aren't. That mends what a publisher from before skills had images would miss, or sweep away: the minutes of a deploy, or one that is rolled back.

### 4.12 Deleting

**Whoever posted a prompt or a skill can delete it, and so can an admin, whatever state it is in** (waiting, turned down, published, taken down). It is for good: there is no undo, and nothing of what it said is kept. The admin's other way, taking something down with a reason (§4.4), keeps the row, so its creator sees why it went.

`DELETE /api/prompts/:id` and `DELETE /api/skills/:id` (`src/services/deletion.ts`). Who may is decided by the server alone: signed out is 401, somebody else's is 403, and what isn't there (any more) is 404, for admins too. One transaction:

1. Locks the row, so an approval, an edit or a change of its images either went first or finds nothing.
2. Deletes it. Its likes, counters, images, reports and "More like this" go with it (`ON DELETE CASCADE`), and the tallies that wait to be counted. The site's own numbers (Visitors and Live) have nothing to do with it and stay as they are.
3. Leaves one line in `deleted_items` (migration 0009): the ID, so that nothing gets it again, and the key the import knew it by, so that no import brings it back ([§4.9](#49-credits-admin-choice-and-the-import)).
4. Queues the publisher's event, `unpublish` or `unskill`, with what can't be looked up any more: whose it was and its private files.
5. If it was an admin, not its poster: a row in `admin_log` (`delete`), with its title and whose it was.

After it, the API deletes its private files (both sizes of every image). Should storage fail just then, the publisher tries again with the list in the event.

**Off the site** it goes with the publisher's next run, as anything taken down: its data file, its link preview, its images, every list, the search index, the sitemap, its creator's page (or the whole page, if it was all they had), and every "More like this" that named it. The CDN is told to forget its page, its preview, its images, the search index and the sitemap; the lists catch up by themselves within half a minute. So it is gone everywhere within a minute or two. The browser it was deleted in doesn't show it any more from the moment the API says so, whatever the files still say (`src/lib/deleted.ts` in the frontend). In other people's browsers, *Saved* leaves out what isn't there.

What was never on the site (waiting, turned down) has nothing to take off it: no file is written and nothing is invalidated.

**From the command line,** what the site's own account posted: `npm run delete` ([runbook](RUNBOOK.md#deleting-a-prompt-or-a-skill)). Nobody can sign in as that account, so it is the only way to delete something in its name. As with the images, the `api` Lambda is invoked directly, with IAM: `{ "action": "delete", "command" }` (`src/services/delete-command.ts`), and an event that came through the site is never taken for one. It is the same service, called as that account, which is no admin: what anybody else posted is refused. Without the title, as it is now, it only says what the ID belongs to.

---

## 5. The publisher

The publisher is the Lambda that turns database state into static files (`src/publisher/run.ts`). It runs inside the VPC, once a minute. Every write that affects a public page also inserts a row into an `outbox` table in the same transaction, so a change can't get lost between the API and the publisher.

| When | What it does |
|---|---|
| every run | add up what is waiting (at most 250,000 tallies and 20,000 batches of impressions and uses) into the counters and the hourly/daily tables; refresh Live and the heartbeat pace; apply outbox events (approvals: copy images out, then mark the prompt live; removals and deletions: delete its files and images and ask the CDN to forget them; skills, the same way; the admin's picks, credits and images: the item's page and everything that shows its card; profile edits: the creator's page and cards, and their photo copied out or taken down); write `data/stats/site.json`, `data/stats/prompts.json` and `data/stats/skills.json` if they changed |
| every 5 minutes, and right after any content change | every feed (6 sorts × All, 10 types and Admin choice, every page), the 4 Trending windows and the list of skills |
| hourly | creators whose counters moved (their totals and badges), "More like this" for a 24th of all prompts (so all of them daily), the sitemap, clean-up (expired rate counters, old hourly stats, upload slots never used), and a check that the images of everything live are out |
| daily | re-derive like counters from the `likes` table, check the Visitors total against the `visitors` table, clear yesterday's "already counted" marks (`counted_today`, `seen_today`), the "prompts waiting" note |
| weekly | rewrite every prompt and skill page in batches of 200 per run, then delete any public file that no longer matches the database |

Rules it follows:

- **Every file is a pure function of the database**, and a hash of each file's content (without `generatedAt`) is kept in `published_files`, so an unchanged file is never written again. A quiet minute writes nothing.
- **Outbox events are deleted only after their files are written**, and by ID (an event that commits late isn't lost). A run that fails halfway is redone by the next one. A lease in `app_state` keeps two runs from overlapping.
- **A prompt appears in lists only once it's live** (`prompts.live_at`, set after its images are copied), so no list ever links to a page or image that isn't there yet.
- **Public fields only.** Files are built from an explicit allowlist, so private data (email, internal user IDs) can't leak into public JSON.
- **It reports what it did:** each run logs its timings per step and the files it wrote, and emits a few metrics. Alarms email you if it fails 3 times in 5 minutes or stops running.

### Files it produces

| File | Contents |
|---|---|
| `data/feed/<sort>/<scope>/<page>.json` | 20 cards per page, as many pages as it takes, for popular, trending, underrated, copied, top, new × all, each type, and `choice` (Admin choice). Every live prompt is on each list it belongs to: `all` has every one of them, whatever its type |
| `data/trending/<window>.json` | the top 15 for day, week, month, all time |
| `data/p/<id>.json` | the full prompt and its "More like this" cards |
| `data/skills/index.json` | a card for every live skill, with its images if it has any, most popular first |
| `data/skills/<id>.json` | the whole skill |
| `data/stats/prompts.json` | `[likes, copies, used, impressions]` for every live prompt (`used` took the place of views) |
| `data/stats/skills.json` | `[used, impressions]` for every live skill |
| `data/stats/site.json` | `{ visitors, live }`: unique visitors ever, and browsers on the site now |
| `data/u/<handle>.json` | a creator's profile, totals, what they make, badges, cards, and the skills they posted |
| `data/search/index.json` | every card, for search and Saved |
| `page/<id>.html` | a prompt's or a skill's page, served at its own address to everyone (see **Item pages**). Replaced `og/<id>.html` (bots only) on 2026-12-03; the weekly sweep deletes those. |
| `sitemap.xml` | every prompt, skill and creator page |
| `img/<itemId>/<imageId>.webp` and `-t.webp` | images of published prompts and skills, full and card size, cached for a year (a changed image has a new name) |
| `img/avatars/<folder>/<name>.webp` | creators' photos, 256 × 256, cached an hour by the CDN (a day by browsers) |

Cards carry no counters; the site merges them in from `data/stats/prompts.json`. Every JSON file starts with `{ "v": 1, "generatedAt": "…" }`. Schemas for all of them are in `src/contract/files.ts`, and the tests check every generated file against them. **There is no public read API at all**, so there's nothing for a scraper to hammer and no anonymous reads on the database.

### Ranking

Defined in `src/core/ranking.ts` (pure functions, unit-tested), with the numbers in `src/core/limits.ts` (`RANKING`). Trending and Popular use **points**:

> points = impressions + 50 × used

| List | How it's ranked |
|---|---|
| **Popular** (home page, the default for All and every type) | all-time points + 150 × likes. A like is worth three uses (as it was worth three views). Copies aren't added: a copy is a use already, and would count twice |
| **Trending** | Σ over the last 7 days (UTC, today included) of that day's points × 0.8^(days ago) |
| **Underrated** | prompts seen by no more people than the median first, best (likes + 2 × copies) per person first; each prompt starts at the site average as if 200 people had seen it, so one lucky like can't win. The more-seen half follows, by the same rate. Seen by = impressions, or uses if there are more (links straight to the page, and uses from before impressions were counted) |
| **Most copied** · **Top** · **New** | copies · likes · publish time |
| Trending page | the points received in the last 24 hours (day), the last 7 days (week) and 30 days (month), and all of them (all) |

Every sort keeps every live prompt and only changes the order, and ties always go to the newer prompt, then the ID. Trending's old head start for new prompts is gone: the score is the points alone. (New shows every new prompt, and Underrated puts the less-seen half first.) Impressions and uses are counted as in §4.7; likes and copies as in §4.3.

## 6. API

Everything lives under `/api` and takes and returns JSON validated with Zod (`src/contract/schemas.ts`). Errors are `{ error: { code, message, fields? } }`. Anonymous routes identify the browser by an `X-Visitor-Id` header (a beacon, which can't carry one, by `visitorId` in its JSON body); signed-in routes need the Cognito ID token, checked by API Gateway's JWT authorizer before any Lambda runs.

| Route | Who | Purpose |
|---|---|---|
| `POST /api/presence` | anyone | heartbeat: registers the browser, records what it saw and used (`{ seen, used }`, at most 50 IDs together), returns `{ visitors, live, next }` and sets the cookie that backs up its ID. From a closing page (`leaving`, with `visitorId` in the body): the same report, replies 204. From a browser that keeps no ID (`temporary`): live, nothing else, no cookie ([§4.6](#46-visitor-counters-total-and-live)) |
| `PUT /api/prompts/:id/like` · `DELETE /api/prompts/:id/like` | anyone | like / unlike |
| `POST /api/prompts/:id/copy` | anyone | count a copy |
| `POST /api/reports` | anyone | report a prompt |
| `GET /api/me` · `POST /api/me` · `PATCH /api/me` | creator | my profile (or none yet) and admin flag; create; edit (a new handle at most every 14 days) |
| `POST /api/me/avatar` · `PUT /api/me/avatar` · `DELETE /api/me/avatar` | creator | my photo: a 15-minute signed upload form; check what was uploaded and use it; remove it ([§4.8](#48-the-creator-pass-and-photos)) |
| `GET /api/handles/:handle` | creator | is this handle free? |
| `POST /api/uploads` | creator | a 15-minute signed upload form for one image, both sizes ([§4.11](#411-example-images)) |
| `POST /api/prompts` · `PATCH /api/prompts/:id` | creator / author | submit; edit while waiting or rejected |
| `DELETE /api/prompts/:id` · `DELETE /api/skills/:id` | author or admin | delete it for good, whatever state it is in ([§4.12](#412-deleting)) |
| `POST /api/skills` · `PATCH /api/skills/:id` | creator / author | submit and edit, the same for skills |
| `GET /api/me/prompts` · `GET /api/me/skills` | creator | my submissions with status, reason and counters |
| `GET /api/admin/queue` | admin | waiting prompts, each with similar published prompts, and waiting skills (`{ items, skills }`), oldest first, with their images |
| `POST /api/admin/prompts/:id/approve` · `/reject` · `/remove` | admin | moderation |
| `GET /api/admin/reports` · `POST /api/admin/reports/:id/resolve` | admin | reports |
| `GET /api/admin/avatars` · `POST /api/admin/users/:handle/remove-avatar` | admin | creators' photos, newest first; take one down |
| `POST /api/admin/users/:handle/ban` · `/unban` | admin | block or unblock a creator |
| `GET /api/admin/choice?q=` | admin | what is an Admin choice or has a credit; with `q`, anything published whose title or ID has it |
| `PATCH /api/admin/prompts/:id` · `PATCH /api/admin/skills/:id` | admin | the Admin choice flag and the credit (`{ adminChoice?, credit? }`; `credit: null` takes it away) |
| `POST /api/admin/skills/:id/approve` · `/reject` · `/remove` | admin | moderation of skills |
| `POST /api/admin/uploads` | admin | an upload form for an image of something published |
| `GET` and `PUT /api/admin/prompts/:id/images` · `/api/admin/skills/:id/images` | admin | the images of something published; all of them at once, in their order (`{ images, before? }`) |
| `GET /api/health` | anyone | is the API up |

Two Lambdas serve these routes from the same code (`src/http/app.ts`): `engage` the anonymous ones, `api` the rest. Requests are refused unless they carry CloudFront's secret origin header, come from the site itself (not another site), and are under 64 KB.

## 7. Database: RDS for PostgreSQL

### Instance

| Setting | Value | Why |
|---|---|---|
| Engine | PostgreSQL 18 or newer | the newest major version has the longest time before an upgrade is forced (see Extended Support in §10); counting impressions and uses needs 18 (`RETURNING old`) |
| Instance | `db.t4g.micro` (2 burstable vCPUs, 1 GiB RAM), Single-AZ | the cheapest instance; plenty for a writes-only load |
| Storage | 20 GB gp3, autoscaling capped at 50 GB | prompts are text, and 20 GB is a lot of text |
| Backups | automated, 7 days, point-in-time restore | free up to the size of the database |
| Protection | deletion protection, final snapshot on delete, CDK `RemovalPolicy.RETAIN` | a bad deploy can't delete the data |
| Maintenance window | a low-traffic hour | minor upgrades restart the database for a few minutes; the site stays browsable |
| Parameters | `idle_session_timeout` 10 min, `idle_in_transaction_session_timeout` 10 s, `statement_timeout` 5 s for the app role, TLS required | see "Connections" below |

### Network: private, with no NAT gateway

- The database lives in private subnets in 2 Availability Zones and has no public IP. Its security group accepts port 5432 only from the Lambda security group and a CloudShell security group.
- The Lambdas that need the database (api, presence, publisher, migrate) run in the same subnets.
- **There is no NAT gateway.** Lambdas inside a VPC can't reach the internet or most AWS APIs. The usual fix, a NAT gateway, costs ~$33/month, more than the database. The design avoids needing one:
  - The only AWS service the VPC Lambdas call is S3, through a **gateway endpoint, which is free**.
  - Database logins use **IAM authentication**: each Lambda signs a short-lived login token locally with its own role. There's no secret to fetch and no password stored in the app.
  - Anything that needs the internet or other AWS APIs (SNS email, the kill switch) runs in small Lambdas **outside** the VPC. When they need data, they invoke a VPC Lambda through the Lambda API.
- The master password is generated by CDK into Secrets Manager (~$0.40/month) and is only for you, for emergencies. No Lambda reads it.
- **One-time bootstrap:** on the first deploy, the deploy script reads the master password with your AWS login and has the `migrate` Lambda create the `migrator` and `app` roles and grant them `rds_iam` (`migrations/bootstrap.sql`). After that, everything uses IAM authentication.
- **Running SQL by hand:** AWS CloudShell in VPC mode connects from inside the VPC, with `psql` already installed and no extra charge. No bastion server to pay for.
- Node doesn't trust the RDS certificate authority by default, so the Lambda bundle includes AWS's RDS CA file and TLS verification stays on.

### Connections

A `db.t4g.micro` allows roughly 80–100 connections. Lambda can run many copies of a function at once and each copy holds its own connection, which is the classic way serverless apps take down their database. Here:

- Each Lambda copy opens one connection on first use and reuses it.
- Reserved concurrency caps the copies: engage 10, api 5, publisher 1, migrate 1. That's at most 17 connections whatever the traffic.
- Frozen Lambda copies leave idle connections behind. `idle_session_timeout` closes them after 10 minutes, and the app reconnects transparently.
- No RDS Proxy (~$22/month minimum). The concurrency caps make it unnecessary at this scale.

When the API is at its cap, extra requests are turned away quickly instead of piling onto the database. The app retries likes in the background and shows read-only mode if the problem lasts.

### Schema

The full schema is `migrations/0001_init.sql`. In short:

| Group | Tables |
|---|---|
| Content | `users` (Cognito ID, private email, handle, profile, photo, ban), `prompts` (status, text, type, tools, tags, duplicate hash, `live_at`, Admin choice, credit), `skills` (the same, with install steps, requirements and caveats), `prompt_images` and `skill_images` (up to 4 each; where the two files are, their size and shape, what they show, `published_at`), `uploads` (signed upload slots) |
| Engagement | `likes` (one per prompt and browser), `tallies` and `tally_batches` (waiting to be counted), `counted_today` (impressions and uses) and `seen_today` (copies), both UNLOGGED and emptied daily, `prompt_stats`, `prompt_stats_hourly` (2 days), `prompt_stats_daily`, `skill_stats` |
| Visitors | `visitors` (one row per browser ID, ever), `presence` (UNLOGGED), `site_stats` (one row; the total of unique visitors is kept in it), `rate_counters` (UNLOGGED, keys carry their time window) |
| Moderation | `reports`, `admin_log`, `deleted_items` (the IDs and import keys of what was deleted for good) |
| Publishing | `outbox`, `published_files` (content hashes), `prompt_related`, `app_state` (schedule bookmarks, the run lease) |

Notable indexes: a partial unique index on `prompts.content_hash` for waiting and published prompts (no exact duplicates), a trigram index on published bodies (the originality check), partial indexes for the feed and the queue.

### Write patterns

- **Like:** one transaction: browser and IP limits, `INSERT INTO likes … ON CONFLICT DO NOTHING`, and if it's new and within the per-IP limits, one tally row. Unlike is the mirror image.
- **Heartbeat:** one transaction: upsert the `presence` row, look the browser up by its primary key, and that's all for one that is in the total. For a new one: the per-IP limits, `INSERT INTO visitors … ON CONFLICT DO NOTHING`, and if that added a row that counts, `UPDATE site_stats SET unique_visitors = unique_visitors + 1`, last, so the row is locked only while the transaction commits.
- **Impressions and uses:** one statement per batch: upsert the browser's row for the day (`INSERT … ON CONFLICT DO UPDATE … RETURNING old.seen, old.used`, PostgreSQL 18), then insert one waiting row per kind with whatever wasn't in it.
- **Submit:** limits (3 waiting, 5 a day, prompts and skills together), image checks (what the files are, owned by this creator, unused: §4.11), then the prompt or skill and its images in one transaction; the unique index on `content_hash` rejects exact duplicates (of skills, a look at the texts).
- **Images of something published:** lock its row, compare what it has with what the editor saw, delete what is left out, update and insert the rest, an outbox row and a log row in one transaction. The new files are stored before, the old ones deleted after.
- **Import:** each item in a transaction of its own: find its key (`FOR UPDATE`), then insert, update or leave it, with a stats row, an outbox row and a log row. One that fails changes nothing and stops nothing else.
- **Approve:** `UPDATE … SET status = 'published' … WHERE id = … AND status = 'pending'`, a stats row, an outbox row and a log row in one transaction. Two admins approving at once publish it once.
- **Delete:** lock the row, delete it (everything that refers to it cascades), a `deleted_items` row and an outbox row in one transaction; the files after it ([§4.12](#412-deleting)). If it meets the publisher adding up the same item's counters, PostgreSQL may give up one of the two: the deletion is tried again by itself, the run by the next one.
- **Rate limits** are rows in `rate_counters` whose key includes the time window (e.g. `lk:m:<visitor>:2026-11-14T13:05`), incremented with one upsert.

IDs: prompt IDs are 10 letters and digits (no `-`), so `/p/<slug>-<id>` always splits cleanly and old links keep working if the slug changes.

### Migrations

Numbered SQL files in `migrations/`, applied in order by a small runner (`src/db/migrate.ts`) that records a checksum of each and refuses to continue if an applied file was edited. In AWS, the `migrate` Lambda applies them as the `migrator` role; the deploy script invokes it between the database stack and the app stack. Migrations add before they remove, so the old and new code both work while a deploy is in progress. The one-time role setup (`migrations/bootstrap.sql`) runs as the master user on the first deploy; after each migration the migrator grants the `app` role access to its tables.

---

## 8. Frontend details

**Routes:** `/` (Prompts: All or one type, Popular by default; `?type=`, `?sort=` and `?choice=1` (Admin choice) choose, and the finder's `?make=`, `?tool=`, `?time=` filter) · `/trending` · `/find` (opens the finder) · `/p/:slug` · `/u/:handle` · `/skills` (`?type=`, `?choice=1`) · `/skills/:slug` · `/saved` · `/profile` · `/share` · `/share/skill` (both with `/:id` to edit) · `/admin` · `/auth/callback`

**Performance budget**

- About 165 KB of gzipped JS on the landing route (measured on the first build; React 19 alone is ~68 KB). Libraries ship as separate long-cached files, and `admin`, `share`, `search` and the animation features load only when needed.
- Largest Contentful Paint under 2 s on a mid-range phone over 4G.
- One font file (Inter), and 14 KB more on the detail pages alone (their serif); an SVG favicon.
- Example images are WebP made in the browser in two sizes (card and full); grids load the card size, as it comes into view, in a box whose shape is fixed. A creator's photo is one 256 × 256 file made in the browser, or a mark generated from the handle; Google profile photos are never used ([§4.8](#48-the-creator-pass-and-photos)).

**Detail pages** (2026-12-02): a prompt's and a skill's page are set as an article (`src/components/detail/` in the frontend): a line of meta, a large serif title, what it does with the provenance tag beside it (§4.9; from 860 px, under it below that), a rail with the numbers and what can be done with it between two thin rules, and the sections under serif headings. No boxes. The serif is Instrument Serif, self-hosted (Latin, 14 KB, OFL; two characters changed: `brand/make-serif.py`), asked for with the page's own code, and swapped in: until then a system serif scaled to the same width stands in, so nothing is set anew. A creator's own prompt has their pass further down, before "More from".

**Loading** (2026-12-02): quick things show nothing.

- *Before the app:* a loading screen in `index.html` (inline CSS and outlines, 5 KB; no script, nothing to fetch): the site's name in the serif, lit from the left, over a thin line. It stays hidden for its first 360 ms, so a fast or cached load never sees it. The build puts the stylesheet behind it in the body (`vite.boot.ts`), so it doesn't wait for that either. It lets every click through, and the app takes it away as soon as its shell is there (`src/lib/boot.ts`), 6 s after it started at the latest.
- *A page whose code is still loading:* on the first page that is opened, its own skeleton in the shell that is there already; from one page to another, the page before stays.
- *What a page reads:* skeletons with the lines of the real thing in their places (`src/components/skeletons.tsx`, `detail/skeleton.tsx`).
- *Either, for more than 200 ms:* a thin line across the top (`TopProgress.tsx`). What was shown stays long enough not to flash (`src/lib/delayed.ts`).
- *Less motion asked for:* none of it moves.

**In the browser only: the prompt finder, Your taste and Show stats** (2026-11-29). None sends anything or needs sign-in: no endpoint, no table, no new file.

- **Show stats** (2026-11-29): whether cards show their impressions and people used is a setting of this browser (`up:show-stats`), off by default; the numbers come with the counters file the cards already read.
- **Finder** (the "Not sure what you need?" chip in the filter row; a sheet on phones): what to make, which tool, how much time. The result is the Prompts grid, filtered: the same feed files in the same order, so every sort still works (`src/lib/finder.ts` in the frontend). One category reads that category's own feed; two (image or video) filter All. It looks through at most 10 pages by itself, then asks. The tools on offer are the ones the published prompts of that kind name (up to 5 feed pages of each). Time is the length and the blanks: 20 characters a second plus 20 seconds a blank; up to 45 s is Quick, up to 2 min Medium, more is Deep. The answers are in the address (`/?make=image&tool=midjourney&time=quick`), next to `type`, `sort` and `q`, so a result can be shared; `/find` is a link that opens the finder. "Surprise me" picks from the first page of the Underrated feed, leaving out what the browser already knows. The open finder is a history entry, so Back closes it.
- **Your taste** (on Saved) reads nothing from the network. When a prompt is saved, liked, copied, opened or opened in a tool, the browser notes its category, tools and tags (`up:taste`, the latest 300, never sent). A copy or use weighs 6, a save 4, a like 2, an opened page 1 (`src/lib/taste.ts`). The type is Explorer with 4 or more categories and none above 40%, otherwise Maker (copies and uses) or Collector (saves). The share image is drawn on a canvas and never uploaded; its picture comes from the numbers, never from a creator's images.

**Theme.** "Ember": a warm near-black ramp under the brand orange. The tokens are in the frontend's `src/index.css`. Its `npm test` computes every text colour's contrast (WCAG AA, 4.5:1) on every surface it's used on, and keeps the ember glow to the active nav item and the Share button.

**Motion**

- `LazyMotion` with the `domAnimation` feature set and `m.*` components; `MotionConfig reducedMotion="user"` respects the OS setting.
- Animate `transform` and `opacity` only. Keep `layout` animations to small things (the like button, the tab indicator, toasts), never a feed of 100 cards.

**Correctness**

- Prompt text renders as plain text (`whitespace-pre-wrap`). `dangerouslySetInnerHTML` is never used. If Markdown arrives later, it goes through a sanitizer.
- A `ChunkLoadError` (a tab left open across a deploy) triggers one automatic reload.
- If the API keeps answering 429 or 5xx, the app shows a "read-only mode" banner instead of error messages.
- The main action on a prompt is **Copy**: one tap and a toast.

---

## 9. Security

- **No long-lived AWS keys anywhere.** Locally you use IAM Identity Center (`aws sso login`); CI assumes a role through GitHub OIDC. The root user has MFA and isn't used day to day.
- **Least privilege:** each Lambda gets only the permissions CDK's `grant*` methods give it.
- **The database is never on the internet:** private subnets, no public IP, a security group limited to the Lambdas and CloudShell, TLS required, IAM authentication for the app.
- **Authorization on every write:** API Gateway checks the token; the Lambda checks ownership and the admin list. The only anonymous route is the heartbeat, which can do nothing except record its own visitor ID.
- **Input limits:** Zod on every input; title ≤ 80 characters, prompt ≤ 8,000, skill ≤ 16,000, at most 5 tags, 4 images (all in `src/contract/limits.ts`). All SQL goes through parameterized queries, never string concatenation.
- **Files:** public access is blocked on both buckets. CloudFront alone reads the site bucket, and only the publisher writes `img/`. A browser writes to the uploads bucket only through a signed form that fixes the name, the type and the size; the server then goes by the bytes, strips what isn't the picture, and keeps the result where no form can write ([§4.11](#411-example-images)).
- **Rate limits:** per user, counted in SQL; per IP, in WAF.
- **Headers:** a Content Security Policy as a `<meta>` tag in `index.html` (custom header policies need a paid CloudFront tier), plus AWS's managed security-headers policy (HSTS, `nosniff`, frame options).
- **Privacy:** public files are built from an allowlist; email never leaves the `users` table.

**WAF on the Free plan (5 rules)**

1. Per-IP rate limit, e.g. block an IP that makes more than ~2,000 requests in 5 minutes. A real visitor makes 10–30, but keep the limit generous: schools, offices and mobile networks put many people behind one IP.
2. AWS IP reputation list.
3. The rest stay spare for later.

Check the default managed rules before launch. Submit a test prompt containing SQL and `<script>`. Prompts legitimately contain code ("write a SQL query that…"), and SQL-injection/XSS body rules would block real submissions. If they fire, set those rules to Count or exclude `POST /api/*`. Parameterized queries and React's escaping already handle those attacks here.

---

## 10. Anticipated problems and how the design handles them

### Traffic and money

| Problem | What we do |
|---|---|
| A viral post sends 30k people in a few hours | Reads never reach Lambda or the database; the CDN serves files. The database sees signed-in writes, visitor heartbeats and one publisher run per minute. |
| The header counters need a request from every visitor | One tiny heartbeat per visible minute, on a separate Lambda capped at 5 copies, so it can't starve likes or the database. Under extreme load the counters lag; nothing else is affected (§4.6). |
| A spike or attack produces a bill you can't pay | RDS is a fixed price, so a flood can slow writes but can't raise its bill. The CloudFront flat-rate plan never charges overages, and WAF-blocked requests don't count against it. API Gateway throttling and Lambda reserved concurrency cap the rest. Budgets alerts sit a few dollars above the expected total, plus a **kill switch**: a budget alert triggers a Lambda that sets API throttling to 0, so the site turns read-only but stays up. Billing data lags by hours, so the kill switch is a backstop, not the main defense. |
| Cache-busting requests like `/data/feed.json?x=123` to force origin hits | The managed caching policy ignores query strings, so these are still cache hits. There's no read API to target. |
| The database costs ~$14/month even with zero visitors | Sign-up credits cover the first months. Develop against PostgreSQL in Docker, not a second RDS instance. Once you know you're keeping it, a 1-year reserved instance lowers the price. |
| Lambdas in a VPC lose internet access, and the usual fix (a NAT gateway) costs ~$33/month | No NAT: a free S3 gateway endpoint, IAM login tokens signed locally, and anything internet-facing done by Lambdas outside the VPC (§7). |
| Too many Lambda copies exhaust PostgreSQL's ~80–100 connections | Reserved concurrency (api 20, presence 5, publisher 1), one reused connection per copy, `idle_session_timeout` for leftovers (§7). |
| New AWS accounts can start with a Lambda concurrency limit as low as 10 | Request 1,000 in Service Quotas before launch. Setting reserved concurrency needs it too. |
| The PostgreSQL major version reaches the end of RDS standard support, and RDS automatically adds Extended Support fees (~$0.10 per vCPU-hour, about $146/month on a 2-vCPU micro, 10× the instance price) | Start on the newest major version and upgrade before its end-of-support date. Put a calendar reminder in now; for PostgreSQL 18 it's years away. |
| RDS `t4g` instances bill extra if the CPU stays high for a long time | Static-first keeps CPU low; an alarm on the CPU credit balance catches surprises. |
| AWS "Free plan" accounts close after 6 months or when credits run out, and can't subscribe to CloudFront flat-rate plans | Upgrade the account to the **Paid plan** with "Upgrade plan" in the console (not by joining an AWS Organization, which ends the credits). Remaining credits and always-free allowances still apply. |
| Auth costs money above 10k monthly active users | Lite is the cheapest Cognito tier (about $0.0055 per MAU above 10k). Only signed-in users count, and browsing doesn't need sign-in. The API only checks standard JWTs and `users` has its own IDs, so another OIDC provider can replace Cognito later. |
| CloudWatch keeps logs forever by default, and storage slowly adds up | 14-day retention, set in CDK. |
| Leaked AWS keys lead to a crypto-mining bill (the classic student disaster) | There are no access keys to leak: SSO locally, OIDC in CI. |

### Data and UX correctness

| Problem | What we do |
|---|---|
| CDN counts lag 1–2 minutes, and an optimistic +1 could be counted twice | `generatedAt` on every file; local deltas are dropped once a newer file arrives. |
| A new prompt shows in its category but not in All (seen 2026-11-28): All is the busiest file, so the CDN and the browser still held a copy from before the publisher's run, while the category came fresh from storage | The lists are cached briefly (CDN 10 s, plus up to 20 s while it fetches the new version), the app always revalidates with the CDN, and after an approval or removal the admin's app re-reads the lists once the publisher has had time to run. The approval message says the prompt goes live within a minute or two, not that it is live already. |
| The same person raises the Visitors total by refreshing or reopening the site (seen 2026-11-29): a browser without working storage had a new ID on every load, one whose storage was wiped had a new one on every visit, and everyone's own first visit showed up a minute late, as if reopening had counted | The ID is kept in `localStorage` and in a cookie the server sets; a browser that keeps neither is never counted; one row per ID, and the total goes up with it, at once (§4.6). The old total can't be corrected, so it started again at 0. |
| Double likes from double taps, two tabs or retries | Primary key on (user, prompt) + `ON CONFLICT DO NOTHING`; idempotent `PUT`/`DELETE`. |
| The first API call after a quiet period is slow (Lambda cold start plus a new database connection, ~0.5–1 s) | Optimistic UI hides it for likes; a small bundle on arm64 keeps it short. No paid provisioned concurrency. |
| Feeds silently stop updating | The outbox keeps the work until a run succeeds; the outbox-age alarm also fires if the publisher stops reporting. |
| Ranking by totals buries new prompts forever | Time-decayed Trending, the New sort, and Underrated, which puts the less-seen half first. The formulas are code, so they can be retuned any time. |
| Scripts inflate impressions or uses (a use is worth 50 points in Trending) | Only browsers that count as visitors, once per prompt per day, at most 2,000 items a day; new visitors are capped per IP (§4.6). |
| A deploy deletes JS chunks that an open tab still needs (`ChunkLoadError`) | Old hashed assets are never deleted on deploy; the app reloads once on a chunk error. |
| The snapshot format changes while old and new app versions are both live | A `v` field, additive changes only, and the backend deploys before the frontend. |
| Shared links show a generic card, and search engines see the same empty app shell on every page | A `page/<id>.html` per prompt and skill, served to everyone at the item's address: its own title, description, canonical link, preview tags and text, then the app. The same HTML for people and bots, so it's not cloaking. |
| SPA fallback through custom error pages would break API errors | Routing happens in a CloudFront Function instead. |
| A mega-viral prompt gets a burst of likes on one row | Each like holds that row's lock for about a millisecond, so hundreds per second are fine on a micro. If it's ever needed: drop the counter column and let the publisher count likes instead. |
| Full-text search without a search server | MiniSearch in the browser over `data/search/index.json`, loaded only when someone searches. When the index passes ~1 MB compressed (roughly 15k prompts), switch to PostgreSQL's built-in full-text search behind a cached, rate-limited endpoint. |
| Ad blockers block requests to URLs that look like analytics, so counters undercount | The heartbeat uses a neutral path (`/api/presence`), not `/track` or `/analytics`. |

### Abuse and moderation

| Problem | What we do |
|---|---|
| Spam submissions flood your review queue | Sign-in required; at most 5 submissions a day and 3 pending per user; duplicate check; strict length and format rules auto-reject junk before you see it. |
| You're the only reviewer and the queue explodes after a viral day | A keyboard-driven review screen and a daily pending-count email. Later: auto-approve trusted users (several approved prompts, no rejections) and an AI pre-screen. Treat the AI only as a flag: submissions are literally prompts, and some will try prompt injection on it. |
| Gray-area content (jailbreaks, NSFW, prompts about real people) gets judged inconsistently | A written content policy before launch; every rejection reason points to a section of it. |
| Like manipulation with fake accounts | Google-only sign-in, per-IP WAF limits, per-user limits. Later: discount likes from brand-new accounts and flag sudden bursts. |
| Scripts inflate the Visitors counter with made-up IDs | Bot and script filters, WAF limits and a cap on new IDs per IP (§4.6). It's a vanity number, so approximate is acceptable. |
| An approved prompt gets edited into spam | Published prompts can't be edited in v1. |
| Somebody deletes what isn't theirs | The server compares the signed-in account with whoever posted it, in the transaction that deletes it; nothing the browser says counts. Every deletion by an admin is in `admin_log` (§4.12). |
| Someone uploads an offensive photo, or something that isn't a photo | Signed-in creators only, rate-limited, one per creator; the server checks the bytes (a whole, still 256 × 256 WebP or JPEG, 60 KB at most) and stores exactly those; served as an image with `nosniff`. The admin sees every photo newest first and takes one down in two clicks, CDN included (§4.8). |
| An example image is something else (a script, an animation, a huge picture), hides something (a location, a file behind it), or is swapped after the review | The server goes by the bytes: a whole, still WebP or JPEG within the limits, and nothing but the picture is kept, under a name no upload form can write to. Not public until the approval; the reviewer sees all of them. Served as an image with `nosniff` (§4.11). |
| A shared skill makes agents or people do harm | Every skill is reviewed: the queue shows its whole text and its command, with a reminder of what both do. Invisible characters are left out of what is stored, so there is nothing a reviewer can't see. It can't be edited after the approval; the admin takes it down, or deletes it, with one action. Its page says to read it before installing it (§4.10). |
| XSS through prompt text, profiles or link previews | Plain-text rendering, React's escaping, CSP. |
| Personal data ends up in public files | Allowlist serializer; email lives only in the private `users` table. |
| Comment spam (when comments arrive) | Rate limits, 1,000-character cap, non-clickable links, report, delete and ban. |
| The site itself posts somebody's work it may not | The import's licence gate: a licence that clearly allows it, read from the repository at the very commit the text is from, or it isn't posted; the notice the licence asks for is kept with it, and the exact source is linked (§4.9). Someone who wants theirs off the site: the admin removes it, and no import brings it back. |
| A credit or a skill's source link leads somewhere harmful | Both come from the admin or the import only; addresses must be http(s); they open in a new tab without an opener. A skill's page says to read it before installing it. |
| People repost someone else's prompt | Exact-duplicate check at submit; a report flow for near-duplicates; the terms state the license for submissions (e.g. CC BY 4.0) and require attribution. |

### Operations

| Problem | What we do |
|---|---|
| A CDK refactor or `cdk destroy` deletes the database or the user pool | Deletion protection and `RemovalPolicy.RETAIN` on both; a final snapshot and 7 days of point-in-time backups for the database. |
| A deploy runs new code against an old schema, or old code against a new one | Migrations add before they remove; CI runs them before the new API goes live. |
| Database maintenance or an Availability Zone outage (Single-AZ) | Reads keep working from the CDN; writes pause and the app shows read-only mode. The maintenance window is set to a quiet hour. Multi-AZ would double the price, so not now. |
| You need to run SQL by hand against a private database | CloudShell in VPC mode, with `psql`, at no charge. |
| TLS errors when the Lambda connects ("self-signed certificate in certificate chain") | Bundle AWS's RDS CA certificates with the Lambda. |
| Some Cognito user pool settings (sign-in identifiers, required attributes) can't be changed after creation | Keep them minimal: email only, nothing else required. |
| Cognito's built-in email sender has a small daily cap | Google-only sign-in sends no email. Add Amazon SES if email or one-time-code sign-in is ever added. |
| Google's consent screen says "continue to amazoncognito.com", which looks like phishing | Set up a custom auth domain (`auth.<your-domain>`) before launch. |
| Storing an anonymous visitor ID on people's devices falls under privacy rules | The privacy policy discloses it. In the EU it may need consent; if EU traffic matters, ask first and count only after consent (§4.6). |

---

## 11. Cost estimate

us-east-1 prices, checked 2026-11-11, with the account on the Paid plan. Charges come out of sign-up credits first; check their expiry date in the Billing console.

**Fixed: runs 24/7, the same at 0 or 30k visitors**

| Item | Per month |
|---|---|
| RDS for PostgreSQL `db.t4g.micro`, Single-AZ | ~$11.70 |
| 20 GB gp3 storage | ~$2.30 |
| Automated backups (up to the database's size) | $0 |
| Master password secret (Secrets Manager) | ~$0.40 |
| VPC, subnets, S3 gateway endpoint | $0 |
| **Fixed total** | **~$14.40** |

**Usage-based**

| Service | Idle | 30k visitors in a month | Notes |
|---|---|---|---|
| CloudFront (flat-rate Free plan) | $0 | $0 (~0.5M requests including heartbeats, ~10 GB) | allowance 1M requests + 100 GB/month; a first spike up to 3× is tolerated |
| S3 | $0 | ~$0.30–1.20 | publisher uploads + cache-miss reads; storage offset by the plan's 5 GB credit. The counters file is rewritten at most once a minute (~$0.20 a month if it changes every minute), and each list whose order changed every 5 minutes. Impressions change orders more often than views did: if this grows, raise `PUBLISHER.rankingEveryMinutes`. Creators' files: once an hour each at most, while their counters move (100 busy creators: ~$0.36 a month). Photos: about 10–60 KB each, kept twice (1,000 of them: under $0.01 a month) |
| Lambda | $0 | $0 (~175k invocations: API, ~75k heartbeats, the per-minute publisher) | always free: 1M requests + 400k GB-seconds a month |
| API Gateway HTTP API | $0 | ~$0.15 | $1 per million requests |
| Cognito (Lite) | $0 | $0 | 10k MAU free |
| CloudWatch, SNS, Scheduler, Budgets | $0 | $0 | within free tiers |
| DNS, TLS certificate | $0 | $0 | DNS at the domain's registrar; a public ACM certificate (SNI, never dedicated IPs) |
| **Usage total** | **$0** | **< $1** | |

Plus a domain, about $10–15/year.

**When it starts costing more**

- **More than ~1M requests a month, sustained** (roughly 70–80k visitors a month, heartbeats included): move to CloudFront Pro ($15/month, 10M requests), or switch the distribution to pay-as-you-go, which is free up to 10M requests and 1 TB but loses the no-overage guarantee.
- **More than 10k signed-in users a month:** Cognito costs about $5.50 per extra 1,000.
- **The database outgrows a micro** (sustained high CPU or memory pressure; unlikely with static-first): `db.t4g.small` roughly doubles the instance price.

You'll see each of these coming: CloudFront emails you at 50%, 80% and 100% of the allowance, and CloudWatch alarms watch the database.

---

## 12. Repository layout

Two repositories: the frontend (`underrated-prompt-frontend`) and this one:

```text
Underrated-prompt-backend/
├── src/
│   ├── contract/     # schemas and types shared with the frontend (requests, replies, public files)
│   ├── core/         # rules with no I/O: ranking, related prompts, limits, IDs, image checks
│   ├── db/           # PGlite and node-postgres adapters, migration runner, one query module per area
│   ├── services/     # the actions: engagement, profiles, avatars, uploads, images, prompts, skills, moderation, curation, the import
│   ├── http/         # routes and middleware (Hono), sign-in checks
│   ├── publisher/    # the publisher run, file writer, link-preview and sitemap pages
│   ├── storage/      # S3, or a local folder in development
│   ├── lambda/       # entry points: engage, api, publisher, migrate, ops
│   └── dev/          # local server, demo data, scripts
├── migrations/       # numbered .sql files, plus the one-time bootstrap
├── infra/            # AWS CDK: data stack (network, database) and app stack (everything else)
├── scripts/          # Lambda bundles, deploy, smoke test, load test, scale rehearsal, the Admin choice import, example images
├── test/             # Vitest
└── docs/             # this file, RUNBOOK.md
```

## 13. Environments and delivery

- **Local, day to day:** `npm run dev` in the backend starts everything on port 8787 with PGlite: the API, the publisher (every 15 seconds), signed uploads, a dev sign-in, and the 24 demo prompts. The frontend's Vite server proxies `/api`, `/data`, `/img` and `/og` to it. Nothing in AWS is involved.
- **AWS:** `prod` only to start. A cloud test stage later would get its own database on the same RDS instance rather than a second instance.
- **CI, on every push and PR:** install, typecheck, lint, tests (PGlite, and again against a PostgreSQL 18 service container), the Lambda bundles, `cdk synth`.
- **Deploy:** `npm run deploy` from your machine (`scripts/deploy.ts`): read-only checks, your confirmation, then the data stack → migrations → the app stack. The frontend is uploaded with `npm run deploy -- frontend`. A GitHub Actions deploy through an OIDC role can replace this once things are stable.
- **Before launch,** run the load test against the deployed API (`npm run loadtest -- --base https://…`), not against CloudFront's cache.

## 14. Build order

The backend was built in the phases of [BACKEND_PLAN.md](../BACKEND_PLAN.md) §4: setup, contract, database, anonymous actions, creators, admin, publisher, local environment, AWS setup as code, frontend hookup. Before the first deploy, the account setup from the proposal still applies: Paid plan, root MFA, an IAM Identity Center user, a Lambda concurrency increase request, and the domain if you want one.

## 15. Later (deliberately not in v1)

- Comments, prompt of the day, "still works?" votes, reports about creators (a report names a prompt).
- Likes, saves and reports for skills.
- Emails to creators (approved, rejected), self-service account deletion and data export.
- **Server-side search** with PostgreSQL full-text search, and splitting the search and stats files, once the catalog passes about 3,000 prompts (at 10,000 the search index is about 7 MB before compression).
- Collections, notifications, generated per-prompt preview images.
- AI-assisted pre-screening of submissions (as a flag only; see §10).

## 16. Alternatives considered

| Option | Why not, for now |
|---|---|
| DynamoDB (the earlier plan) | Close to $0 and scales without limits, but this data is relational (users, prompts, likes, comments, reports), and SQL makes rankings, moderation queries and ad-hoc analysis much simpler. Switched to RDS PostgreSQL, at ~$14/month after credits. |
| Aurora DSQL | Serverless and PostgreSQL-compatible, with an always-free allowance (100k DPUs + 1 GB a month) and no VPC to manage: the cheapest SQL option on AWS. Not chosen because RDS is plain PostgreSQL and DSQL is a subset (optimistic concurrency means conflicting transactions must retry, and some PostgreSQL features are missing). Worth revisiting if the RDS bill matters. |
| Aurora Serverless v2 | Can pause to zero when idle, but waking up takes about 15 seconds, so the first write after a quiet spell hangs. Costs more than a micro instance while running. |
| RDS Proxy | Pools connections but costs ~$22/month minimum. Capped Lambda concurrency does the same job for free at this scale. |
| NAT gateway, or a public database endpoint | A NAT gateway is ~$33/month; a public endpoint puts the database on the internet. The VPC design in §7 needs neither. |
| Next.js with server rendering on Vercel | Compute on every page view. The Hobby plan is for non-commercial use only and pauses projects that hit its limits. Reaching a private AWS database from Vercel is awkward and insecure. Static files + snapshots give the same speed with no per-view compute. If you still prefer Vercel, the frontend is a static build that deploys there unchanged; you'd proxy `/api` and `/data` to CloudFront. |
| Amplify Hosting | Pay-per-GB after credits, with no overage cap. CloudFront's Free plan covers the same thing for $0. |
| EC2 or containers | Has to be sized for the peak and paid for around the clock, and a spike can still knock it over. |
| GraphQL / AppSync, WebSockets | Reads are static files, and a minute or two of freshness doesn't need real-time. |
| OpenSearch | Hundreds of dollars a month at minimum; PostgreSQL full-text search covers this site's needs. |

---

## 17. Pricing sources

Checked 2026-11-11. Prices and free tiers change, so recheck before relying on them.

- [CloudFront flat-rate plans](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/flat-rate-pricing-plan.html): allowances, features per tier, eligibility
- [CloudFront pricing](https://aws.amazon.com/cloudfront/pricing/)
- [AWS Free Tier](https://aws.amazon.com/free/), its [FAQ](https://aws.amazon.com/free/faqs/) and [database offers](https://aws.amazon.com/free/database/): Free vs Paid account plans, credits
- [RDS for PostgreSQL pricing](https://aws.amazon.com/rds/postgresql/pricing/)
- [RDS Proxy pricing](https://aws.amazon.com/rds/proxy/pricing/)
- [Estimating RDS Extended Support charges](https://aws.amazon.com/blogs/aws-cloud-financial-management/estimating-the-charges-for-amazon-rds-extended-support)
- [Aurora DSQL pricing](https://aws.amazon.com/rds/aurora/dsql/pricing/)
- [Cognito pricing](https://aws.amazon.com/cognito/pricing/): Lite and Essentials tiers, free tier
- [Lambda quotas](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html): reduced limits for new accounts
- [CloudFront managed origin request policies](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-managed-origin-request-policies.html): `AllViewerExceptHostHeader`
- [CloudShell in a VPC, connecting to RDS](https://aws.amazon.com/blogs/database/connect-to-amazon-rds-for-db2-using-aws-cloudshell)
- [Vercel Hobby plan](https://vercel.com/docs/plans/hobby)

## Item pages

`src/publisher/pages.ts` writes one per live prompt and skill to `page/<id>.html` (`FILE_PATHS.og`), whenever it is published or changed, and in the weekly rebuild. Cache: `public, max-age=300, s-maxage=600`. The router serves it at `/p/<slug>-<id>` and `/skills/<slug>-<id>` (any slug, with or without a trailing slash) to every user agent. Pending, rejected and removed items have none.

- `<title>`: `<title> · Underrated Prompts`; a skill: `<name> (agent skill) · Underrated Prompts`.
- `meta description`, `og:description`, `twitter:description`: what it does, on one line, at most 160 characters (cut at a word, with "…").
- `link rel=canonical` and `og:url`: `PUBLIC_BASE_URL` + `/p/<slug>-<id>` or `/skills/<slug>-<id>` (today `https://www.uprompt.in/…`, no trailing slash).
- `og:type` `article`; `og:site_name`; `og:title` and `twitter:title`: the title without the site name (a skill: `<name> (agent skill)`).
- `og:image` and `twitter:image`: absolute; its first result image, else its first image, else the site's `/og-image.png` (1200×630); with `og:image:width`, `:height`, `:alt`. `twitter:card` is always `summary_large_image`.
- Body: `<div id="root"><main id="prerender" data-kind="prompt|skill" data-id="<id>">` with `<h1>` (title or name), `p[data-field=what-it-does]` (in full), `p[data-field=by]` (one or two credit lines), `img[data-field=image]` if it has one, then a prompt's `pre[data-field=text]` (the prompt), `p[data-field=variables]`, `p[data-field=tools]`, `pre[data-field=tips|settings|sample-output]`; a skill's `ol[data-field=install]`, `p[data-field=requirements]`, `pre[data-field=text]` (its SKILL.md), `ul[data-field=caveats]`. All user text escaped.
- Last, one inline script (`APP_LOADER`): it fetches `/index.html` and adds its content policy, stylesheet, preloads and module script to the page, so the app replaces `#root` as on any other page while the page keeps its own title and tags. The app's files are looked up when the page is opened, so a frontend deploy never needs these pages rebuilt.
- The home page and every other route are `index.html` as before (its generic title and tags; no canonical).
