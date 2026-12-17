import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { once } from 'node:events';
import { workerRequest } from '../scripts/gemini.mjs';
import { finished } from 'node:stream/promises';
import { alive, removeFixture, until } from '../../../tests/windows-worker-fixture.mjs';
import { connect, snapshot, launch, summary, workspace } from '../scripts/desktop.mjs';
import { progressDirectory, readProgress } from '../scripts/progress.mjs';
import { report } from '../scripts/retrieval-report.mjs';
import { retrievalDirectory } from '../scripts/retrieval.mjs';

const windows = { skip: process.platform !== 'win32', timeout: 45000 };
const hook = fileURLToPath(new URL('../../claude-consult/scripts/interrupt.mjs', import.meta.url));
const internal = fileURLToPath(new URL('../worker/run-gemini.mjs', import.meta.url));
const reply = { message: 'continue' };
function planFor({ checks, ...task }) { return { ...task, action: 'plan' }; }
function handoff(task, result) {
  return { ...task, instructions: 'Use the agreed greeting', resume: { ...result.continuation, action: 'execute' } };
}

const preload = new URL('./fixtures/mock-providers.mjs', import.meta.url);
const cli = fileURLToPath(new URL('../scripts/workflow.mjs', import.meta.url));

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow desktop '));
  t.after(() => removeFixture(tmp));
  const cwd = path.join(tmp, 'git');
  fs.mkdirSync(cwd);
  assert.equal(spawnSync('git', ['init', '-q'], { cwd, windowsHide: true }).status, 0);
  const thread = randomUUID();
  const log = path.join(tmp, 'agy.log');
  function records() {
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  }
  const env = { AGENT_TOOLBOX_PROXY_MODE: 'inherit', NODE_OPTIONS: '--import=' + preload.href, AGY_BIN: 'fixture-agy', AGY_LOG: log, USERPROFILE: tmp, HOME: tmp, CODEX_HOME: tmp,
    CODEX_THREAD_ID: thread, TMP: tmp, TEMP: tmp, TMPDIR: tmp };
  let directory, stats;
  function begin(task, extra = {}, turn = randomUUID(), options) {
    const overrides = { ...env, PLANNING: task.action === 'plan' ? '1' : '', DELEGATE: task.mode === 'delegate' ? task.resume?.taskAction ?? task.action : '', ...extra };
    const meta = { 'x-codex-turn-metadata': { thread_id: overrides.CODEX_THREAD_ID, turn_id: turn } };
    const previous = { ...process.env };
    let run;
    try {
      Object.assign(process.env, overrides);
      directory = progressDirectory();
      stats = retrievalDirectory();
      run = launch(meta, task, options);
    } finally {
      for (const key of Object.keys(overrides)) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
    t.after(() => run.cancel());
    return run;
  }
  async function start(task, extra, turn) {
    const run = begin(task, extra, turn);
    const events = [];
    for (let event; (event = await run.waitForEvent());) events.push(event);
    const { result } = await run.finished;
    assert.ok(!JSON.stringify(events).includes('private tool'));
    assert.ok(events.length <= 2);
    if (events.length === 2) {
      assert.equal(events[0].type, 'workflow_started');
      assert.equal(events[0].cardId, task.resume ? undefined : run.cardId);
    }
    assert.equal(events.at(-1).data.status, result.status);
    if (run.cardId) {
      const card = progress(run);
      assert.equal(card.status, result.status);
      assert.ok(card.recent.every(row => row.label && row.text && row.owner));
      assert.equal(card.files, result.changedFiles.length);
      assert.equal(card.round, result.roundsUsed);
      if (extra?.FAULT === 'shutdown') assert.equal(card.recent[0].text, 'Gemini 退出异常');
      if (!task.resume) assert.equal(card.calls, result.metrics.stages.reduce((n, row) => n + (row.toolCalls ?? 0), 0));
    }
    assert.ok(events.every(e => e.source !== 'codex-sdk'));
    assert.equal(run.progress().status, result.status);
    assert.equal(result.usage.sdk, undefined);
    return result;
  }
  const task = { mode: 'collaborate', action: 'execute', authorized: true, cwd, goal: 'add greeting',
    decisions: [], allowedPaths: ['hello.txt'], excludedPaths: [], acceptance: ['greeting'],
    checks: ['node test.mjs'], baseline: snapshot(cwd) };
  const progress = run => readProgress(run.cardId, directory);
  return { cwd, thread, start, begin, records, task, progress, get stats() { return stats; }, env: { ...process.env, ...env } };
}

