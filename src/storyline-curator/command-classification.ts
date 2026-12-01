/**
 * Classify completed verification commands consistently across live capture
 * and replay. The patterns intentionally identify the invoked command rather
 * than its output; success or failure remains owned by the native exit status.
 */
const BUILD_COMMAND = /(?:^|[\s'"])(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build|make\s+build|python(?:3(?:\.\d+)?)?\s+-m\s+(?:build|[a-zA-Z_][\w.]*(?:\s+)(?:build|rebuild)))\b/i;

const TEST_OR_CHECK_COMMAND = /(?:^|[\s'"])(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|lint|typecheck)\b|(?:^|[\s'"])(?:python(?:3(?:\.\d+)?)?\s+-m\s+(?:unittest|pytest|py_compile|compileall)|pytest|vitest|jest|cargo\s+test|go\s+test|make\s+test)\b/i;
const SCRIPT_SYNTAX_CHECK = /(?:^|[\s;&|('"])(?:node|bun)\s+--check\b/i;
const INLINE_PYTHON_ASSERTION = /(?:^|[\s;&|('"])python(?:3(?:\.\d+)?)?\s+(?:-c\b|-\s*<<)[\s\S]*\bassert\b/i;

const READ_ONLY_COMMAND = /(?:^|[\s;&|('"])(?:cat|find|grep|head|ls|rg|sed|tail|wc)\b/i;
const MANAGED_RUNTIME_ROOT = /[/\\]\.(?:codex|agents)[/\\](?:plugins[/\\]cache|skills)[/\\]/i;

export type VerificationCommandKind = "test_result" | "build_result";

export function classifyVerificationCommand(
  command: string,
): VerificationCommandKind | undefined {
  if (BUILD_COMMAND.test(command)) return "build_result";
  if (
    TEST_OR_CHECK_COMMAND.test(command)
    || SCRIPT_SYNTAX_CHECK.test(command)
    || INLINE_PYTHON_ASSERTION.test(command)
  ) return "test_result";
  return undefined;
}

/**
 * Runtime instructions explain how the Agent should work; reading them is
 * operational setup, not evidence about the user's task. Keep this narrow to
 * read-only commands under managed Codex/Agent skill roots so project files
 * and commands that execute a skill remain observable.
 */
export function isManagedRuntimeGuidanceCommand(command: string): boolean {
  return READ_ONLY_COMMAND.test(command) && MANAGED_RUNTIME_ROOT.test(command);
}
