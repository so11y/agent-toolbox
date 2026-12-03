import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectReadFilesFromTranscript,
  discoverInstalledSkills,
  evaluateSkillGate,
  extractCodexCwd,
  extractReferencedSkills,
  isCodexSkillsDisabled,
  isRunCodexCommand
} from '../hooks/skill-gate.mjs';

async function createFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-gate-test-'));
  const homeDir = path.join(root, 'home');
  const toolboxSkills = path.join(root, 'toolbox-skills');
  const repoDir = path.join(root, 'repo');
  const otherWorkspace = path.join(root, 'other-workspace');
  const artifactDir = path.join(root, 'artifacts');

  await fs.mkdir(path.join(homeDir, '.gemini', 'config', 'skills', 'global-only'), { recursive: true });
  await fs.writeFile(path.join(homeDir, '.gemini', 'config', 'skills', 'global-only', 'SKILL.md'), '# global-only\n');

  for (const name of ['decision-lock', 'tidy-code', 'audit-refactor-project', 'concise-plan-docs']) {
    await fs.mkdir(path.join(toolboxSkills, name), { recursive: true });
    await fs.writeFile(path.join(toolboxSkills, name, 'SKILL.md'), `# ${name}\n`);
  }

  await fs.writeFile(
    path.join(homeDir, '.gemini', 'config', 'skills.json'),
    JSON.stringify({
      entries: [
        {
          path: toolboxSkills.replaceAll('\\', '/'),
          include_only: ['decision-lock', 'tidy-code', 'audit-refactor-project', 'concise-plan-docs']
        }
      ]
    }, null, 2)
  );

  await fs.mkdir(path.join(repoDir, '.git'), { recursive: true });
  await fs.mkdir(path.join(repoDir, 'src', 'core'), { recursive: true });
  await fs.writeFile(
    path.join(repoDir, 'AGENTS.md'),
    [
      '# Repo Rules',
      'Use `decision-lock`, `tidy-code`, and `audit-refactor-project`.',
      'For docs use `concise-plan-docs`. Ignore `unknown-token`.',
      '```text',
      '`global-only` inside fenced code block should be ignored',
      '```'
    ].join('\n')
  );
  await fs.writeFile(path.join(repoDir, 'src', 'core', 'app.ts'), 'export const x = 1;\n');

  await fs.mkdir(otherWorkspace, { recursive: true });
  await fs.mkdir(artifactDir, { recursive: true });

  const transcriptPath = path.join(root, 'transcript_full.jsonl');
  await fs.writeFile(transcriptPath, '');

  return { root, homeDir, toolboxSkills, repoDir, otherWorkspace, artifactDir, transcriptPath };
}

async function writeTranscript(transcriptPath, entries) {
  const lines = entries.map((entry) => JSON.stringify(entry)).join('\n');
  await fs.writeFile(transcriptPath, lines ? `${lines}\n` : '', 'utf8');
}

test('isRunCodexCommand and extractCodexCwd detect Codex invocations without false positives', () => {
  const psCmd = [
    "@'",
    '{',
    '  "mode": "analyze",',
    '  "cwd": "D:/code/test/fulate",',
    '  "prompt": "Check a | b"',
    '}',
    '\'@ | node "D:/code/agent-toolbox/skills/codex-worker/scripts/run-codex.mjs"'
  ].join('\n');
  assert.equal(isRunCodexCommand(psCmd), true);
  assert.equal(isRunCodexCommand('& "C:\\Program Files\\nodejs\\node.exe" "D:/code/agent-toolbox/skills/codex-worker/scripts/run-codex.mjs"'), true);
  assert.equal(extractCodexCwd(psCmd, 'D:/code/agent-toolbox'), path.resolve('D:/code/test/fulate'));

  assert.equal(isRunCodexCommand('git diff skills/codex-worker/scripts/run-codex.mjs'), false);
  assert.equal(isRunCodexCommand('node --test skills/codex-worker/tests/worker_test.mjs'), false);
});