test('skill evidence survives both transports, ignores outlines and resets on resume', windows, async t => {
  const { cwd, task, start } = fixture(t);
  const requiredSkills = ['first-skill', 'second-skill'];
  for (const name of requiredSkills) {
    const dir = path.join(cwd, '.agents', 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), 'fixture');
  }
  const read = { cwd, mode: 'delegate', action: 'analyze', goal: 'Inspect', requiredSkills };
  const first = await start(read, { SKILL_TEST: 'missing' });
  assert.equal(first.reason, 'skill_read_unverified');
  assert.deepEqual(summary(first).skillReads, [
    { name: 'first-skill', status: 'observed' }, { name: 'second-skill', status: 'unverified' }
  ]);
  const next = await start({ ...read, action: 'resume', resume: { ...first.continuation, ...reply } },
    { SKILL_TEST: 'retry' });
  assert.equal(next.status, 'completed');
  assert.deepEqual(summary(next).skillReads.map(item => item.status), ['observed', 'observed']);
  const plan = await start({ ...planFor(task), requiredSkills, baseline: snapshot(cwd) }, { SKILL_TEST: 'failure' });
  assert.equal(plan.status, 'needs_review');
  assert.equal(plan.skillReads[1].status, 'failed');
  assert.ok(!JSON.stringify(summary(plan)).includes('SKILL.md'));
});

async function terminal(t, fx, extra = {}) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../scripts/desktop.mjs', import.meta.url)), '--terminal'], {
    cwd: fx.cwd, env: { ...fx.env, ...extra }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await closed;
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  await until(() => stdout.includes('\n') || child.exitCode !== null);
  assert.equal(child.exitCode, null, stderr);
  const { id } = JSON.parse(stdout);
  const meta = { 'x-codex-turn-metadata': { thread_id: fx.thread, turn_id: randomUUID() } };
  const open = (task, options) => connect(meta, id, task, options);
  async function finish(code) {
    assert.equal((await closed)[0], code, stderr);
    assert.doesNotMatch(stdout + stderr, /task-private|private tool|mock-private|checkpoint|sessionId|continuation|metrics/);
    return stdout.trim().split('\n').slice(1).map(JSON.parse);
  }
  return { open, finish, meta, id, child };
}

test('native terminal hands a read-only proposal to the App and resumes execution privately on the original card', windows, async t => {
  const fx = fixture(t);
  const task = { ...fx.task, goal: 'task-private' };
  const first = await terminal(t, fx, { SESSION: 'mock-private', PLANNING: '1' });
  const run = await first.open(planFor(task));
  const [started, view] = await first.finish(0);
  assert.equal(started.type, 'workflow_started');
  assert.ok(started.cardId);
  assert.equal(view.status, 'planned');
  assert.equal(view.canContinue, true);
  assert.equal(view.message, 'proposed steps');
  const { result } = await run.finished;
  assert.equal(result.sessionId, 'mock-private');
  assert.ok(result.continuation.checkpoint);
  assert.deepEqual(snapshot(fx.cwd), task.baseline);
  const second = await terminal(t, fx, { SESSION: 'mock-private', BRIEF: 'Use the agreed greeting' });
  const execution = await second.open(handoff(task, result));
  const [resume, completed] = await second.finish(0);
  assert.deepEqual(resume, { type: 'workflow_started' });
  assert.equal(completed.status, 'completed');
  assert.deepEqual(completed.checks, [{ command: 'node test.mjs', exitCode: 0 }]);
  assert.equal((await execution.finished).result.sessionId, result.sessionId);
  assert.deepEqual(fx.records().map(row => row.resumed), [false, true]);
});

test('lost desktop pipe leaves the native task alive, reconnects once and can cancel the same tree', windows, async t => {
  const fx = fixture(t);
  const host = await terminal(t, fx, { FAULT: 'busy', DESCENDANT: '1' });
  await assert.rejects(connect({}, host.id, fx.task), /metadata/);
  await assert.rejects(connect({ 'x-codex-turn-metadata': {
    thread_id: randomUUID(), turn_id: randomUUID()
  } }, host.id, fx.task));
  const run = await host.open(fx.task);
  await until(() => fx.records().length > 0);
  const [input] = fx.records();
  run.disconnect();
  await assert.rejects(run.finished, /pipe closed/);
  await assert.rejects(host.open(fx.task));
  assert.ok(alive(input.agy));
  const joined = await host.open();
  assert.deepEqual(joined.task, fx.task);
  joined.cancel();
  const { result } = await joined.finished;
  assert.equal(result.status, 'cancelled');
  assert.equal(result.pause, undefined);
  const [start, final] = await host.finish(1);
  assert.ok(start.cardId);
  assert.equal(final.status, 'cancelled');
  assert.equal(fx.records().length, 1);
  await reaped(fx.records());
});

