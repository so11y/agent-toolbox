import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PassThrough } from 'node:stream';
import { sdkOptions } from '../scripts/codex.mjs';
import { runWorkflow } from '../scripts/workflow.mjs';
import { workerRequest } from '../scripts/gemini.mjs';
import { runWorkerOnce } from '../scripts/worker-client.mjs';
import { snapshot, launch, workspace } from '../scripts/desktop.mjs';
import { buildGeminiInvocation } from '../worker/gemini-adapter.mjs';
import { parseRequest } from '../scripts/contracts.mjs';
import { isCapacityError, isModelAtCapacityText } from '../scripts/provider-status.mjs';
import { allowed, digest } from '../scripts/workspace.mjs';
import { alive, cancelled, started, until, windows, workerFixture } from '../../../tests/windows-worker-fixture.mjs';

const cli = fileURLToPath(new URL('../scripts/workflow.mjs', import.meta.url));
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow pauses '));
test.after(() => {
  assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
  fs.rmSync(directory, { recursive: true, force: true });
});
const appThread = randomUUID();
const finding = { location: 'src/file.txt:1', problem: 'empty input loses a key', expected: 'preserve it', verify: 'node test.mjs' };
const blocker = { question: 'Which public API?', reason: 'incompatible signatures', impact: 'clients' };
const plan = { status: 'ready', paths: ['src/file.txt'], steps: ['retain empty keys'], blockers: [] };
const report = { files: [], selfReview: 'checked duplicate keys',
  checks: [{ command: 'node test.mjs', exitCode: 0 }], blockers: [] };
const pass = { status: 'pass', inspectedFiles: ['src/file.txt'], findings: [], blockers: [],
  evidence: [{ criterion: 'keep keys', evidence: 'src/file.txt now retains empty values' }] };
const rework = { ...pass, status: 'rework', findings: [finding], evidence: [] };
const completed = { ok: true, exitCode: 0, outcome: 'completed', sessionId: 'gemini-one',
  structuredOutput: report, usage: { total_tokens: 20 } };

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
  const task = { authorized: true, cwd, goal: 'Fix empty keys', decisions: [], allowedPaths: ['src'],
    excludedPaths: ['src/private'], acceptance: ['keep keys'], checks: ['node test.mjs'], baseline: snapshot(cwd) };
  return { cwd, task, write, git };
}

function mock({ reviews = [pass], planning = plan, execute, onRun, onProgress, threadId = appThread } = {}) {
  const calls = [], contexts = [], requests = [], events = [];
  let threads = 0;
  const ids = { threadId, turnId: randomUUID() };
  const codex = {
    startThread(options) {
      const id = 'sdk-' + ++threads;
      assert.equal(options.sandboxMode, 'read-only');
      assert.equal(options.approvalPolicy, 'never');
      return { id, async run(prompt, { outputSchema, signal }) {
        const context = JSON.parse(prompt.split('\n').at(-1));
        assert.equal(options.workingDirectory, context.task.cwd);
        assert.deepEqual(options.additionalDirectories?.map(dir => dir.replaceAll('\\', '/')),
          context.task.additionalWorkspaces?.map(scope => scope.cwd));
        contexts.push(context);
        const stage = context.report ? 'review' : 'plan';
        calls.push(stage);
        assert.ok(outputSchema.required.includes('status'));
        assert.ok(signal instanceof AbortSignal);
        await onRun?.(stage, signal);
        const response = stage === 'plan' ? planning : reviews.shift();
        return { finalResponse: JSON.stringify(response), usage: { input_tokens: 10 } };
      } };
    }
  };
  async function worker(request, opts) {
    calls.push(request.mode);
    requests.push(request);
    assert.equal(opts.threadId, ids.threadId);
    assert.equal(opts.turnId, ids.turnId);
    assert.equal(request.readOnly, false);
    assert.equal(request.keepSkills, true);
    assert.equal(request.rawPrompt, false);
    assert.equal(request.progress, true);
    return await execute?.(request, opts.signal) ?? { code: 0, result: completed };
  }
  return { ...ids, directory, codex, worker, calls, contexts, requests, events,
    progress(event) { events.push(event); onProgress?.(event); } };
}

test('first pass inspects the real staged, unstaged and unreported new files without attributing user work', async t => {
  const { task, write, git } = project(t);
  const files = ['src/file.txt', 'src/新 file.txt'];
  const deps = mock({ execute() {
    write(files[0], 'index');
    git('add', files[0]);
    write(files[0], 'worktree');
    write(files[1], 'omitted');
    return { code: 0, result: { ...completed, structuredOutput: { ...report, files: [files[0]] } } };
  }, reviews: [{ ...pass, inspectedFiles: files }] });
  const result = await runWorkflow(task, deps);
  assert.equal(result.status, 'ready_for_acceptance', JSON.stringify(result));
  assert.deepEqual(result.changedFiles, files);
  assert.deepEqual(deps.calls, ['plan', 'execute', 'review']);
  assert.deepEqual(deps.contexts[1].changedFiles, files);
  const { cwd, goal, decisions, allowedPaths, excludedPaths, acceptance, checks } = task;
  const shared = {
    task: { cwd, goal, decisions, allowedPaths, excludedPaths, acceptance, checks },
    workspace: {
      passedAtDispatch: ['root_head_branch', 'protected_files', 'scope'],
      protectedFiles: task.baseline.files.map(({ path, status }) => ({ path, status }))
    }
  };
  assert.deepEqual(deps.contexts, [shared, { ...shared, round: 1, changedFiles: files, previousFindings: [],
    report: { files: [files[0]], selfReview: report.selfReview, checks: report.checks } }]);
  for (const file of task.baseline.files) assert.ok(!JSON.stringify(deps.contexts).includes(file.hash));
  assert.deepEqual(result.metrics.stages.map(row => row.stage), ['baseline', 'plan', 'execute', 'inspect', 'review', 'verify']);
  assert.ok(result.metrics.stages.every(row => Number.isInteger(row.elapsedMs) && row.elapsedMs >= 0));
  assert.equal(result.metrics.stages[1].toolCalls, null);
  assert.equal(result.metrics.agyStarts, null);
  assert.equal(result.metrics.agyReuses, null);
  assert.deepEqual(snapshot(task.cwd).files.filter(file => !files.includes(file.path)), task.baseline.files);
  assert.equal(result.sessionId, 'gemini-one');
  assert.deepEqual(result.usage.sdk.map(entry => entry.threadId), ['sdk-1', 'sdk-2']);
  assert.equal(result.usage.gemini[0].usage.total_tokens, 20);
  assert.equal(result.roundsUsed, 1);
  assert.ok(!JSON.stringify(deps.events).includes(task.goal));
});

