/** Runs programs that set up a driver with administrator rights, which makes Windows ask the person once. */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DisplayError } from './types.ts';

export const CANCELLED = 1223;
export const RESTART = 3010;

const systemRoot = () => process.env.SystemRoot ?? 'C:\\Windows';
export const quoted = (text: string) => `'${text.replace(/'/g, "''")}'`;

/** PowerShell that starts a program with administrator rights and ends with its exit code. */
export function elevated(program: string, line: string): string {
  return [
    `$start = New-Object Diagnostics.ProcessStartInfo ${quoted(program)}, ${quoted(line)}`,
    "$start.Verb = 'runas'",
    '$start.UseShellExecute = $true',
    "$start.WindowStyle = 'Hidden'",
    'try { $process = [Diagnostics.Process]::Start($start) }',
    'catch { if ($_.Exception.InnerException.NativeErrorCode -eq 1223) { exit 1223 } else { exit 1 } }',
    '$process.WaitForExit()',
    'exit $process.ExitCode',
  ].join('\n');
}

export function elevationScript(powershell: string, script: string, args: readonly string[]): string {
  const line = ['-NoProfile -NonInteractive -ExecutionPolicy Bypass -File', `"${script}"`, ...args].join(' ');
  return elevated(powershell, line);
}

/** What went wrong, from the last run in the log. The scripts end a failure with "FAILED (code): reason". */
export function failureReason(log: string): string | null {
  const last = log.slice(log.lastIndexOf('== '));
  return /FAILED \(\d+\): (.+)/.exec(last)?.[1]?.trim() ?? null;
}

const powershellPath = () => join(systemRoot(), 'System32\\WindowsPowerShell\\v1.0\\powershell.exe');

/** Runs PowerShell hidden and with the person's own rights. Resolves with its exit code. */
export function runPowerShell(script: string): Promise<number> {
  const command = Buffer.from(script, 'utf16le').toString('base64');
  const env = { ...process.env };
  // Set when started from PowerShell 7, whose modules Windows PowerShell cannot load.
  delete env.PSModulePath;
  return new Promise((resolve) => {
    execFile(
      powershellPath(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', command],
      { env, windowsHide: true },
      (error) => resolve(error ? (typeof error.code === 'number' ? error.code : 1) : 0),
    );
  });
}

export async function runElevated(script: string, args: readonly string[] = []): Promise<void> {
  const code = await runPowerShell(elevationScript(powershellPath(), script, args));
  if (code === 0) return;
  if (code === CANCELLED) throw new DisplayError('Windows needs your permission for this. Nothing was changed.');
  if (code === RESTART) throw new DisplayError('Almost done: restart the computer to finish.');
  const log = await readFile(join(systemRoot(), 'Logs\\XrraDisplay.log'), 'utf8').catch(() => '');
  throw new DisplayError(failureReason(log) ?? `Windows could not run the setup (code ${code}).`);
}