test('terminal delivers a decision without a card and no result credentials reach stdout', windows, async t => {
  const fx = fixture(t);
  const host = await terminal(t, fx, { FAULT: 'plan' });
  const run = await host.open(fx.task, { card: false });
  const [started, view] = await host.finish(1);
  assert.deepEqual(started, { type: 'workflow_started' });
  assert.equal(view.reason, 'decision_required');
  assert.ok(view.questions.length);
  assert.ok((await run.finished).result.continuation.checkpoint);
  assert.equal(fx.records().length, 1);
});

test('the native terminal keeps the original turn interrupt binding after a desktop reconnect', windows, async t => {
  const fx = fixture(t);
  const host = await terminal(t, fx, { FAULT: 'busy', DESCENDANT: '1' });
  const run = await host.open(fx.task);
  await until(() => fx.records().length > 0);
  run.disconnect();
  await assert.rejects(run.finished);
  const joined = await connect({ 'x-codex-turn-metadata': {
    thread_id: fx.thread, turn_id: randomUUID()
  } }, host.id);
  const stop = spawnSync(process.execPath, [hook], { cwd: fx.cwd, env: fx.env, windowsHide: true,
    input: JSON.stringify({ hook_event_name: 'Interrupt', session_id: fx.thread,
      turn_id: host.meta['x-codex-turn-metadata'].turn_id }) });
  assert.equal(stop.status, 0);
  assert.equal((await joined.finished).result.status, 'cancelled');
  assert.equal((await host.finish(1)).at(-1).status, 'cancelled');
  await reaped(fx.records());
});

test('closing the native terminal itself tears down its bound workflow and descendants', windows, async t => {
  const fx = fixture(t);
  const pidFile = path.join(fx.env.TMP, 'workflow.pid');
  const host = await terminal(t, fx, { FAULT: 'busy', DESCENDANT: '1', WORKFLOW_PID_FILE: pidFile });
  const run = await host.open(fx.task);
  await until(() => fx.records().length > 0);
  const workflow = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(alive(workflow));
  host.child.kill();
  await assert.rejects(run.finished);
  await until(() => !alive(workflow));
  await reaped(fx.records());
  assert.equal(fx.records().length, 1);
});

test('native terminal reports a lost private recipient without claiming a usable ticket', windows, async t => {
  const fx = fixture(t);
  const host = await terminal(t, fx, { CARD_TEST: '700' });
  const run = await host.open(fx.task);
  await until(() => fx.records().length > 0);
  run.disconnect();
  await assert.rejects(run.finished);
  const [, view] = await host.finish(0);
  assert.equal(view.status, 'completed');
  assert.equal(view.localResultLost, true);
  assert.equal(view.canContinue, undefined);
  assert.equal(fx.records().filter(row => row.kind === 'input').length, 1);
});

test('joint planning uses the original conversation across new processes and records Gemini-only retrievals', windows, async t => {
  const fx = fixture(t);
  fs.writeFileSync(path.join(fx.cwd, 'private-file.txt'), 'private');
  fx.task.baseline = snapshot(fx.cwd);
  const plan = planFor(fx.task);
  const env = { RETRIEVAL_TEST: '1' };
  const first = fx.begin(plan, env);
  const proposal = (await first.finished).result;
  assert.equal(proposal.status, 'planned', proposal.reason);
  assert.equal(fx.progress(first).steps.find(step => step.key === 'brief').state, 'waiting');
  const next = await fx.start({ ...plan, resume: { ...proposal.continuation, ...reply } }, env);
  assert.equal(next.status, 'planned', next.reason);
  const write = fx.begin(handoff(fx.task, next), env);
  const done = (await write.finished).result;
  assert.equal(done.status, 'completed', done.reason);
  assert.equal(write.cardId, first.cardId);
  assert.equal(done.sessionId, proposal.sessionId);
  assert.equal(done.workflowId, proposal.workflowId);
  assert.deepEqual(fx.records().map(x => x.resumed), [false, true, true]);
  assert.equal(new Set(fx.records().map(r => r.agy)).size, 3);
  const card = fx.progress(write);
  assert.ok(card.steps.every(s => s.state === 'done'));
  assert.deepEqual(card.steps.map(s => s.key), ['baseline', 'plan', 'brief', 'execute', 'checks', 'inspect']);
  const stats = report({ directory: fx.stats });
  assert.equal(stats.tasks[0].launches, 3);
  assert.deepEqual(stats.tasks[0].stages.map(row => row.source), ['gemini', 'gemini', 'gemini']);
  assert.equal(stats.overlapRate, null);
  assert.equal(stats.total.execution.repeated, 2);
  assert.doesNotMatch(JSON.stringify(stats), /private-file|targetId/);
  await reaped(fx.records());
});

