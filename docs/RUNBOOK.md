# Runbook

How to deploy and run the backend in AWS. Everything here happens in `us-east-1`.

- [What's where](#whats-where)
- [Before the first deploy](#before-the-first-deploy)
- [First deploy](#first-deploy)
- [Routine deploys](#routine-deploys)
- [Making someone an admin](#making-someone-an-admin)
- [Alarms and what to do](#alarms-and-what-to-do)
- [Kill switch](#kill-switch)
- [Running SQL by hand](#running-sql-by-hand)
- [Restoring the database](#restoring-the-database)
- [Rebuilding the public files](#rebuilding-the-public-files)
- [Visitor IP](#visitor-ip)
- [Rotating the two app secrets](#rotating-the-two-app-secrets)
- [Local development](#local-development)

---

## What's where

| Stack | Holds |
|---|---|
| `Underrated-prod-data` | VPC (private subnets only, S3 gateway endpoint), PostgreSQL 18 on `db.t4g.micro`, the `migrate` Lambda. Termination-protected; the database also has deletion protection and is kept if the stack is deleted. |
| `Underrated-prod-app` | site bucket and uploads bucket, Cognito (Google sign-in, `admin` group), the `engage`, `api`, `publisher` and `ops` Lambdas, the HTTP API, CloudFront with its routing function and firewall, the every-minute schedule, alarms, the budget and kill switch. |

Both stacks print their outputs at the end of a deploy (`.deploy/*.json` keeps a copy). The ones you'll use: `SiteUrl`, `DistributionId`, `UserPoolId`, `UserPoolClientId`, `AuthDomain`, `GoogleRedirectUri`, `SiteBucketName`, `PublisherFunctionName`, `OpsFunctionName`, `MigrateFunctionName`.

Two secrets live in SSM Parameter Store (created once by the deploy script, random): `/underrated/prod/ip-hash-secret` (scrambles IPs for rate limits) and `/underrated/prod/origin-verify-secret` (the header CloudFront adds so the API refuses direct calls). The database master password is in Secrets Manager and is only for you; no Lambda reads it.

---

## Before the first deploy

1. **AWS account on the Paid plan** (Billing → "Upgrade plan"; credits carry over). The CloudFront flat-rate plans need it.
2. **Root user MFA**, and an IAM Identity Center user for day-to-day work. Sign the AWS CLI in with it (`aws configure sso`).
3. **Lambda concurrency:** Service Quotas → AWS Lambda → "Concurrent executions": request 1,000 if it shows 10. Until then the deploy skips the per-pool caps (it detects this).
4. **Domain (optional):** buy it, request an ACM certificate for it in `us-east-1`, and pass `--domain` and `--certificate-arn` to the deploy. Without one, the site runs on the CloudFront address.
5. **Google sign-in client** (about 10 minutes, free). In [Google Cloud Console](https://console.cloud.google.com):
   1. Create a project, then open **Google Auth Platform**.
   2. **Branding:** app name "Underrated Prompts", your support email. **Audience:** External. **Data access:** the `openid`, `email` and `profile` scopes.
   3. **Clients → Create client → Web application.** Under *Authorized redirect URIs* add
      `https://<auth-prefix>.auth.us-east-1.amazoncognito.com/oauth2/idpresponse`
      where `<auth-prefix>` is `underrated-prompts-prod` (or what you pass as `--auth-prefix`; it must be unique in the region).
   4. Copy the **client ID** and **client secret**, and store the secret in AWS:
      ```sh
      aws secretsmanager create-secret --region us-east-1 \
        --name underrated/prod/google-client-secret --secret-string "<client secret>"
      ```

---

## First deploy

```sh
npm ci
npm run deploy -- --check                     # read-only: account, Lambda limit, what exists
npm run deploy -- --google-client-id <id> --alert-email you@example.com
```

The script shows what it found and asks you to type `yes` (the database costs about $0.48 a day from the moment it exists). Then:

1. **Network and database** (about 15 minutes the first time).
2. **Migrations.** The first time, this stops and asks for the one-time role setup:
   1. Open **AWS CloudShell** → *Actions* → *Create VPC environment*: the VPC from the data stack, one of the subnets in the `PrivateSubnetIds` output, the security group in `ShellSecurityGroupId`.
   2. Upload `migrations/bootstrap.sql` (*Actions* → *Upload file*).
   3. Get the master password: `aws secretsmanager get-secret-value --secret-id <DatabaseSecretArn> --query SecretString --output text` (it's JSON; use the `password` field).
   4. Run it: `psql "host=<DatabaseEndpoint> dbname=underrated user=postgres sslmode=require" -f bootstrap.sql`
   5. Run the same deploy command again. It skips what's done and applies the migrations.
3. **The app stack** (CloudFront takes 5–10 minutes).

**Finish by hand:**

- **Google:** if you used a different auth prefix, make sure the `GoogleRedirectUri` output is in the Google client's redirect URIs.
- **CloudFront plan:** CloudFront console → the distribution (`DistributionId`) → *Pricing plan* → **Free** flat-rate plan. Do this right away: the plan covers the firewall, which is otherwise billed (about $7/month).
- **Alarm email:** confirm the SNS subscription email AWS sent to `--alert-email`.
- **Frontend:** in the frontend repo, put the values the deploy printed (`VITE_API_MODE`, `VITE_AUTH_MODE`, `VITE_COGNITO_AUTHORITY`, `VITE_COGNITO_CLIENT_ID`, `VITE_COGNITO_DOMAIN`, `VITE_UPLOADS_ORIGIN`; the list is in its `.env.example`) into `.env.production.local`, run `npm run build`, then from this repo: `npm run deploy -- frontend --dist ../frontend/dist`.
- **Admin:** sign in on the site once, then [make yourself an admin](#making-someone-an-admin).
- **Smoke test:** `npm run smoke -- --base <SiteUrl> --api-url https://<ApiId>.execute-api.us-east-1.amazonaws.com`. It also checks that the raw API address refuses direct calls and that visitor IPs come from CloudFront (see [Visitor IP](#visitor-ip)). For the signed-in steps, copy your ID token from the browser (DevTools → Application → Local storage → the `oidc.user:…` entry → `id_token`) into `SMOKE_TOKEN` and `SMOKE_ADMIN_TOKEN`.

---

## Routine deploys

`npm run deploy -- --google-client-id <id> --alert-email you@example.com` again. Each run deploys the data stack (usually no changes), applies new migrations, then the app stack. Migrations must add before they remove, so old and new code both work during the deploy.

Frontend only: `npm run deploy -- frontend --dist ../frontend/dist`. It syncs `assets/` (hashed files, cached a year), uploads `index.html` with `no-cache`, and never touches `data/`, `img/` or `og/`, which belong to the publisher.

---

## Making someone an admin

Admins are the Cognito group `admin`. The person signs in once (that creates their user), then:

```sh
aws cognito-idp list-users --region us-east-1 --user-pool-id <UserPoolId> \
  --query "Users[].{name:Username,email:Attributes[?Name=='email']|[0].Value}"
aws cognito-idp admin-add-user-to-group --region us-east-1 --user-pool-id <UserPoolId> \
  --group-name admin --username <name from the list, e.g. google_1234…>
```

They need to sign out and in again (the group is in the token).

---

## Alarms and what to do

| Alarm | Means | Do |
|---|---|---|
| `PublisherFailing` | 3+ failed runs in 5 minutes: new approvals and counters stop showing | Logs of the publisher Lambda (CloudWatch → log group `…Publisher…`); the error is in the last runs. Nothing is lost: the work waits in the outbox and the next good run catches up. |
| `PublisherStopped` | no run for 10 minutes | Check the schedule (EventBridge Scheduler → `PublishEveryMinute`) and the Lambda's throttles. |
| `ApiErrors` | 10+ server errors in 5 minutes | Logs of the `engage` and `api` Lambdas. If the database is the cause, see below. |
| `DatabaseCpu` | CPU above 80% for 15 minutes | Performance: RDS console → the instance → Monitoring. A sustained load means it's time for `db.t4g.small` (about $12/month more). |
| `DatabaseStorage` | under 2 GB free | Storage grows automatically up to 50 GB; raise `maxAllocatedStorage` in `infra/data-stack.ts` if you get close. |
| `DatabaseConnections` | more than 60 connections | Unexpected with the per-pool caps (at most 17). Check that the caps are on (`lambdaCaps`). |

Each publisher run logs its timings per step (`steps`) and the files it wrote, so a slow or failing step shows up in the logs.

---

## Kill switch

A budget alert above the kill-switch amount (default $30 of real cost in a month, credits excluded) makes the `ops` Lambda throttle every API route to 0. The site stays up and readable; likes, sign-in actions and submissions return 429 until you turn it back on. You get an email either way.

Billing data lags by hours, so this is a backstop.

```sh
# turn the API back on
aws lambda invoke --region us-east-1 --function-name <OpsFunctionName> \
  --cli-binary-format raw-in-base64-out --payload '{"action":"restore"}' out.json
# turn it off by hand
aws lambda invoke --region us-east-1 --function-name <OpsFunctionName> \
  --cli-binary-format raw-in-base64-out --payload '{"action":"kill"}' out.json
```

---

## Running SQL by hand

AWS CloudShell in VPC mode (see the first deploy) has `psql`. Sign in as the master user for admin work. Read-only questions, for example:

```sql
SELECT status, count(*) FROM prompts GROUP BY status;
SELECT * FROM admin_log ORDER BY created_at DESC LIMIT 20;
SELECT kind, count(*) FROM outbox GROUP BY kind;          -- work waiting for the publisher
SELECT count(*) FROM tallies;                             -- likes/views waiting to be counted
```

Never edit an applied migration file; add a new numbered one.

---

## Restoring the database

Backups are automatic (7 days, point-in-time). RDS console → the instance → *Actions* → *Restore to point in time* creates a **new** instance. To switch to it, set its endpoint as the database host: change `this.database` in `infra/data-stack.ts` to import the restored instance (or restore over the original name after renaming the old one), deploy, and run a full rebuild of the public files (below). Ask for help before doing this the first time; it's easy to get wrong.

---

## Rebuilding the public files

The publisher rewrites every page once a week by itself. To force it now (after a restore, or a change to the file formats):

```sh
aws lambda invoke --region us-east-1 --function-name <PublisherFunctionName> \
  --cli-binary-format raw-in-base64-out --payload '{"force":["rebuild","ranking","hourly"]}' out.json
```

Each run handles 200 prompt pages; the schedule continues from there every minute. Unchanged files aren't rewritten, so this costs little.

---

## Visitor IP

The per-IP limits (new visitors counted, likes counted) need each visitor's real address. Behind CloudFront the API reads it from the `CloudFront-Viewer-Address` header, which the AWS-managed origin request policy should pass on; `GET /api/health` reports where the address came from (`ipSource`, never the address itself), and the smoke test checks it says `cloudfront-viewer-address`.

If it says `socket` instead, the API is seeing CloudFront's own addresses, so visitors behind the same CloudFront location would share limits. Fix it before launch: either attach an origin request policy that includes `CloudFront-Viewer-Address` to the `/api/*` behavior (if your CloudFront plan allows custom policies), or set `TRUSTED_PROXY_HOPS` on the `engage` and `api` Lambdas to the position of the visitor's address in `X-Forwarded-For`, counted from the right.

---

## Rotating the two app secrets

- **Origin header** (`/underrated/prod/origin-verify-secret`): put a new random value in SSM, then deploy the app stack. CloudFront and the Lambdas switch together; a few requests during the deploy may be refused.
- **IP hash secret** (`/underrated/prod/ip-hash-secret`): same steps. Rate-limit counters for the current day reset, nothing else.

---

## Local development

```sh
npm run dev              # API on :8787, PGlite in .data/, the 24 demo prompts, publisher every 15 s
npm run dev -- --reset   # start from an empty database
npm run check            # typecheck, lint, all tests (PGlite)
npm run smoke            # end-to-end over HTTP against the dev server
```

The frontend's dev server proxies to it; sign in with the dev sign-in (any email; tick "admin" to review).

Tests against real PostgreSQL (needs Docker):

```sh
docker run -d --name underrated-pg -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:18
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres npm test
DB_MODE=postgres DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres npm run rehearse
```
