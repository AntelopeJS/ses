# Playground

A local AntelopeJS project that sends one real email through `@antelopejs/ses` while you change it. `antelope.config.ts` loads two modules: `ses` from the parent folder, and `playground` from this folder.

## Run it

Set `SES_SENDER`, an identity verified in SES, `TEST_EMAIL`, and the credentials and Region of the AWS SDK, such as `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_REGION`. Set them in the environment or in a `.env` file at the repository root. Then run the project in watch mode from the repository root:

```bash
pnpm dev
```

`pnpm dev` runs `dotenv -- ajs project dev -w -p playground`. On start, the `playground` module calls `Send` with an HTML and a text body to `TEST_EMAIL`, and logs the message ID or the error. Without `SES_SENDER` or `TEST_EMAIL`, it logs an error and sends nothing.

## Compatibility

<!-- antelopejs-docs-compat:start -->

| Package                       | Supported | Tested with |
| ----------------------------- | --------- | ----------- |
| `@antelopejs/interface-core`  | `~0.5.1`  | `0.5.5`     |
| `@antelopejs/interface-email` | `~0.2.2`  | `0.2.3`     |

<!-- antelopejs-docs-compat:end -->
