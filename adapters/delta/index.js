import { isAbsolute } from 'node:path';
import { Worker } from 'node:worker_threads';

function startWorker(workerData) {
  // Keep the host's protocol streams, environment and loader flags private.
  return new Worker(new URL('./worker.js', import.meta.url), {
    workerData, stdout: true, stderr: true, execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 64 },
    env: {
      THUMBGATE_ENFORCEMENT: process.env.THUMBGATE_ENFORCEMENT || '',
      THUMBGATE_STRICT_ENFORCEMENT: process.env.THUMBGATE_STRICT_ENFORCEMENT || '',
      THUMBGATE_GOVERNANCE_MODE: process.env.THUMBGATE_GOVERNANCE_MODE || '',
      THUMBGATE_PROD_PATTERN: process.env.THUMBGATE_PROD_PATTERN || '',
    },
  });
}

export function createReviewer(start = startWorker, budgetMs = 4000) {
  return async (call, ctx) => {
    if (call?.tool !== 'terminal') return;
    const failed = { block: 'ThumbGate could not check this terminal call. Retry after checking the extension.' };
    let worker, timer;
    try {
      const input = call.input;
      const command = input?.command;
      // A stop or status poll of an existing shell proposes no new input.
      if (typeof input?.shell_id === 'string' && input.shell_id.trim() && command === undefined &&
          input.input === undefined && (input.stop === undefined || typeof input.stop === 'boolean')) return;
      if (input?.input !== undefined || input?.shell_id !== undefined || (input?.stop !== undefined && input.stop !== false)) return failed;
      const cwd = ctx.workingDirectory;
      if (typeof command !== 'string' || command.length > 65536 || !command.trim() || command.includes('\0') ||
          typeof cwd !== 'string' || cwd.length > 4096 || !isAbsolute(cwd) || cwd.includes('\0')) return failed;

      worker = start({ command, cwd });
      const decision = await new Promise(resolve => {
        timer = setTimeout(resolve, budgetMs);
        worker.once('message', resolve);
        for (const event of ['error', 'messageerror', 'exit']) worker.once(event, () => resolve());
      });
      // Delta has no approval challenge. Never grant permission or forward evaluator text.
      if (decision === 'allow' || decision === 'warn') return;
      if (decision === 'ask') return { block: 'ThumbGate requires human approval. Pause and ask the user.' };
      if (decision === 'deny') return { block: 'ThumbGate policy blocked this terminal call. Choose a safer action.' };
      return failed;
    } catch {
      return failed;
    } finally {
      clearTimeout(timer);
      if (worker) void worker.terminate().catch(() => {});
    }
  };
}

export default function register(delta) {
  delta.onToolCall(createReviewer());
}