test('cross-module checkout: independently reproduce a missed zero quantity, repair and verify cumulative changes', async t => {
  const { cwd, git, task, write } = project(t);
  const files = ['src/cart.mjs', 'src/price.mjs', 'src/checkout.test.mjs'];
  const command = 'node --test src/checkout.test.mjs';
  const criterion = 'Free items and zero quantities must produce zero. Missing quantity defaults to one.';
  const boundary = { location: 'src/cart.mjs:2', problem: 'quantity 0 becomes 1',
    expected: 'zero total', verify: 'checkout({ price: 7, quantity: 0 }) === 0' };
  const probe = () => execFileSync(process.execPath, ['--input-type=module', '--eval', [
    "import { checkout } from './src/cart.mjs'",
    'console.log([checkout({ price: 7, quantity: 0 }), checkout({ price: 0 }), checkout({ price: 7 })].join())'
  ].join('\n')], { cwd, windowsHide: true, encoding: 'utf8' }).trim();
  const results = [], reviews = [];
  const deps = mock({
    reviews,
    planning: { ...plan, paths: files, steps: ['preserve zero through cart normalization and pricing'] },
    execute(request) {
      const repair = request.mode === 'resume';
      if (repair) assert.ok(request.prompt.includes(boundary.verify));
      write(files[0], "import { total } from './price.mjs'\n" +
        'export const checkout = item => total(item.price, item.quantity ' + (repair ? '??' : '||') + ' 1)\n');
      write(files[1], 'export const total = (price, quantity) => price * quantity\n');
      write(files[2], [
        "import assert from 'node:assert/strict'",
        "import { checkout } from './cart.mjs'",
        'assert.equal(checkout({ price: 7 }), 7)',
        'assert.equal(checkout({ price: 0 }), 0)',
        repair ? 'assert.equal(checkout({ price: 7, quantity: 0 }), 0)' : ''
      ].join('\n'));
      const { status } = spawnSync(process.execPath, ['--test', files[2]], { cwd, windowsHide: true });
      assert.equal(status, 0);
      return { code: 0, result: { ...completed, structuredOutput: { files: files.slice(0, 2),
        selfReview: 'checked default quantity and free items', blockers: [], checks: [{ command, exitCode: status }] } } };
    },
    onRun(stage) {
      if (stage !== 'review') return;
      const { changedFiles, previousFindings } = deps.contexts.at(-1);
      assert.deepEqual(changedFiles, [...files].sort());
      assert.deepEqual(previousFindings, results.length ? [boundary] : []);
      const totals = probe();
      results.push(totals);
      reviews.push(totals === '0,0,7'
        ? { ...pass, inspectedFiles: files, evidence: [{ criterion, evidence: 'checkout returned ' + totals }] }
        : { ...rework, inspectedFiles: files, findings: [boundary] });
    }
  });
  const result = await runWorkflow({ ...task, goal: 'Calculate checkout totals', acceptance: [criterion], checks: [command] }, deps);
  assert.equal(result.status, 'ready_for_acceptance', JSON.stringify(result));
  assert.deepEqual(results, ['7,0,7', '0,0,7']);
  assert.deepEqual(deps.calls, ['plan', 'execute', 'review', 'resume', 'review']);
  assert.equal(result.metrics.reworkRounds, 1);
  assert.equal(git('diff', '--cached', '--name-only').toString().trim(), 'user.txt');
});

test('Windows SDK Git trusts only the verified root, preserving existing process and user settings', windows, t => {
  const { cwd, task } = project(t);
  const other = project(t);
  const global = path.join(directory, randomUUID());
  fs.writeFileSync(global, '[fixture]\n  source = file\n');
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_CONFIG_/i.test(name)));
  const parent = { ...base, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1',
    GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', git_config_count: '1', GIT_CONFIG_KEY_0: 'fixture.source',
    GIT_CONFIG_VALUE_0: 'process', CODEX_THREAD_ID: appThread };
  const before = { ...parent };
  function git(env, workdir, ...args) {
    return spawnSync('git', args, { env, cwd: workdir, encoding: 'utf8', windowsHide: true });
  }
  const { env: sdk, config } = sdkOptions(task.baseline.root, parent);
  assert.deepEqual(config.shell_environment_policy.set, {
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_1: 'safe.directory', GIT_CONFIG_VALUE_1: task.baseline.root.replaceAll('\\', '/')
  });
  assert.equal(config.features.multi_agent, false);
  for (const [env, dir] of [[parent, cwd], [sdkOptions(undefined, parent).env, cwd], [sdk, other.cwd]]) {
    const denied = git(env, dir, 'status', '--short');
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, /dubious ownership/);
  }
  for (const dir of [cwd, path.join(cwd, 'src')]) {
    const ok = git(sdk, dir, 'status', '--short');
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(git(sdk, dir, 'config', '--get', 'fixture.source').stdout.trim(), 'process');
  }
  assert.equal(sdk.CODEX_THREAD_ID, undefined);
  assert.equal(sdk.CODEX_GEMINI_CHILD, 'sdk');
  assert.deepEqual(parent, before);
  assert.equal(fs.readFileSync(global, 'utf8'), '[fixture]\n  source = file\n');
  assert.throws(() => sdkOptions(cwd + '/*', parent), /Invalid Git root/);
  assert.throws(() => sdkOptions(cwd, { GIT_CONFIG_COUNT: 'bad' }), /Invalid GIT_CONFIG_COUNT/);

  const staleProxy = { ...parent, http_proxy: 'http://127.0.0.1:44015', all_proxy: 'socks5h://127.0.0.1:44015' };
  const { env: proxied } = sdkOptions(undefined, staleProxy, {
    platform: 'win32',
    systemProxy: { http: 'http://127.0.0.1:7897', https: 'http://127.0.0.1:7897' }
  });
  assert.equal(proxied.HTTPS_PROXY, 'http://127.0.0.1:7897');
  assert.equal(proxied.HTTP_PROXY, 'http://127.0.0.1:7897');
  assert.equal(proxied.all_proxy, undefined);
  assert.equal(staleProxy.all_proxy, 'socks5h://127.0.0.1:44015');
  const { env: passthrough } = sdkOptions(undefined, staleProxy, {
    enabled: false,
    platform: 'win32',
    systemProxy: { http: 'http://127.0.0.1:7897', https: 'http://127.0.0.1:7897' }
  });
  assert.equal(passthrough.all_proxy, 'socks5h://127.0.0.1:44015');
});

test('authorization, baseline drift, dirty user paths, exclusions and unapproved planning stop before writing', async t => {
  const { task, write } = project(t);
  for (const [input, planning, expected] of [
    [{ ...task, authorized: false }, plan, 'failed'],
    [{ ...task, allowedPaths: ['../'] }, plan, 'failed'],
    [task, { ...plan, status: 'blocked', blockers: [blocker] }, 'blocked'],
    [task, { ...plan, paths: ['src/private/key'] }, 'blocked'],
    [task, { ...plan, paths: ['src/../other'] }, 'blocked'],
    [{ ...task, allowedPaths: ['.'] }, { ...plan, paths: ['user.txt'] }, 'blocked'],
    [task, { ...plan, steps: [] }, 'failed']
  ]) {
    const deps = mock({ planning });
    assert.equal((await runWorkflow(input, deps)).status, expected);
    assert.equal(deps.requests.length, 0);
  }
  write('notes 中文.txt', 'different, still untracked');
  const deps = mock();
  assert.equal((await runWorkflow(task, deps)).reason, 'baseline_changed');
  assert.deepEqual(deps.calls, []);
});

test('fresh review after each same-session repair including the fifth round', async t => {
  const { task } = project(t);
  for (const [count, last] of [[2, pass], [5, pass], [5, rework]]) {
    const deps = mock({ reviews: [...Array(count - 1).fill(rework), last] });
    const result = await runWorkflow(task, deps);
    assert.equal(result.roundsUsed, count);
    assert.equal(result.status, last === pass ? 'ready_for_acceptance' : 'blocked');
    assert.equal(result.usage.sdk.length, count + 1);
    assert.equal(deps.requests[0].sessionId, undefined);
    for (const req of deps.requests.slice(1)) {
      assert.equal(req.sessionId, 'gemini-one');
      assert.equal(req.mode, 'resume');
      assert.equal(req.cwd, task.cwd);
      assert.ok(req.prompt.includes(finding.problem));
    }
    assert.deepEqual(deps.contexts[2].previousFindings, [finding]);
    if (last === rework) assert.deepEqual(result.unresolved, [finding]);
    if (count === 5) assert.equal(result.continuation, undefined);
  }
});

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
  const request = workerRequest(task, plan, []);
  assert.ok(request.prompt.includes('parser-skill/SKILL.md'));
  assert.ok(request.denyRules.some(rule => rule.includes('workflow')));
  assert.equal(request.addDir, undefined);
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
  const discover = () => JSON.parse(workerRequest(task, { ...plan, paths }, []).prompt.split('\n').at(-1)).skills;
  assert.deepEqual(discover(), paths.map(dir => path.join(cwd, dir, skill).replaceAll('\\', '/')));
  const reads = () => read.mock.calls.filter(call => call.arguments[0] === path.join(cwd, 'AGENTS.md')).length;
  assert.equal(reads(), 1);
  write('AGENTS.md', 'No additional skills.');
  assert.deepEqual(discover(), []);
  assert.equal(reads(), 2);
});

