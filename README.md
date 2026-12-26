# GaiaG - SuperNova

Integration Proof of Concept for XHDEV-6.

## Chạy PostgreSQL trên máy cá nhân

Mở [hướng dẫn database](database/README.md) để tạo hai lớp mẫu, kết nối backend, tra ID tài khoản và dừng hoặc mở lại Docker trên macOS, Windows hoặc Linux.

## Project

GaiaG / Xanh Hero MVP1  
Team: SuperNova

## Purpose

This repository is used to validate:

- CI/CD workflow
- Branch protection
- Backend integration
- Frontend preview
- Render deployment
- PostgreSQL integration
- Cloudflare R2 private storage
- Deployment verification and rollback

## Environments

- Development
- Staging / PoC
- Production / Pilot

## Security

This repository must not contain:

- Production secrets
- Real student data
- API tokens
- Passwords
- Private keys
- Active signed URLs

## Current status

XHDEV-6 PoC setup in progress.

## Backend B-01

Run the Node.js/Hono backend locally with a PostgreSQL database dedicated to the PoC.
Copy `.env.example` to `.env` and set `DATABASE_URL` to the database connection URL.
Use the TLS settings supplied with that URL. Keep credentials in `.env` or the runtime
secret store. The service listens on `PORT`, which defaults to `3000`.

```sh
npm ci
npm run typecheck
npm run build
node --env-file=.env dist/server-vm.js
```

When the runtime already injects `DATABASE_URL` and `PORT`, use `npm start` after building.

```sh
curl -i http://localhost:3000/health
curl -i http://localhost:3000/ready
```

`/health` returns `200` with `{"status":"ok"}` while the HTTP process is alive.
`/ready` runs `SELECT 1` against PostgreSQL. It returns `200` with `{"status":"ready"}`
when the query succeeds, or `503` with `{"status":"not_ready"}` if the connection is
unconfigured, unavailable, or times out. Both responses use `Cache-Control: no-store`.

For a controlled local check, stop only the dedicated PostgreSQL instance while the
HTTP process is running. Check that `/health` still returns `200` and `/ready` returns
`503`. Restore the database and verify `/ready` returns `200` again.

## Backend B-02 JWT checks

Run `npm test` to check the JWT middleware over localhost. The test creates disposable
signing keys and verifies that the leaderboard and wallet credit paths return `401`
for missing, malformed, incorrectly signed, or expired Bearer tokens.

Seed the B-02 database using [the database setup guide](database/README.md), then set
`DATABASE_URL` to that database and supply `JWT_SECRET` with a randomly generated
signing key of at least 32 bytes. Run the backend and send `POST /poc/auth` with JSON
fields `username` and `password`. Use an account from the private fixture credentials.
Successful login returns `data.access_token`, `user_id`, `role`, and `expires_in`.
Send the token as `Authorization: Bearer <access_token>` on protected requests.

Call `GET /poc/leaderboard?class_id=<fixture-class-uuid>` with the token. The API
uses the database membership to return the permitted class ranking (`200`) or
deny access to another class (`403`). An allowed class with no awards returns
`{"data":{"entries":[]}}`.

For `POST /poc/wallet/credit`, send fixture `task_instance_id` and `recipient_id`
UUIDs in JSON with `Authorization` and `Idempotency-Key` headers. The API requires
a teacher membership in the task's class. A rejected request leaves the wallet
and ledger unchanged. For an authorized credit, reusing the same key and payload
returns the original result. Use the database guide's snapshot query to compare
wallets and ledger before and after an access check.

`POST /poc/wallet/spend` accepts `wallet_id` and `item_id` with the same headers.
The wallet determines the class and group. Group spend requires membership in
that specific group with `can_spend=true`; personal spend requires ownership.

Run `npm run test:b02:local` after seeding a dedicated local database to replay
the login, JWT and cross-class/group fixture cases. The runner uses an ephemeral
localhost HTTP server, a temporary signing key and Minh's reconciliation queries.
It compares snapshots for each denied request and keeps passwords and JWTs out
of the output.

## B-05 — rollback, timeout retry, and scheduled credit

