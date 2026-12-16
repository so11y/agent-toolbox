import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

export const windows = { skip: process.platform !== 'win32', timeout: 30000 };

export function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { if (e.code !== 'ESRCH') throw e; return false; }
}

export async function until(condition) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await wait(40);
  }
  assert.fail('Timed out waiting for worker state.');
}

export function workerFixture(t, cli) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-turn-'));
  // Both directions must bind their jobs even when Windows blocks .ps1 files.
  const env = { ...process.env, TMP: root, TEMP: root, TMPDIR: root, CODEX_HOME: root,
    PSExecutionPolicyPreference: 'Restricted' };
  const children = [];
  t.after(async () => {
    for (const w of children) if (w.child.exitCode === null && !w.child.signalCode) w.child.kill();
    await Promise.all(children.map(w => w.closed));
    if (path.dirname(root) === path.resolve(os.tmpdir())) {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  // A real Windows executable exercises the CLI's normal spawn path, including
  // the job inherited by a grandchild. No provider install, login or network needed.
  const source = path.join(root, 'fixture.cs');
  const exe = path.join(root, 'fixture.exe');
  fs.writeFileSync(source, [
    'using System; using System.IO; using System.Diagnostics; using System.Threading;',
    'class Fixture { static void Main(string[] args) {',
    '  if (args.Length == 1 && args[0] == "child") { Thread.Sleep(20000); return; }',
    '  Console.ReadLine();',
    '  var p = Process.Start(new ProcessStartInfo(typeof(Fixture).Assembly.Location, "child")',
    '    { UseShellExecute = false, CreateNoWindow = true });',
    '  File.WriteAllText(Environment.GetEnvironmentVariable("PID_FILE"), Process.GetCurrentProcess().Id + " " + p.Id);',
    '  Thread.Sleep(20000);',
    '} }'
  ].join('\n'));
  const framework = process.arch === 'ia32' ? 'Framework' : 'Framework64';
  execFileSync(path.join(process.env.SystemRoot, 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe'),
    ['/nologo', '/out:' + exe, source], { cwd: root, windowsHide: true, env: { ...process.env, TMP: root, TEMP: root } });

  function start(extraEnv, { args = [], stream = false, request = {} } = {}) {
    const file = path.join(root, randomUUID());
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: root, windowsHide: true, env: { ...env, ...extraEnv, PID_FILE: file }
    });
    const w = { child, file, closed: once(child, 'close'), output: '', errors: '' };
    children.push(w);
    child.stdout.on('data', chunk => { w.output += chunk; });
    child.stderr.on('data', chunk => { w.errors += chunk; });
    child.stdin.write(JSON.stringify({ mode: 'analyze', prompt: 'test', ...request }) + '\n');
    if (!stream) child.stdin.end();
    return w;
  }

  return { root, env, exe, start };
}

export async function started(w) {
  await until(() => (fs.existsSync(w.file) && fs.statSync(w.file).size > 0) || w.child.exitCode !== null);
  assert.ok(fs.existsSync(w.file), w.errors + w.output);
  const ids = fs.readFileSync(w.file, 'utf8').split(' ').map(Number);
  assert.equal(ids.length, 2);
  assert.ok(ids.every(alive));
  return ids;
}

export async function cancelled(w, ids) {
  await until(() => w.child.exitCode !== null);
  assert.equal((await w.closed)[0], 1);
  assert.equal(JSON.parse(w.output).abortedReason, 'user_interrupt');
  await until(() => ids.every(pid => !alive(pid)));
}
