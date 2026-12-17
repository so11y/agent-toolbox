import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createInterface } from 'node:readline';

const { DELEGATE: delegated, AGY_LOG, FAULT, SESSION = 'gemini-id' } = process.env;
const args = process.argv.slice(2);
const extra = args.includes('--add-dir') ? args[args.indexOf('--add-dir') + 1].replaceAll('\\', '/') : '';
const target = (extra ? extra + '/' : '') + (delegated ? 'other.txt' : 'hello.txt');
const resumed = args.includes('--conversation');
if (resumed) assert.equal(args[args.indexOf('--conversation') + 1], SESSION);
assert.equal(process.env.CODEX_GEMINI_CHILD, 'agy');
assert.ok(!process.env.NO_MODELS);
if (process.env.FIXTURE_PROXY) {
  const inherit = process.env.AGENT_TOOLBOX_PROXY_MODE === 'inherit';
  const expected = inherit ? 'http://old.invalid:123' : 'http://fixture:secret@proxy.invalid:' + process.env.FIXTURE_PROXY;
  assert.ok(process.env.HTTPS_PROXY === expected, 'Unexpected child proxy');
  assert.ok(process.env.NO_PROXY === (inherit ? 'local' : 'local,.bypass.invalid'), 'Unexpected child bypass list');
  console.error('Diagnostic for ' + expected);
}
assert.ok(args.includes('--sandbox') && args.includes('--json-schema'));
const planning = process.env.PLANNING === '1';
assert.equal(args.includes('accept-edits'), !planning && (!delegated || delegated === 'execute'));
// Check what actually reached the CLI after the desktop and Worker transports.
const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
if (planning || delegated === 'analyze' || delegated === 'review') {
  assert.deepEqual(settings.permissions.allow, ['command(*)']);
  assert.ok(settings.permissions.deny.includes('write_file(*)'));
  assert.ok(settings.permissions.deny.includes('edit_file(*)'));
  assert.equal(settings.enableTerminalSandbox, true);
  assert.equal(settings.allowNonWorkspaceAccess, false);
} else {
  assert.equal(settings.toolPermission, 'always-proceed');
  assert.equal(settings.permissions.allow, undefined);
}
const send = event => console.log(JSON.stringify(event));
const record = data => fs.appendFileSync(AGY_LOG, JSON.stringify(data) + '\n');
let seq = 0, descendant;
if (process.env.DESCENDANT) {
  descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { windowsHide: true, stdio: 'ignore' });
  descendant.unref();
}

