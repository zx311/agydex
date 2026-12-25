export const windowsSandboxSetupFailed = 'windows_sandbox_setup_failed';

const exitCode = /\bexit(?:ed)?(?:[ \t]+with)?(?:[ \t]+(?:code|status))?(?:[ \t]*[:=][ \t]*|[ \t]+)([+-]?(?:0x[\da-f]+|\d+))\b/i;
const headerCode = /^(?:Exit code:|Process exited with code:?)\s*([+-]?(?:0x[\da-f]+|\d+))\b/i;
const nonzero = (code: string) => !/^[+-]?(?:0x)?0+$/i.test(code);

export function isWindowsSandboxSetupError(output: unknown) {
  if (typeof output !== 'string') return false;
  if (/\borchestrator_helper_(?:launch_cancel(?:l)?ed|launch_failed|incomplete)\b/i.test(output) ||
      /ShellExecuteExW failed to launch setup helper|setup refresh had errors/i.test(output)) return true;
  // A nonzero exit alone is not a sandbox diagnostic.
  for (const match of output.matchAll(/\b(?:MXC launcher:|wxc-exec(?:\.exe)?\b|CreateProcessSecurityEnvironment\b)([^\r\n]{0,160})/gi)) {
    const details = match[1];
    if (/\b(?:failed|failure|denied|error(?!\s*[:=]?\s*(?:0x)?0+\b))\b/i.test(details)) return true;
    const code = exitCode.exec(details)?.[1];
    if (code && nonzero(code)) return true;
  }
  return false;
}

// Successful tools may read source files that quote failed commands.
// Only the leading metadata can describe the outer command's exit status.
export function rawSandboxSetupError(output: unknown): boolean {
  if (Array.isArray(output)) {
    output = output.map(item => item?.text ?? item).filter(item => typeof item === 'string').join('\n');
  }
  if (typeof output !== 'string') return false;
  const text = output.trim();
  for (const line of text.split(/\r?\n/, 8)) {
    const header = line.trim();
    const code = headerCode.exec(header)?.[1];
    if (code) return nonzero(code) && isWindowsSandboxSetupError(text);
    if (!/^(?:Wall time:|Chunk ID:|Process ID:|Command:|Original token count:|$)/i.test(header)) break;
  }
  // Unwrapped tools also report multi-line errors without an exit code.
  return (!/[\r\n]/.test(text) || /^(?:error\b|failed\b|MXC launcher:|wxc-exec\b|CreateProcessSecurityEnvironment\b|ShellExecuteExW\b|orchestrator_helper_|setup refresh had errors)/i.test(text)) &&
    isWindowsSandboxSetupError(text);
}