To run E-B05 locally, create a **fresh** PostgreSQL 18 database named
`xh_b05_test` on `127.0.0.1`. Follow the native database setup in
[database/README.md](database/README.md) with `PGDATABASE=xh_b05_test` and run
`manage.py init`. Use the fixture credentials generated in `database/private/`.
Point `DATABASE_URL` at that database in the local `.env` or shell and run
`npm run test:b05:local` from the repository root.

The test injects a database error immediately before ownership is written,
compares wallet/ledger/ownership and idempotency state, then removes the trigger.
It holds the response of a committed spend until the client times out and
retries with the same key. Finally, it stops the backend before `job-01` is due,
restarts it after the deadline, and compares the job and wallet after repeated
processing attempts. Use a freshly seeded database for each run.

To enable the worker in a PoC backend, set `POC_JOB_WORKER_ENABLED=true` and set
`POC_JOB_ACTOR_ID` to the UUID of the teacher account authorized for the job's
class. The worker scans due jobs at startup and periodically while running.
Job completion and wallet credit share one transaction. A prior manual award
for the same assignment satisfies the job. The worker leaves unrelated jobs
pending for an actor with the corresponding class permission.

## B-06 — private media uploads

Configure `R2_ACCOUNT_ID`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID` and
`R2_SECRET_ACCESS_KEY` in the local `.env` or runtime secret store. Use a private
PoC bucket with public access disabled and an Object Read & Write token scoped
to that bucket. Set `POC_FE_ORIGINS` to the comma-separated frontend origins
and configure matching R2 bucket CORS rules for `PUT`, `GET` and the
`Content-Type` header. Keep these settings and signed URLs out of logs.

1. Authenticate with `/poc/auth` and call `POST /poc/uploads/presign` with
   `class_id`, optional `group_id`, `content_type: "image/png"` and `size_bytes`
   from 1 to 5,000,000. Use the returned URL within 300 seconds.
2. PUT the PNG as the request body with the returned `required_headers`. The
   signed length must match the byte length. A browser sets `Content-Length`
   from the file body. Send the API Bearer token only to the PoC API.
3. Call `POST /poc/uploads/{media_id}/finalize` without a body. Retry with the
   same media ID if the response is lost. Once `READY`, request a fresh read URL
   with `GET /poc/uploads/{media_id}/read-url`.

Set `POC_MEDIA_CLEANUP_ENABLED=true` to sweep expired pending uploads and copies
left by interrupted finalization. The worker rechecks pending keys after expiry
even when finalize attempted to delete them. An R2 lifecycle rule on the
`poc/b06/pending/` prefix can clean up late PUTs as a backstop.

For the local test, seed a fresh PostgreSQL 18 database `xh_b06_test` on
`127.0.0.1`, using the [native database guide](database/README.md) with that DB
name. Point `DATABASE_URL` at it and run `npm run test:b06:local`. This checks
API behavior with PostgreSQL, a storage double and offline SDK signing.

For live E-B06, use the private PoC bucket to complete the flow with a PNG of
100 KiB. Verify the final object is readable with its signed GET, then call the
same S3 object URL without query parameters and check `403`. Test expired and
tampered signed URLs, the approved browser origin, and cleanup of an abandoned
upload. Record statuses and timestamps, leaving URL signatures out of evidence.

## B-07 · API ghi sự kiện fixture

Trước lượt tải PoC, cấu hình `POC_FIXTURE_RUN_ID` bằng mã lần chạy và
`POC_FIXTURE_CLASS_ID` bằng UUID của lớp tải riêng do Minh seed. Khởi động lại
backend khi đổi cấu hình. Để trống một trong hai biến để tắt ghi fixture.

Gọi `POST /poc/fixture/events` với `Content-Type: application/json`, Bearer JWT
của học sinh thuộc lớp tải và `Idempotency-Key` dài 1–128 ký tự ASCII in được,
không chứa khoảng trắng. Body chỉ gồm `class_id` (UUID) và
`event_type: "load_probe"`. Backend lấy `run_id` từ cấu hình đã nạp.

- Request hợp lệ và retry cùng actor, key và ý định đều trả `201` cùng
  `data.event_id`. Dùng key mới cho mỗi ý định và cho mỗi run. Nếu DB vẫn còn
  key của cùng actor từ run khác, API trả `409 IDEMPOTENCY_KEY_REUSED`.
- Thiếu JWT hợp lệ trả `401`. Tắt chế độ tải, sai lớp hoặc actor không phải
  học sinh của lớp tải trả `403`. Request sai định dạng trả `400`.
- Sự kiện được ghi vào `xh_poc.fixture_events`. Ví và ledger giữ nguyên.

Để chạy kiểm thử tích hợp riêng, tạo database PostgreSQL 18 rỗng tên
`xh_b07_test` trên `127.0.0.1`, đặt `DATABASE_URL` của phiên terminal trỏ vào
database này rồi chạy `npm.cmd run test:b07:local`. Script nạp `database/schema.sql`,
tự tạo tài khoản giả, thử quyền, retry đồng thời và đối soát toàn bộ ví/ledger.
Script dùng một DB mới cho mỗi lần test và chỉ là bằng chứng chức năng API.
Minh vẫn chạy kịch bản tải và thu E-B07 trên môi trường PoC được chỉ định.

## Local handoff to Minh for B-03 and B-04

### Start the backend and check the fixture

1. Seed a dedicated PostgreSQL 18 database using the [database setup guide](database/README.md).
   Use the manifest and case IDs under `database/fixtures/`. For B-03, verify the
   personal wallet starts at 0 and `task-a-01` awards 10 points to `student-01`.
   For B-04, verify the `group-01` wallet starts at 100, `item-01` costs 10 points,
   and `student-01` has `can_spend=true` in that group.
2. Set `DATABASE_URL` in your local `.env` to that database. Run these commands at
   the repo root in PowerShell:

   ```powershell
   npm.cmd ci
   npm.cmd test
   npm.cmd run test:b02:local
   $env:JWT_SECRET = node -p "require('node:crypto').randomBytes(32).toString('hex')"
   node --env-file=.env dist/server-vm.js
   ```

3. From another terminal, check `curl.exe -i http://localhost:3000/ready` returns
   `200`. Log in with `POST /poc/auth` and the credentials generated by your own
   seed in `database/private/credentials.json`. Keep the token in memory. Use
   the [fixture manifest](database/fixtures/manifest.json) for UUIDs and the
   [case guide](database/fixtures/cases.csv) for roles and baselines.