for await (const line of createInterface({ input: process.stdin })) {
  const input = JSON.parse(line);
  assert.equal(input.event, 'user');
  const prompt = input.message.content;
  if (extra) {
    const context = JSON.parse(prompt.split('\n').at(-1));
    assert.equal(context.additionalWorkspaces[0].cwd, extra);
    assert.deepEqual(context.allowedPaths, []);
  }
  const second = resumed || seq > 0;
  if (delegated) {
    assert.match(prompt, /You own technical decisions/);
    assert.doesNotMatch(prompt, /to the lead/);
    if (delegated === 'review' && !second) assert.match(prompt, /git show HEAD/);
  } else if (planning) {
    assert.match(prompt, /Read-only joint planning/);
  } else {
    assert.match(prompt, /final Codex App brief/);
    if (process.env.BRIEF) assert.ok(prompt.includes(process.env.BRIEF));
  }
  if (args.includes('accept-edits')) fs.writeFileSync(target, second ? 'Hello again' : 'Hello');
  record({ kind: 'input', seq: ++seq, resumed, agy: process.pid, worker: process.ppid, child: descendant?.pid });
  if (FAULT === 'partial') process.exit(8);
  if (FAULT === 'capacity') { console.error('quota exceeded'); continue; }
  if (FAULT === 'http429') { console.error('HTTP 429 Too Many Requests'); continue; }
  if (FAULT === 'diagnostic') console.error('Read C:/work/quota/config in 429 ms');
  if (FAULT === 'broken') { console.log('{incomplete'); continue; }
  if (FAULT === 'busy') continue;
  if (seq === 1) send({ event: 'init', conversation_id: SESSION });
  if (process.env.SKILL_TEST) {
    const { skills } = JSON.parse(prompt.split('\n').at(-1));
    assert.equal(skills.length, 2);
    const read = (step_index, name, Path, state) => {
      send({ event: 'step_update', step_update: { step_index, state: 'ACTIVE',
        tool_info: { name, parameters: JSON.stringify({ Path }) } } });
      send({ event: 'step_update', step_update: { step_index, state } });
    };
    read(11, 'read_file', skills[0], 'DONE');
    read(12, 'view_file_outline', skills[1], 'DONE');
    read(13, 'read_file', 'unrelated/SKILL.md', 'DONE');
    if (process.env.SKILL_TEST !== 'missing') read(14, 'view_file', skills[1], 'FAILED');
    if (process.env.SKILL_TEST === 'retry') read(15, 'view_file', skills[1], 'DONE');
  }
  if (process.env.RETRIEVAL_TEST) {
    assert.doesNotMatch(prompt, /retrievalKey|targetId/);
    for (const step_index of [2, 3]) {
      send({ event: 'step_update', step_update: { step_index, state: 'ACTIVE',
        tool_info: { name: 'read_file', parameters: { Path: 'private-file.txt' } } } });
      send({ event: 'step_update', step_update: { step_index, state: 'DONE' } });
    }
  }
  if (process.env.CARD_TEST) {
    function tool(step_index, name, parameters, state) {
      send({ event: 'step_update', step_update: { step_index, state,
        tool_info: { name, parameters, output: 'PRIVATE OUTPUT' } } });
    }
    tool(2, 'read_file', { Path: 'src/entry.ts' }, 'ACTIVE');
    tool(2, 'read_file', { Path: 'src/entry.ts' }, 'DONE');
    tool(3, 'run_command', { CommandLine: 'rg PRIVATE' }, 'DONE');
    if (args.includes('accept-edits')) {
      tool(4, 'edit_file', { TargetFile: 'src/entry.ts', Content: 'PRIVATE source' }, 'DONE');
      tool(5, 'run_command', { CommandLine: 'node --test PRIVATE' }, 'ACTIVE');
      await new Promise(resolve => setTimeout(resolve, Number(process.env.CARD_TEST)));
      tool(5, 'run_command', { CommandLine: 'node --test PRIVATE' }, 'DONE');
    }
  }
  send({ event: 'step_update', step_update: { step_index: 1, tool_info: { name: 'private tool' } } });
  const checks = args.includes('accept-edits') ? JSON.parse(prompt.split('\n').at(-1)).checks : [];
  if (process.env.GATE_CASE) {
    const run = (step_index, command, exit_code) => {
      send({ event: 'step_update', step_update: { step_index, state: 'ACTIVE',
        tool_info: { name: 'run_command', parameters: JSON.stringify({ CommandLine: command }) } } });
      send({ event: 'step_update', step_update: { step_index, state: 'DONE',
        tool_info: { output: { exit_code } } } });
    };
    const scenario = process.env.GATE_CASE;
    run(10, checks[0], ['wrong', 'retry'].includes(scenario) ? 7 : 0);
    if (scenario === 'retry') run(11, checks[0], 0);
    if (scenario === 'unrelated') run(12, 'pytest unrelated', 1);
  }
  const structured_output = FAULT === 'plan' ?
    { status: 'blocked', message: 'Need a decision', questions: ['Which greeting?'], checks: [] } :
    { status: 'completed', message: planning ? 'proposed steps' : second ? 'continued' : 'done', questions: [],
      checks: checks.map(command => ({ command, exitCode: 0 })) };
  if (process.env.GATE_CASE === 'retry') structured_output.checks.unshift({ command: checks[0], exitCode: 7 });
  if (process.env.GATE_CASE === 'missing') structured_output.checks = [];
  if (process.env.GATE_CASE === 'collision') structured_output.checks[0].command = checks[0].replace(process.env.HTTPS_PROXY, '[proxy]');
  const conversation_id = FAULT === 'changed' ? 'another' : SESSION;
  const response = { event: 'result', result: { status: 'SUCCESS', conversation_id, num_turns: seq,
    usage: { total_tokens: 10 * seq, input_tokens: 7 * seq }, denied_actions: process.env.DENIED ? ['test'] : [],
    structured_output } };
  send(response);
  if (FAULT === 'duplicate') send(response);
}
if (FAULT === 'late-write') fs.writeFileSync('hello.txt', 'late edit');
if (FAULT === 'shutdown') process.exitCode = 7;
if (FAULT === 'slow-exit' || FAULT === 'stuck') {
  record({ kind: 'closing' });
  if (FAULT === 'stuck') setInterval(() => {}, 60000);
  else await new Promise(resolve => setTimeout(resolve, 3500));
}