test('cross-process repair rediscovers skills for planned, changed and allowed paths without widening scope', async t => {
  const { task, cwd, write } = project(t);
  for (const name of ['planned', 'changed', 'other', 'private']) {
    const dir = 'src/' + name;
    fs.mkdirSync(path.join(cwd, dir, '.agents/skills', name), { recursive: true });
    write(dir + '/.agents/skills/' + name + '/SKILL.md', 'project rules');
    write(dir + '/AGENTS.md', 'Use `' + name + '` before editing.');
  }
  task.allowedPaths.push('src/other', 'src/private');
  task.baseline = snapshot(cwd);
  const deps = mock({
    planning: { ...plan, paths: ['src/planned/new.txt'] },
    execute() {
      write('src/changed/file.txt', 'partial');
      return { code: 0, result: { ...completed, outcome: 'needs_review' } };
    }
  });
  const first = await runWorkflow(task, deps);
  assert.equal(first.status, 'needs_review');
  assert.ok(deps.requests[0].prompt.includes('planned/SKILL.md'));
  const request = { ...task, resume: { ...first.continuation, feedback: [finding] } };
  const invalid = mock();
  const tampered = await runWorkflow({ ...task, resume: { ...request.resume, plannedPaths: ['src/other'] } }, invalid);
  assert.equal(tampered.reason, 'stale_continuation');
  assert.deepEqual(invalid.calls, []);
  const fixture = [
    "import fs from 'node:fs';",
    "import { runWorkflow } from " + JSON.stringify(pathToFileURL(cli).href) + ";",
    "const { request, options, response } = JSON.parse(fs.readFileSync(0, 'utf8'));",
    "let sent;",
    "const result = await runWorkflow(request, { ...options, codex: {}, worker(input) {",
    "  sent = input; return { code: 0, result: response };",
    "} });",
    "console.log(JSON.stringify({ sent, result }));"
  ].join('\n');
  const options = { threadId: appThread, turnId: randomUUID(), directory };
  const response = { ...completed, outcome: 'needs_review' };
  const output = execFileSync(process.execPath, ['--input-type=module', '--eval', fixture], {
    cwd, input: JSON.stringify({ request, options, response }), stdio: 'pipe', windowsHide: true, encoding: 'utf8'
  });
  const { sent: resumed, result } = JSON.parse(output);
  assert.equal(result.status, 'needs_review');
  assert.deepEqual(result.continuation.plannedPaths, ['src/planned/new.txt']);
  assert.equal(resumed.mode, 'resume');
  assert.equal(resumed.sessionId, first.sessionId);
  assert.equal(resumed.addDir, undefined);
  const prompt = JSON.parse(resumed.prompt.split('\n').at(-1));
  assert.deepEqual(prompt.allowedPaths, task.allowedPaths);
  assert.deepEqual(prompt.skills.map(file => path.basename(path.dirname(file))).sort(), ['changed', 'other', 'planned']);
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

test('SDK capacity, invalid JSON and nested invocations fail closed', async t => {
  const { task } = project(t);
  const deps = mock({ onRun() { throw new Error('429 quota exceeded'); } });
  const exhausted = await runWorkflow(task, deps);
  assert.equal(exhausted.status, 'model_at_capacity');
  assert.equal(exhausted.reason, '429 quota exceeded');
  assert.deepEqual(deps.calls, ['plan']);
  const invalid = mock();
  invalid.codex.startThread = () => ({ run: async () => ({ finalResponse: 'broken' }) });
  assert.equal((await runWorkflow(task, invalid)).status, 'failed');
  assert.equal(invalid.requests.length, 0);
  for (const entry of [cli, fileURLToPath(new URL('../worker/run-gemini.mjs', import.meta.url))]) {
    const result = spawnSync(process.execPath, [entry], { windowsHide: true, encoding: 'utf8',
      env: { ...process.env, CODEX_GEMINI_CHILD: 'sdk' }, input: '{}' });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Nested workflow|cannot delegate/);
  }
  const previous = process.env.CODEX_GEMINI_CHILD;
  try {
    process.env.CODEX_GEMINI_CHILD = 'sdk';
    const nested = mock();
    assert.match((await runWorkflow(task, nested)).reason, /Nested workflow/);
    assert.deepEqual(nested.calls, []);
    assert.throws(() => runWorkerOnce({}, {}), /cannot delegate/);
    const internal = await import('../worker/run-gemini.mjs');
    await assert.rejects(internal.runGemini({ dryRun: true }, {}), /cannot delegate/);
  } finally {
    if (previous === undefined) delete process.env.CODEX_GEMINI_CHILD;
    else process.env.CODEX_GEMINI_CHILD = previous;
  }
});

test('a denied reply cannot switch sessions or reuse a missing session during repair', async t => {
  const { task } = project(t);
  for (const sessionId of ['another', undefined]) {
    const deps = mock({ reviews: [rework], execute(request) {
      if (request.mode === 'resume') return { code: 0, result: { ...completed, sessionId, outcome: 'needs_review' } };
    } });
    const result = await runWorkflow(task, deps);
    assert.equal(result.reason, 'missing_or_changed_session');
    assert.equal(result.continuation, undefined);
    assert.deepEqual(deps.calls, ['plan', 'execute', 'review', 'resume']);
  }
});

test('desktop can resume only with the original task, workspace, session, count and actionable feedback', async t => {
  const { task, write } = project(t);
  const first = await runWorkflow(task, mock({ execute() { write('src/file.txt', 'first'); } }));
  const resume = { ...first.continuation, feedback: [finding] };
  for (const invalid of [{ roundsUsed: 0 }, { roundsUsed: 2 }, { sessionId: 'other' }, { feedback: [] }, { checkpoint: '' }]) {
    const deps = mock();
    const stopped = await runWorkflow({ ...task, resume: { ...resume, ...invalid } }, deps);
    assert.notEqual(stopped.status, 'ready_for_acceptance');
    assert.deepEqual(deps.calls, []);
  }
  const deps = mock({ execute() { write('src/file.txt', 'fixed'); } });
  const second = await runWorkflow({ ...task, resume }, deps);
  assert.equal(second.roundsUsed, 2);
  assert.deepEqual(deps.calls, ['resume', 'review']);
  assert.equal(second.status, 'ready_for_acceptance');
  assert.equal((await runWorkflow({ ...task, resume }, mock())).reason, 'stale_continuation');
});

test('worker transport, non-clean outcomes, capacity and missing IDs never start a review', async t => {
  const { task, write } = project(t);
  const cases = [
    [{ outcome: 'needs_review', deniedActions: ['edit'] }, 'needs_review'],
    [{ errors: ['permission denied'] }, 'needs_review'],
    [{ outcome: 'failed', error: 'quota exceeded' }, 'model_at_capacity'],
    [{ outcome: 'model_at_capacity', abortedReason: 'model_at_capacity' }, 'model_at_capacity'],
    [{ outcome: 'incomplete' }, 'failed'], [{ outcome: 'failed' }, 'failed'], [{ exitCode: 1 }, 'failed'],
    [{ sessionId: null }, 'failed'], [{ sessionId: '--last' }, 'failed'], [{ structuredOutput: {} }, 'failed'],
    [{ abortedReason: 'user_interrupt' }, 'cancelled'], [{}, 'failed', 7], [{ exitCode: undefined }, 'failed', null],
    [{ structuredOutput: { ...report, blockers: [blocker] } }, 'blocked']
  ];
  for (const [override, status, code = 0] of cases) {
    const deps = mock({ execute: () => ({ code, result: { ...completed, ...override } }) });
    const result = await runWorkflow(task, deps);
    assert.equal(result.status, status, JSON.stringify(result));
    assert.deepEqual(deps.calls, ['plan', 'execute']);
  }
  const failure = await runWorkflow(task, mock({ execute() { write('src/file.txt', 'partial'); throw new Error('broken pipe'); } }));
  assert.equal(failure.stage, 'execute');
  assert.deepEqual(failure.changedFiles, ['src/file.txt']);
});

test('a failed repair never reports the previous checks or opens another checkpoint', async t => {
  const { task } = project(t);
  const deps = mock({ reviews: [rework], execute(request) {
    if (request.mode === 'resume') return { code: 0, result: { ...completed, structuredOutput: { files: [] } } };
  } });
  const result = await runWorkflow(task, deps);
  assert.equal(result.status, 'failed');
  assert.equal(result.roundsUsed, 2);
  assert.deepEqual(result.checks, []);
  assert.equal(result.selfReview, undefined);
  assert.equal(result.pause, undefined);
  assert.deepEqual(deps.calls, ['plan', 'execute', 'review', 'resume']);
});

test('incomplete evidence, disagreement with the worktree or a failed verification cannot pass', async t => {
  const { task, write } = project(t);
  for (const [review, checks, reason] of [
    [{ ...pass, evidence: [] }, report.checks, 'incomplete_evidence'],
    [{ ...pass, evidence: [{ criterion: 'keep keys', evidence: 'ok' }] }, report.checks, 'incomplete_evidence'],
    [pass, [], 'incomplete_evidence'],
    [pass, [{ command: 'node test.mjs', exitCode: 1 }], 'incomplete_evidence'],
    [{ ...pass, status: 'blocked', blockers: [blocker] }, report.checks, 'decision_required'],
    [{ ...rework, findings: [] }, [], 'Inconsistent review findings.']
  ]) {
    const deps = mock({ reviews: [review], execute: () => ({ code: 0,
      result: { ...completed, structuredOutput: { ...report, checks } } }) });
    assert.equal((await runWorkflow(task, deps)).reason, reason);
  }
  const phantom = mock({ execute: () => ({ code: 0, result: { ...completed,
    structuredOutput: { ...report, files: ['src/missing.txt'] } } }) });
  assert.equal((await runWorkflow(task, phantom)).reason, 'incomplete_evidence');
  const hidden = mock({ execute() { write('src/new.txt', 'new'); } });
  assert.equal((await runWorkflow(task, hidden)).reason, 'incomplete_evidence');
  fs.unlinkSync(path.join(task.cwd, 'src/new.txt'));
  const conflict = mock({ execute() { write('user.txt', 'changed'); } });
  assert.equal((await runWorkflow(task, conflict)).reason, 'scope_conflict');
  assert.deepEqual(conflict.calls, ['plan', 'execute']);
});

test('cancellation wins over late success in planning, writing, review and between rounds', async t => {
  const { task } = project(t);
  for (const [at, expected] of [['plan', ['plan']], ['execute', ['plan', 'execute']],
    ['review', ['plan', 'execute', 'review']], ['rework', ['plan', 'execute', 'review']]]) {
    const controller = new AbortController();
    const cancel = (stage, signal) => {
      if (stage === at) { controller.abort(); assert.ok(signal.aborted); }
    };
    const deps = mock({ reviews: [rework, pass], onRun: cancel,
      execute: (_, signal) => cancel('execute', signal),
      onProgress: event => { if (event.stage === 'rework') cancel('rework', controller.signal); } });
    const result = await runWorkflow(task, { ...deps, signal: controller.signal });
    assert.equal(result.status, 'cancelled');
    assert.deepEqual(deps.calls, expected);
    assert.equal(result.continuation, undefined);
  }
});

const acceptance = { action: 'accept', diff: 'Inspected src/file.txt against the baseline',
  checks: 'node test.mjs passed with the empty key fixture' };

test('downstream project is planned, protected, reviewed and accepted separately from the main project', async t => {
  const a = project(t), b = project(t);
  b.write('src/AGENTS.md', 'Keep downstream API compatibility.');
  const extra = workspace(b.cwd, ['src'], ['src/private']);
  const task = { ...a.task, allowedPaths: [], additionalWorkspaces: [extra] };
  const root = extra.cwd.replaceAll('\\', '/');
  const file = root + '/src/file.txt';
  assert.ok(allowed(task, file));
  assert.equal(allowed(task, 'src/file.txt'), false);
  for (const name of [root + '/src/private/key', root + '/src/../user.txt', root + '/.git/HEAD',
    root + '2/src/file.txt', '../B/src/file.txt', root + '/user.txt']) {
    assert.equal(allowed(task, name), false, name);
  }
  const deps = mock({ planning: { ...plan, paths: [file] }, reviews: [{ ...pass, inspectedFiles: [file] }],
    execute(request) {
      assert.deepEqual(request.addDir, [extra.cwd]);
      const invocation = buildGeminiInvocation(request);
      assert.equal(invocation.args[invocation.args.indexOf('--add-dir') + 1], extra.cwd);
      assert.equal(invocation.settings.allowNonWorkspaceAccess, false);
      assert.ok(invocation.args.includes('--sandbox'));
      const context = JSON.parse(request.prompt.split('\n').at(-1));
      assert.equal(context.additionalWorkspaces[0].cwd, root);
      assert.ok(context.additionalWorkspaces[0].protectedFiles.includes('user.txt'));
      assert.deepEqual(context.allowedPaths, []);
      assert.deepEqual(context.agentsFiles, [root + '/src/AGENTS.md']);
      b.write('src/file.txt', 'downstream');
      return { code: 0, result: { ...completed, structuredOutput: { ...report, files: [file] } } };
    } });
  const result = await runWorkflow(task, deps);
  assert.equal(result.status, 'ready_for_acceptance', result.reason);
  assert.deepEqual(result.changedFiles, [file]);
  assert.deepEqual(deps.contexts[1].changedFiles, [file]);
  assert.ok(deps.contexts.every(c => c.task.additionalWorkspaces[0].excludedPaths[0] === 'src/private'));
  const resume = { ...result.pause, ...acceptance };
  assert.equal((await runWorkflow({ ...task, additionalWorkspaces: [{ ...extra, allowedPaths: ['.'] }], resume },
    mock())).reason, 'stale_continuation');
  b.write('src/file.txt', 'outside change');
  assert.equal((await runWorkflow({ ...task, resume }, mock())).reason, 'stale_continuation');
  b.write('src/file.txt', 'downstream');
  const signed = await runWorkflow({ ...task, resume }, mock());
  assert.equal(signed.status, 'accepted');
  assert.deepEqual(signed.changedFiles, [file]);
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
  const deps = delegateMock(async request => {
    assert.deepEqual(request.addDir, [extra.cwd]);
    const concurrent = await runWorkflow({ ...b.task, mode: 'delegate', action: 'execute' }, delegateMock());
    assert.equal(concurrent.reason, 'workspace_busy');
    b.write('src/file.txt', 'first');
    a.write('src/file.txt', 'first');
  });
  const first = await runWorkflow(task, deps);
  assert.equal(first.status, 'completed', first.reason);
  assert.deepEqual(first.changedFiles, ['src/file.txt', file]);
  const next = await runWorkflow({ ...b.task, baseline: snapshot(b.cwd), mode: 'delegate', action: 'execute' }, delegateMock());
  assert.equal(next.status, 'completed');
  const resumed = await runWorkflow({ ...task, resume: { ...first.continuation, message: 'continue' } }, delegateMock());
  assert.equal(resumed.reason, 'superseded_write');
  const stale = delegateMock();
  assert.equal((await runWorkflow(task, stale)).reason, 'baseline_changed');
  assert.equal(stale.calls.length, 0);
});

test('unauthorized downstream changes and missing downstream review evidence block completion', async t => {
  const a = project(t), b = project(t);
  const extra = workspace(b.cwd, ['src'], ['src/private']);
  const task = { ...a.task, additionalWorkspaces: [extra] };
  const file = extra.cwd.replaceAll('\\', '/') + '/src/file.txt';
  const result = await runWorkflow(task, mock({ execute() { b.write('src/file.txt', 'unreviewed'); } }));
  assert.equal(result.reason, 'incomplete_evidence');
  assert.ok(result.unresolved.some(message => message.includes(file)));
  b.write('src/file.txt', 'original');
  const rejected = await runWorkflow({ ...task, mode: 'delegate', action: 'execute' },
    delegateMock(() => { b.write('user.txt', 'unexpected'); }));
  assert.equal(rejected.reason, 'scope_conflict');
  assert.deepEqual(rejected.changedFiles, [extra.cwd.replaceAll('\\', '/') + '/user.txt']);
});

test('desktop decisions resume the interrupted stage, retaining the original authorization and session', async t => {
  const { task } = project(t);
  const decisions = ['Keep the public signature'];
  for (const stage of ['plan', 'inspect', 'review']) {
    const deps = mock({
      planning: stage === 'plan' ? { ...plan, status: 'blocked', blockers: [blocker] } : plan,
      reviews: [{ ...pass, status: 'blocked', blockers: [blocker] }],
      execute: stage === 'inspect' ? () => ({ code: 0, result: { ...completed,
        structuredOutput: { ...report, blockers: [blocker] } } }) : undefined
    });
    const paused = await runWorkflow(task, deps);
    assert.equal(paused.stage, stage);
    assert.equal(paused.reason, 'decision_required');
    assert.deepEqual(paused.unresolved, [blocker]);
    assert.equal(paused.pause.roundsUsed, stage === 'plan' ? 0 : 1);
    const next = mock();
    const resume = { ...paused.pause, action: 'decide', decisions };
    for (const invalid of [{ ...paused.pause, ...acceptance }, { ...paused.pause, feedback: [finding] }]) {
      assert.equal((await runWorkflow({ ...task, resume: invalid }, next)).status, 'blocked');
    }
    if (stage !== 'plan') {
      assert.equal((await runWorkflow({ ...task, resume }, next)).reason, 'feedback_required');
      resume.feedback = [finding];
    }
    assert.deepEqual(next.calls, []);
    const second = await runWorkflow({ ...task, resume }, next);
    assert.equal(second.status, 'ready_for_acceptance', JSON.stringify(second));
    assert.equal(second.workflowId, paused.workflowId);
    assert.equal(second.roundsUsed, paused.roundsUsed + 1);
    assert.deepEqual(next.calls, stage === 'plan' ? ['plan', 'execute', 'review'] : ['resume', 'review']);
    assert.ok(next.requests[0].prompt.includes(decisions[0]));
    assert.deepEqual(next.contexts.at(-1).task.decisions, decisions);
    const final = await runWorkflow({ ...task, decisions, resume: { ...second.pause, ...acceptance } }, next);
    assert.equal(final.status, 'accepted');
    assert.equal(final.continuation, undefined);
    assert.equal(next.requests.length, 1);
  }
});

test('pause contains no task, source, prompts, model output, usage or desktop evidence', async t => {
  const { task, write } = project(t);
  const secret = 'private-' + randomUUID();
  const deps = mock({ execute() {
    write('src/file.txt', secret);
    return { code: 0, result: { ...completed, stderr: secret, usage: { debug: secret },
      structuredOutput: { ...report, selfReview: secret } } };
  } });
  const result = await runWorkflow({ ...task, goal: secret }, deps);
  const raw = fs.readFileSync(path.join(directory, result.pause.checkpoint + '.json'), 'utf8');
  for (const value of [secret, 'user.txt', 'file.txt', task.cwd, 'keep keys', plan.steps[0], 'sdk-1', appThread]) {
    assert.ok(!raw.includes(value), value);
  }
  assert.ok(raw.length < 8192);
  assert.notEqual(result.workflowId, deps.threadId);
  assert.notEqual(result.workflowId, deps.turnId);
  assert.notEqual(result.workflowId, result.sessionId);
  assert.deepEqual(deps.events.filter(event => ['workflow_started', 'stage_started', 'checks_completed'].includes(event.type))
    .map(event => event.stage),
    ['workflow', 'baseline', 'plan', 'execute', 'inspect', 'checks', 'review', 'verify']);
});

test('a denied write needs explicit feedback, and a pause cannot be reused across App threads or workspace drift', async t => {
  const { task, write } = project(t);
  const first = await runWorkflow(task, mock({ execute: () => ({ code: 0, result: { ...completed,
    outcome: 'needs_review', deniedActions: ['test'] } }) }));
  assert.equal(first.status, 'needs_review');
  const resume = { ...first.continuation, feedback: [finding] };
  const different = mock({ threadId: randomUUID() });
  assert.equal((await runWorkflow({ ...task, resume }, different)).reason, 'stale_continuation');
  assert.deepEqual(different.calls, []);
  const next = mock();
  for (const change of [{ goal: 'another' }, { allowedPaths: ['.'] }, { excludedPaths: [] }, { authorized: false }]) {
    assert.notEqual((await runWorkflow({ ...task, ...change, resume }, next)).status, 'ready_for_acceptance');
  }
  assert.equal((await runWorkflow({ ...task, resume: { ...first.pause, ...acceptance } }, next)).status, 'blocked');
  write('src/file.txt', 'other work');
  assert.equal((await runWorkflow({ ...task, resume }, next)).reason, 'stale_continuation');
  assert.deepEqual(next.calls, []);
  write('src/file.txt', 'original');
  const second = await runWorkflow({ ...task, resume }, next);
  assert.equal(second.roundsUsed, 2);
  assert.deepEqual(next.calls, ['resume', 'review']);
});

test('only one competing desktop command consumes a pause even with identical workspace bytes', async t => {
  const { task } = project(t);
  const first = await runWorkflow(task, mock());
  const resume = { ...first.continuation, feedback: [finding] };
  const contenders = [mock(), mock()];
  const results = await Promise.all(contenders.map(deps => runWorkflow({ ...task, resume }, deps)));
  assert.equal(results.filter(r => r.reason === 'review_passed').length, 1);
  assert.ok(results.some(r => ['stale_continuation', 'workspace_busy'].includes(r.reason)));
  assert.equal((await runWorkflow({ ...task, resume }, mock())).reason, 'stale_continuation');
  assert.equal(contenders.flatMap(deps => deps.requests).length, 1);
});

test('other workspaces and read-only tasks leave an acceptance valid, later write attempts supersede it', async t => {
  const { task, cwd } = project(t);
  const other = project(t);
  const first = await runWorkflow(task, mock());
  const read = { mode: 'delegate', action: 'analyze', cwd, goal: 'inspect' };
  assert.equal((await runWorkflow(read, delegateMock())).status, 'completed');
  assert.equal((await runWorkflow(other.task, mock())).status, 'ready_for_acceptance');
  const accept = result => runWorkflow({ ...task, resume: { ...result.pause, ...acceptance } }, mock());
  assert.equal((await accept(first)).status, 'accepted');
  for (const outcome of ['failed', 'cancelled', 'ready_for_acceptance']) {
    const old = await runWorkflow(task, mock());
    const next = await runWorkflow(task, mock({ execute() {
      if (outcome === 'failed') throw new Error('unknown write result');
      if (outcome === 'cancelled') return { code: 1, result: { abortedReason: 'user_interrupt' } };
    } }));
    assert.equal(next.status, outcome);
    assert.equal((await accept(old)).reason, 'superseded_write');
    const repair = { ...old.continuation, feedback: [finding] };
    assert.equal((await runWorkflow({ ...task, resume: repair }, mock())).reason, 'superseded_write');
  }
});

test('a concurrent write blocks signing and dispatch until the workspace is released', async t => {
  const { task } = project(t);
  const first = await runWorkflow(task, mock());
  const sign = { ...task, resume: { ...first.pause, ...acceptance } };
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const writer = runWorkflow(task, mock({ async execute() { started.resolve(); await release.promise; } }));
  await started.promise;
  try {
    const deps = mock();
    assert.equal((await runWorkflow(sign, deps)).reason, 'workspace_busy');
    assert.equal((await runWorkflow(task, deps)).reason, 'workspace_busy');
    assert.deepEqual(deps.requests, []);
  } finally { release.resolve(); }
  const latest = await writer;
  assert.equal((await runWorkflow(sign, mock())).reason, 'superseded_write');
  assert.equal((await runWorkflow({ ...task, resume: { ...latest.pause, ...acceptance } }, mock())).status, 'accepted');
});

test('missing write markers and legacy pauses cannot be accepted or replayed, but may be cancelled', async t => {
  const { task } = project(t);
  const { pause } = await runWorkflow(task, mock());
  const data = JSON.parse(fs.readFileSync(path.join(directory, pause.checkpoint + '.json'), 'utf8'));
  const marker = fs.readdirSync(directory).find(f => f.endsWith('.write') &&
    fs.readFileSync(path.join(directory, f), 'utf8') === data.writeId);
  fs.unlinkSync(path.join(directory, marker));
  const deps = mock();
  const resume = fields => runWorkflow({ ...task, resume: { ...pause, ...fields } }, deps);
  assert.equal((await resume(acceptance)).reason, 'superseded_write');
  delete data.writeId;
  data.guardRun = randomUUID();
  const checkpoint = digest([pause.workflowId, appThread, parseRequest(task).task, data, ...pause.plannedPaths]);
  fs.writeFileSync(path.join(directory, checkpoint + '.json'), JSON.stringify(data), { flag: 'wx' });
  assert.equal((await resume({ checkpoint, ...acceptance })).reason, 'unverifiable_write');
  assert.equal((await resume({ checkpoint, feedback: [finding] })).reason, 'unverifiable_write');
  assert.equal((await resume({ checkpoint, action: 'cancel' })).status, 'cancelled');
  assert.deepEqual(deps.calls, []);
});

test('an interrupted resume consumes only the validated ticket and never dispatches', async t => {
  const { task } = project(t);
  const { pause } = await runWorkflow(task, mock());
  const request = { ...task, resume: { ...pause, feedback: [finding] } };
  const deps = { ...mock(), signal: AbortSignal.abort() };
  await runWorkflow({ ...request, goal: 'wrong task' }, deps);
  assert.ok(fs.existsSync(path.join(directory, pause.checkpoint + '.json')));
  assert.equal((await runWorkflow(request, deps)).status, 'cancelled');
  assert.equal((await runWorkflow(request, mock())).reason, 'stale_continuation');
  assert.deepEqual(deps.calls, []);
});

test('a late workspace change or an in-repository checkpoint cannot be handed off for acceptance', async t => {
  const { task, write } = project(t);
  const inside = path.join(task.cwd, 'checkpoints');
  const invalid = await runWorkflow(task, { ...mock(), directory: inside });
  assert.equal(invalid.status, 'failed');
  assert.match(invalid.reason, /outside the Git workspace/);
  assert.equal(fs.existsSync(inside), false);
  const alias = path.join(directory, 'linked-' + randomUUID());
  fs.symlinkSync(task.cwd, alias, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const linked = await runWorkflow(task, { ...mock(), directory: path.join(alias, 'checkpoints') });
    assert.match(linked.reason, /outside the Git workspace/);
    assert.equal(fs.existsSync(inside), false);
  } finally { fs.unlinkSync(alias); }
  const late = await runWorkflow(task, mock({ onProgress(event) {
    if (event.stage === 'verify') write('user.txt', 'external change');
  } }));
  assert.equal(late.reason, 'workspace_changed');
  assert.deepEqual(late.changedFiles, ['user.txt']);
  assert.equal(late.pause, undefined);
});

test('fifth-round acceptance can be closed without a sixth write or another review', async t => {
  const { task } = project(t);
  const first = await runWorkflow(task, mock({ reviews: [...Array(4).fill(rework), pass] }));
  const deps = mock();
  assert.equal(first.continuation, undefined);
  const resume = { ...first.pause, feedback: [finding] };
  const denied = await runWorkflow({ ...task, resume }, deps);
  assert.equal(denied.reason, 'round_limit');
  const accepted = await runWorkflow({ ...task, resume: { ...first.pause, ...acceptance } }, deps);
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.roundsUsed, 5);
  assert.equal((await runWorkflow({ ...task, resume }, deps)).reason, 'stale_continuation');
  assert.deepEqual(deps.calls, []);
});

