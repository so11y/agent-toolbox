import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PassThrough } from 'node:stream';
import { runWorkflow } from '../scripts/workflow.mjs';
import { workerRequest } from '../scripts/gemini.mjs';
import { runWorkerOnce } from '../scripts/worker-client.mjs';
import { snapshot, launch, workspace, summary } from '../scripts/desktop.mjs';
import { buildGeminiInvocation } from '../worker/gemini-adapter.mjs';
import { parseRequest } from '../scripts/contracts.mjs';
import { isCapacityError, isModelAtCapacityText } from '../scripts/provider-status.mjs';
import { allowed } from '../scripts/workspace.mjs';
import { windows } from '../../../tests/windows-worker-fixture.mjs';

const cli = fileURLToPath(new URL('../scripts/workflow.mjs', import.meta.url));
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow pauses '));
test.after(() => {
  assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
  fs.rmSync(directory, { recursive: true, force: true });
});
const appThread = randomUUID();

const report = { checks: [{ command: 'node test.mjs', exitCode: 0 }] };
const completed = { ok: true, exitCode: 0, outcome: 'completed', sessionId: 'gemini-one', usage: { total_tokens: 20 } };
function project(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow git '));
  t.after(() => {
    assert.equal(path.dirname(cwd), path.resolve(os.tmpdir()));
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true, stdio: 'pipe' });
  const write = (file, text) => fs.writeFileSync(path.join(cwd, file), text);
  git('init', '-q');
  fs.mkdirSync(path.join(cwd, 'src'));
  write('src/file.txt', 'original');
  write('user.txt', 'original');
  git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base');
  write('user.txt', 'staged');
  git('add', 'user.txt');
  write('user.txt', 'unstaged');
  write('notes 中文.txt', 'private work');
  const task = { mode: 'collaborate', action: 'execute', authorized: true, cwd, goal: 'Fix empty keys', decisions: [], allowedPaths: ['src'],
    excludedPaths: ['src/private'], acceptance: ['keep keys'], checks: [], baseline: snapshot(cwd) };
  return { cwd, task, write, git };
}

test('Windows planning rejects case aliases of exclusions, baseline work and junctions', windows, t => {
  const { task, cwd } = project(t);
  task.allowedPaths = ['.'];
  fs.symlinkSync(path.join(cwd, 'src'), path.join(cwd, 'alias'), 'junction');
  for (const file of ['src/Private/key', 'User.TXT', '.Git/config', 'src/../notes', 'alias/file.txt']) {
    assert.equal(allowed(task, file), false, file);
  }
  assert.equal(allowed(task, 'src/private-copy/key'), true);
});

test('project skill discovery includes rules for planned subdirectories without passing extra write roots', t => {
  const { task, cwd, write } = project(t);
  const skill = path.join(cwd, 'src/.agents/skills/parser-skill');
  fs.mkdirSync(skill, { recursive: true });
  write('src/.agents/skills/parser-skill/SKILL.md', 'check duplicate keys');
  write('src/AGENTS.md', 'Use the `parser-skill` before editing.');
  const request = workerRequest(task);
  assert.ok(request.prompt.includes('parser-skill/SKILL.md'));
  assert.ok(request.denyRules.some(rule => rule.includes('workflow')));
  assert.equal(request.addDir, undefined);
});

test('named skills reach all briefs without granting new workspaces or permitting delegation', async t => {
  const { cwd, task, write } = project(t);
  const file = '.agents/skills/fixture-skill/SKILL.md';
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  write(file, 'PRIVATE SKILL TEXT');
  const requiredSkills = ['fixture-skill', 'fixture-skill'];
  const read = { cwd, goal: 'Inspect', mode: 'delegate', action: 'analyze', requiredSkills };
  const { checks, ...scope } = task;
  for (const input of [read, { ...read, action: 'review' }, { ...scope, action: 'plan', requiredSkills },
    { ...task, requiredSkills }, { ...task, mode: 'delegate', requiredSkills }]) {
    const request = workerRequest(parseRequest(input).task);
    const context = JSON.parse(request.prompt.split('\n').at(-1));
    assert.deepEqual(context.skills, [path.join(cwd, file).replaceAll('\\', '/')]);
    assert.deepEqual(request.skillFiles, context.skills);
    assert.match(request.prompt, /SKILL.md with read_file/);
    assert.doesNotMatch(request.prompt, /PRIVATE SKILL TEXT/);
    assert.equal(request.addDir, undefined);
  }
  const deps = mockGemini();
  for (const name of ['unknown-fixture', '../other', 'codex-gemini-workflow']) {
    const result = await runWorkflow({ ...read, requiredSkills: [name] }, deps);
    assert.equal(result.status, 'failed');
  }
  assert.equal(deps.calls.length, 0);
  write('AGENTS.md', 'Use `fixture-skill`.');
  const omitted = await runWorkflow(read, deps);
  assert.equal(omitted.reason, 'skill_read_unverified');
  assert.deepEqual(omitted.skillReads, [{ name: 'fixture-skill', status: 'unverified' }]);
  const resume = { ...omitted.continuation, message: 'continue' };
  assert.equal((await runWorkflow({ ...read, requiredSkills: [], resume }, deps)).reason, 'stale_continuation');
  assert.equal(deps.calls.length, 1);
});

