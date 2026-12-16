import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { test, after } from 'node:test';
import { alive, started, until, windows, workerFixture } from './windows-worker-fixture.mjs';

// Isolate concurrency and session state from live workers before loading the runtime.
const temp = os.tmpdir();
const fixture = fs.mkdtempSync(path.join(temp, 'worker-shared-'));
const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
for (const key of Object.keys(saved)) process.env[key] = fixture;
after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (path.dirname(fixture) !== path.resolve(temp)) throw new Error('Unexpected fixture.');
  fs.rmSync(fixture, { recursive: true, force: true });
});

const { runCodex } = await import('../skills/codex-worker/scripts/run-codex.mjs');
const { runGemini } = await import('../skills/codex-gemini-workflow/worker/run-gemini.mjs');
const { acquireSlot } = await import('../shared/worker/state.mjs');
const { buildWorkerPreamble } = await import('../shared/worker/prompt.mjs');
const { parseWindowsProxyServer, withWindowsSystemProxy } = await import('../shared/worker/windows-proxy.mjs');
const env = { ...process.env, CODEX_HOME: fixture };
const common = { cwd: fixture, prompt: 'Check behavior.' };

function mock(events, code = 0, onStart) {
  return { spawnFn() {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
    });
    queueMicrotask(() => {
      onStart?.(child);
      const output = events.map(e => JSON.stringify(e)).join('\r\n');
      child.stdout.write(output.slice(0, 7));
      child.stdout.end(output.slice(7)); // no trailing newline
      child.emit('close', code);
    });
    return child;
  } };
}

