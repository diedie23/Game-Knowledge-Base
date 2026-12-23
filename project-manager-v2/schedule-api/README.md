# UX Schedule API (Cloudflare Worker + D1)

This is the shared backend for the GitHub Pages UX pre-scheduling workspace.

## What is included

- TAPD REST API sync, with credentials kept in Worker secrets.
- D1 storage shared by all team members.
- Read APIs for schedule items and workload summaries.
- Bearer-token protection for team read/sync APIs.
- TAPD webhook receiver (stores incoming event payloads).
- Scheduled full sync every 30 minutes.

## Important scope note

The first backend increment syncs TAPD **stories** and classifies each item by the existing UX task-title keywords:
- `交互案` → 交互
- `视觉设计` → 视觉
- `还原` → 还原
- `动效` → 动效

It does not yet calculate authoritative delivery dates. Before that, the team must configure each person's available capacity and validate TAPD effort units/field semantics. Unknown effort is kept blank rather than guessed.

## Deploy

1. Install Wrangler: `npm install -g wrangler`.
2. In this directory, run `wrangler login`.
3. Create the D1 database: `wrangler d1 create ux-schedule`.
4. Copy the returned database ID into `wrangler.toml`.
5. Set the TAPD API host in `wrangler.toml` under `[vars] TAPD_API_BASE`. For the Tencent internal TAPD deployment already used by this project, use `https://apiv2.tapd.woa.com`; for public TAPD, use `https://api.tapd.cn`.\n6. Apply schema: `wrangler d1 execute ux-schedule --file=./migrations/0001_initial.sql`.
7. Add secrets:
   - `wrangler secret put TEAM_ACCESS_TOKEN`
   - `wrangler secret put TAPD_API_USER`
   - `wrangler secret put TAPD_API_TOKEN`
   - `wrangler secret put TAPD_WORKSPACE_IDS` (workspace IDs separated by commas)
   - `wrangler secret put TAPD_WEBHOOK_TOKEN`
8. Deploy: `wrangler deploy`.

## API

All endpoints except health and webhook require:
`Authorization: Bearer <TEAM_ACCESS_TOKEN>`

- `GET /api/health`
- `GET /api/schedule`
- `GET /api/schedule?module=模块名`
- `GET /api/schedule?owner=人员名`
- `GET /api/schedule?stage=交互`
- `GET /api/summary`\n- `GET /api/capacities`\n- `POST /api/capacities` (save per-person, per-stage capacity settings)
- `POST /api/sync`

Webhook:
- `POST /api/webhook`
- Header: `X-TAPD-Webhook-Token: <TAPD_WEBHOOK_TOKEN>`

The webhook receiver intentionally only records the payload for now. TAPD webhook event formats differ by event type; map the real payload after a sample event is captured. Scheduled sync remains the source of truth until then.

## Frontend page\n\nThe static team dashboard is added at `project-manager-v2/public/ux-schedule.html`. After the Vite build is published, open `/Game-Knowledge-Base/project-manager-v2/ux-schedule.html`. It provides module/person/stage filters, task list, workload overview, and per-person/per-stage capacity configuration. The API URL and team token are entered by the user and kept in session storage; they are not embedded in the public HTML.\n\n## Frontend configuration

Set the Vite build variable `VITE_SCHEDULE_API_URL` to the deployed Worker URL and `VITE_SCHEDULE_API_TOKEN` to the team read token. For a real team deployment, do not bake a long-lived shared secret into a public GitHub Pages bundle. Prefer Cloudflare Access or a short-lived login/session endpoint before enabling broad team access. The token-based endpoint is suitable for private testing only, not a production public frontend.

## Security

- Never commit TAPD credentials, team tokens, or webhook tokens.
- Restrict Worker access with Cloudflare Access / an authenticated session before sharing the public GitHub Pages URL.
- Rotate secrets immediately if they are exposed.