test('cancelling a pause consumes it and prevents all future work', async t => {
  const { task, write } = project(t);
  const first = await runWorkflow(task, mock({ execute() { write('src/file.txt', 'partial'); } }));
  write('src/later.txt', 'after pause');
  const deps = mock();
  const stopped = await runWorkflow({ ...task, resume: { ...first.pause, action: 'cancel' } }, deps);
  assert.equal(stopped.status, 'cancelled');
  assert.equal(stopped.abortedReason, 'user_interrupt');
  assert.deepEqual(stopped.changedFiles, ['src/file.txt', 'src/later.txt']);
  assert.equal(stopped.pause, undefined);
  const replay = await runWorkflow({ ...task, resume: { ...first.pause, feedback: [finding] } }, deps);
  assert.equal(replay.reason, 'stale_continuation');
  assert.deepEqual(deps.calls, []);
});

test('cancelling a pause still consumes it if the workspace is unavailable', async t => {
  const { task, cwd } = project(t);
  const first = await runWorkflow(task, mock());
  fs.renameSync(path.join(cwd, '.git'), path.join(cwd, 'unavailable-git'));
  const deps = mock();
  const result = await runWorkflow({ ...task, resume: { ...first.pause, action: 'cancel' } }, deps);
  assert.equal(result.status, 'cancelled');
  assert.ok(result.unresolved.length);
  assert.equal(deps.events.at(-1).data.files, null);
  assert.equal(fs.existsSync(path.join(directory, first.pause.checkpoint + '.json')), false);
  assert.deepEqual(deps.calls, []);
});

