/** Runs the driver's setup scripts with administrator rights, which makes Windows ask the person once. */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DisplayError } from './types.ts';

const CANCELLED = 1223;
const RESTART = 3010;

const systemRoot = () => process.env.SystemRoot ?? 'C:\\Windows';
const quoted = (text: string) => `'${text.replace(/'/g, "''")}'`;

/** The elevated command line, wrapped in a hidden, unelevated PowerShell that asks for the elevation. */
export function elevationScript(powershell: string, script: string, args: readonly string[]): string {
  const line = ['-NoProfile -NonInteractive -ExecutionPolicy Bypass -File', `"${script}"`, ...args].join(' ');
  return [
    `$start = New-Object Diagnostics.ProcessStartInfo ${quoted(powershell)}, ${quoted(line)}`,
    "$start.Verb = 'runas'",
    '$start.UseShellExecute = $true',
    "$start.WindowStyle = 'Hidden'",
    'try { $process = [Diagnostics.Process]::Start($start) }',
    'catch { if ($_.Exception.InnerException.NativeErrorCode -eq 1223) { exit 1223 } else { exit 1 } }',
    '$process.WaitForExit()',
    'exit $process.ExitCode',
  ].join('\n');
}

/** What went wrong, from the last run in the log. The scripts end a failure with "FAILED (code): reason". */
export function failureReason(log: string): string | null {
  const last = log.slice(log.lastIndexOf('== '));
  return /FAILED \(\d+\): (.+)/.exec(last)?.[1]?.trim() ?? null;
}

export async function runElevated(script: string, args: readonly string[] = []): Promise<void> {
  const powershell = join(systemRoot(), 'System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  const command = Buffer.from(elevationScript(powershell, script, args), 'utf16le').toString('base64');
  const env = { ...process.env };
  // Set when started from PowerShell 7, whose modules Windows PowerShell cannot load.
  delete env.PSModulePath;
  const code = await new Promise<number>((resolve) => {
    execFile(
      powershell,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', command],
      { env, windowsHide: true },
      (error) => resolve(error ? (typeof error.code === 'number' ? error.code : 1) : 0),
    );
  });
  if (code === 0) return;
  if (code === CANCELLED) throw new DisplayError('Windows needs your permission for this. Nothing was changed.');
  if (code === RESTART) throw new DisplayError('Almost done: restart the computer to finish.');
  const log = await readFile(join(systemRoot(), 'Logs\\XrraDisplay.log'), 'utf8').catch(() => '');
  throw new DisplayError(failureReason(log) ?? `Windows could not run the setup (code ${code}).`);
}
