const SLACK_TOKEN_PATTERN = /\b(?:(?:xoxe\.)?xox[baprs]|xapp)-[A-Za-z0-9-]{8,}\b/g;

/**
 * Redacts Slack bot/user/rotating/app tokens from error messages, logs, and upstream payloads.
 */
export function redactSlackTokens(input: string): string {
  if (!input) {
    return input;
  }
  return input.replace(SLACK_TOKEN_PATTERN, '[REDACTED_SLACK_TOKEN]');
}
