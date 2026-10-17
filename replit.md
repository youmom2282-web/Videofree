# Клипы из видео

Мобильное приложение, которое нарезает загруженные длинные видео на клипы выбранной длительности.

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API server (port 5000)
- `pnpm --filter @workspace/clip-cutter run dev` — run the Expo mobile app
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- Required env: `DATABASE_URL` — Postgres connection string

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- API: Express 5
- DB: PostgreSQL + Drizzle ORM
- Validation: Zod (`zod/v4`), `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (CJS bundle)

## Where things live

- `artifacts/clip-cutter` — Expo mobile app and video-selection UI
- `artifacts/api-server/src/routes/videos.ts` — upload, FFmpeg processing, job status, and ZIP download
- `lib/api-spec/openapi.yaml` — shared video-processing API contract

## Architecture decisions

- Video files are processed by the shared API server with FFmpeg; output is delivered as one ZIP archive.
- Uploaded files and results are temporary and are removed after 24 hours; video jobs are held in memory.
- Keep the first workflow focused on splitting at a user-selected duration rather than detecting highlights.

## Product

Users choose a video, select a clip length, follow processing progress, and save all resulting MP4 clips from a ZIP archive.

## User preferences

_Populate as you build — explicit user instructions worth remembering across sessions._

## Gotchas

_Populate as you build — sharp edges, "always run X before Y" rules._

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details
