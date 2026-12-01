# Runbook

How to deploy and run the backend in AWS. Everything here happens in `us-east-1`.

- [What's where](#whats-where)
- [Before the first deploy](#before-the-first-deploy)
- [First deploy](#first-deploy)
- [A first deploy that failed](#a-first-deploy-that-failed)
- [Routine deploys](#routine-deploys)
- [Pausing to save money](#pausing-to-save-money)
- [Launch](#launch)
- [A domain of your own](#a-domain-of-your-own)
- [Making someone an admin](#making-someone-an-admin)
- [Creators' photos](#creators-photos)
- [Example images](#example-images)
- [Deleting a prompt or a skill](#deleting-a-prompt-or-a-skill)
- [Importing Admin choice content](#importing-admin-choice-content)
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
| `Underrated-prod-app` | site bucket and uploads bucket, Cognito (Google sign-in, an `admin` group mirroring the admin list), the `engage`, `api`, `publisher` and `ops` Lambdas, the HTTP API, CloudFront with its routing function and firewall, the every-minute schedule, alarms, the budget and kill switch. |

Both stacks print their outputs at the end of a deploy (`.deploy/*.json` keeps a copy). The ones you'll use: `SiteUrl`, `DistributionId`, `UserPoolId`, `UserPoolClientId`, `AuthDomain`, `GoogleRedirectUri`, `SiteBucketName`, `PublisherFunctionName`, `OpsFunctionName`, `MigrateFunctionName`.

Two secrets live in SSM Parameter Store (created once by the deploy script, random): `/underrated/prod/ip-hash-secret` (scrambles IPs for rate limits) and `/underrated/prod/origin-verify-secret` (the header CloudFront adds so the API refuses direct calls). The database master password is in Secrets Manager. The deploy script uses it once, on the first deploy, to create the two IAM logins the app uses (through the migrate Lambda; it isn't logged or stored anywhere else).

---

## Before the first deploy

1. **An AWS CLI profile named `underrated`** for the account you host on. The scripts only ever use this profile, never your default AWS login, and only the account you confirm. In that account: IAM → Users → Create user → attach `AdministratorAccess` → Security credentials → Create access key (CLI) → `aws configure --profile underrated` (region `us-east-1`). Then `npm run deploy -- --check` shows the account, and `npm run deploy -- confirm-account <id>` locks the project to it. The deploy refuses root keys.
2. **Lambda concurrency:** switch the console's region (top right) to **US East (N. Virginia)**, then Service Quotas → AWS services → AWS Lambda → "Concurrent executions" → *Request increase at account level* → 1000. Quotas are per region. New accounts start at 10; until AWS raises it, the deploy skips the per-pool caps (it detects this).
3. **Google sign-in client** (about 10 minutes, free). In [Google Cloud Console](https://console.cloud.google.com):
   1. Create a project, then open **Google Auth Platform** → *Get started*: app name "Underrated Prompts", your support email, Audience **External**, your contact email.
   2. **Audience:** leave the app in *Testing* and add your Gmail under *Test users* (only test users can sign in until you publish the app at launch).
   3. **Clients → Create client → Web application.** With `<prefix>` being the `--auth-prefix` you'll deploy with (it must be unique on AWS, e.g. `underrated-prompts-k7q2`):
      - *Authorized JavaScript origins:* `https://<prefix>.auth.us-east-1.amazoncognito.com`
      - *Authorized redirect URIs:* `https://<prefix>.auth.us-east-1.amazoncognito.com/oauth2/idpresponse`
   4. Copy the **client ID** and the **client secret** straight away (Google shows the secret only once), and store the secret in AWS:
      ```sh
      aws secretsmanager create-secret --profile underrated --region us-east-1 --name underrated/prod/google-client-secret --secret-string "<client secret>"
      ```

---

## First deploy

```sh
npm ci
npm run deploy -- --check     # read-only: account, Lambda limit, what exists, the Google secret
npm run deploy -- --google-client-id <id> --alert-email you@example.com --auth-prefix <prefix>
```

The script shows what it found and asks you to type `yes`. Then, in about 30–40 minutes:

1. **Network and database** (about 15 minutes the first time).
2. **Database logins and tables.** The first time, the script reads the master password (with your AWS login) and has the migrate Lambda create the two IAM logins (`migrations/bootstrap.sql`), then applies the migrations. Nothing to do by hand.
3. **The app stack** (about 10–15 minutes; CloudFront is the slow part).

Then:

- **Alarm email:** click the confirmation link in the email AWS sends to `--alert-email`.
- **Budget tag (next day):** `npm run deploy -- cost-tag`, so the budget and kill switch start counting this project's costs (see [Kill switch](#kill-switch)).
- **Frontend:** `npm run deploy -- frontend` (from this folder, with the frontend repo at `../frontend`). It writes the frontend's `.env.production.local` from the stack outputs, builds it and uploads it.
- **Admin:** `npm run deploy -- admin --email <your gmail>`, then the backend deploy again (see [Making someone an admin](#making-someone-an-admin)). It works before your first sign-in.
- **Smoke test:** `npm run smoke -- --base <SiteUrl> --api-url https://<ApiId>.execute-api.us-east-1.amazonaws.com`. It also checks that the raw API address refuses direct calls, that visitor IPs come from CloudFront (see [Visitor IP](#visitor-ip)), and that the cookie which backs up a browser's visitor ID gets through. Its browser says it's the smoke test (`underrated-smoke` in its user agent), so it never adds to the Visitors or Live counters, or to a prompt's impressions, uses and copies. With tokens it also sends a picture through the photo upload form, but on a deployed site it never puts it to use, so nobody's photo changes. For the signed-in steps, copy your ID token from the browser (DevTools → Application → Local storage → the `oidc.user:…` entry → `id_token`) into `SMOKE_TOKEN` and `SMOKE_ADMIN_TOKEN`.

The firewall stays **off** until launch: on pay-as-you-go it costs about $7/month, and CloudFront's free allowance (1 TB and 10 million requests a month) covers testing.

**AWS Free plan.** Accounts opened since July 2025 start on the Free plan: usage is paid from the account's credits, and some limits apply. The deploy checks the plan (`--check` shows it, with the credits left). On the Free plan RDS refuses more than 1 day of automated backups, so the database keeps 1 day and a fixed 20 GB of storage. After upgrading to the Paid plan (needed for launch), the next deploy switches to 7 days of backups and storage that grows up to 50 GB.

---

## A first deploy that failed

If a stack fails while it's being created for the first time, CloudFormation removes what it created and leaves the stack in `ROLLBACK_COMPLETE`, which can't be deployed again: it has to be deleted first. Resources marked to be kept (the database, its subnet group, the Cognito user pool, the buckets) stay behind if they were created. The deploy script stops and points here when it finds such a stack.

```sh
# what's left: anything not DELETE_COMPLETE
aws cloudformation describe-stack-resources --profile underrated --region us-east-1 --stack-name Underrated-prod-data \
  --query "StackResources[?ResourceStatus!='DELETE_COMPLETE'].[ResourceType,ResourceStatus,PhysicalResourceId]"
# the data stack is termination-protected; the deploy turns that back on
aws cloudformation update-termination-protection --profile underrated --region us-east-1 \
  --no-enable-termination-protection --stack-name Underrated-prod-data
aws cloudformation delete-stack --profile underrated --region us-east-1 --stack-name Underrated-prod-data
```

Then delete what was kept and isn't needed (for a database that was never created there's nothing; an empty DB subnet group is free but clutters: `aws rds delete-db-subnet-group`), fix the cause, and deploy again.

---

## Routine deploys

The same deploy command again, with all its flags (add `--yes` to skip the question). Each run deploys the data stack (usually no changes), applies new migrations, then the app stack. Migrations must add before they remove, so old and new code both work during the deploy.

Frontend only: `npm run deploy -- frontend`. It builds with the site's address (for the link-preview tags), syncs `assets/` (hashed files, cached a year), uploads `index.html` with `no-cache` and the other files (icons, link-preview image) cached an hour, refreshes the CDN's copy of `index.html` and the root files, and never touches `data/`, `img/` or `og/`, which belong to the publisher.

---

## Pausing to save money

The database is the only part that costs money just by existing (about $0.47 a day while it runs; storage, about $2.30 a month, continues while it's stopped).

```sh
npm run aws:status    # is the database running, is the publisher on
npm run aws:pause     # stop the database and the publisher, silence their alarms
npm run aws:resume    # start them again (5–10 minutes)
```

While paused, the site's pages still load from the CDN, but likes, sign-in actions and sharing fail. AWS starts a stopped database again by itself after 7 days; `aws:status` shows it, and `aws:pause` stops it again.

---

## Launch

1. Clear the test data (ask Claude: the database and the public files are reset together). For the Visitors counter: `BEGIN; DELETE FROM visitors; UPDATE site_stats SET unique_visitors = 0, visitors = 0; COMMIT;` (the daily check would correct the total too, within a day). It starts again from the visitors who arrive after the reset; browsers that were here before count once more, as new ones.
2. The domain, if it isn't there yet ([A domain of your own](#a-domain-of-your-own)). Do it before launch: browsers keep their visitor ID per address, so a move makes everyone a new visitor, once.
3. Make sure the AWS account is on the **Paid plan** (Billing → *Upgrade plan*; credits carry over). The CloudFront flat-rate plans need it, and the next deploy brings the database back to 7 days of backups.
4. Deploy with `--waf`, then CloudFront console → the distribution → *Pricing plan* → **Free** flat-rate plan. The plan includes the firewall; once on it, the firewall must stay on.
5. Google Auth Platform → Audience → **Publish app**, so anyone can sign in.
6. Smoke test again.

---

## A domain of your own

The site's domain is `uprompt.in`, registered at GoDaddy. Its DNS stays there (a Route 53 hosted zone would be $0.50 a month for nothing), and the site answers at:

| Address | How | |
|---|---|---|
| `https://www.uprompt.in` | at GoDaddy, `www` is a CNAME to the CloudFront address | **the** address: `SiteUrl`, link previews, the sitemap, the review email |
| `uprompt.in` | at GoDaddy, forwarded (301) to `https://www.uprompt.in`: the bare domain can't be a CNAME | the distribution answers to it as well, should its DNS ever lead there |
| `https://<DistributionDomain>` (`….cloudfront.net`) | always there | a fallback that needs no DNS: signing in and sending pictures work there as well |

1. **The domain must work.** `nslookup -type=ns uprompt.in` has to name GoDaddy's servers (`….domaincontrol.com`). "Non-existent domain" means it isn't in the `.in` zone: GoDaddy holds a new `.in` domain back (`client hold` in its [registry entry](https://rdap.nixiregistry.in/rdap/domain/uprompt.in)), usually until its owner's identity is verified (KYC) in the GoDaddy account. Nothing below works before that.
2. **Certificate** (free, once, in `us-east-1`, for both names):
   ```sh
   aws acm list-certificates --profile underrated --region us-east-1     # is there one already?
   aws acm request-certificate --profile underrated --region us-east-1 --domain-name www.uprompt.in \
     --subject-alternative-names uprompt.in --validation-method DNS --idempotency-token uprompt \
     --tags Key=project,Value=underrated-prompts Key=stage,Value=prod
   # its status, and the CNAME record each name needs
   aws acm describe-certificate --profile underrated --region us-east-1 --certificate-arn <arn> \
     --query "Certificate.[Status, DomainValidationOptions[].[DomainName, ResourceRecord.Name, ResourceRecord.Value]]"
   ```
   Add the two records at GoDaddy, without `.uprompt.in` in the name (GoDaddy adds it). The status turns to `ISSUED` by itself, usually within the hour. Leave the records in place: the automatic renewals need them. After 72 hours without them it is `VALIDATION_TIMED_OUT`: request it again. The records stay the same, the ARN doesn't.
3. **`www`,** before the deploy, because the site's links lead there from then on: at GoDaddy, change the `www` record it made by itself to CNAME → `<DistributionDomain>`. Until the deploy, `www` shows a certificate warning (over http, CloudFront's 403 page), nothing worse.
4. **Deploy,** once the certificate is issued. The three flags belong to every backend deploy from now on:
   ```sh
   npm run deploy -- --check --domain www.uprompt.in --domain-aliases uprompt.in --certificate-arn <arn>    # read-only
   npm run deploy -- --google-client-id <id> --auth-prefix <prefix> \
     --domain www.uprompt.in --domain-aliases uprompt.in --certificate-arn <arn> --yes
   ```
   A deploy is refused while the certificate isn't issued for every name. Later ones without the domain are refused as well, because they would take it off the site; `--no-domain` does that on purpose.
5. **Link previews and the sitemap** hold whole addresses. Have them rewritten (`{"force":["rebuild"]}`, see [Rebuilding the public files](#rebuilding-the-public-files)), then `npm run deploy -- frontend`.
6. **The bare domain:** GoDaddy → the domain → *DNS* → *Forwarding* → domain → `https://www.uprompt.in`, permanent (301), without masking.
7. **Check** both addresses: the smoke test with each as `--base`, and signing in at each.

The other places that name addresses follow from the flags: Cognito's return and sign-out addresses and the uploads bucket's CORS (`appOrigins` in `infra/app-stack.ts`). **Google needs nothing:** it only ever sends people back to Cognito (`GoogleRedirectUri`), and that address stays.

What a browser keeps, it keeps per address: at a new one everybody is a new visitor once, signs in again, and starts without the prompts they saved and the likes they gave (which still count).

---

## Making someone an admin

Admins are the people on the **admin list**: Google accounts whose verified email is on it, compared without regard to letter case. The server checks it on every admin request (`/api/admin/*` and every moderation action): signed out gets 401, signed in but not on the list gets 403. Hiding the review page is not the protection.

```sh
npm run deploy -- admin --email you@gmail.com      # several: a@gmail.com,b@gmail.com (replaces the list)
npm run deploy -- --google-client-id <id> --auth-prefix <prefix> --yes    # your usual backend deploy (all its flags), to apply it
```

The first command saves the list in SSM (`/underrated/prod/admin-emails`, free) and keeps the Cognito group `admin` in step with it (adds listed people who have signed in, takes everyone else out). The group is only a mirror for the AWS console: being in it grants nothing. The list works before the person has ever signed in: the admin pages (the **Admin** link in the sidebar, or at the top on a phone, and `/admin`) appear on their first sign-in. Each backend deploy reads the list and gives it to the `api` Lambda (`ADMIN_EMAILS`); `npm run deploy -- --check` shows it. With no list, nobody is an admin.

Check what's live without signing in:

```sh
aws lambda get-function-configuration --profile underrated --region us-east-1 --function-name <ApiFunction name> \
  --query Environment.Variables.ADMIN_EMAILS
```

---

## Creators' photos

Photos go up without a review (docs/ARCHITECTURE.md §4.8). Look them over under **Admin → Photos** (newest first); **Remove photo** there, or on the creator's page, takes one down everywhere within a minute or two. The creator can choose another one; ban them to stop that. Each removal is in `admin_log` (`remove-avatar`).

By hand, if the site's admin pages aren't available (CloudShell, see [Running SQL by hand](#running-sql-by-hand)):

```sql
SELECT handle, avatar, avatar_live, avatar_at FROM users WHERE avatar IS NOT NULL ORDER BY avatar_at DESC LIMIT 20;
-- take one down: the publisher does the rest on its next run
WITH gone AS (UPDATE users SET avatar = NULL WHERE handle = '<handle>' RETURNING id, handle)
INSERT INTO outbox (kind, ref, payload)
SELECT 'author', id::text, jsonb_build_object('oldHandle', handle, 'cards', true, 'takedown', true) FROM gone;
```

`avatar` is the photo a creator chose, `avatar_live` the one on the site. They differ for up to a minute after a change, and for creators with nothing live.

---

## Example images

Prompts and skills have up to 4 images each (docs/ARCHITECTURE.md §4.11). Those that creators send come with their submission and are reviewed with it. What is published already, whoever posted it, gets and changes its images here.

**On the site** (admins): **Images** on the page of a prompt or a skill, or under **Admin → Admin choice**: search for it, or tick *Without images*. Add, replace, reorder, describe and remove, then *Save images*; the first one is the cover. The page shows them at once, the rest of the site within a minute or two. If somebody else changed them while the editor was open, it says so and changes nothing.

**From the command line**, for many at once:

```sh
npm run images -- list --aws                                       # everything published: ID, how many images, title (★ Admin choice)
npm run images -- list --aws --missing --kind skill                # the skills without any
npm run images -- show --aws --id k7Qp2xRm4T                       # one item's images, with their IDs

npm run images -- add --aws --id k7Qp2xRm4T --file a.png --alt "A coast at dawn" --file b.jpg
npm run images -- set --aws --id k7Qp2xRm4T --file c.png           # these and no others
npm run images -- replace --aws --id k7Qp2xRm4T --image Wq3xTz81Lm --file d.png
npm run images -- order --aws --id k7Qp2xRm4T --image Wq3xTz81Lm   # that one first (the cover)
npm run images -- alt --aws --id k7Qp2xRm4T --image Wq3xTz81Lm --alt "A coast at dusk"
npm run images -- remove --aws --id k7Qp2xRm4T --image Wq3xTz81Lm  # or --all

npm run images -- bulk --aws --dir ../images --dry-run             # looks at every file and item, changes nothing
npm run images -- bulk --aws --dir ../images
npm run images -- bulk --aws --manifest ../images/images.json --set
```

- **Where:** `--aws` is production (`--stage` for another one). It uses the AWS CLI profile `underrated` and only the account in `.deploy` (see *Before the first deploy*), checks that migration 0008 is applied, finds the `api` Lambda in the app stack and invokes it directly; no password, token or sign-in is involved. The profile needs `lambda:InvokeFunction` on it and on the `migrate` Lambda, `cloudformation:DescribeStacks` and `ListStackResources`, and `sts:GetCallerIdentity`. It asks before it changes anything; `--yes` skips the question. Without `--aws` it is the local database (stop `npm run dev` first), or a running `npm run dev` with `--server http://localhost:8787`.
- **IDs** are the last 10 characters of an address; a whole address works too. For the Admin choice items they're in `scripts/admin-choice-import-manifest.md` as well.
- **Files:** JPEG, PNG, WebP or AVIF, 25 MB at most, not animated. Both sizes are made here (WebP, 1600 and 640 px, turned the right way up, without EXIF); the originals go nowhere. The server checks what it gets as it checks every upload.
- **`--dir`:** a folder per item, whose name is its ID or ends with it (`k7Qp2xRm4T/`, `coast-k7Qp2xRm4T/`), or files named by it (`k7Qp2xRm4T.png`, `k7Qp2xRm4T-2.png`). In the order of their names; `1.txt` beside `1.png` says what the picture shows.
- **`--manifest`:** `{ "items": [{ "id": "k7Qp2xRm4T", "images": [{ "file": "a.png", "alt": "A coast at dawn", "role": "result" }] }] }`. Paths are relative to the manifest; `"a.png"` alone will do; `role` is `result` (the default) or `input` (prompts: one of each makes the before/after slider).
- `bulk` adds; with `--set` an item has these images and no others. An item that would have more than 4 is refused and stays as it was, and so is one whose images were changed in the meantime; the others go on.
- **Running it again is safe**, also after a failure halfway: a file an item has already (known by its SHA-256) isn't added twice. A description given with it counts.

By hand, if neither works (CloudShell, see [Running SQL by hand](#running-sql-by-hand)): to take an image down, delete its row; the publisher removes its files.

```sql
SELECT id, position, role, alt, published_at FROM skill_images WHERE skill_id = '<id>' ORDER BY position;   -- prompt_images, prompt_id
WITH gone AS (DELETE FROM skill_images WHERE id = '<image id>' RETURNING skill_id)
INSERT INTO outbox (kind, ref) SELECT 'skill', skill_id FROM gone;    -- for a prompt: 'publish', prompt_id
```

(Its private copy stays in the uploads bucket, under `uploads/items/<id>/`.)

---

## Deleting a prompt or a skill

**On the site:** *Delete* on its page (whoever posted it, and admins), on your own profile, and under **Admin → Admin choice**. It is for good (docs/ARCHITECTURE.md §4.12): its text, its counters and its images are gone at once, and it is off the site within a minute or two. *Take down*, beside it, is for moderating: that keeps the row and the reason, and its creator sees it.

What an import posted and you deleted doesn't come back with the next import. To let it come back: `DELETE FROM deleted_items WHERE import_key = '<key>';` (the keys are in `scripts/admin-choice-import-manifest.json`); it then gets a new ID.

**From the command line,** what the site's own account posted (imports, above all; nobody can sign in as it). It says what the ID belongs to, and deletes it once its title has been typed. What anybody else posted is refused.

```sh
npm run delete -- --kind skill --id <id> --aws                            # production; asks for the title
npm run delete -- --kind prompt --id <id> --title "Its exact title" --aws
npm run delete -- --kind prompt --id <id> --server http://localhost:8787  # a running `npm run dev`
```

It goes through the `api` Lambda, invoked with IAM (the AWS CLI profile `underrated`), and is in that Lambda's log.

What was deleted, and by whom:

```sql
SELECT id, kind, deleted_by, import_key, deleted_at FROM deleted_items ORDER BY deleted_at DESC LIMIT 20;
SELECT target_type, target_id, detail, created_at FROM admin_log WHERE action = 'delete' ORDER BY created_at DESC LIMIT 20;   -- by admins
```

By hand, if the site's pages aren't available (CloudShell, see [Running SQL by hand](#running-sql-by-hand)): all of it in one statement. The publisher does the rest on its next run.

```sql
BEGIN;
WITH files AS (SELECT array_agg(f) AS keys FROM prompt_images i, unnest(ARRAY[i.full_key, i.thumb_key]) AS f WHERE i.prompt_id = '<id>'),
     gone AS (DELETE FROM prompts WHERE id = '<id>' RETURNING id, author_id, import_key),
     line AS (INSERT INTO deleted_items (id, kind, deleted_by, import_key, deleted_at)
              SELECT id, 'prompt', 'admin', import_key, now() FROM gone)
INSERT INTO outbox (kind, ref, payload)
SELECT 'unpublish', gone.id, jsonb_build_object('author', author_id, 'files', COALESCE(to_jsonb(files.keys), '[]'), 'public', true) FROM gone, files;
COMMIT;
-- a skill: skills, skill_images, skill_id, 'skill' and 'unskill' instead
```

An accident can only be put right from a backup ([Restoring the database](#restoring-the-database)).

---

## Importing Admin choice content

Posts the prompts and skills in `scripts/admin-choice/catalogs` as `@underrated`, credited and marked as Admin choice (docs/ARCHITECTURE.md §4.9). Each text comes from GitHub at a pinned commit, so the machine needs the internet; nothing is kept but the manifest.

```sh
npm run import:admin-choice -- --dry-run        # reads and checks everything (about half a minute), writes only the manifest
npm run import:admin-choice -- --server http://localhost:8787    # into a running `npm run dev`
npm run import:admin-choice                     # into .data/pglite (stop `npm run dev` first) or DATABASE_URL

npm run import:admin-choice -- --aws            # into production; add --yes to skip the question
```

**In production:**

1. Deploy the backend first (it brings migration 0007 and the Lambda's `import` action; the script refuses to start without them), then the frontend.
2. `npm run import:admin-choice -- --aws --yes` from this folder. It needs nothing set: it uses the AWS CLI profile `underrated` (`AWS_PROFILE` is ignored) and only the account in `.deploy` (see *Before the first deploy*), and finds the `migrate` Lambda in the data stack's outputs. That Lambda writes, as the `migrator` role; no password, token or sign-in is involved. The profile needs `lambda:InvokeFunction` on it, `cloudformation:DescribeStacks` and `sts:GetCallerIdentity`.
3. The publisher has everything on the site within a minute or two. Commit the manifest it wrote.

Running it again is safe, also after a failure halfway: nothing is posted twice (ARCHITECTURE §4.9 has the rules). The manifest counts each outcome: `created`, `updated`, `unchanged`, `removed` (taken down or deleted here: it stays away), `duplicate` (the text is on the site already), `failed` (the reason is beside it).

**Adding or changing something:** put it in the catalog, give it an entry in `sources.ts` (its commit, its file, how to cut it out), and look at `--dry-run --only "its title"`. A newer commit in `sources.ts` updates what is on the site on the next run. An entry that is taken out of the catalog stays on the site until the admin removes it.

**Taking something down, deleting it, or giving a better credit:** on its page, or under **Admin → Admin choice**. All of them survive the next import.

The site's own account can't be signed in to, and isn't in Cognito. To see it: `SELECT handle, display_name, created_at FROM users WHERE cognito_sub = 'site:underrated';`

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

The budget counts only this project's costs: everything carries the tag `project=underrated-prompts`, and the budget filters on it, so other projects in the same AWS account can't set off the kill switch. AWS Billing uses the tag only once it's activated as a cost allocation tag, and that's possible only after AWS has seen it on billed resources (up to a day after the first deploy). Each deploy tries; `npm run deploy -- cost-tag` does just that, and `npm run deploy -- --check` shows where it stands. Until then the budget counts nothing.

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
SELECT count(*) FROM tallies;                             -- likes and copies waiting to be counted
SELECT kind, count(*) AS batches, sum(cardinality(prompt_ids)) AS events FROM tally_batches GROUP BY kind;
                                     -- impressions and uses waiting to be counted (both tables empty out every minute)
SELECT day, count(*) AS browsers, sum(cardinality(seen)) AS impressions, sum(cardinality(used)) AS uses
  FROM counted_today GROUP BY day;   -- what browsers were counted for today (emptied daily)
SELECT prompt_id, impressions, used, impressions + 50 * used AS points, likes, copies
  FROM prompt_stats ORDER BY points DESC LIMIT 20;
SELECT s.name, t.impressions, t.used FROM skills s JOIN skill_stats t ON t.skill_id = s.id
  ORDER BY t.impressions + 50 * t.used DESC LIMIT 20;
SELECT name, status, updated_at FROM skills WHERE status = 'pending' ORDER BY updated_at;    -- skills waiting for review
SELECT title, credit_authors, credit_license, admin_choice FROM prompts WHERE import_key IS NOT NULL LIMIT 20;
                                     -- what the import posted (skills: name instead of title)
SELECT unique_visitors, live, updated_at FROM site_stats;  -- what the header shows (data/stats/site.json): unique
                                     -- visitors ever, and browsers here now. (`visitors` is the total from before
                                     -- migration 0006, repeat visits and all: kept, not shown.)
SELECT count(counted_at) AS in_total, count(*) FILTER (WHERE counted AND counted_at IS NULL) AS not_back_yet,
       count(*) FILTER (WHERE NOT counted) AS uncounted FROM visitors;
                                     -- in_total = unique_visitors (checked daily). not_back_yet: counted before 0006,
                                     -- not seen since. uncounted: the smoke test, and over the per-IP limit
SELECT counted_at::date AS day, count(*) AS new_visitors FROM visitors
 WHERE counted_at IS NOT NULL GROUP BY 1 ORDER BY 1 DESC LIMIT 14;
```

Without CloudShell, the migrate Lambda answers one read-only question: which prompts and skills exist, in which state (IDs, types, status, live or not, Admin choice or not; nothing private). Every `published` prompt that is `live` must be on the All list (`data/feed/popular/all/*.json`) and on its type's list.

```sh
aws lambda invoke --profile underrated --region us-east-1 --function-name <MigrateFunctionName> \
  --cli-binary-format raw-in-base64-out --payload '{"action":"inventory"}' inventory.json
```

Never edit an applied migration file; add a new numbered one.

---

## Restoring the database

Backups are automatic (7 days, point-in-time). RDS console → the instance → *Actions* → *Restore to point in time* creates a **new** instance. To switch to it, set its endpoint as the database host: change `this.database` in `infra/data-stack.ts` to import the restored instance (or restore over the original name after renaming the old one), deploy, and run a full rebuild of the public files (below). Ask for help before doing this the first time; it's easy to get wrong.

---

## Rebuilding the public files

The publisher rewrites every page once a week by itself. To force it now (after a restore, a change to the file formats, or a new address):

```sh
aws lambda invoke --region us-east-1 --function-name <PublisherFunctionName> \
  --cli-binary-format raw-in-base64-out --payload '{"force":["rebuild","ranking","hourly"]}' out.json
```

Each run handles 200 prompt pages; the schedule continues from there every minute. Unchanged files aren't rewritten, so this costs little.

After a deploy that changes the lists (a new sort, a new cache rule), `{"force":["ranking"]}` writes every list straight away instead of within 5 minutes. Deploy the backend and run this before the frontend, so the site never asks for a list that isn't there yet.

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
npm run import:admin-choice -- --server http://localhost:8787    # the Admin choice prompts and skills, into the dev server
npm run images -- list --server http://localhost:8787            # example images, in the dev server
npm run delete -- --kind prompt --id <id> --server http://localhost:8787   # what the import posted
```

The frontend's dev server proxies to it; sign in with the dev sign-in (any email; tick "admin" to review). To try it the way AWS does it, start the backend with `ADMIN_EMAILS=you@example.com`: then only that email is an admin and the tick box does nothing.

Tests against real PostgreSQL (needs Docker):

```sh
docker run -d --name underrated-pg -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:18
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres npm test
DB_MODE=postgres DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres npm run rehearse
```