test('evaluateSkillGate denies edit_file until required skills are read, exempting auto-loaded AGENTS.md', async () => {
  const fx = await createFixture();
  try {
    const targetFile = path.join(fx.repoDir, 'src', 'core', 'app.ts');
    const basePayload = {
      cwd: fx.repoDir,
      workspacePaths: [fx.repoDir],
      transcriptPath: fx.transcriptPath,
      artifactDirectoryPath: fx.artifactDir,
      stepIdx: 10,
      toolCall: {
        name: 'edit_file',
        args: { Path: targetFile }
      }
    };

    // Nothing read yet: AGENTS.md is auto-loaded (in workspace), but 4 skills are missing.
    const denied = evaluateSkillGate(basePayload, { homeDir: fx.homeDir });
    assert.equal(denied.decision, 'deny');
    assert.doesNotMatch(denied.reason, /- AGENTS\.md:/);
    assert.match(denied.reason, /decision-lock\/SKILL\.md/);
    assert.match(denied.reason, /tidy-code\/SKILL\.md/);
    assert.match(denied.reason, /audit-refactor-project\/SKILL\.md/);
    assert.match(denied.reason, /concise-plan-docs\/SKILL\.md/);
    assert.doesNotMatch(denied.reason, /global-only/);

    // Same-turn read_file calls (stepIdx inside planner batch) must NOT satisfy the gate.
    await writeTranscript(fx.transcriptPath, [
      {
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'read_file', args: { Path: path.join(fx.toolboxSkills, 'decision-lock', 'SKILL.md') } },
          { name: 'read_file', args: { Path: path.join(fx.toolboxSkills, 'tidy-code', 'SKILL.md') } },
          { name: 'read_file', args: { Path: path.join(fx.toolboxSkills, 'audit-refactor-project', 'SKILL.md') } },
          { name: 'read_file', args: { Path: path.join(fx.toolboxSkills, 'concise-plan-docs', 'SKILL.md') } },
          { name: 'edit_file', args: { Path: targetFile } }
        ]
      }
    ]);
    const sameTurnDenied = evaluateSkillGate({ ...basePayload, stepIdx: 11 }, { homeDir: fx.homeDir });
    assert.equal(sameTurnDenied.decision, 'deny');

    // Prior-turn read_file with one ERROR step still denies the errored skill.
    await writeTranscript(fx.transcriptPath, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'read_file', args: { Path: path.join(fx.toolboxSkills, 'decision-lock', 'SKILL.md') } },
          { name: 'read_file', args: { Path: path.join(fx.toolboxSkills, 'tidy-code', 'SKILL.md') } },
          { name: 'read_file', args: { Path: path.join(fx.toolboxSkills, 'audit-refactor-project', 'SKILL.md') } },
          { name: 'read_file', args: { Path: path.join(fx.toolboxSkills, 'concise-plan-docs', 'SKILL.md') } }
        ]
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE' },
      { step_index: 3, type: 'GENERIC', status: 'ERROR', error: 'read failed' },
      { step_index: 4, type: 'GENERIC', status: 'DONE' },
      { step_index: 5, type: 'GENERIC', status: 'DONE' }
    ]);
    const errorDenied = evaluateSkillGate({ ...basePayload, stepIdx: 10 }, { homeDir: fx.homeDir });
    assert.equal(errorDenied.decision, 'deny');
    assert.match(errorDenied.reason, /tidy-code\/SKILL\.md/);
    assert.doesNotMatch(errorDenied.reason, /decision-lock\/SKILL\.md/);

    // All 4 read cleanly in a prior turn -> allow!
    await writeTranscript(fx.transcriptPath, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'read_file', args: { Path: path.join(fx.toolboxSkills, 'decision-lock', 'SKILL.md') } },
          { name: 'read_file', args: { Path: path.join(fx.toolboxSkills, 'tidy-code', 'SKILL.md') } },
          { name: 'read_file', args: { Path: path.join(fx.toolboxSkills, 'audit-refactor-project', 'SKILL.md') } },
          // Also test compact transcript double-JSON-encoded Path format
          { name: 'read_file', args: { Path: JSON.stringify(path.join(fx.toolboxSkills, 'concise-plan-docs', 'SKILL.md')) } }
        ]
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE' },
      { step_index: 3, type: 'GENERIC', status: 'DONE' },
      { step_index: 4, type: 'GENERIC', status: 'DONE' },
      { step_index: 5, type: 'GENERIC', status: 'DONE' }
    ]);
    const allowed = evaluateSkillGate({ ...basePayload, stepIdx: 10 }, { homeDir: fx.homeDir });
    assert.deepEqual(allowed, { decision: 'allow' });
  } finally {
    await fs.rm(fx.root, { recursive: true, force: true });
  }
});

