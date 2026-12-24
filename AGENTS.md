# Tomato Live — Agent instructions

Read `Plan.md`, `tech stack.md`, and `REQUIREMENTS.md` at the repository root before making changes. Once created, also read `docs/API_CONTRACT.md` and `docs/PROGRESS.md`. Root files are canonical; do not create conflicting copies.

- Read the original brief in `docs/REQUIREMENTS.md`, this plan, `docs/API_CONTRACT.md` and `docs/PROGRESS.md` before editing. Preserve the exact evaluator routes and field names. If the brief leaves a payload unspecified, document the proposed contract; do not claim evaluator compatibility has been verified.
- Implement only the requested phase. Inspect existing code first; reuse working modules. Do not change locked architecture without approval. Never fabricate passing tests or deployment results.
- Use feature modules with routes, controllers, services, repositories, schemas and types as needed. Controllers handle HTTP; services orchestrate transactions; repositories contain SQL. No unnecessary generic abstractions.
- Every SQL value must be parameterized. Transactions use one checked-out pg client, rollback on error, release in finally. Pass the transaction client into repositories. Use versioned forward-only SQL migrations, not schema synchronization.
- All order/offer mutations use consistent lock order: order, offer(s), rider(s) (sorted IDs if multiple). Database constraints are the final authority. Never hold DB locks during Redis, queue or LLM calls. Retry bounded transient deadlocks/serialization errors.
- Structured logs include request/job ID, order/rider/offer IDs, outcome, elapsed time, retry and error code where applicable. Redact tokens, passwords, authorization, webhook signatures, raw bodies, precise customer locations and secrets. Sample high-frequency successful pings at debug level; log failures and business transitions. No observability stack.
- Add tests alongside implementation. Run lint, typecheck and relevant tests at each gate; report actual results and blockers. Update PROGRESS.md with files changed, decisions, commands/results, remaining issues. Stop after the phase and wait for approval. Do not push, deploy or create a public repo without explicit authorization; repo must be created after brief unlock.
- For every change create a .md report in docs/changes


## Phase gates
- Work on one explicitly approved phase only. Start with Phase 00.
- Report actual commands, test results, blockers and proposed decisions. Stop for approval.
- Never commit secrets or log credentials. Never weaken tests to pass.
- Keep the original evaluator contract intact.