test('parallel launches share a stats folder without merging tasks, opt-out and write errors do not block delivery', windows, async t => {
  const a = fixture(t), b = fixture(t);
  const shared = { TMP: a.env.TMP, TEMP: a.env.TEMP, USERPROFILE: a.env.USERPROFILE, HOME: a.env.HOME };
  const left = a.begin(a.task), right = b.begin(b.task, shared);
  assert.equal(a.stats, b.stats);
  const pair = await Promise.all([left.finished, right.finished]);
  assert.ok(pair.every(({ result }) => result.status === 'completed'));
  assert.deepEqual(report({ directory: a.stats }).tasks.map(x => x.workflowId).sort(),
    pair.map(({ result }) => result.workflowId).sort());
  const disabled = fixture(t), broken = fixture(t);
  const off = disabled.begin(disabled.task, {}, undefined, { retrieval: false });
  const denied = broken.begin(broken.task);
  fs.writeFileSync(broken.stats, 'not a directory');
  const outcomes = await Promise.all([off.finished, denied.finished]);
  assert.ok(outcomes.every(({ result }) => result.status === 'completed' && result.continuation));
  assert.equal(fs.existsSync(disabled.stats), false);
  assert.equal(fs.readFileSync(broken.stats, 'utf8'), 'not a directory');
});

test('both Windows transports pass the authorized downstream repo to AGY and enforce its scope', windows, async t => {
  for (const mode of ['delegate', 'collaborate']) {
    const a = fixture(t), b = fixture(t);
    const name = mode === 'delegate' ? 'other.txt' : 'hello.txt';
    const extra = workspace(b.cwd, [name]);
    const task = { ...a.task, mode, allowedPaths: [], additionalWorkspaces: [extra] };
    const result = await a.start(task);
    assert.equal(result.status, 'completed', result.reason);
    assert.deepEqual(result.changedFiles, [extra.cwd.replaceAll('\\', '/') + '/' + name]);
    assert.equal(fs.readFileSync(path.join(b.cwd, name), 'utf8'), 'Hello');
    assert.deepEqual(snapshot(a.cwd), task.baseline);
  }
});

test('live cards keep read-only and collaborative work separate, then complete without signing', windows, async t => {
  const a = fixture(t), b = fixture(t);
  const analyze = a.begin({ mode: 'delegate', action: 'analyze', goal: 'PRIVATE', cwd: a.cwd }, { CARD_TEST: '1' });
  const edit = b.begin(b.task, { CARD_TEST: '1700' });
  await until(() => edit.cardId && b.progress(edit)?.recent.some(row => row.text === '正在运行 Node.js 测试'));
  const snapshot = b.progress(edit);
  assert.equal(snapshot.status, 'running');
  assert.equal(snapshot.files, null);
  assert.equal(snapshot.steps.find(step => step.state === 'active').active, '运行 Node.js 测试');
  assert.deepEqual(snapshot.steps.slice(0, 3).map(step => step.state), ['done', 'active', 'pending']);
  assert.equal(snapshot.recent.filter(row => row.label === '阅读').length, 1);
  assert.ok(snapshot.recent.some(row => row.label === '编辑' && row.text.includes('entry.ts')));
  assert.equal((await analyze.finished).result.status, 'completed');
  assert.notEqual(analyze.cardId, edit.cardId);
  const read = a.progress(analyze);
  assert.equal(read.calls, 3);
  assert.equal(read.status, 'completed');
  assert.ok(read.recent.some(row => row.label === '搜索'));
  assert.ok(read.recent.some(row => row.label === '阅读'));
  assert.equal(read.recent.some(row => row.label === '编辑'), false);
  const first = (await edit.finished).result;
  const paused = b.progress(edit);
  assert.equal(first.status, 'completed');
  assert.equal(paused.status, first.status);
  assert.equal(paused.steps.at(-1).state, 'done');
  assert.ok(paused.steps.slice(0, -1).every(step => step.state === 'done'));
  assert.ok(paused.recent.some(row => row.text === '核对工作区与结果'));
  assert.equal(paused.calls, 5);
  assert.deepEqual(paused.checks, { total: 1, failed: 0 });
  assert.equal(paused.files, 1);
  assert.doesNotMatch(JSON.stringify([read, snapshot, paused]), /PRIVATE|private tool|gemini-id|hello\.txt|add greeting/);
  assert.deepEqual(paused.steps.map(s => s.key), ['baseline', 'execute', 'checks', 'inspect']);
});

