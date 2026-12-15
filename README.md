# Neander App Starter

Private GitHub template for new Neander projects.
The starting source is a minimal Next.js/React/TypeScript shell and health route.

## Development

Use Node **24.22.3** and pnpm **11.18.0** (`mise.toml`).

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open http://localhost:3000. Application source is in `app/`; the display name is in
`project.json`. No credentials or external services are needed for the shell.
Put real local environment values in ignored `.env.local`.

## Checks

```sh
pnpm verify
pnpm audit --prod --audit-level high
pnpm exec playwright install chromium
docker build -f .neander/Dockerfile -t neander-app-starter:ci .
python3 scripts/test_entrypoint.py
pnpm test:production
```

CI runs `policy`, `app` and `production` on pull requests and main pushes. These
cover types, lint, the health contract, repository policy, production build,
container entrypoint and browser smoke tests. See [coverage](docs/testing.md).
Add tests for application behavior as it is implemented.

The runtime OS comes from the digest-pinned `NEANDER_RUNTIME_BASE` default in
`.neander/Dockerfile`, declared as the `alpine-3-24` profile in
`.neander/runtime-base.json`. Node **24.22.3** is copied from the separately pinned
build stage. Distro security updates and required native libraries are installed
without per-advisory package floors; npm, pnpm and Yarn stay in the build stage.
The runtime keeps UID/GID 1000, the literal environment-bundle entrypoint and the
same app command. Docker Dependabot proposes weekly pin updates for review.

For template onboarding, report `runtime_base_profile: alpine-3-24` with the
repository's Node version and database profile. The private publisher selects
the maintained OS digest from its trusted policy, rebuilds without cached layers,
verifies app behavior and scans the saved image IDs before publication. The
generated pin remains the default for ordinary local builds and user republish.
Run `docker build --no-cache ...` when verifying security maintenance locally.
Existing clones adopt this recipe through their own reviewed changes; starter
maintenance does not release them or change an existing registered image.

## Deployment and contributions

`.neander/compose.yaml` and `.neander/Dockerfile` define normal Neander Publish.
Work in feature branches and submit PRs; `main` requires passing CI and resolved
review conversations. Independent, code-owner and last-push approvals are not
required. Neander's current Publish flow can push to `main`, so verify it works
from a verified main revision without bypassing branch protection.

This repository remains private. Public release is a maintainer action after
acceptance; see [release procedure](docs/acceptance.md).

## Layout

- `app/`: framework shell and `/api/health`.
- `.github/`: CI, CODEOWNERS and PR checklist.
- `.neander/`: deployment recipe, Dockerfile and entrypoint.
- `scripts/`, `tests/`: verification and repository setup tools.
- `docs/`: technical setup, verification and source provenance.

Third-party packages retain their licenses. No open-source license is supplied
for this private repository; review licensing before public release. Source
provenance is recorded in [starter-provenance.json](docs/starter-provenance.json).

## Create a private project

From this starter checkout, a maintainer with GitHub access and a configured Git
identity runs:

```sh
python3 scripts/repository.py create \
  --repo neanderhq/your-project \
  --title 'Your Project'
```

The tool creates a private repository, initializes its name/provenance and applies
required CI and branch settings with zero required approvals. CODEOWNERS contains
no owner rules, so new clone PRs do not automatically request anyone's review.
Setup rejects active CODEOWNERS rules. The tool does not invite collaborators.
Verify green CI and the intended account's Neander repository access before handoff. See
[technical kickoff](docs/kickoff.md). The reusable starter itself stays private.

Clone Lab onboarding passes `--clone-lab` to enable the shared required Codex
review and GitHub auto-merge after the initial commit and branch protections are
in place. Run the command with an organization account that can set repository
properties. If enrollment fails after creation, inspect the existing project
and use `protect --repo OWNER/NAME --clone-lab` to finish setup.

## Ledgerwell

Publish in Neander, then open Ledgerwell and request a sign-in link with the
publisher's verified email. Complete the link to name the company and become
its first controller. After setup, sign in with an email link or an existing
password.
A controller can invite finance team members by email and assign a role. Invited
members gain access when they redeem their sign-in link. They can request a new
link from the sign-in page.

A preparer makes a balanced, dated journal draft. A different reviewer posts it.
Use the ledger and trial balance to verify posting, and create a separate
reversing draft to correct posted entries. Controllers can lock posted periods
after outstanding drafts have been resolved.

Ledgerwell tracks USD receivables and payables, partial payments, credits,
bank statements and posted bank matches. Import grouped journal rows from a
payroll or expense source for independent approval. Run company statements and
department profit and loss. Review external sales-tax amounts and flagged
contractor payments with the accountant. Pilot-specific tax treatment and
system-of-record acceptance are tracked in Clone Lab issue #88.

Use `node .neander/migrate.mjs` with an isolated Postgres database for local work.
Managed Publish uses the locked Drizzle migration profile and Identity Platform.
For local browser testing, use an isolated Firebase Auth emulator tenant and a
loopback fixture for Neander's first-publisher endpoint. A managed published
app receives that endpoint address from Neander.

For the local accounting integration walkthrough, migrate a fresh Postgres
database and start the app with a dedicated Identity Platform emulator tenant.
Give the test process the app origin and its emulator project and tenant.
Run `node scripts/verify-daily-books.mjs`. The fixture replays two closes and
compares receivables, payables and company statements to expected totals.
