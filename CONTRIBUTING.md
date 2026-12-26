# Contributing to Moly

## Before you start

- For anything beyond a small fix, [open an issue](https://github.com/molylab/moly/issues) first, so
  the scope is agreed before you build it.
- Read [AGENTS.md](AGENTS.md). Its rules apply to every change, written by a person or a coding agent.
- Set up your checkout with [BUILDING.md](BUILDING.md). The app runs on macOS and Windows. On Linux it
  does not start, and `npm test` leaves out the tests that need macOS tools.

## Make the change

1. Fork the repository and create a branch from `main`.
2. Keep to one topic per pull request, and leave unrelated clean-up out of it.
3. Add or update a test when behaviour changes.
4. Put every user-facing string in `src/renderer/src/strings/en.ts` and its translations in
   `src/renderer/src/strings/<lang>/`.

## Check it

```sh
npm run typecheck
npm run lint
npm run format:check
npm test
```

Run `npm run e2e` too when you change what the app shows or how it starts. If a check already fails on
`main`, say so in the pull request.

The pre-commit hook needs [gitleaks](https://github.com/gitleaks/gitleaks). Commit with your GitHub
noreply email.

## Open the pull request

- Say what changes for the user and why.
- List the checks you ran and the system you ran them on.
- Add a screenshot or a recording when the interface changes.
