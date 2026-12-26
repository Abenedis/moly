// Tests that run a Mac's own tools, such as zsh, ditto, codesign and its ps. On Linux, where Moly itself
// does not start, `npm test` leaves these files out, so all the others can check a pull request there.
export const NEEDS_MAC = [
  'tests/main/account-service.test.ts',
  'tests/main/acp-session.test.ts',
  'tests/main/acp-start.test.ts',
  'tests/main/adapters.test.ts',
  'tests/main/bounded-processes.test.ts',
  'tests/main/cli-check.test.ts',
  'tests/main/cli-install.test.ts',
  'tests/main/fake-agent-command.test.ts',
  'tests/main/git-env.test.ts',
  'tests/main/git-hooks.test.ts',
  'tests/main/github-star.test.ts',
  'tests/main/history-share.test.ts',
  'tests/main/install-launcher.test.ts',
  'tests/main/launch.test.ts',
  'tests/main/lid/lid-system.test.ts',
  'tests/main/line-endings.test.ts',
  'tests/main/login.test.ts',
  'tests/main/prepare-update.test.ts',
  'tests/main/process-group.test.ts',
  'tests/main/process/spawn.test.ts',
  'tests/main/remove-session.test.ts',
  'tests/main/selfcheck-sign-in.test.ts',
  'tests/main/strict-home.test.ts',
  'tests/scripts/mac-release-core.test.ts'
]