test('shared AGENTS text is read once per request but same-name skills still resolve locally', t => {
  const { task, cwd, write } = project(t);
  const paths = ['src/a', 'src/b'];
  const skill = '.agents/skills/workflow-fixture/SKILL.md';
  for (const dir of paths) {
    fs.mkdirSync(path.dirname(path.join(cwd, dir, skill)), { recursive: true });
    write(dir + '/' + skill, 'local rules');
  }
  write('AGENTS.md', 'Use `workflow-fixture`.');
  const read = t.mock.method(fs, 'readFileSync');
  const discover = () => JSON.parse(workerRequest({ ...task, paths }).prompt.split('\n').at(-1)).skills;
  assert.deepEqual(discover(), paths.map(dir => path.join(cwd, dir, skill).replaceAll('\\', '/')));
  const reads = () => read.mock.calls.filter(call => call.arguments[0] === path.join(cwd, 'AGENTS.md')).length;
  assert.equal(reads(), 1);
  write('AGENTS.md', 'No additional skills.');
  assert.deepEqual(discover(), []);
  assert.equal(reads(), 2);
});

test('capacity diagnostics recognize provider codes without treating file paths or timings as limits', () => {
  for (const text of ['RATE_LIMIT_EXCEEDED', 'HTTP/2 429', 'Your quota is exhausted', 'RESOURCE_EXHAUSTED']) {
    assert.ok(isModelAtCapacityText(text), text);
  }
  for (const text of ['429 ms', 'quota remaining: 12', 'loaded C:/work/quota/config']) {
    assert.equal(isModelAtCapacityText(text), false, text);
  }
  assert.ok(isCapacityError('usage limit'));
  assert.equal(isCapacityError('ENOENT: C:/work/quota/config'), false);
});

test('downstream roots cannot overlap, bypass dirty files, expand read-only tasks or take a busy repo', async t => {
  const a = project(t), b = project(t);
  const extra = workspace(b.cwd, ['.']);
  const task = { ...a.task, mode: 'delegate', action: 'execute', additionalWorkspaces: [extra] };
  for (const additionalWorkspaces of [[extra, extra], [workspace(a.cwd, ['.'])], [{ ...extra, allowedPaths: ['../'] }],
    [{ ...extra, cwd: a.cwd }], [{ ...extra, allowedPaths: [] }]]) {
    assert.throws(() => parseRequest({ ...task, additionalWorkspaces }));
  }
  assert.throws(() => parseRequest({ ...task, addDir: [b.cwd] }));
  assert.throws(() => parseRequest({ mode: 'delegate', action: 'analyze', goal: 'read', cwd: a.cwd, additionalWorkspaces: [extra] }));
  assert.equal(allowed(task, path.join(extra.cwd, 'user.txt')), false);
  const file = extra.cwd.replaceAll('\\', '/') + '/src/file.txt';
  const deps = mockGemini(async request => {
    assert.deepEqual(request.addDir, [extra.cwd]);
    const concurrent = await runWorkflow({ ...b.task, mode: 'delegate', action: 'execute' }, mockGemini());
    assert.equal(concurrent.reason, 'workspace_busy');
    b.write('src/file.txt', 'first');
    a.write('src/file.txt', 'first');
  });
  const first = await runWorkflow(task, deps);
  assert.equal(first.status, 'completed', first.reason);
  assert.deepEqual(first.changedFiles, ['src/file.txt', file]);
  const next = await runWorkflow({ ...b.task, baseline: snapshot(b.cwd), mode: 'delegate', action: 'execute' }, mockGemini());
  assert.equal(next.status, 'completed');
  const resumed = await runWorkflow({ ...task, resume: { ...first.continuation, message: 'continue' } }, mockGemini());
  assert.equal(resumed.reason, 'superseded_write');
  const stale = mockGemini();
  assert.equal((await runWorkflow(task, stale)).reason, 'baseline_changed');
  assert.equal(stale.calls.length, 0);
});

const delegated = { status: 'completed', message: 'Gemini response', questions: [], checks: [] };

function mockGemini(handle) {
  const calls = [], events = [];
  let sdkCalls = 0;
  return {
    threadId: appThread, turnId: randomUUID(), directory, calls, events,
    codex: { startThread() { sdkCalls++; throw new Error('Unexpected SDK call'); } },
    get sdkCalls() { return sdkCalls; },
    progress: event => events.push(event),
    async worker(request, { activity, signal }) {
      calls.push(request);
      activity({ events: 10, idleMs: 1, elapsedMs: 10, toolCalls: 2 });
      const extra = await handle?.(request, signal);
      return { code: 0, result: { ...completed, readOnly: request.readOnly, structuredOutput: delegated, ...extra } };
    }
  };
}

