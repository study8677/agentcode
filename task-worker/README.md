# Task Runner Alpha worker

This process is intentionally separate from the Next.js web process. The web user must not have access to a Docker socket. Run `pnpm task:worker` (the supplied systemd unit invokes the same checked-in TypeScript entrypoint through `tsx`) as the dedicated `agentcode-runner` user against that user's rootless Docker socket.

Required environment:

- `TASK_RUNNER_ENABLED=true`
- `DATABASE_URL=postgresql://...`
- `DOCKER_HOST=unix:///run/user/<agentcode-runner-uid>/docker.sock`

Before enabling the unit:

1. Confirm cgroup v2 exposes `/sys/fs/cgroup/cgroup.controllers`.
2. Confirm `docker info` reports `rootless` for the service user.
3. Preload the exact manifest image digest. The worker uses `--pull never`.
4. Run the malicious patch and container-limit tests from `tests/runner`.
5. Keep `TASK_RUNNER_ENABLED` false on both web and worker until the 14-day product and reliability gate is met.

The worker claims one PostgreSQL queue row at a time with `FOR UPDATE SKIP LOCKED`. It never accepts a command from the submission: commands come only from the repository-owned challenge manifest.

## Configuration and limits

The unit creates a private, host-visible directory at `/run/agentcode-runner` for temporary workspaces. The rootless Docker daemon must see the same directory. Startup checks each distinct image used by a READY challenge. Preload all of them before starting the service.

The web process enforces `TASK_QUEUE_MAX_IN_FLIGHT` (100) and `TASK_QUEUE_MAX_PER_CHALLENGE` (20) across queued and running jobs in PostgreSQL. A full queue returns 503. On each poll, the worker marks runs older than `TASK_RUN_STALE_MS` (300000 ms since start) failed with an error verdict. Keep that threshold above the 120-second execution limit plus cleanup and database retry time.

Each web process allows a burst of `TASK_SUBMIT_RATE_LIMIT` (10) submissions and refills the bucket over `TASK_SUBMIT_RATE_WINDOW_MS` (60000 ms). Excess requests return 429 with `Retry-After`. The bucket is shared by default. Set `TASK_TRUST_PROXY=true` for per-IP buckets only if the web server accepts traffic exclusively through a proxy that overwrites `X-Real-IP` with a verified client IP.

Each process shares one database pool. `DB_POOL_MAX` defaults to 10 connections, `DB_POOL_IDLE_TIMEOUT_MS` to 30000 ms, and `DB_POOL_CONNECT_TIMEOUT_MS` to 5000 ms.
