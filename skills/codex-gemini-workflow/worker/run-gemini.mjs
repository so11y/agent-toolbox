import fs from 'node:fs';
import path from 'node:path';
import { main, isMainEntry } from '../../../shared/worker/cli.mjs';
import { runWorker } from '../../../shared/worker/runtime.mjs';
import { geminiAdapter } from './gemini-adapter.mjs';
import { bindCodexTurn } from '../scripts/codex-turn.mjs';
import { spawnAgy } from './spawn-agy.mjs';

export * from '../../../shared/worker/prompt.mjs';
export * from './gemini-adapter.mjs';

export async function runGemini(options, env, { spawnFn = spawnAgy, bindTurn, systemProxy } = {}) {
  if (['sdk', 'agy'].includes(process.env.CODEX_GEMINI_CHILD)) throw new Error('Workflow children cannot delegate.');
  if (!options.dryRun && spawnFn === spawnAgy && !isMainEntry(import.meta.url)) {
    throw new Error('Internal Worker only. Use @gemini in Codex App.');
  }
  const adapter = options.progress && options.workflowMode === 'delegate' ? {
    ...geminiAdapter,
    consume: (result, event) => geminiAdapter.consume(result, event, data =>
      process.stderr.write(JSON.stringify({ provider: 'gemini', ...data }) + '\n'), options.cwd, options.addDir)
  } : geminiAdapter;
  return runWorker(adapter, options, env, { spawnFn, bindTurn, systemProxy });
}

function validateRequest(options) {
  const { workflowMode = 'collaborate', taskAction = 'execute', mode, readOnly } = options;
  const writable = taskAction === 'execute';
  const dirs = options.addDir;
  if (dirs !== undefined && (!writable || !Array.isArray(dirs) || !dirs.length ||
      dirs.some(dir => typeof dir !== 'string' || !path.isAbsolute(dir) ||
        path.relative(fs.realpathSync.native(dir), dir) || !fs.existsSync(path.join(dir, '.git'))))) {
    throw new Error('Invalid additional workspace.');
  }
  if (!['delegate', 'collaborate'].includes(workflowMode) ||
      !(writable || (workflowMode === 'delegate' && ['analyze', 'review'].includes(taskAction))) ||
      ![taskAction, 'resume'].includes(mode) || readOnly !== !writable ||
      options.keepSkills !== true || options.rawPrompt !== false || options.sandbox === false ||
      options.keepMcp || options.allowCommands) {
    throw new Error('Invalid read-only or writable workflow request.');
  }
}

if (isMainEntry(import.meta.url)) {
  if (process.env.CODEX_GEMINI_CHILD !== 'worker' || process.argv[2] !== '--codex-turn') {
    console.log(JSON.stringify({ ok: false, outcome: 'failed',
      error: 'Internal Worker only. Use @gemini in Codex App. SDK children cannot delegate.' }));
    process.exitCode = 1;
  } else if (process.send) {
    // The workflow's private IPC channel is scoped to this process tree.
    const { serveTask } = await import('./task-stream.mjs');
    serveTask(validateRequest);
  } else {
    await main(options => {
      validateRequest(options);
      return runGemini(options, { ...process.env, CODEX_GEMINI_CHILD: 'agy' }, {
        spawnFn(...args) {
          const child = spawnAgy(...args);
          if (options.progress) child.once('spawn', () => {
            process.stderr.write(JSON.stringify({ provider: 'gemini', agyStarts: 1, agyReuses: 0 }) + '\n');
          });
          return child;
        },
        bindTurn: () => bindCodexTurn(process.argv.slice(2))
      });
    });
  }
}
