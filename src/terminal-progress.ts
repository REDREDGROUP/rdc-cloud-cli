const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const SPINNER_INTERVAL_MS = 80;
const BAR_WIDTH = 24;

export const formatBytes = (bytes: number) => {
  if (bytes < 1024) {
    return `${bytes} B`;
  }

  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

export const formatProgressBar = ({ loaded, total }: { loaded: number; total: number }) => {
  const ratio = total > 0 ? Math.min(loaded / total, 1) : 1;
  const filled = Math.round(ratio * BAR_WIDTH);
  const bar = `${'█'.repeat(filled)}${'░'.repeat(BAR_WIDTH - filled)}`;

  return `${bar} ${Math.round(ratio * 100)}%  ${formatBytes(loaded)} / ${formatBytes(total)}`;
};

/**
 * One status line on standard error. On a terminal it animates in place; elsewhere it prints one plain line per
 * finished step, so logs and pipes stay readable.
 */
export const createStatusLine = () => {
  const stream = process.stderr;
  const isAnimated = stream.isTTY === true;
  let text = '';
  let frame = 0;
  let timer: NodeJS.Timeout | null = null;

  const render = () => {
    stream.write(`\r\x1b[2K${SPINNER_FRAMES[frame % SPINNER_FRAMES.length]} ${text}`);
    frame += 1;
  };
  const clear = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
      stream.write('\r\x1b[2K');
    }
  };

  return {
    start: (next: string) => {
      text = next;

      if (isAnimated && timer === null) {
        render();
        timer = setInterval(render, SPINNER_INTERVAL_MS);
        timer.unref();
      }
    },
    update: (next: string) => {
      text = next;
    },
    succeed: (message: string) => {
      clear();
      stream.write(`✓ ${message}\n`);
    },
    fail: (message: string) => {
      clear();
      stream.write(`✗ ${message}\n`);
    },
    // Leaves the line free for other output, such as build logs.
    stop: () => {
      clear();
    },
  };
};

export type StatusLine = ReturnType<typeof createStatusLine>;
