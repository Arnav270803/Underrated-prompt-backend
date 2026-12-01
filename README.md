# Underrated Prompts: backend

The API, the database and the publisher behind [Underrated Prompts](docs/ARCHITECTURE.md): a site where anyone shares creative AI prompts, every submission is reviewed before it goes live, and prompts are ranked by how often they're seen, used, liked and copied.

**Static-first:** reading the site never touches a server. A publisher runs every minute and turns the database into small JSON files that CloudFront serves. Only writes (heartbeats, likes, copies, reports, and the signed-in actions) reach Lambda and PostgreSQL.

## Quick start

Needs Node.js 22.12 or newer. No AWS account, no Docker.

```sh
npm install
npm run dev
```

That starts everything on <http://localhost:8787> with an embedded PostgreSQL (PGlite) in `.data/`, the 24 demo prompts with their images, the publisher (every 15 seconds), signed image uploads and a dev sign-in. Run the [frontend](https://github.com/Arnav270803/underrated-prompt-frontend) next to it; its dev server proxies to this one.

`npm run dev -- --reset` starts from an empty database again.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | the local backend (above) |
| `npm run check` | typecheck, lint and every test |
| `npm test` | tests on PGlite; with `TEST_DATABASE_URL` set, on real PostgreSQL |
| `npm run smoke` | end-to-end over HTTP: files, heartbeat, like, sign-in, photo, upload, submit (a prompt and a skill, with images), approve, publish, change the images, remove |
| `npm run loadtest` | anonymous traffic at a fixed rate, with latency percentiles |
| `npm run rehearse` | 10,000 prompts and a large tally backlog, then timed publisher runs |
| `npm run build:lambdas` | one bundle per Lambda in `dist/lambda/` |
| `npm run sync:contract` | copies `src/contract` into the frontend |
| `npm run import:admin-choice` | posts the Admin choice prompts and skills, with credit, from their pinned sources: see [docs/RUNBOOK.md](docs/RUNBOOK.md#importing-admin-choice-content) (`-- --dry-run` first) |
| `npm run images` | adds, replaces, reorders and removes example images of published prompts and skills, one by one or many at once: see [docs/RUNBOOK.md](docs/RUNBOOK.md#example-images) (`-- list` first) |
| `npm run delete` | deletes for good what the site's own account posted (imports), once its title is typed: see [docs/RUNBOOK.md](docs/RUNBOOK.md#deleting-a-prompt-or-a-skill) |
| `npm run deploy` | deploys to AWS: see [docs/RUNBOOK.md](docs/RUNBOOK.md) |

## Layout

```text
src/contract   schemas and types shared with the frontend
src/core       rules with no I/O: ranking, related prompts, limits, IDs, image checks
src/db         database adapters, migration runner, queries
src/services   engagement, profiles, avatars, uploads, images, prompts, skills, moderation, curation, the import
src/http       routes and middleware (Hono)
src/publisher  the publisher
src/storage    S3, or a local folder in development
src/lambda     Lambda entry points: engage, api, publisher, migrate, ops
src/dev        local server and demo data
migrations     SQL migrations
infra          AWS CDK stacks
scripts        bundling, deploy, smoke test, load test, rehearsal, the Admin choice import, example images
docs           architecture and runbook
```

## Docs

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how it works and why
- [docs/RUNBOOK.md](docs/RUNBOOK.md): deploying and operating it
- [BACKEND_PLAN.md](BACKEND_PLAN.md): the build plan
