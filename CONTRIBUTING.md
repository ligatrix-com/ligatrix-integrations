# Contributing

Thank you for helping improve ligatrix-integrations.

## Run and test

You need Node.js 20 or later. There is nothing to install.

```sh
node bin/integrations.mjs --help
npm test
npm run lint
npm run example
```

## Branches

- Branch from `main`, with a short descriptive name: `fix/retry-after-date`, `feat/ticket-updated-events`.
- Keep one change per branch, and bring it up to date with `main` before opening a pull request.

## Commit style

- Write the subject in the imperative, under 72 characters: « Accept ticket.updated events from the helpdesk ».
- Use the body to say why the change is needed and what it replaces.
- Keep commits logical: a refactor and a behaviour change go in separate commits.

## Adding a source

A source is one file in `src/sources/`: its signature scheme, the name of its payload schema and a `normalise` function
that returns an intake request, or a reason to ignore the event. Add its payload schema to `schemas/sources/` and its
name to `SCHEMA_FILES` in `src/schema.mjs`; a schema file that no name points at is refused at load. Once
`test-support/helpers.mjs` has a sample payload for it, the replay-window and integrity tests in
`test/signatures.test.mjs` run for the new source as they do for the others.

## Pull request checklist

- [ ] `npm test` and `npm run lint` pass on Node.js 20 and 22
- [ ] New behaviour has tests, including the failure path
- [ ] A new or changed signature scheme is tested against a tampered body, a wrong secret and both edges of the window
- [ ] `npm run example` still passes
- [ ] README and `CHANGELOG.md` updated where behaviour changed
- [ ] No new runtime dependencies