test('a denied write cannot be resumed after the shared Interrupt hook', windows, async t => {
  const { cwd, thread, env, start, task } = fixture(t);
  const turn = randomUUID();
  const standalone = spawnSync(process.execPath, [internal, '--codex-turn', thread, turn], { cwd, env,
    windowsHide: true, input: JSON.stringify({ cwd, mode: 'execute', prompt: 'test' }), encoding: 'utf8' });
  assert.match(JSON.parse(standalone.stdout).error, /@gemini/);
  const rejected = await start(task, { DENIED: '1' }, turn);
  assert.equal(rejected.status, 'needs_review');
  const stop = spawnSync(process.execPath, [hook], { cwd, env, windowsHide: true,
    input: JSON.stringify({ hook_event_name: 'Interrupt', session_id: thread, turn_id: turn }) });
  assert.equal(stop.status, 0);
  const request = { ...task, resume: { ...rejected.continuation, ...reply } };
  const later = await start(request);
  assert.equal(later.status, 'cancelled');
  assert.deepEqual(later.changedFiles, ['hello.txt']);
  assert.equal((await start(request)).reason, 'stale_continuation');
});

test('the existing read-only turn index also prevents resuming an interrupted previous turn', windows, async t => {
  const sqlite = process.getBuiltinModule?.('node:sqlite');
  if (!sqlite) return t.skip('This Node build has no SQLite support');
  const { thread, env, start, task } = fixture(t);
  const turn = randomUUID();
  const first = await start(task, {}, turn);
  const { DatabaseSync } = sqlite;
  const db = new DatabaseSync(path.join(env.CODEX_HOME, 'thread_history_1.sqlite'));
  try {
    db.exec('CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, status TEXT)');
    db.prepare('INSERT INTO thread_turns VALUES (?, ?, ?)').run(thread, turn, 'interrupted');
  } finally { db.close(); }
  const sign = { ...task, resume: { ...first.continuation, ...reply } };
  assert.equal((await start(sign)).status, 'cancelled');
  assert.equal((await start(sign)).reason, 'stale_continuation');
});

test('both read actions and delegated writes continue through the CLI without SDK calls', windows, async t => {
  const { cwd, start } = fixture(t);
  for (const task of [
    { mode: 'delegate', action: 'review', cwd, goal: 'review', review: { commit: 'HEAD' } },
    { mode: 'delegate', action: 'analyze', cwd, goal: 'investigate' },
    { mode: 'delegate', action: 'execute', cwd, goal: 'write', authorized: true,
      allowedPaths: ['other.txt'], baseline: snapshot(cwd) }
  ]) {
    const first = await start(task);
    assert.equal(first.status, 'completed', JSON.stringify(first));
    assert.equal(first.pause, undefined);
    const again = await start({ ...task, action: 'resume', resume: { ...first.continuation, message: 'continue' } });
    assert.equal(again.message, 'continued', JSON.stringify(again));
    assert.equal(again.roundsUsed, 2);
    assert.equal(again.sessionId, first.sessionId);
    for (const run of [first, again]) {
      assert.equal(run.metrics.agyStarts, 1);
      assert.equal(run.metrics.agyReuses, 0);
      assert.equal(run.metrics.planningCalls, 0);
      assert.equal(run.metrics.stages.find(s => s.source === 'gemini').toolCalls, 1);
    }
  }
});