test('cross-process resume never replays an uncertain write even if Git saw no change', async t => {
  const { task } = project(t);
  const first = await runWorkflow(task, mock());
  const request = { ...task, resume: { ...first.continuation, feedback: [finding] } };
  const calls = path.join(directory, 'dispatch-' + randomUUID());
  const fixture = [
    "import fs from 'node:fs';",
    "import { runWorkflow } from " + JSON.stringify(pathToFileURL(cli).href) + ";",
    "const input = JSON.parse(fs.readFileSync(0, 'utf8'));",
    "const result = await runWorkflow(input, {",
    "  threadId: " + JSON.stringify(appThread) + ", turnId: " + JSON.stringify(randomUUID()) + ",",
    "  directory: " + JSON.stringify(directory) + ", codex: { startThread() { process.exit(8); } },",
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

test('cancellation during inspection and verification discards success and awaits worker cleanup', async t => {
  const { task } = project(t);
  for (const stage of ['baseline', 'inspect', 'checks', 'verify']) {
    const controller = new AbortController();
    const deps = mock({ onProgress(event) { if (event.stage === stage) controller.abort(); } });
    const result = await runWorkflow(task, { ...deps, signal: controller.signal });
    assert.equal(result.status, 'cancelled');
    assert.equal(result.pause, undefined);
    assert.equal(deps.calls.includes('review'), stage === 'verify');
  }
  let closed = false;
  const controller = new AbortController();
  const deps = mock({ async execute() {
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 40));
    closed = true;
  } });
  assert.equal((await runWorkflow(task, { ...deps, signal: controller.signal })).status, 'cancelled');
  assert.ok(closed);
});

const delegated = { status: 'completed', message: 'Gemini response', questions: [], checks: [] };

function delegateMock(handle) {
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
    const req = workerRequest(task, null, [], session, [], reply);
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
  const deps = delegateMock();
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
      const req = workerRequest({ ...task, mode, action: 'execute' }, plan, [], session);
      const { args, effort, stdinPrompt } = buildGeminiInvocation(req, {});
      assert.equal(effort, null);
      assert.ok(!args.includes('--effort') && !args.includes('--model'));
      assert.ok(args.includes('accept-edits'));
      assert.match(stdinPrompt, /self-review/i);
      assert.ok(stdinPrompt.includes(task.goal));
    }
  }
});