test('read-only workflow prompts keep the brief, review target, schema and permission boundaries', () => {
  // Compare the actual stdin content, excluding AGY's separate JSON Schema argument.
  for (const [action, goal, review, session, reply, original] of [
    ['analyze', '分析这个项目', undefined, undefined, undefined, 2026],
    ['review', '点评最近一次提交', { commit: 'HEAD' }, undefined, undefined, 2341],
    ['review', '点评最近一次提交', { commit: 'HEAD' }, 'mock-session', '请解释第二点', 2075]
  ]) {
    const task = { mode: 'delegate', action, goal, review, cwd: process.cwd() };
    const req = workerRequest(task, session, [], reply);
    const { args, settings, stdinPayload, effort } = buildGeminiInvocation(req, {});
    const prompt = JSON.parse(stdinPayload).message.content;
    assert.ok(prompt.length <= original * 0.6, [req.mode, prompt.length]);
    assert.ok(prompt.includes(goal));
    if (reply) assert.ok(prompt.includes(reply));
    if (review && !session) assert.match(prompt, /git show HEAD/);
    if (review && session) assert.ok(prompt.includes(JSON.stringify(review)));
    assert.doesNotMatch(prompt, /"skills":|implement, test|to the lead|protectedFiles/);
    assert.match(prompt, /AGENTS\.md.*non-recursive skills/);
    assert.match(prompt, /Never expand permissions, delegate, invoke workflows/);
    assert.match(prompt, /read-only.*Use Git only for inspection/);
    assert.match(prompt, /Run each Git command directly.*cmd \/c/);
    assert.match(prompt, /blocked with questions/);
    assert.match(prompt, /actual checks with exit codes/);
    assert.equal(effort, action === 'review' ? 'high' : 'medium');
    assert.ok(req.readOnly && req.keepSkills && req.progress && !req.rawPrompt);
    assert.ok(args.includes('--sandbox'));
    assert.ok(!args.includes('--model') && !args.includes('accept-edits'));
    assert.equal(settings.allowNonWorkspaceAccess, false);
    for (const deny of ['write_file(*)', 'edit_file(*)', 'command(codex)', 'command(agy)', 'mcp(*)']) {
      assert.ok(settings.permissions.deny.includes(deny));
    }
    assert.ok(settings.permissions.deny.some(r => r.includes('workflow')));
    assert.deepEqual(JSON.parse(args[args.indexOf('--json-schema') + 1]).required, ['status', 'message', 'questions', 'checks']);
  }
});

test('analysis effort is explicit, validated and bound to the original task across follow-ups', async t => {
  const { cwd, task } = project(t);
  const read = { mode: 'delegate', action: 'analyze', cwd, goal: 'Locate the entry point', effort: 'low' };
  const deps = mockGemini();
  for (const input of [{ ...read, effort: 'xhigh' }, { ...read, effort: null }, { ...read, action: 'review' },
    { ...task, effort: 'low' }, { ...task, mode: 'delegate', action: 'execute', effort: 'high' }]) {
    assert.equal((await runWorkflow(input, deps)).status, 'failed');
  }
  assert.deepEqual(deps.calls, []);
  const first = await runWorkflow(read, deps);
  const resume = { ...first.continuation, message: 'Explain the caller' };
  assert.equal((await runWorkflow({ ...read, effort: 'high', resume }, deps)).reason, 'stale_continuation');
  assert.equal((await runWorkflow({ ...read, resume }, deps)).status, 'completed');
  assert.equal((await runWorkflow({ ...read, effort: 'high' }, deps)).status, 'completed');
  assert.deepEqual(deps.calls.map(req => buildGeminiInvocation(req, {}).effort), ['low', 'low', 'high']);
  for (const mode of ['delegate', 'collaborate']) {
    for (const session of [undefined, 'original']) {
      const req = workerRequest({ ...task, mode, action: 'execute' }, session);
      const { args, effort, stdinPrompt } = buildGeminiInvocation(req, {});
      assert.equal(effort, null);
      assert.ok(!args.includes('--effort') && !args.includes('--model'));
      assert.ok(args.includes('accept-edits'));
      assert.match(stdinPrompt, /No test gate/);
      assert.doesNotMatch(stdinPrompt, /implement, test|Self-check before finishing/);
      assert.ok(stdinPrompt.includes(task.goal));
    }
  }
});

test('delegate analyze and commit review remain read-only on follow-up and never call the SDK', async t => {
  const { cwd } = project(t);
  for (const action of ['analyze', 'review']) {
    const review = action === 'review' ? { commit: 'HEAD' } : undefined;
    const task = { mode: 'delegate', action, cwd, goal: 'Investigate this project', ...(review && { review }) };
    const deps = mockGemini();
    const first = await runWorkflow(task, deps);
    assert.equal(first.status, 'completed', JSON.stringify(first));
    assert.equal(first.pause, undefined);
    assert.equal(first.message, delegated.message);
    assert.equal(first.action, action);
    assert.equal(first.mode, 'delegate');
    assert.deepEqual(deps.calls[0].review, review);
    const resume = { ...first.continuation, message: 'Explain that conclusion' };
    const request = { ...task, action: 'resume', resume };
    delete request.mode;
    const next = await runWorkflow(request, deps);
    assert.equal(next.status, 'completed', JSON.stringify(next));
    assert.equal(next.roundsUsed, 2);
    assert.equal(next.workflowId, first.workflowId);
    assert.deepEqual(deps.calls.map(c => c.mode), [action, 'resume']);
    assert.equal(deps.calls[1].sessionId, first.sessionId);
    assert.ok(deps.calls[1].prompt.includes(resume.message));
    for (const req of deps.calls) {
      assert.equal(req.workflowMode, 'delegate');
      assert.equal(req.readOnly, true);
      assert.equal(req.rawPrompt, false);
      assert.equal(req.keepSkills, true);
      assert.ok(JSON.parse(req.outputSchema).required.includes('message'));
    }
    assert.equal((await runWorkflow(request, deps)).reason, 'stale_continuation');
    assert.equal(deps.sdkCalls, 0);
    assert.equal(deps.events.some(e => e.source === 'codex-sdk'), false);
    assert.ok(!('sdk' in next.usage));
    const raw = fs.readFileSync(path.join(directory, next.continuation.checkpoint + '.json'), 'utf8');
    for (const text of [task.goal, resume.message, delegated.message, 'user.txt']) assert.ok(!raw.includes(text));
  }
});

test('read-only handoff blocks late workspace drift without scheduling another provider', async t => {
  const { cwd, write } = project(t);
  const task = { cwd, mode: 'delegate', action: 'analyze', goal: 'Inspect this project' };
  const deps = mockGemini();
  deps.progress = event => {
    if (event.stage === 'inspect' && event.type === 'stage_completed') write('user.txt', 'changed after inspection');
  };
  const result = await runWorkflow(task, deps);
  assert.equal(result.reason, 'workspace_changed');
  assert.deepEqual(result.changedFiles, ['user.txt']);
  assert.equal(result.continuation, undefined);
  assert.equal(deps.calls.length, 1);
  assert.equal(deps.sdkCalls, 0);
});