test('a later delegated write in another App thread invalidates an execution ticket even after restoring identical bytes', windows, async t => {
  const { cwd, start, task } = fixture(t);
  const first = await start(task);
  const after = snapshot(cwd);
  const delegated = { mode: 'delegate', action: 'execute', cwd, goal: 'write', authorized: true,
    allowedPaths: ['other.txt'], baseline: after };
  assert.equal((await start(delegated, { CODEX_THREAD_ID: randomUUID() })).status, 'completed');
  fs.unlinkSync(path.join(cwd, 'other.txt'));
  assert.deepEqual(snapshot(cwd), after);
  assert.equal((await start({ ...task, resume: { ...first.continuation, ...reply } })).reason, 'superseded_write');
});

async function reaped(records) {
  const pids = records.filter(r => r.kind === 'input').flatMap(r => [r.worker, r.agy, r.child].filter(Boolean));
  assert.ok(pids.length);
  await until(() => pids.every(pid => !alive(pid)));
}

test('a mismatched conversation at handoff stops without retrying the write', windows, async t => {
  const fx = fixture(t);
  const proposal = await fx.start(planFor(fx.task));
  const result = await fx.start(handoff(fx.task, proposal), { FAULT: 'changed' });
  assert.equal(result.status, 'failed', result.reason);
  assert.equal(result.reason, 'missing_or_changed_session');
  assert.equal(result.continuation, undefined);
  assert.equal(fx.records().length, 2);
  await reaped(fx.records());
});

test('separate invocations never share a process even in the same App turn and directory', windows, async t => {
  const { task, cwd, start, records } = fixture(t);
  const turn = randomUUID();
  const first = await start(task, { SESSION: 'task-a' }, turn);
  assert.equal(first.status, 'completed');
  await reaped(records());
  fs.unlinkSync(path.join(cwd, 'hello.txt'));
  const second = await start(task, { SESSION: 'task-b' }, turn);
  assert.equal(second.status, 'completed');
  assert.notEqual(first.workflowId, second.workflowId);
  assert.notEqual(first.sessionId, second.sessionId);
  assert.equal(new Set(records().map(r => r.agy)).size, 2);
  assert.equal(new Set(records().map(r => r.worker)).size, 2);
  await reaped(records());
});

test('delegate and collaborative IPC apply the proxy mode per AGY launch without exposing credentials', windows, async t => {
  const { task, start } = fixture(t);
  const read = { cwd: task.cwd, mode: 'delegate', action: 'analyze', goal: 'Inspect' };
  const launch = async (input, port, mode = 'system') => {
    const result = await start(input, { AGENT_TOOLBOX_PROXY_MODE: mode, FIXTURE_PROXY: String(port),
      HTTPS_PROXY: 'http://old.invalid:123', NO_PROXY: 'local' });
    assert.doesNotMatch(JSON.stringify(result), /fixture:secret|proxy\.invalid|old\.invalid/);
    assert.equal(result.status, input.action === 'plan' ? 'planned' : 'completed', result.reason);
    return result;
  };
  await launch(read, 8111);
  const plan = planFor(task);
  const proposal = await launch(plan, 8222);
  const followup = await launch({ ...plan, resume: { ...proposal.continuation, ...reply } }, 8333, 'inherit');
  const done = await launch(handoff(task, followup), 8444);
  assert.equal(done.sessionId, proposal.sessionId);
});

