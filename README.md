# GFL Intelligence Community Edition

GFL Intelligence Community Edition is a local ocean-freight operations simulator. It uses a Vietnamese-first web interface and PostgreSQL to model the workflow from RFQ to shipment monitoring.

- Search mock schedules and freight offers, compare sailings, and save planner presets.
- Manage example customers, RFQs, quotation revisions, bookings and shipments. Export quotation drafts for local review.
- Simulate booking and container tracking, route watches, alerts and monitoring jobs.
- Use the deterministic Copilot to explore facts from examples, draft email text and review proposed changes.

The application uses synthetic TEST records and MOCK carrier data. It cannot dispatch carrier requests, email or push notifications in ordinary operation. The test harness can replay protocol requests against literal loopback addresses. Carrier and provider names identify compatible protocol shapes. The project is unaffiliated with their operators.

## Local setup

Use Node.js 22.13 or later in the Node 22 LTS line, npm, OpenSSL, and Docker Compose v2 with PostgreSQL 17. Node 24 is also supported. Start in a fresh directory so the sample volume and credentials stay isolated.

```sh
npm ci
docker compose up -d --wait db
umask 077
cp .env.example .env
printf '\nSESSION_SECRET=%s\n' "$(openssl rand -hex 32)" >> .env
npm run db:migrate
npm run db:seed
```

Create a staff account. In Bash, enter a new local-only password of 12 to 72 bytes when prompted.

```bash
read -rs -p 'Local staff password: ' community_password
printf '\n'
printf '%s\n' "$community_password" | npm run staff:create -- operator@example.test
unset community_password
```

Run `npm run dev` and, in a second terminal, `npm run worker`. Open http://localhost:3000 and sign in. `curl -fsS http://localhost:3000/api/ready` checks the app and database. Seed and migration commands can be rerun. Use the planner's sample preset to browse the fixed example schedules. Keep the database and app on a trusted development machine and enter synthetic records only.

## Checks

```sh
npm run check
docker compose exec -T db createdb -U gfl community_integration_test
TEST_DATABASE_URL=postgres://gfl:gfl_dev_only@127.0.0.1:5432/community_integration_test \
  PG_TEST_CONTAINER="$(docker compose ps -q db)" npm run test:integration
docker compose exec -T db createdb -U gfl community_browser_test
npx playwright install chromium
TEST_DATABASE_URL=postgres://gfl:gfl_dev_only@127.0.0.1:5432/community_browser_test \
  npm run test:browser -- databaseFirst.spec.ts
```

The database creation commands are one-time setup. The test runners modify their disposable databases. Use separate databases for browser and integration tests. When a compatible Chromium is already available, set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to its path to reuse it.

The Dockerfile builds the production frontend and includes the same simulation restrictions. The production web process expects an HTTPS `APP_ORIGIN` for secure session cookies.

## Design and contributions

Express serves the API and Vite/React frontend. PostgreSQL stores operational state and worker leases. `shared/` contains the planner, normalization and evidence contracts. `backend/carriers/` contains reusable adapter interfaces and protocol mappings. `docs/knowledge/` contains the Community Edition's example retrieval corpus.

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution and fixture rules, [SECURITY.md](SECURITY.md) for private security reporting, and [THIRD_PARTY.md](THIRD_PARTY.md) for attribution. The original Community Edition code is available under the [MIT License](LICENSE). Third-party components retain their respective licenses; see [THIRD_PARTY.md](THIRD_PARTY.md).