test('delegate execute relays questions and replies with the same authorization, no review or automatic repair', async t => {
  const { cwd, task: { baseline }, write } = project(t);
  const task = { mode: 'delegate', action: 'execute', authorized: true, cwd, goal: 'Implement it', baseline, allowedPaths: ['src'] };
  const questions = ['Which public API should remain?'];
  const deps = mockGemini(request => {
    if (request.mode === 'execute') {
      write('src/file.txt', 'partial');
      return { structuredOutput: { ...delegated, status: 'blocked', message: 'Need a decision', questions } };
    }
    write('src/file.txt', 'done');
    return { structuredOutput: { ...delegated, checks: report.checks } };
  });
  const first = await runWorkflow(task, deps);
  assert.equal(first.reason, 'decision_required', JSON.stringify(first));
  assert.deepEqual(first.questions, questions);
  assert.deepEqual(first.unresolved, questions);
  assert.equal(deps.events.at(-1).type, 'decision_required');
  assert.equal(deps.calls.length, 1);
  const resume = { ...first.continuation, message: 'Keep the API' };
  for (const changes of [{ allowedPaths: ['.'] }, { authorized: false }, { goal: 'different' },
    { mode: 'collaborate' }, { resume: { ...resume, sessionId: 'different' } }]) {
    const result = await runWorkflow({ ...task, resume, ...changes }, deps);
    assert.ok(['blocked', 'failed'].includes(result.status));
  }
  assert.equal(deps.calls.length, 1);
  const second = await runWorkflow({ ...task, action: 'resume', resume }, deps);
  assert.equal(second.status, 'completed', JSON.stringify(second));
  assert.deepEqual(second.changedFiles, ['src/file.txt']);
  assert.deepEqual(second.checks, report.checks);
  assert.equal(second.message, delegated.message);
  assert.deepEqual(deps.calls.map(r => r.mode), ['execute', 'resume']);
  assert.ok(deps.calls.every(r => !r.readOnly && r.workflowMode === 'delegate'));
  assert.equal(deps.sdkCalls, 0);
  assert.equal(second.evidence, undefined);
  assert.equal(deps.events.at(-1).type, 'completed');
});

test('invalid routes, unbound sessions, forged mode changes and read-only upgrades cannot dispatch', async t => {
  const { cwd, task } = project(t);
  const deps = mockGemini();
  const read = { mode: 'delegate', action: 'analyze', cwd, goal: task.goal };
  for (const input of [{ ...task, mode: null }, { ...task, action: null }, { cwd }, { ...read, goal: ' ' }, { ...read, action: 'resume', sessionId: 's' },
    { ...read, mode: 'collaborate' }, { ...read, mode: 'other' }, { ...read, action: 'execute' },
    { ...read, readOnly: false }, { ...read, action: 'review', review: { commit: 'HEAD', base: 'main' } },
    { ...read, action: 'review', review: { commit: '--all' } }]) {
    assert.equal((await runWorkflow(input, deps)).status, 'failed');
  }
  assert.deepEqual(deps.calls, []);
  const first = await runWorkflow(read, deps);
  const resume = { ...first.continuation, message: 'Continue' };
  const write = { ...task, action: 'resume', mode: 'delegate' };
  const collab = await runWorkflow({ ...task, action: 'execute', mode: 'collaborate' }, mockGemini());
  for (const input of [{ ...write, resume }, { ...write, resume: { ...resume, taskAction: 'execute' } },
    { ...task, resume: { ...first.continuation, mode: 'collaborate', taskAction: 'execute', feedback: [{}] } },
    { ...write, resume: { ...collab.continuation, mode: 'delegate', message: 'go' } },
    { ...read, resume: { ...first.continuation, action: 'accept' } }]) {
    assert.ok(['blocked', 'failed'].includes((await runWorkflow(input, deps)).status));
  }
  assert.equal(deps.calls.length, 1);
  assert.equal(deps.sdkCalls, 0);
  assert.equal((await runWorkflow({ ...read, resume: { ...first.continuation, action: 'cancel' } }, deps)).status, 'cancelled');
  assert.equal((await runWorkflow({ ...read, resume }, deps)).reason, 'stale_continuation');
  assert.equal(deps.calls.length, 1);
});

test('delegate checks the actual worktree, session, test outcomes, denials and capacity independently of Gemini', async t => {
  const { task, cwd, write } = project(t);
  const read = { mode: 'delegate', action: 'analyze', cwd, goal: task.goal };
  for (const [extra, status] of [
    [{ sessionId: null }, 'failed'], [{ readOnly: false }, 'failed'], [{ structuredOutput: {} }, 'failed'],
    [{ outcome: 'decision_required' }, 'failed'],
    [{ outcome: 'needs_review', structuredOutput: undefined, lastMessage: JSON.stringify(delegated) }, 'needs_review'],
    [{ deniedActions: ['edit'] }, 'needs_review'], [{ errors: ['quota exceeded'] }, 'model_at_capacity'],
  ]) {
    const deps = mockGemini(() => extra);
    const result = await runWorkflow(read, deps);
    assert.equal(result.status, status);
    if (status === 'needs_review') assert.equal(result.message, delegated.message);
    else assert.equal(result.continuation, undefined);
    assert.equal(deps.calls.length, 1);
    assert.equal(deps.sdkCalls, 0);
  }
  const first = await runWorkflow(read, mockGemini());
  write('src/file.txt', 'drift');
  const request = { ...read, resume: { ...first.continuation, message: 'more' } };
  const deps = mockGemini();
  assert.equal((await runWorkflow(request, deps)).reason, 'stale_continuation');
  assert.deepEqual(deps.calls, []);
  write('src/file.txt', 'original');
  const changed = await runWorkflow(read, mockGemini(() => { write('src/file.txt', 'unexpected'); }));
  assert.equal(changed.reason, 'scope_conflict');
  assert.deepEqual(changed.changedFiles, ['src/file.txt']);
  write('src/file.txt', 'original');
  const conflict = await runWorkflow({ ...task, mode: 'delegate', action: 'execute' },
    mockGemini(() => { write('user.txt', 'unexpected'); }));
  assert.equal(conflict.reason, 'scope_conflict');
  assert.equal(conflict.continuation, undefined);
});