for (const [name, run] of [['codex', runCodex], ['gemini', runGemini]]) {
  const codex = name === 'codex';
  const sessionId = 'example-session';
  const init = codex ? { type: 'thread.started', thread_id: sessionId }
    : { event: 'init', conversation_id: sessionId };
  const message = codex ? { type: 'item.completed', item: { type: 'agent_message', text: 'Done' } }
    : { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Done' } };
  const done = codex ? { type: 'turn.completed' } : { event: 'result', result: { status: 'SUCCESS' } };
  const failure = codex ? { type: 'turn.failed', error: { message: 'Failed' } }
    : { event: 'result', result: { status: 'FAILED', error: 'Failed' } };
  const error = codex ? { type: 'error', message: 'Selected model is at capacity' }
    : { event: 'error', message: 'quota exceeded' };
  const success = mock([init, message, done]);
  const dry = options => run({ ...common, ...options, dryRun: true }, env,
    { spawnFn() { assert.fail('Unexpected spawn'); } });

  test(name + ' carries the shared brief through investigation, challenge and authorized edits', async () => {
    const stages = [
      { mode: 'analyze', persist: true, prompt: 'Locate the bottleneck and compare options.' },
      { mode: 'resume', sessionId, readOnly: true, prompt: 'Check whether the measurements support caching.' },
      { mode: 'resume', sessionId, readOnly: false, prompt: 'Remove the duplicate query and verify latency.' }
    ];
    for (const stage of stages) {
      const preview = await dry(stage);
      const writable = stage.readOnly === false;
      assert.equal(preview.readOnly, !writable);
      const [preamble, task] = preview.stdinPrompt.split('\n\n---\n\n');
      assert.equal(task, stage.prompt);
      if (!codex && !writable) {
        assert.ok(preamble.startsWith(buildWorkerPreamble() + '\n'));
        assert.match(preamble, /Run each Git command directly.*`cmd \/c`/);
      } else {
        assert.equal(preamble, buildWorkerPreamble());
      }
      if (codex) {
        const policy = writable ? 'workspace-write' : 'read-only';
        assert.ok(preview.args.includes(policy) || preview.args.includes(`sandbox_mode="${policy}"`));
      } else {
        assert.equal(preview.args.includes('accept-edits'), writable);
        assert.equal(preview.settings.permissions.deny.includes('write_file(*)'), !writable);
      }
    }
  });

  test(name + ' validates targets, session IDs and preview permissions', async () => {
    const review = await dry({ mode: 'review' });
    assert.equal(review.readOnly, true);
    if (codex) assert.ok(review.args.includes('--uncommitted'));
    else assert.match(review.stdinPrompt, /uncommitted working-tree/);
    for (const sessionId of ['', '-c', '--continue', '--last', 123]) {
      await assert.rejects(dry({ mode: 'resume', sessionId }), /explicit sessionId/);
    }
    await assert.rejects(dry({ mode: 'review', review: { base: ' ' } }), /review ref/);
    await assert.rejects(dry({ mode: 'resume', sessionId, readOnly: 'false' }), /boolean/);
    await assert.rejects(dry({ capacityThreshold: 0 }), /positive integer/);
  });

  test(name + ' needs a terminal event and real output even with exit code zero', async () => {
    for (const events of [[], [init], [init, message], [init, done]]) {
      const result = await run(common, env, mock(events));
      assert.equal(result.ok, false);
      assert.equal(result.outcome, 'incomplete');
    }
    assert.equal((await run(common, env, mock([init, message, failure]))).outcome, 'failed');
    assert.equal((await run(common, env, mock([init, message, done], 1))).ok, false);
    const result = await run(common, env, success);
    assert.equal(result.outcome, 'completed');
    assert.equal(result.lastMessage, 'Done');
    assert.equal(result.sessionId, sessionId);
  });

  test(name + ' scopes resume access to the session and directory', async () => {
    const resume = { mode: 'resume', sessionId };
    assert.equal((await dry(resume)).readOnly, true);
    await run({ ...common, mode: 'execute', persist: true }, env, success);
    const writable = await dry(resume);
    assert.equal(writable.readOnly, false);
    assert.ok(writable.args.includes(codex ? 'sandbox_mode="workspace-write"' : 'accept-edits'));
    assert.equal((await dry({ ...resume, cwd: path.join(fixture, 'other') })).readOnly, true);
    assert.equal((await dry({ ...resume, sessionId: 'other' })).readOnly, true);
    await run({ ...common, ...resume, readOnly: true }, env, success);
    assert.equal((await dry(resume)).readOnly, true);
    await run({ ...common, ...resume, readOnly: false }, env, success);
    assert.equal((await dry(resume)).readOnly, false);
    await run({ ...common, ...resume, readOnly: true }, env, mock([init, failure]));
    const narrowed = await dry(resume);
    assert.equal(narrowed.readOnly, true);
    if (codex) assert.ok(narrowed.args.includes('sandbox_mode="read-only"'));
    else assert.ok(narrowed.settings.permissions.deny.includes('write_file(*)'));
  });

  test(name + ' sends progress to stderr and stops reporting at completion', async t => {
    const activity = [];
    const interval = {};
    let tick;
    let cleared = false;
    t.mock.method(globalThis, 'setInterval', (callback, duration) => {
      assert.equal(duration, 60000);
      tick = callback;
      return interval;
    });
    t.mock.method(globalThis, 'clearInterval', id => { cleared = id === interval; });
    t.mock.method(process.stderr, 'write', line => { activity.push(JSON.parse(line)); return true; });
    const result = await run({ ...common, progress: true }, env, mock([message, done], 0, child => {
      child.stdout.write(JSON.stringify(init) + '\n');
      tick();
    }));
    assert.equal(result.ok, true);
    assert.ok(cleared);
    assert.equal(activity.length, 1);
    assert.equal(activity[0].provider, name);
    assert.equal(activity[0].events, 1);
  });

  test(name + ' counts final unterminated capacity events and flags recovered errors', async () => {
    const aborted = await run(common, env, mock([init, error, error]));
    assert.equal(aborted.abortedReason, 'model_at_capacity');
    assert.equal(aborted.capacityErrorCount, 2);
    const recovered = await run(common, env, mock([init, error, message, done]));
    assert.equal(recovered.outcome, 'needs_review');
    assert.equal(recovered.ok, true);
  });

  test(name + ' limits concurrent runs, permits previews and releases on errors', async () => {
    const first = acquireSlot(name);
    const second = acquireSlot(name);
    try {
      await assert.rejects(run(common, env, success), /already active/);
      assert.equal((await dry({})).dryRun, true);
    } finally {
      first.release();
      second.release();
    }
    await assert.rejects(run(common, env, { spawnFn() { throw new Error('mock failure'); } }), /mock failure/);
    const a = acquireSlot(name);
    const b = acquireSlot(name);
    a.release();
    b.release();
  });

  test(name + ' propagates Windows system proxy to child env and respects useSystemProxy: false', async () => {
    const staleEnv = {
      ...env,
      http_proxy: 'http://127.0.0.1:44015',
      https_proxy: 'http://127.0.0.1:44015',
      all_proxy: 'socks5h://127.0.0.1:44015'
    };
    const injectedProxy = { http: 'http://127.0.0.1:7897', https: 'http://127.0.0.1:7897' };
    const seenEnvs = [];
    const captureSpawn = {
      systemProxy: injectedProxy,
      spawnFn(_cmd, _args, spawnOpts) {
        seenEnvs.push(spawnOpts.env);
        return success.spawnFn();
      }
    };

    const withProxy = await run({ ...common, platform: 'win32' }, staleEnv, captureSpawn);
    assert.equal(withProxy.ok, true);
    assert.equal(withProxy.proxy, 'http://127.0.0.1:7897');
    assert.equal(seenEnvs[0].HTTPS_PROXY, 'http://127.0.0.1:7897');
    assert.equal(seenEnvs[0].all_proxy, undefined);

    const withoutProxy = await run({ ...common, platform: 'win32', useSystemProxy: false }, staleEnv, captureSpawn);
    assert.equal(withoutProxy.ok, true);
    assert.equal(withoutProxy.proxy, undefined);
    assert.equal(seenEnvs[1].https_proxy, 'http://127.0.0.1:44015');
    assert.equal(seenEnvs[1].all_proxy, 'socks5h://127.0.0.1:44015');
  });
}

test('parseWindowsProxyServer and withWindowsSystemProxy handle single, per-protocol and SOCKS proxies', () => {
  assert.deepEqual(parseWindowsProxyServer('127.0.0.1:7897'), {
    http: 'http://127.0.0.1:7897',
    https: 'http://127.0.0.1:7897'
  });
  assert.deepEqual(parseWindowsProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891'), {
    http: 'http://127.0.0.1:7890',
    https: 'http://127.0.0.1:7891'
  });
  assert.deepEqual(parseWindowsProxyServer('socks=127.0.0.1:1080'), {
    http: 'socks5h://127.0.0.1:1080',
    https: 'socks5h://127.0.0.1:1080'
  });
  const base = { all_proxy: 'socks5h://127.0.0.1:44015', no_proxy: 'localhost' };
  const disabled = withWindowsSystemProxy(base, {
    enabled: false,
    platform: 'win32',
    systemProxy: { http: 'http://127.0.0.1:7897', https: 'http://127.0.0.1:7897' }
  });
  assert.equal(disabled.env, base);
  assert.equal(disabled.proxy, null);
});