test('delegate analyze and commit review remain read-only on follow-up and never call the SDK', async t => {
  const { cwd } = project(t);
  for (const action of ['analyze', 'review']) {
    const review = action === 'review' ? { commit: 'HEAD' } : undefined;
    const task = { mode: 'delegate', action, cwd, goal: 'Investigate this project', ...(review && { review }) };
    const deps = delegateMock();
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
    assert.deepEqual(next.usage.sdk, []);
    const raw = fs.readFileSync(path.join(directory, next.continuation.checkpoint + '.json'), 'utf8');
    for (const text of [task.goal, resume.message, delegated.message, 'user.txt']) assert.ok(!raw.includes(text));
  }
});

test('read-only handoff blocks late workspace drift without scheduling another provider', async t => {
  const { cwd, write } = project(t);
  const task = { cwd, mode: 'delegate', action: 'analyze', goal: 'Inspect this project' };
  const deps = delegateMock();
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
  const deps = delegateMock(request => {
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
  assert.deepEqual(second.evidence, []);
  assert.equal(deps.events.at(-1).type, 'completed');
});

test('invalid routes, unbound sessions, forged mode changes and read-only upgrades cannot dispatch', async t => {
  const { cwd, task } = project(t);
  const deps = delegateMock();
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
  const collab = await runWorkflow({ ...task, action: 'execute', mode: 'collaborate' }, mock());
  for (const input of [{ ...write, resume }, { ...write, resume: { ...resume, taskAction: 'execute' } },
    { ...task, resume: { ...first.continuation, mode: 'collaborate', taskAction: 'execute', feedback: [finding] } },
    { ...write, resume: { ...collab.continuation, mode: 'delegate', message: 'go' } },
    { ...read, resume: { ...first.continuation, ...acceptance } }]) {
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
    [{ structuredOutput: { ...delegated, checks: [{ command: 'example', exitCode: 1 }] } }, 'failed']
  ]) {
    const deps = delegateMock(() => extra);
    const result = await runWorkflow(read, deps);
    assert.equal(result.status, status);
    if (status === 'needs_review') assert.equal(result.message, delegated.message);
    else assert.equal(result.continuation, undefined);
    assert.equal(deps.calls.length, 1);
    assert.equal(deps.sdkCalls, 0);
  }
  const first = await runWorkflow(read, delegateMock());
  write('src/file.txt', 'drift');
  const request = { ...read, resume: { ...first.continuation, message: 'more' } };
  const deps = delegateMock();
  assert.equal((await runWorkflow(request, deps)).reason, 'stale_continuation');
  assert.deepEqual(deps.calls, []);
  write('src/file.txt', 'original');
  const changed = await runWorkflow(read, delegateMock(() => { write('src/file.txt', 'unexpected'); }));
  assert.equal(changed.reason, 'scope_conflict');
  assert.deepEqual(changed.changedFiles, ['src/file.txt']);
  write('src/file.txt', 'original');
  const conflict = await runWorkflow({ ...task, mode: 'delegate', action: 'execute' },
    delegateMock(() => { write('user.txt', 'unexpected'); }));
  assert.equal(conflict.reason, 'scope_conflict');
  assert.equal(conflict.continuation, undefined);
});

test('streamed SDK activity and Worker summaries preserve source, order, rounds and privacy', async t => {
  const { task } = project(t);
  const deps = mock();
  const responses = [plan, rework, pass];
  const ids = [];
  const secret = 'PRIVATE COMMAND / RESPONSE / TOKEN';
  deps.codex.startThread = options => {
    assert.equal(options.sandboxMode, 'read-only');
    assert.equal(options.approvalPolicy, 'never');
    assert.equal(options.webSearchMode, 'disabled');
    const id = 'sdk-stream-' + ids.length;
    ids.push(id);
    return { id, run() { assert.fail('Do not replay a stream'); },
      async runStreamed(prompt, { signal, outputSchema }) {
        assert.match(prompt, /Never delegate/);
        assert.match(prompt, /Do not recalculate fingerprints/);
        assert.match(prompt, /investigate workflow internals to verify the baseline/);
        if (outputSchema.properties.steps) {
          assert.match(prompt, /Leave detailed investigation, implementation and testing to Gemini/);
          assert.doesNotMatch(prompt, /git diff/);
        } else {
          assert.match(prompt, /git status, git diff and git diff --cached/);
          assert.match(prompt, /critical counterexamples/);
          assert.match(prompt, /Stop when evidence is sufficient/);
        }
        assert.ok(signal instanceof AbortSignal);
        assert.ok(outputSchema.required.includes(responses.length === 3 ? 'steps' : 'findings'));
        const response = responses.shift();
        const item = { id: 'tool-1', type: 'command_execution', command: secret };
        return { events: (async function* () {
          yield { type: 'item.started', item: { ...item, status: 'in_progress' } };
          yield { type: 'item.completed', item: { ...item, status: 'completed', aggregated_output: secret } };
          yield { type: 'item.completed', item: { type: 'reasoning', text: secret } };
          yield { type: 'item.completed', item: { id: 'tool-2', type: 'mcp_tool_call', arguments: secret } };
          yield { type: 'item.completed', item: { id: 'tool-2', type: 'mcp_tool_call', status: 'failed', error: secret } };
          yield { type: 'item.completed', item: { ...item, id: 'tool-3', exit_code: 1 } };
          yield { type: 'item.completed', item: { ...item, id: 'tool-3', status: 'failed', exit_code: 1 } };
          yield { type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: secret } };
          yield { type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: JSON.stringify(response) } };
          yield { type: 'turn.completed', usage: { input_tokens: 42, output_tokens: 13, cached_input_tokens: 30,
            reasoning_output_tokens: 4, cache_write_input_tokens: 3, extra: secret } };
        })() };
      } };
  };
  deps.worker = (request, { activity }) => {
    activity({ events: 10, toolCalls: 2, toolFailures: 1, payload: secret });
    activity({ events: 11, toolCalls: 3, elapsedMs: 12, idleMs: 1, payload: secret, tool: secret, status: secret });
    return { code: 0, result: { ...completed, usage: { total_tokens: 23, thinking_tokens: 2,
      cache_read_tokens: 10, unknown: secret }, toolCalls: 3, toolFailures: 1 } };
  };
  const result = await runWorkflow(task, deps);
  assert.equal(result.status, 'ready_for_acceptance', JSON.stringify(result));
  assert.deepEqual(result.usage.sdk.map(s => s.threadId), ids);
  assert.equal(ids.length, 3);
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.deepEqual(result.usage.sdk.map(s => s.round), [0, 1, 2]);
  assert.deepEqual(result.usage.sdk[0].usage, { input_tokens: 42, output_tokens: 13, cached_input_tokens: 30,
    reasoning_output_tokens: 4, cache_write_input_tokens: 3 });
  assert.deepEqual(result.usage.gemini[0].usage, { total_tokens: 23, thinking_tokens: 2, cache_read_tokens: 10 });
  assert.deepEqual(result.metrics.stages.filter(row => row.source !== 'workflow')
    .map(row => [row.stage, row.round, row.toolCalls, row.toolFailures]), [
    ['plan', 0, 3, 2], ['execute', 1, 3, 1], ['review', 1, 3, 2], ['execute', 2, 3, 1], ['review', 2, 3, 2]
  ]);
  const events = deps.events;
  assert.ok(!JSON.stringify(events).includes(secret));
  assert.ok(!JSON.stringify(events).includes(task.goal));
  for (const [index, e] of events.entries()) {
    assert.equal(e.sequence, index + 1);
    assert.equal(e.workflowId, result.workflowId);
    assert.equal(e.timestamp, new Date(e.timestamp).toISOString());
  }
  assert.deepEqual(events.filter(e => e.type === 'stage_started' && e.source !== 'workflow')
    .map(e => [e.source, e.stage, e.round]), [
    ['codex-sdk', 'plan', 0], ['gemini', 'execute', 1], ['codex-sdk', 'review', 1],
    ['gemini', 'execute', 2], ['codex-sdk', 'review', 2]
  ]);
  const activity = events.filter(e => e.type === 'activity');
  assert.ok(activity.some(e => e.data.tool === 'command_execution' && e.data.status === 'completed' &&
    e.data.toolCalls === 1 && e.data.step === 1));
  assert.ok(activity.some(e => e.data.tool === 'mcp_tool_call' && e.data.toolCalls === 2 && e.data.step === 2));
  assert.ok(activity.some(e => e.source === 'gemini' && e.round === 2 && e.data.events === 11));
  const stages = events.filter(e => e.type === 'stage_completed');
  assert.deepEqual(stages.filter(e => e.stage === 'review').map(e =>
    [e.data.outcome, e.data.findings, e.data.usage.input_tokens]), [['rework', 1, 42], ['pass', 0, 42]]);
  assert.equal(stages.find(e => e.source === 'gemini').data.usage.total_tokens, 23);
  assert.equal(events.find(e => e.type === 'rework_required').data.remaining, 4);
  assert.equal(events.at(-1).type, 'ready_for_acceptance');
});