test('delegate cancellation awaits cleanup and never issues a continuation for late success', async t => {
  const { task, write } = project(t);
  const controller = new AbortController();
  let exited = false;
  const deps = mockGemini(async (_, signal) => {
    write('src/file.txt', 'partial');
    controller.abort();
    assert.ok(signal.aborted);
    await new Promise(resolve => setImmediate(resolve));
    exited = true;
  });
  const result = await runWorkflow({ ...task, mode: 'delegate', action: 'execute' }, { ...deps, signal: controller.signal });
  assert.equal(result.status, 'cancelled');
  assert.equal(exited, true);
  assert.equal(result.continuation, undefined);
  assert.deepEqual(result.changedFiles, ['src/file.txt']);
  assert.equal(deps.calls.length, 1);
  assert.equal(deps.sdkCalls, 0);
  assert.equal(deps.events.at(-1).type, 'cancelled');
});

test('only the desktop launcher may start production providers and neither child can start a workflow', async t => {
  const { task } = project(t);
  const { runGemini: internal } = await import('../worker/run-gemini.mjs');
  await assert.rejects(internal({}), /Internal Worker/);
  assert.match((await runWorkflow(task, { progress() {} })).reason, /desktop workflow/);
  assert.throws(() => runWorkerOnce(task, {}), /desktop workflow/);
  const env = { ...process.env };
  delete env.CODEX_GEMINI_CHILD;
  const direct = spawnSync(process.execPath, [cli, '--codex-turn', appThread, randomUUID()], {
    env, input: '{}', encoding: 'utf8', windowsHide: true
  });
  assert.match(JSON.parse(direct.stdout).reason, /desktop.mjs/);
  assert.equal(JSON.parse(direct.stderr).type, 'failed');
  const old = process.env.CODEX_GEMINI_CHILD;
  try {
    for (const role of ['sdk', 'agy']) {
      process.env.CODEX_GEMINI_CHILD = role;
      assert.throws(() => launch({}, task), /Nested workflow/);
      await assert.rejects(internal({ dryRun: true }), /cannot delegate/);
      assert.match((await runWorkflow(task, mockGemini())).reason, /Nested workflow/);
    }
  } finally {
    if (old === undefined) delete process.env.CODEX_GEMINI_CHILD;
    else process.env.CODEX_GEMINI_CHILD = old;
  }
});

test('worker bridge passes desktop IDs only as arguments, streams progress and distinguishes exit status', async t => {
  const { task } = project(t);
  const file = path.join(task.cwd, 'mock worker.mjs');
  fs.writeFileSync(file, [
    "import fs from 'node:fs';",
    "console.error('progress');",
    "console.log(JSON.stringify({ args: process.argv.slice(2), input: JSON.parse(fs.readFileSync(0, 'utf8')) }));",
    "process.exitCode = 3;"
  ].join('\n'));
  const stderr = new PassThrough();
  const opts = { threadId: randomUUID(), turnId: randomUUID(), signal: new AbortController().signal, stderr };
  const response = await runWorkerOnce({ cwd: task.cwd, prompt: '中文' }, opts, file);
  assert.equal(response.code, 3);
  assert.equal(response.result.input.prompt, '中文');
  assert.deepEqual(response.result.args, ['--codex-turn', opts.threadId, opts.turnId]);
  assert.match(stderr.read().toString(), /progress/);
  assert.throws(() => launch({}, task), /metadata/);
  fs.writeFileSync(file, "console.log('not JSON')");
  await assert.rejects(runWorkerOnce(task, opts, file), /Invalid Worker JSON/);
});

const planFor = ({ checks, ...task }) => ({ ...task, action: 'plan' });
const handoff = (task, result) => ({ ...task, instructions: 'Keep empty keys in order', paths: ['src/file.txt'],
  resume: { ...result.continuation, action: 'execute' } });

test('direct App brief runs exactly once, requires no self-test or sign-off, and reports Git changes', async t => {
  const { task, write, git } = project(t);
  const deps = mockGemini(request => {
    assert.equal(request.readOnly, false);
    assert.equal(request.mode, 'execute');
    const { stdinPrompt } = buildGeminiInvocation(request);
    assert.match(stdinPrompt, /final Codex App brief/);
    assert.match(stdinPrompt, /No test gate/);
    assert.doesNotMatch(stdinPrompt, /implement, test|Self-check before finishing/);
    write('src/file.txt', 'staged');
    git('add', 'src/file.txt');
    write('src/file.txt', 'updated');
    write('src/new.txt', 'new');
  });
  const direct = { ...task, instructions: 'Keep the interface', acceptance: [] };
  delete direct.checks;
  const result = await runWorkflow(direct, deps);
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(result.changedFiles, ['src/file.txt', 'src/new.txt']);
  assert.deepEqual(result.checks, []);
  assert.equal(result.pause, undefined);
  assert.equal(result.message, delegated.message);
  assert.equal(deps.calls.length, 1);
  assert.equal(deps.sdkCalls, 0);
  assert.deepEqual(result.metrics.stages.map(s => s.stage), ['baseline', 'execute', 'inspect']);
  assert.ok(deps.events.every(e => ['gemini', 'workflow'].includes(e.source)));
  assert.equal(git('show', ':user.txt').toString(), 'staged');
});

