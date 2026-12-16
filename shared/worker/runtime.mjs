import { spawn, spawnSync } from 'node:child_process';
import { acquireSlot, rememberSession } from './state.mjs';
import { createTranscript, summarize } from './result.mjs';
import { withWindowsSystemProxy } from './windows-proxy.mjs';

export function killProcessTree(child) {
  if (!child || child.pid == null || child.exitCode != null || child.signalCode != null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
      windowsHide: true,
      stdio: 'ignore'
    });
  } else {
    try { child.kill('SIGTERM'); } catch {}
    setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, 2000).unref();
  }
}

export async function runWorker(adapter, options = {}, env = process.env, { spawnFn = spawn, systemProxy, bindTurn } = {}) {
  const { env: proxyEnv, proxy: resolvedProxy } = withWindowsSystemProxy(env, {
    enabled: options.useSystemProxy !== false,
    platform: options.platform || process.platform,
    systemProxy
  });
  const built = adapter.build(options, proxyEnv, { proxyResolved: true });
  const proxy = built.proxy ?? resolvedProxy;
  const invocation = { ...built, proxy, env: built.env ?? proxyEnv };
  const { command, args, cwd, mode, effort, readOnly, persist, settings, stdinPrompt } = invocation;
  if (options.dryRun) {
    return { ok: true, dryRun: true, mode, effort,
      ...(proxy ? { proxy } : {}),
      readOnly, cwd, command, args,
      ...(persist !== undefined ? { persisted: persist } : {}),
      ...(settings ? { settings } : {}), stdinPrompt };
  }

  const { owner, release } = acquireSlot(adapter.provider);
  let turn;
  try {
    turn = bindTurn?.(owner);
    // An explicit downgrade must survive a failed or interrupted continuation.
    if (invocation.sessionId && readOnly) rememberSession(adapter.provider, invocation, invocation.sessionId);
    turn?.check();
    const result = await execute(adapter, invocation, proxyEnv, spawnFn, options.progress);
    turn?.check();
    if (result.ok) rememberSession(adapter.provider, invocation, result.sessionId);
    return result;
  } finally {
    turn?.close();
    release();
  }
}

function execute(adapter, invocation, env, spawnFn, progress) {
  const started = Date.now();
  const child = spawnFn(invocation.command, invocation.args, {
    cwd: invocation.cwd, env: invocation.env ?? env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  });
  return new Promise(resolve => {
    const transcript = createTranscript(adapter.consume);
    let stderr = '';
    let aborted = false;
    let error;
    let lastActivity = started;
    const timer = progress && setInterval(() => {
      const now = Date.now();
      process.stderr.write(JSON.stringify({
        provider: adapter.provider, mode: invocation.mode, events: transcript.events,
        toolCalls: transcript.toolCalls, toolFailures: transcript.toolFailures,
        elapsedMs: now - started, idleMs: now - lastActivity
      }) + '\n');
    }, 60000);

    // Some clients echo the same error on both channels. Count each channel separately.
    const hits = [0, 0];
    const tails = ['', ''];
    function checkLine(line, channel, closing = false) {
      const message = channel === 0 ? transcript.push(line) : line;
      if (aborted || !adapter.isModelAtCapacityText(message)) return;
      if (++hits[channel] >= invocation.capacityThreshold) {
        aborted = true;
        if (!closing) killProcessTree(child);
      }
    }
    for (const [channel, stream] of [child.stdout, child.stderr].entries()) {
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        lastActivity = Date.now();
        if (channel === 1) stderr = (stderr + chunk).slice(0, 4000);
        const lines = (tails[channel] + chunk).split(/\r?\n/);
        tails[channel] = lines.pop();
        for (const line of lines) checkLine(line, channel);
      });
    }

    child.on('error', cause => { error = cause; });
    child.stdin.on('error', cause => { error ??= cause; });
    child.once('close', exitCode => {
      clearInterval(timer);
      for (const [index, tail] of tails.entries()) checkLine(tail, index, true);
      const parsed = transcript.finish();
      if (invocation.workflowMode) {
        parsed.events = transcript.events;
        parsed.idleMs = Date.now() - lastActivity;
      }
      resolve(summarize(invocation, parsed, {
        exitCode, durationMs: Date.now() - started, stderr, error,
        hits: Math.max(...hits), aborted
      }));
    });
    child.stdin.end(invocation.stdinPayload ?? invocation.stdinPrompt ?? '', 'utf8');
  });
}