test('incomplete, invalid, cancelled and overloaded SDK streams stop without fallback dispatch', async t => {
  const { task } = project(t);
  for (const [kind, status] of [['incomplete', 'failed'], ['no-answer', 'failed'], ['invalid', 'failed'], ['error', 'failed'],
    ['capacity', 'model_at_capacity'], ['abort', 'cancelled']]) {
    const controller = new AbortController();
    const deps = mock();
    deps.codex.startThread = () => ({
      run() { deps.calls.push('replay'); },
      async runStreamed(_, { signal }) {
        return { events: (async function* () {
          yield { type: 'item.completed', item: { id: 'a', type: 'command_execution', exit_code: 2 } };
          if (kind === 'capacity') yield { type: 'turn.failed', error: { message: '429 quota exceeded' } };
          if (kind === 'error') yield { type: 'error', message: 'stopped' };
          if (kind === 'abort') { controller.abort(); assert.equal(signal.aborted, true); }
          if (kind !== 'no-answer') {
            yield { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(kind === 'invalid' ? {} : plan) } };
          }
          if (kind !== 'incomplete') yield { type: 'turn.completed', usage: { input_tokens: 37 } };
        })() };
      }
    });
    const result = await runWorkflow(task, { ...deps, signal: controller.signal });
    assert.equal(result.status, status);
    assert.deepEqual(deps.calls, []);
    assert.equal(deps.events.at(-1).type, status);
    assert.equal(result.continuation, undefined);
    assert.equal(result.metrics.stages.at(-1).toolFailures, 1);
    assert.deepEqual(result.usage.sdk[0].usage, ['invalid', 'no-answer'].includes(kind) ? { input_tokens: 37 } : null);
    assert.equal(result.metrics.agyStarts, 0);
  }
});