The existing npm tests cover JWT and B-02. Run the B-03/B-04 concurrent requests
with Minh's test script. Start 50 requests together for each round and wait for
all responses. Record HTTP status and `error.code` counts. Each request sends
`Content-Type: application/json`, `Authorization: Bearer <token>`, and
`Idempotency-Key`. If both tests share a database, run them one at a time to keep
the before/after snapshots attributable to each case.

### B-03 — concurrent credit

- Log in as `teacher-a`. Call `POST /poc/wallet/credit` with the UUID of
  `task-a-01` as `task_instance_id` and the user UUID of `student-01` as `recipient_id`.
- Capture the baseline, then send **50 concurrent requests with the same key and
  payload**. An in-flight duplicate can return `409 IDEMPOTENCY_IN_PROGRESS`.
  Once the original request finishes, replaying that same key and payload returns
  the original `200` response. Check that the wallet is at **10 points with one ledger entry**.
- **Keep the same wallet, task and recipient without resetting.** Send another
  **50 concurrent requests with distinct keys**. Expect `409 REWARD_ALREADY_GRANTED`
  and verify the same balance and ledger entry. Finally, reuse the first key with
  the valid `task-a-02` fixture for the same recipient and expect `409 IDEMPOTENCY_KEY_REUSED`,
  with no additional award.

### B-04 — concurrent group spend

- Log in as `student-01`. Call `POST /poc/wallet/spend` with `group-01`'s
  `wallet_id` and `item-01`'s `item_id` from the manifest.
- Capture the 100-point baseline, then send **50 concurrent requests with 50
  distinct keys**. Expect **10 HTTP `200` and 40 HTTP `409 INSUFFICIENT_BALANCE`**.
- Verify the wallet ends at **0**, with **10 new ledger entries** totaling **−100**
  and **10 new ownership records**. Each ownership must point to its own ledger entry.

For each run, capture the commit SHA (`git rev-parse HEAD`), fixture and baseline,
request counts, and the before/after output from
[`03_wallet_snapshot.sql`](database/queries/03_wallet_snapshot.sql). Keep `.env`,
fixture credentials, tokens and local test results out of commits. Save and share
evidence separately after removing credentials. Local results cover the local
environment; record deployment evidence separately when the team runs the PoC.
