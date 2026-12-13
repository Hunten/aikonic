// Tests never start a real `claude` (PLAN-NEXT B9): the binary path points nowhere, and the real spawner refuses to
// run under Vitest anyway (providers/claude-cli/spawner.ts). Tests inject a fake spawner.
process.env.CLAUDE_CLI_BIN = '/nonexistent/claude-cli-disabled-in-tests';
