import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:os';
import { join } from 'node:path';

const TERMINATION_GRACE_MS = 5000;

const signalGroup = (pid: number, signal: NodeJS.Signals | 0) => {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
      return false;
    }

    throw new Error('Unable to stop the runtime process group. Check the running processes.');
  }
};

export const runRuntimeCommand = ({
  command,
  secrets,
  signal,
}: {
  command: [string, ...string[]];
  secrets: Record<string, string>;
  signal: AbortSignal;
}) => {
  signal.throwIfAborted();

  return new Promise<number>((resolve, reject) => {
    const windows = process.platform === 'win32';
    const environment = { ...process.env, ...secrets };
    for (const name of Object.keys(environment)) {
      const variable = windows ? name.toUpperCase() : name;
      if (variable === 'RDC_TOKEN') {
        delete environment[name];
      }
    }

    const child = spawn(command[0], command.slice(1), {
      env: environment,
      stdio: 'inherit',
      shell: false,
      detached: !windows,
    });
    let escalation: NodeJS.Timeout | undefined;
    let cancelling = false;
    let terminationComplete = false;
    let exitCode: number | undefined;

    const cleanup = () => {
      signal.removeEventListener('abort', abort);
      clearTimeout(escalation);
    };
    const fail = (error: Error) => {
      cleanup();
      reject(error);
    };
    const finish = () => {
      if (exitCode === undefined) {
        return;
      }

      if (cancelling && !terminationComplete) {
        return;
      }

      cleanup();
      resolve(exitCode);
    };
    const abort = () => {
      if (!child.pid || cancelling) {
        return;
      }

      cancelling = true;
      const pid = child.pid;
      const cancellationSignal = signal.reason === 'SIGTERM' ? 'SIGTERM' : 'SIGINT';
      if (windows) {
        const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
        execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10000 }, (error) => {
          if (error) {
            fail(new Error('Unable to stop the runtime process tree. Check the running processes.'));
            return;
          }

          terminationComplete = true;
          finish();
        });
        return;
      }

      try {
        if (!signalGroup(pid, cancellationSignal)) {
          terminationComplete = true;
          finish();
          return;
        }

        // Keep this timer even if the group leader exits before its descendants.
        escalation = setTimeout(() => {
          try {
            signalGroup(pid, 'SIGKILL');
            terminationComplete = true;
            finish();
          } catch (error) {
            fail(error instanceof Error ? error : new Error('Unable to stop the runtime process group.'));
          }
        }, TERMINATION_GRACE_MS);
      } catch (error) {
        fail(error instanceof Error ? error : new Error('Unable to stop the runtime process group.'));
      }
    };

    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
      abort();
    }

    child.once('error', () => {
      fail(new Error('Unable to start the runtime command. Check the executable and PATH.'));
    });
    child.once('close', (code, childSignal) => {
      const signalExitCode = childSignal ? 128 + constants.signals[childSignal] : 1;
      exitCode = code ?? signalExitCode;
      // After SIGKILL the group is gone even if macOS still lists unreaped members, which kill(-pid, 0) reports as EPERM.
      if (cancelling && !terminationComplete && !windows && child.pid) {
        try {
          if (!signalGroup(child.pid, 0)) {
            terminationComplete = true;
          }
        } catch (error) {
          fail(error instanceof Error ? error : new Error('Unable to inspect the runtime process group.'));
          return;
        }
      }

      finish();
    });
  });
};
