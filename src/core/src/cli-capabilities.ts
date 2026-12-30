export const CODEX_REQUIRED_FLAGS = [
  '--sandbox', '--ignore-user-config', '--ignore-rules', '--json', '--output-schema', '--ephemeral'
];

// Help can arrive on either stream. Reject similar prefixes such as --json-schema.
export function hasFlag(text: string, flag: string) {
  return new RegExp('(?:^|\\s)' + flag + '(?:\\s|=|$)').test(text);
}

export function supportsExec(text: string) {
  return CODEX_REQUIRED_FLAGS.every(flag => hasFlag(text, flag));
}

export function execOptions(text: string) {
  return {
    effort: hasFlag(text, '--effort'),
    noReadMemories: hasFlag(text, '--no-read-memories'),
    noSubagents: hasFlag(text, '--no-subagents'),
    webSearch: hasFlag(text, '--web-search'),
    fork: /^\s*fork\b/m.test(text)
  };
}

export function appOptions(text: string) {
  const stdio = hasFlag(text, '--stdio');
  return {
    available: stdio || text.includes('stdio://'),
    stdio,
    ignoreConfig: hasFlag(text, '--ignore-user-config'),
    ignoreRules: hasFlag(text, '--ignore-rules'),
    forcedLoginMethod: hasFlag(text, '--forced-login-method')
  };
}

export const supportsNoServer = (text: string) => hasFlag(text, '--no-server');

export function acpOptions(text: string) {
  return {
    acpStdio: hasFlag(text, '--stdio'),
    acpSandbox: hasFlag(text, '--sandbox'),
    acpNoDefaultCustomizations: hasFlag(text, '--include-default-customizations'),
    acpProcessPerSession: hasFlag(text, '--process-per-session')
  };
}