test('the App can discuss a proposal repeatedly, then hand the same session its final brief exactly once', async t => {
  const { task, write } = project(t);
  const plan = planFor(task);
  const deps = mockGemini(req => {
    const invocation = buildGeminiInvocation(req);
    if (req.taskAction === 'plan') {
      assert.ok(req.readOnly);
      assert.ok(invocation.settings.permissions.deny.includes('write_file(*)'));
      assert.match(invocation.stdinPrompt, /Read-only joint planning/);
      assert.ok(!invocation.args.includes('accept-edits'));
    } else {
      assert.ok(!req.readOnly && invocation.args.includes('accept-edits'));
      assert.match(invocation.stdinPrompt, /Keep empty keys in order/);
      write('src/file.txt', 'implemented');
    }
  });
  let current = await runWorkflow(plan, deps);
  assert.equal(current.status, 'planned', current.reason);
  assert.deepEqual(current.changedFiles, []);
  assert.equal(current.metrics.planningCalls, 1);
  assert.equal(current.metrics.executionCalls, 0);
  const id = current.workflowId;
  for (let i = 0; i < 5; i++) {
    const resume = { ...current.continuation, message: 'Discuss ambiguity ' + i };
    current = await runWorkflow({ ...plan, resume }, deps);
    assert.equal(current.status, 'planned', current.reason);
    assert.ok(deps.calls.at(-1).prompt.includes(resume.message));
  }
  const request = handoff(task, current);
  const result = await runWorkflow(request, deps);
  assert.equal(result.status, 'completed', result.reason);
  assert.equal(result.workflowId, id);
  assert.equal(result.roundsUsed, 7);
  assert.deepEqual(deps.calls.map(c => c.readOnly), [true, true, true, true, true, true, false]);
  assert.ok(deps.calls.slice(1).every(c => c.mode === 'resume' && c.sessionId === current.sessionId));
  assert.equal(deps.sdkCalls, 0);
  assert.equal((await runWorkflow(request, deps)).reason, 'stale_continuation');
  const follow = { ...request, resume: { ...result.continuation, message: 'Continue' } };
  assert.equal((await runWorkflow({ ...follow, checks: ['changed'] }, deps)).reason, 'stale_continuation');
  assert.equal((await runWorkflow(follow, deps)).status, 'completed');
  assert.equal(fs.existsSync(path.join(directory, result.continuation.checkpoint + '.json')), false);
});

test('planning cannot write even inside scope, extend authorization, cross threads, or skip an open decision', async t => {
  const { task, write } = project(t);
  const plan = planFor(task);
  const unresolved = mockGemini(() => ({ structuredOutput: { ...delegated, status: 'blocked', questions: ['Which API?'] } }));
  const blocked = await runWorkflow(plan, unresolved);
  assert.equal((await runWorkflow(handoff(task, blocked), unresolved)).reason, 'plan_not_ready');
  assert.equal(unresolved.calls.length, 1);
  const deps = mockGemini();
  const ready = await runWorkflow({ ...plan, resume: { ...blocked.continuation, message: 'Keep the API' } }, deps);
  const input = handoff(task, ready);
  for (const change of [{ allowedPaths: ['.'] }, { excludedPaths: [] }, { goal: 'something else' },
    { instructions: undefined }, { authorized: false }, { mode: 'delegate' }, { decisions: ['different'] },
    { resume: { ...input.resume, sessionId: 'other' } }, { resume: { ...input.resume, action: 'accept' } }]) {
    assert.ok(['failed', 'blocked'].includes((await runWorkflow({ ...input, ...change }, deps)).status));
  }
  assert.equal((await runWorkflow(input, { ...deps, threadId: randomUUID() })).reason, 'stale_continuation');
  write('src/file.txt', 'drift');
  assert.equal((await runWorkflow(input, deps)).reason, 'stale_continuation');
  write('src/file.txt', 'original');
  assert.equal((await runWorkflow({ ...input, paths: ['src/private/x'] }, deps)).reason, 'scope_conflict');
  assert.equal(deps.calls.length, 1);
  const conflict = await runWorkflow(plan, mockGemini(() => { write('src/file.txt', 'illegal'); }));
  assert.equal(conflict.reason, 'scope_conflict');
  assert.equal(conflict.continuation, undefined);
});

test('only the declared gates are required and every reported attempt survives delivery', async t => {
  const { task } = project(t);
  const pass = { command: 'node test.mjs', exitCode: 0 }, fail = { ...pass, exitCode: 2 };
  for (const mode of ['collaborate', 'delegate']) {
    for (const [commands, checks, status] of [
      [[], [], 'completed'], [[], [pass], 'completed'], [[pass.command], [], 'failed'],
      [[pass.command], [fail], 'failed'], [[pass.command], [fail, pass], 'completed'],
      [[pass.command, 'node other.mjs'], [pass], 'failed']
    ]) {
      const deps = mockGemini(() => ({ structuredOutput: { ...delegated, checks } }));
      const result = await runWorkflow({ ...task, mode, checks: commands }, deps);
      assert.equal(result.status, status, result.reason);
      assert.deepEqual(result.checks, checks);
      assert.equal(deps.calls.length, 1);
      const { stdinPrompt } = buildGeminiInvocation(deps.calls[0]);
      assert.match(stdinPrompt, commands.length ? /Run only the exact test commands/ : /No test gate/);
      if (status === 'failed') {
        assert.equal(result.reason, 'checks_not_passed');
        assert.equal(result.continuation, undefined);
      }
    }
  }
});

