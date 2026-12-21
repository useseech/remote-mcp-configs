# Contributing

Thanks for helping keep the matrix accurate.

## The honesty rule

Only mark a client `Tested live` if you actually ran that client on your machine. Keep the scope explicit:

- `handshake` — the client connected to a local Streamable HTTP MCP server and the server observed the session, auth header, and `tools/list`.
- `config` — the client CLI wrote or read the config file; no protocol handshake was run.

If you only read the docs, leave the client as `Per official docs — PR welcome`. PRs with a real transcript are the best way to move a row to `Tested live`.

## Adding or updating a live test

1. Run the client against a local mock server (the test suite includes one in `tests/helpers/server.mjs`). Use an isolated home/config directory and a fake token.
2. Update the `live` object for that client in `src/clients.mjs`:
   - `version`, `date`, `mode` (`handshake` or `config`), and a short `scope` sentence.
3. Add a safe transcript (no real tokens) to `docs/TESTED.md`.
4. If the client's schema or CLI output revealed a new discrepancy, add a note to `docs/BUGS.md` and a validator test in `tests/validate.test.mjs`.
5. Run:

   ```bash
   node scripts/sync.mjs
   npm run check
   ```

   `npm run check` runs `scripts/sync.mjs --check` and the full `node --test` suite.

## Changing templates or validation rules

- Client metadata lives in `src/clients.mjs`.
- Template generation lives in `src/generate.mjs`.
- Validation lives in `src/validate.mjs` (JSONC parser in `src/jsonc.mjs`, TOML parser in `src/toml.mjs`).
- Probe logic lives in `src/probe.mjs`.
- Shipped templates in `configs/` and the generated README blocks are written by `scripts/sync.mjs`. Never edit them by hand; edit the source and run `node scripts/sync.mjs`.
- Contract tests (`tests/contract.test.mjs`) fail if README, templates, and status metadata drift apart.

## Secrets

Never commit a real MCP token, cookie, Authorization header value, or `.env` file. Configs must use env references or explicit placeholders. The probe and validator print header names and status, not header values.

## Style

- Zero runtime dependencies; Node.js 20+ built-ins only.
- ESM (`.mjs`) files.
- Keep error messages explicit and actionable: say what failed, where, and how to fix it.
- Add a regression test for every bug fixed.