test('both Worker transports reconcile declared exits before redacting checks and diagnostics', windows, async t => {
  for (const mode of ['delegate', 'collaborate']) {
    for (const scenario of ['wrong', 'retry', 'missing', 'collision', 'unrelated']) {
      const fx = fixture(t);
      const command = 'node custom.mjs --proxy=http://fixture:secret@proxy.invalid:8123';
      const task = { ...fx.task, mode, checks: [command], allowedPaths: ['hello.txt', 'other.txt'] };
      const run = fx.begin(task, { AGENT_TOOLBOX_PROXY_MODE: 'system', FIXTURE_PROXY: '8123',
        NO_PROXY: 'local', GATE_CASE: scenario });
      const { result } = await run.finished;
      const card = fx.progress(run);
      const view = summary(result);
      assert.doesNotMatch(JSON.stringify([result, card, view]), /fixture:secret|proxy\.invalid/);
      const passed = ['retry', 'unrelated'].includes(scenario);
      assert.equal(result.status, passed ? 'completed' : 'failed', JSON.stringify(view));
      assert.equal(fx.records().length, 1);
      if (!passed) {
        assert.equal(result.reason, 'checks_not_passed');
        assert.equal(result.continuation, undefined);
        assert.match(view.issues[0], /Check #1/);
        assert.ok(!card.recent.some(row => row.text.includes('全部通过')));
      }
      if (scenario === 'wrong') {
        assert.deepEqual(view.observedChecks, [{ gate: 1, failed: true, exitCode: 7 }]);
        assert.match(view.issues[0], /reported exit 0, observed exit 7/);
        assert.equal(card.checks.gaps, 1);
      } else if (scenario === 'retry') {
        assert.deepEqual(view.checks.map(check => check.exitCode), [7, 0]);
        assert.deepEqual(result.observedChecks.map(check => check.exitCode), [7, 0]);
        assert.equal(result.testReportGap, undefined);
      } else if (scenario === 'unrelated') {
        assert.deepEqual(view.testReportGap, { observed: 2, reported: 1 });
      }
      if (scenario !== 'missing') assert.equal(view.checks[0].command, 'node custom.mjs --proxy=[proxy]');
    }
  }
});

test('both Worker transports distinguish provider throttling from ordinary diagnostic text', windows, async t => {
  for (const delegated of [false, true]) {
    const { task, start, records } = fixture(t);
    const input = delegated ? { cwd: task.cwd, mode: 'delegate', action: 'analyze', goal: 'Inspect' } : task;
    const normal = await start(input, { FAULT: 'diagnostic' });
    assert.equal(normal.status, 'completed', JSON.stringify(normal));
    const next = delegated ? input : { ...input, resume: { ...normal.continuation, ...reply } };
    const limited = await start(next, { FAULT: 'http429' });
    assert.equal(limited.status, 'model_at_capacity', JSON.stringify(limited));
    assert.equal(limited.continuation, undefined);
    assert.equal(limited.pause, undefined);
    assert.equal(records().filter(r => r.kind === 'input').length, 2);
    await reaped(records());
  }
});

test('a slow clean AGY exit still earns a ticket after both processes close', windows, async t => {
  const { task, begin, records, progress } = fixture(t);
  const run = begin(task, { FAULT: 'slow-exit', DESCENDANT: '1' });
  await until(() => records().some(row => row.kind === 'closing'));
  const { result } = await run.finished;
  assert.equal(result.status, 'completed', result.reason);
  assert.equal(result.worker.exitCode, 0);
  assert.equal(result.worker.code, 0);
  assert.ok(result.continuation);
  assert.ok(progress(run).recent.some(row => row.text === '等待 Gemini 退出'));
  assert.deepEqual(records().map(row => row.kind), ['input', 'closing']);
  await reaped(records());
});

test('a stalled AGY shutdown remains cancellable and cannot publish a ticket', windows, async t => {
  const { task, begin, records, progress, env } = fixture(t);
  const run = begin(task, { FAULT: 'stuck', DESCENDANT: '1' });
  await until(() => records().some(row => row.kind === 'closing'));
  await until(() => progress(run)?.phase === '等待 Gemini 退出');
  assert.equal(progress(run).status, 'running');
  run.cancel();
  const { result } = await run.finished;
  assert.equal(result.status, 'cancelled');
  assert.equal(progress(run).status, 'cancelled');
  assert.equal(result.pause, undefined);
  assert.equal(result.continuation, undefined);
  assert.deepEqual(result.changedFiles, ['hello.txt']);
  await reaped(records());
  assert.ok(!fs.readdirSync(env.TMP, { recursive: true }).some(file => file.endsWith('.lock')));
});

test('uncertain writes, malformed or duplicate results, capacity and failed shutdown cannot issue tickets or replay', windows, async t => {
  for (const fault of ['partial', 'broken', 'duplicate', 'capacity', 'shutdown']) {
    const { task, start, records } = fixture(t);
    const result = await start(task, { FAULT: fault, DESCENDANT: '1' });
    assert.equal(result.status, fault === 'capacity' ? 'model_at_capacity' : 'failed', JSON.stringify({ fault, result }));
    if (fault === 'shutdown') {
      assert.equal(result.stage, 'shutdown');
      assert.match(result.reason, /shutdown failed \(7\)/);
    }
    assert.equal(result.continuation, undefined, fault);
    assert.equal(result.pause, undefined, fault);
    assert.deepEqual(result.changedFiles, ['hello.txt']);
    const writes = records().filter(r => r.kind === 'input');
    assert.equal(writes.length, 1, fault);
    assert.equal(result.metrics.agyStarts, 1, fault);
    assert.equal(result.metrics.agyReuses, 0, fault);
    assert.equal(new Set(writes.map(r => r.agy)).size, 1);
    await reaped(writes);
  }
});

test('cancelling one planning task leaves a separate task alive', windows, async t => {
  const a = fixture(t), b = fixture(t);
  const left = a.begin(planFor(a.task), { FAULT: 'busy', DESCENDANT: '1' });
  const right = b.begin(b.task, { FAULT: 'busy', DESCENDANT: '1' });
  await until(() => a.records().length && b.records().length);
  left.cancel();
  assert.equal((await left.finished).result.status, 'cancelled');
  await reaped(a.records());
  assert.ok(alive(b.records()[0].agy));
  right.cancel();
  assert.equal((await right.finished).result.status, 'cancelled');
  await reaped(b.records());
});

async function disconnectDuring(t, fault, phase) {
  const { task, env, thread, records } = fixture(t);
  const child = spawn(process.execPath, [cli, '--desktop', '--codex-turn', thread, randomUUID()], {
    cwd: task.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
    env: { ...env, FAULT: fault, DESCENDANT: '1' }
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  const done = new Promise(resolve => child.once('exit', resolve));
  const drained = finished(child.stdout);
  child.stdin.end(JSON.stringify(task));
  await until(() => records().some(r => r.kind === phase));
  child.disconnect();
  assert.equal(await done, 1, stdout);
  await drained;
  const result = JSON.parse(stdout);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.pause, undefined);
  assert.equal(result.continuation, undefined);
  await reaped(records());
}

test('desktop IPC disconnect during execution cancels the entire bound process tree', windows,
  t => disconnectDuring(t, 'busy', 'input'));

test('desktop IPC disconnect releases a Worker waiting for AGY shutdown', windows,
  t => disconnectDuring(t, 'stuck', 'closing'));

test('an edit during AGY shutdown invalidates the handoff before a ticket is created', windows, async t => {
  const { task, start, records } = fixture(t);
  const result = await start(task, { FAULT: 'late-write' });
  assert.equal(result.reason, 'workspace_changed');
  assert.equal(result.pause, undefined);
  await reaped(records());
});

test('private IPC rejects pipelining, session, directory, settings and permission changes before a second dispatch', windows, async t => {
  for (const change of ['concurrent', 'cwd', 'readOnly', 'session', 'settings', 'round', 'downgrade']) {
    const { task, thread, records, env } = fixture(t);
    const child = spawn(process.execPath, [internal, '--codex-turn', thread, randomUUID()], {
      cwd: task.cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...env, CODEX_GEMINI_CHILD: 'worker', FAULT: change === 'concurrent' ? 'busy' : '' }
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const done = once(child, 'close');
    const first = workerRequest(task, null, []);
    const replies = [];
    child.on('message', message => replies.push(message));
    child.send({ type: 'request', request: first, round: 1 });
    if (change === 'concurrent') await until(() => records().length > 0);
    else {
      await until(() => replies.some(r => r.type !== 'activity'));
      assert.equal(replies.at(-1).type, 'result', JSON.stringify(replies));
      assert.equal(replies.at(-1).result.exitCode, undefined);
    }
    const request = workerRequest(task, 'gemini-id', [], 'continue');
    if (change === 'cwd') request.cwd = path.dirname(task.cwd);
    if (change === 'readOnly') request.readOnly = true;
    if (change === 'session') request.sessionId = 'another';
    if (change === 'settings') request.denyRules = [];
    if (change === 'downgrade') {
      const dir = fs.readdirSync(env.TMP).find(f => f.startsWith('agent-toolbox-worker-'));
      const file = fs.readdirSync(path.join(env.TMP, dir)).find(f => f.endsWith('.write'));
      fs.unlinkSync(path.join(env.TMP, dir, file));
    }
    child.send({ type: 'request', request, round: change === 'round' ? 3 : 2 });
    assert.equal((await done)[0], 1, change);
    assert.equal(replies.at(-1).type, 'failure', change);
    assert.equal(records().length, 1);
    await reaped(records());
    assert.ok(!fs.readdirSync(env.TMP, { recursive: true }).some(file => file.endsWith('.lock')));
  }
});