test('evaluateSkillGate requires only AGENTS.md for default run-codex.mjs and full skills when keepSkills: false', async () => {
  const fx = await createFixture();
  try {
    const defaultCmd = `@'\n${JSON.stringify({ mode: 'analyze', cwd: fx.repoDir, prompt: 'Check src/' })}\n'@ | node "D:/code/agent-toolbox/skills/codex-worker/scripts/run-codex.mjs"`;
    const noSkillsCmd = `@'\n${JSON.stringify({ mode: 'analyze', cwd: fx.repoDir, keepSkills: false, prompt: 'Check src/' })}\n'@ | node "D:/code/agent-toolbox/skills/codex-worker/scripts/run-codex.mjs"`;

    assert.equal(isCodexSkillsDisabled(defaultCmd), false);
    assert.equal(isCodexSkillsDisabled(noSkillsCmd), true);

    const makePayload = (cmd, cwd = fx.otherWorkspace) => ({
      cwd,
      workspacePaths: [cwd],
      transcriptPath: fx.transcriptPath,
      artifactDirectoryPath: fx.artifactDir,
      stepIdx: 10,
      toolCall: {
        name: 'run_command',
        args: { CommandLine: cmd }
      }
    });

    // Active workspace with auto-loaded AGENTS.md allows default run-codex.mjs immediately (Codex reads skills itself).
    const activeWorkspaceAllowed = evaluateSkillGate(makePayload(defaultCmd, fx.repoDir), { homeDir: fx.homeDir });
    assert.deepEqual(activeWorkspaceAllowed, { decision: 'allow' });

    // Other repo: default run-codex.mjs requires AGENTS.md, but does NOT require referenced SKILL.md files.
    const defaultDenied = evaluateSkillGate(makePayload(defaultCmd), { homeDir: fx.homeDir });
    assert.equal(defaultDenied.decision, 'deny');
    assert.match(defaultDenied.reason, /- AGENTS\.md:/);
    assert.doesNotMatch(defaultDenied.reason, /decision-lock\/SKILL\.md/);

    // Reading only AGENTS.md allows default run-codex.mjs, while keepSkills: false still requires all referenced skills.
    await writeTranscript(fx.transcriptPath, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'read_file', args: { Path: path.join(fx.repoDir, 'AGENTS.md') } }
        ]
      }
    ]);
    assert.deepEqual(evaluateSkillGate(makePayload(defaultCmd), { homeDir: fx.homeDir }), { decision: 'allow' });

    const noSkillsDenied = evaluateSkillGate(makePayload(noSkillsCmd), { homeDir: fx.homeDir });
    assert.equal(noSkillsDenied.decision, 'deny');
    assert.doesNotMatch(noSkillsDenied.reason, /- AGENTS\.md:/);
    assert.match(noSkillsDenied.reason, /decision-lock\/SKILL\.md/);

    // Reading AGENTS.md and all 4 skills -> allows keepSkills: false too.
    await writeTranscript(fx.transcriptPath, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'read_file', args: { Path: path.join(fx.repoDir, 'AGENTS.md') } },
          { name: 'read_file', args: { Path: path.join(fx.toolboxSkills, 'decision-lock', 'SKILL.md') } },
          { name: 'read_file', args: { Path: path.join(fx.toolboxSkills, 'tidy-code', 'SKILL.md') } },
          { name: 'read_file', args: { Path: path.join(fx.toolboxSkills, 'audit-refactor-project', 'SKILL.md') } },
          { name: 'read_file', args: { Path: path.join(fx.toolboxSkills, 'concise-plan-docs', 'SKILL.md') } }
        ]
      }
    ]);
    const allowed = evaluateSkillGate(makePayload(noSkillsCmd), { homeDir: fx.homeDir });
    assert.deepEqual(allowed, { decision: 'allow' });
  } finally {
    await fs.rm(fx.root, { recursive: true, force: true });
  }
});

test('evaluateSkillGate allows artifact writes, non-Codex commands, and repos without AGENTS.md', async () => {
  const fx = await createFixture();
  try {
    const artifactWrite = evaluateSkillGate({
      cwd: fx.repoDir,
      workspacePaths: [fx.repoDir],
      transcriptPath: fx.transcriptPath,
      artifactDirectoryPath: fx.artifactDir,
      toolCall: { name: 'write_file', args: { Path: path.join(fx.artifactDir, 'plan.md') } }
    }, { homeDir: fx.homeDir });
    assert.deepEqual(artifactWrite, { decision: 'allow' });

    const normalCmd = evaluateSkillGate({
      cwd: fx.repoDir,
      workspacePaths: [fx.repoDir],
      transcriptPath: fx.transcriptPath,
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } }
    }, { homeDir: fx.homeDir });
    assert.deepEqual(normalCmd, { decision: 'allow' });

    const noAgentsEdit = evaluateSkillGate({
      cwd: fx.otherWorkspace,
      workspacePaths: [fx.otherWorkspace],
      transcriptPath: fx.transcriptPath,
      toolCall: { name: 'write_file', args: { Path: path.join(fx.otherWorkspace, 'notes.txt') } }
    }, { homeDir: fx.homeDir });
    assert.deepEqual(noAgentsEdit, { decision: 'allow' });
  } finally {
    await fs.rm(fx.root, { recursive: true, force: true });
  }
});

test('CLI entrypoint reads hook JSON on stdin and emits allow/deny JSON on stdout', async () => {
  const fx = await createFixture();
  const scriptPath = fileURLToPath(new URL('../hooks/skill-gate.mjs', import.meta.url));
  try {
    const out = execFileSync(process.execPath, [scriptPath], {
      input: JSON.stringify({
        cwd: fx.repoDir,
        workspacePaths: [fx.repoDir],
        transcriptPath: fx.transcriptPath,
        stepIdx: 5,
        toolCall: {
          name: 'edit_file',
          args: { Path: path.join(fx.repoDir, 'src', 'core', 'app.ts') }
        }
      }),
      env: { ...process.env, HOME: fx.homeDir, USERPROFILE: fx.homeDir },
      encoding: 'utf8',
      windowsHide: true
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.decision, 'deny');
    assert.match(parsed.reason, /decision-lock\/SKILL\.md/);
  } finally {
    await fs.rm(fx.root, { recursive: true, force: true });
  }
});

test('helper exports stay clean on empty inputs', () => {
  const skills = discoverInstalledSkills(null, { homeDir: path.join(os.tmpdir(), 'nonexistent-home-xyz') });
  assert.equal(skills.size, 0);
  assert.deepEqual(extractReferencedSkills('use `tidy-code`', skills), []);
  assert.equal(collectReadFilesFromTranscript('').size, 0);
});