test('an ephemeral Codex run never records writable access', async () => {
  const sessionId = 'temporary';
  const result = await runCodex({ ...common, mode: 'execute' }, env, mock([
    { type: 'thread.started', thread_id: sessionId },
    { type: 'item.completed', item: { type: 'agent_message', text: 'Done' } },
    { type: 'turn.completed' }
  ]));
  assert.equal(result.ok, true);
  assert.equal(result.persisted, false);
  const preview = await runCodex({ ...common, mode: 'resume', sessionId, dryRun: true }, env);
  assert.equal(preview.readOnly, true);
});

test('Gemini preserves structured-only results and flags denied actions', async () => {
  const result = await runGemini(common, env, mock([{ event: 'result', result: {
    status: 'SUCCESS', structured_output: { count: 3 }, denied_actions: [{ action: 'command' }]
  } }]));
  assert.equal(result.outcome, 'needs_review');
  assert.deepEqual(result.structuredOutput, { count: 3 });
  assert.equal(result.deniedActions.length, 1);
});

test('Gemini counts tool steps once and never fills a missing response session from the request', async () => {
  const step = { event: 'step_update', step_update: { step_index: 1, tool_info: { name: 'read_file' } } };
  const failed = { ...step, step_update: { step_index: 1, tool_info: { error: { message: 'denied' } } } };
  const result = await runGemini({ ...common, mode: 'resume', sessionId: 'prior', readOnly: true }, env, mock([
    step, failed, failed, { ...step, step_update: { ...step.step_update, step_index: 3 } },
    { event: 'result', result: { status: 'SUCCESS', response: 'done' } }
  ]));
  assert.equal(result.toolCalls, 2);
  assert.equal(result.toolFailures, 1);
  assert.equal(result.outcome, 'needs_review');
  assert.equal(result.events, 5);
  assert.equal(result.sessionId, null);
});

test('an exited wrapper cannot permanently occupy the two slots', () => {
  const url = new URL('../shared/worker/state.mjs', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e',
    `import { acquireSlot } from '${url}'; acquireSlot('codex'); acquireSlot('codex');`
  ], { env, windowsHide: true });
  const first = acquireSlot('codex');
  const second = acquireSlot('codex');
  first.release();
  second.release();
});

test('Windows jobs outlive timer cleanup and reap descendants on normal and exceptional exit', windows, async t => {
  const { start, exe } = workerFixture(t, '--input-type=module');
  const job = new URL('../shared/worker/job.mjs', import.meta.url).href;
  const script = `
    import { spawn } from 'node:child_process';
    import { bindWorkerJob } from ${JSON.stringify(job)};
    const turn = bindWorkerJob('fixture', () => false);
    const child = spawn(process.env.FIXTURE, [], { windowsHide: true, stdio: 'ignore' });
    child.unref();
    turn.close();
    process.stdin.once('end', () => {
      if (process.env.FAIL === 'yes') throw new Error('fixture exception');
    });
    process.stdin.resume();
  `;
  for (const fail of ['no', 'yes']) {
    const worker = start({ FIXTURE: exe, FAIL: fail }, { args: ['-e', script], stream: true });
    const ids = await started(worker);
    worker.child.stdin.end();
    assert.equal((await worker.closed)[0], fail === 'yes' ? 1 : 0, worker.errors);
    if (fail === 'yes') assert.match(worker.errors, /fixture exception/);
    await until(() => ids.every(pid => !alive(pid)));
  }
});
