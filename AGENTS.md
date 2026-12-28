# ses

The AntelopeJS module that implements `@antelopejs/interface-email` on the Amazon SES API v2, published as `@antelopejs/ses`.

## Layout

- `src/index.ts`: the module lifecycle. It opens the runtime and registers the implementation.
- `src/implementations/email/`: `index.ts` holds the interface functions. `message.ts` checks an email and builds its request, `bulk.ts` groups emails into bulk requests, `deliver.ts` sends them through `gate.ts`, which keeps the sending rate, and `client.ts` makes the calls and classifies their failures.
- `src/test/`: the suites, `support/` (target selection and assertions), `stand-in/` (a local server for the SES API) and `benchmark/`.

## Rules of this module

- SES has no idempotency key. Never retry a call whose outcome is `unknown`, and keep the AWS SDK's `maxAttempts` at 1.
- An option SES cannot honour is refused with its `field`, never dropped. When you change what an option does, change its row in `docs/1.introduction.md` and `GetCapabilities` with it.

## Versioning

The `@antelopejs/interface-core` and `@antelopejs/interface-email` ranges appear in `package.json`, `playground/package.json`, and the compatibility tables of `README.md` and `playground/README.md`; when you change a minimum, change all of them together. Every `@antelopejs/*` range stops below the next minor of its floor. `pnpm run checks` does not check this. The `dependency:ranges` step of `pnpm exec antelopejs-checks --registry` does, in every tracked `package.json`.

## Tests

- `pnpm test` builds `dist`, then runs `ajs module test .` through `dotenv`. `src/test/antelope.test.ts` (`antelopeJs.test` in `package.json`) describes the test project; the suites in `src/test` run compiled from `dist/test`, each against a stand-in of its own. They need no AWS account and send no email.
- `SES_TEST_LIVE=1` runs the same suites on a real account, as `docs/4.testing.md` says. CI never does.
- `src/test/stand-in/SOURCES.md` lists every behaviour the stand-in models with its source in the AWS documentation. Update it when you change the stand-in.
- `pnpm run benchmark` measures the choices listed in `docs/3.batches.md`. Update that table when you change one.
- `playground/` is a pnpm workspace package used by `pnpm dev` (`ajs project dev` with variables from `.env`). On start it sends a real email from `SES_SENDER` to `TEST_EMAIL` (`playground/README.md` lists every variable). `pnpm run checks` and CI never run it.

<!-- antelopejs-guardrails:start -->
<!-- Managed by @antelopejs/tooling-configs. `antelopejs-sync` rewrites everything between these markers; write repository-specific guidance outside them. -->

## Guardrails

CI runs `pnpm run checks` in full on every pull request and reports what failed. The commit hook formats and lints the staged files. Locally, check only what you touched, one test file and not the suite, as the [`verify-changes`](.agents/skills/verify-changes/SKILL.md) skill says.

### Comments

Say it in code: a constraint in a type, a lint rule or a test, a public item's contract in TSDoc. Other comments are lint directives naming their rules, `@ts-expect-error <reason>`, `SAFETY: <reason>` above a type assertion, and license or tool directives. A reason states what the code does now.

### Tests

Each test names the wrong implementation it fails on, or is deleted. Drive behaviour through the public interface. An invariant over many files is a lint rule.

### Review

No tool checks these:

- A type guard checks the nested elements and values it claims.
- A no-upward import rule rejects same-tier peers; probe it with an import.
- A finding only an evasion or a patched internal can trigger goes under Attention and never blocks.

### Suppressions

`guardrails.suppressions.json` caps lint directives, `@ts-expect-error`, `SAFETY:` comments and rules a lint config turns off. Over a cap, fix the code or remove another suppression of that kind; only the operator raises a number. After removing suppressions, run `pnpm run suppressions:update` and commit the file.

### Budgets

`guardrails.budgets.json` holds performance budgets, every number a ceiling the tests read. Bring a measurement back under its budget; a pull request that raises one fails `checks` unless a commit message or the pull request body has a `Budget-Raise: <reason>` line.

<!-- antelopejs-guardrails:end -->