test('planning checkpoints contain no brief and cannot be consumed twice or recovered after cancellation', async t => {
  const { task } = project(t);
  const plan = planFor(task), deps = mockGemini();
  const result = await runWorkflow(plan, deps);
  const file = path.join(directory, result.continuation.checkpoint + '.json');
  const raw = fs.readFileSync(file, 'utf8');
  for (const text of [task.goal, task.cwd, 'user.txt', delegated.message, 'total_tokens']) assert.ok(!raw.includes(text));
  const request = { ...plan, resume: { ...result.continuation, message: 'Why?' } };
  const pair = await Promise.all([runWorkflow(request, deps), runWorkflow(request, deps)]);
  assert.deepEqual(pair.map(r => r.status).sort(), ['blocked', 'planned']);
  const next = pair.find(r => r.status === 'planned');
  const cancel = { ...plan, resume: { ...next.continuation, action: 'cancel' } };
  assert.equal((await runWorkflow(cancel, deps)).status, 'cancelled');
  assert.equal((await runWorkflow(handoff(task, next), deps)).reason, 'stale_continuation');
  assert.equal(deps.calls.length, 2);
  assert.equal(fs.existsSync(file), false);
});

test('an interrupted resume consumes only the validated ticket and never dispatches', async t => {
  const { task } = project(t);
  const { continuation: pause } = await runWorkflow(task, mockGemini());
  const request = { ...task, resume: { ...pause, message: 'continue' } };
  const deps = { ...mockGemini(), signal: AbortSignal.abort() };
  await runWorkflow({ ...request, goal: 'wrong task' }, deps);
  assert.ok(fs.existsSync(path.join(directory, pause.checkpoint + '.json')));
  assert.equal((await runWorkflow(request, deps)).status, 'cancelled');
  assert.equal((await runWorkflow(request, mockGemini())).reason, 'stale_continuation');
  assert.deepEqual(deps.calls, []);
});

test('checkpoint paths inside the repository or junctions into it are rejected', async t => {
  const { task, write } = project(t);
  const inside = path.join(task.cwd, 'checkpoints');
  const invalid = await runWorkflow(task, { ...mockGemini(), directory: inside });
  assert.equal(invalid.status, 'failed');
  assert.match(invalid.reason, /outside the Git workspace/);
  assert.equal(fs.existsSync(inside), false);
  const alias = path.join(directory, 'linked-' + randomUUID());
  fs.symlinkSync(task.cwd, alias, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const linked = await runWorkflow(task, { ...mockGemini(), directory: path.join(alias, 'checkpoints') });
    assert.match(linked.reason, /outside the Git workspace/);
    assert.equal(fs.existsSync(inside), false);
  } finally { fs.unlinkSync(alias); }
});

test('cancelling a pause consumes it and prevents all future work', async t => {
  const { task, write } = project(t);
  const first = await runWorkflow(task, mockGemini(() => { write('src/file.txt', 'partial'); }));
  write('src/later.txt', 'after pause');
  const deps = mockGemini();
  const stopped = await runWorkflow({ ...task, resume: { ...first.continuation, action: 'cancel' } }, deps);
  assert.equal(stopped.status, 'cancelled');
  assert.equal(stopped.abortedReason, 'user_interrupt');
  assert.deepEqual(stopped.changedFiles, ['src/file.txt', 'src/later.txt']);
  assert.equal(stopped.pause, undefined);
  const replay = await runWorkflow({ ...task, resume: { ...first.continuation, message: 'continue' } }, deps);
  assert.equal(replay.reason, 'stale_continuation');
  assert.deepEqual(deps.calls, []);
});

test('cancelling a pause still consumes it if the workspace is unavailable', async t => {
  const { task, cwd } = project(t);
  const first = await runWorkflow(task, mockGemini());
  fs.renameSync(path.join(cwd, '.git'), path.join(cwd, 'unavailable-git'));
  const deps = mockGemini();
  const result = await runWorkflow({ ...task, resume: { ...first.continuation, action: 'cancel' } }, deps);
  assert.equal(result.status, 'cancelled');
  assert.ok(result.unresolved.length);
  assert.equal(deps.events.at(-1).data.files, null);
  assert.equal(fs.existsSync(path.join(directory, first.continuation.checkpoint + '.json')), false);
  assert.deepEqual(deps.calls, []);
});

test('cross-process resume never replays an uncertain write even if Git saw no change', async t => {
  const { task } = project(t);
  const first = await runWorkflow(task, mockGemini());
  const request = { ...task, resume: { ...first.continuation, message: 'continue' } };
  const calls = path.join(directory, 'dispatch-' + randomUUID());
  const fixture = [
    "import fs from 'node:fs';",
    "import { runWorkflow } from " + JSON.stringify(pathToFileURL(cli).href) + ";",
    "const input = JSON.parse(fs.readFileSync(0, 'utf8'));",
    "const result = await runWorkflow(input, {",
    "  threadId: " + JSON.stringify(appThread) + ", turnId: " + JSON.stringify(randomUUID()) + ",",
    "  directory: " + JSON.stringify(directory) + ",",
    "  worker(request) { fs.appendFileSync(" + JSON.stringify(calls) + ", request.mode); process.exit(9); }",
    "});",
    "console.log(JSON.stringify(result));"
  ].join('\n');
  const run = () => spawnSync(process.execPath, ['--input-type=module', '--eval', fixture], {
    cwd: task.cwd, input: JSON.stringify(request), windowsHide: true, encoding: 'utf8'
  });
  const crashed = run();
  assert.equal(crashed.status, 9, crashed.stderr);
  const replay = run();
  assert.equal(JSON.parse(replay.stdout).reason, 'stale_continuation');
  assert.equal(fs.readFileSync(calls, 'utf8'), 'resume');
});