test('delegate cancellation awaits cleanup and never issues a continuation for late success', async t => {
  const { task, write } = project(t);
  const controller = new AbortController();
  let exited = false;
  const deps = delegateMock(async (_, signal) => {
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
      assert.match((await runWorkflow(task, mock())).reason, /Nested workflow/);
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

test('Windows interrupt reaches a real SDK with a dummy executable and a bound Worker, without leaking descendants', windows, async t => {
  const { task } = project(t);
  const { root, exe, start, env } = workerFixture(t, cli);
  const hook = fileURLToPath(new URL('../../claude-consult/scripts/interrupt.mjs', import.meta.url));
  const preload = path.join(root, 'sdk-fixture.mjs');
  // Replace only the provider executable. The SDK still creates the thread,
  // serializes the schema, passes the AbortSignal, and spawns a real child.
  fs.writeFileSync(preload, [
    "import { Codex } from " + JSON.stringify(import.meta.resolve('@openai/codex-sdk')) + ";",
    "const original = Codex.prototype.startThread;",
    "Codex.prototype.startThread = function(options) {",
    "  if (process.env.FIXTURE === 'worker') return { run: async () => ({ finalResponse: JSON.stringify(" + JSON.stringify(plan) + ") }) };",
    "  return original.call(new Codex({ codexPathOverride: process.env.AGY_BIN }), options);",
    "};"
  ].join('\n'));
  const thread = randomUUID();
  const profile = { ...env, USERPROFILE: root, HOME: root, CODEX_THREAD_ID: thread };
  function begin(mode) {
    const turn = randomUUID();
    const w = start({ ...profile, AGY_BIN: exe, FIXTURE: mode, NODE_OPTIONS: '--import=' + pathToFileURL(preload).href }, {
      args: ['--desktop', '--codex-turn', thread, turn],
      request: { mode: undefined, prompt: undefined, ...task }
    });
    return { w, turn };
  }
  function interrupt(turn) {
    const result = spawnSync(process.execPath, [hook], { windowsHide: true, env: profile,
      input: JSON.stringify({ hook_event_name: 'Interrupt', session_id: thread, turn_id: turn }) });
    assert.equal(result.status, 0);
  }
  const planning = begin('sdk'), writing = begin('worker');
  const a = await started(planning.w), b = await started(writing.w);
  interrupt(planning.turn);
  assert.ok(fs.readdirSync(root, { recursive: true }).some(item => item.endsWith(planning.turn + '.json')));
  await cancelled(planning.w, a);
  assert.ok(b.every(alive));
  interrupt(writing.turn);
  await cancelled(writing.w, b);
  assert.equal(JSON.parse(writing.w.output).roundsUsed, 1);

  // The desktop has a separate IPC path for explicit revocation without a hook.
  const file = path.join(root, 'desktop-pids');
  const overrides = { USERPROFILE: root, HOME: root, TMP: root, TEMP: root, TMPDIR: root,
    CODEX_HOME: root, CODEX_THREAD_ID: thread, AGY_BIN: exe, FIXTURE: 'sdk', PID_FILE: file,
    NODE_OPTIONS: '--import=' + pathToFileURL(preload).href };
  const original = { ...process.env };
  let desktop;
  try {
    Object.assign(process.env, overrides);
    desktop = launch({ 'x-codex-turn-metadata': { thread_id: thread, turn_id: randomUUID() } }, task);
  } finally {
    for (const key of Object.keys(overrides)) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  }
  t.after(() => desktop.cancel());
  await until(() => fs.existsSync(file) && fs.statSync(file).size > 0);
  const pids = fs.readFileSync(file, 'utf8').split(' ').map(Number);
  desktop.cancel();
  const stopped = await desktop.finished;
  assert.equal(stopped.code, 1);
  assert.equal(stopped.result.status, 'cancelled');
  await until(() => pids.every(pid => !alive(pid)));
});