test('planning and execution share the same downstream constraints and protect both repositories', async t => {
  const a = project(t), b = project(t);
  const scope = workspace(b.cwd, ['src']);
  const task = { ...a.task, allowedPaths: [], additionalWorkspaces: [scope] };
  const plan = planFor(task);
  const target = scope.cwd.replaceAll('\\', '/') + '/src/file.txt';
  const deps = mockGemini(request => {
    assert.deepEqual(request.addDir, [scope.cwd]);
    const args = buildGeminiInvocation(request).args;
    assert.equal(args[args.indexOf('--add-dir') + 1], scope.cwd);
    if (!request.readOnly) b.write('src/file.txt', 'new value');
  });
  const proposal = await runWorkflow(plan, deps);
  const execute = { ...handoff(task, proposal), paths: [target] };
  assert.equal((await runWorkflow({ ...execute, additionalWorkspaces: [{ ...scope, allowedPaths: ['.'] }] }, deps)).reason,
    'stale_continuation');
  const done = await runWorkflow(execute, deps);
  assert.equal(done.status, 'completed', done.reason);
  assert.deepEqual(done.changedFiles, [target]);
  assert.deepEqual(snapshot(a.cwd), task.baseline);
  assert.deepEqual(deps.calls.map(c => c.readOnly), [true, false]);
});

test('terminal summaries keep failed checks, expose missing attempts and do not reveal tool arguments', async t => {
  const { task } = project(t);
  const deps = mockGemini();
  const failed = { command: 'node test.mjs', exitCode: 1 };
  const result = await runWorkflow(task, { ...deps, async worker(request, context) {
    for (const step of [1, 2, 2]) context.activity({ tool: 'test', step, status: 'failed', command: 'private' });
    const reply = await deps.worker(request, context);
    reply.result.structuredOutput = { ...delegated, status: 'failed', checks: [failed] };
    return reply;
  } });
  const view = summary(result);
  assert.equal(view.status, 'failed');
  assert.deepEqual(view.checks, [failed]);
  assert.deepEqual(view.testReportGap, { observed: 2, reported: 1 });
  assert.doesNotMatch(JSON.stringify([view, deps.events]), /private/);
});

test('a failed Git inspection preserves all valid attempts from the received report', async t => {
  const { cwd, task } = project(t);
  const checks = [{ command: 'npm test', exitCode: 3 }, { command: 'npm test', exitCode: 0 }];
  const deps = mockGemini(() => {
    fs.renameSync(path.join(cwd, '.git'), path.join(cwd, 'unavailable-git'));
    return { structuredOutput: { ...delegated, checks } };
  });
  const result = await runWorkflow({ ...task, checks: ['npm test'] }, deps);
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /git/i);
  assert.equal(result.continuation, undefined);
  assert.deepEqual(summary(result).checks, checks);
  assert.equal(deps.calls.length, 1);
});

test('a malformed report discloses valid rows without authorizing completion', async t => {
  const { task } = project(t);
  const attempt = { command: 'npm test', exitCode: 0 };
  for (const malformed of [
    { ...delegated, questions: ['invalid combination'], checks: [attempt] },
    JSON.stringify({ ...delegated, checks: [null, { command: 'private', exitCode: 'unknown' }, attempt] })
  ]) {
    const result = await runWorkflow({ ...task, checks: ['npm test'] },
      mockGemini(() => ({ structuredOutput: malformed })));
    assert.equal(result.status, 'failed');
    assert.equal(result.continuation, undefined);
    assert.deepEqual(summary(result).checks, [attempt]);
    assert.doesNotMatch(JSON.stringify(summary(result)), /private/);
  }
});

test('gate evidence follows the last attempt of that command, even with out-of-order updates', async t => {
  const { task } = project(t);
  const commands = ['npm test', 'run custom'];
  const checks = commands.map(command => ({ command, exitCode: 0 }));
  for (const failed of [true, false]) {
    const deps = mockGemini(() => ({ structuredOutput: { ...delegated, checks } }));
    const result = await runWorkflow({ ...task, checks: commands }, { ...deps, worker(request, context) {
      context.activity({ tool: 'test', step: 9, gate: 1, status: failed ? 'failed' : 'completed', exitCode: failed ? 2 : 0 });
      context.activity({ tool: 'test', step: 3, gate: 1, status: 'failed', exitCode: 1 });
      context.activity({ tool: 'test', step: 10, gate: 0, status: 'completed', exitCode: 0 });
      return deps.worker(request, context);
    } });
    assert.equal(result.status, failed ? 'failed' : 'completed');
    if (failed) assert.match(result.unresolved[0], /Check #2 reported exit 0, observed exit 2/);
    assert.deepEqual(result.testReportGap, { observed: 3, reported: 2 });
    assert.equal(deps.calls.length, 1);
    assert.equal(deps.sdkCalls, 0);
    assert.ok(!deps.events.some(event => 'gate' in event.data));
  }
});
