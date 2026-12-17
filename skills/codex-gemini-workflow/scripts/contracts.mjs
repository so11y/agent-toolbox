import path from 'node:path';
import { z } from 'zod';
import { validScopes } from './workspace.mjs';

const text = z.string().refine(value => Boolean(value.trim()));
export const strings = z.array(text);
const requiredSkills = z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)).optional();
export const session = text.refine(id => !/^-|\s/.test(id));
const checkSchema = z.strictObject({ command: text, exitCode: z.int() });
export const reportSchema = z.strictObject({
  status: z.enum(['completed', 'blocked', 'failed']), message: text, questions: strings,
  checks: z.array(checkSchema)
}).refine(report => (report.status === 'blocked') === Boolean(report.questions.length));

// A failed scan or a malformed report must not erase independently valid
// attempts. Recovered rows are for disclosure only, never for passing a gate.
export function recoverChecks(result) {
  let raw = result?.structuredOutput ?? result?.lastMessage;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(raw?.checks)) return [];
  return raw.checks.flatMap(row => {
    const parsed = checkSchema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
}

export const workerSchema = z.object({
  code: z.int().nullable(),
  result: z.looseObject({ errors: z.array(z.unknown()).optional(), deniedActions: z.array(z.unknown()).optional() })
});
const baseline = z.strictObject({ root: text, head: text, branch: text,
  files: z.array(z.strictObject({ path: text, status: text, hash: text })) });
const downstream = z.strictObject({ cwd: text, allowedPaths: strings.min(1), excludedPaths: strings.default([]), baseline });
// A plan is a read-only phase of an already authorized implementation.
// Its immutable scope is also the common part of the final App brief.
const scope = z.strictObject({
  authorized: z.literal(true), cwd: text, goal: text, requiredSkills, decisions: strings.default([]),
  allowedPaths: strings, excludedPaths: strings.default([]), acceptance: strings.default([]),
  baseline, additionalWorkspaces: z.array(downstream).min(1).optional()
});
const implementation = scope.extend({ action: z.literal('execute'), checks: strings.default([]) });
const readTask = z.strictObject({
  mode: z.literal('delegate'), action: z.literal('analyze'), cwd: text, goal: text, requiredSkills
});
const ref = text.refine(value => !/^-|[\s\x00-\x1f]/.test(value));
const reviewTarget = z.strictObject({
  commit: ref.optional(), base: ref.optional(), uncommitted: z.literal(true).optional(), title: text.optional()
}).refine(value => [value.commit, value.base, value.uncommitted].filter(Boolean).length <= 1);
export const requestSchema = z.union([
  scope.extend({ mode: z.literal('collaborate'), action: z.literal('plan') }).refine(validScopes),
  implementation.extend({ mode: z.literal('collaborate'), instructions: text.optional(),
    paths: strings.default([]) }).refine(validScopes),
  implementation.extend({ mode: z.literal('delegate') }).refine(validScopes),
  readTask.extend({ effort: z.enum(['low', 'medium', 'high']).optional() }),
  readTask.extend({ action: z.literal('review'), review: reviewTarget.optional() })
]).refine(task => path.isAbsolute(task.cwd));

const ticket = z.strictObject({
  workflowId: z.uuid(), checkpoint: z.hash('sha256'), roundsUsed: z.int().positive(),
  mode: z.enum(['delegate', 'collaborate']), taskAction: z.enum(['plan', 'analyze', 'review', 'execute']),
  sessionId: session
});
const resumeSchema = z.union([
  ticket.extend({ message: text }),
  ticket.extend({ action: z.literal('cancel') }),
  ticket.extend({ mode: z.literal('collaborate'), taskAction: z.literal('plan'), action: z.literal('execute') })
]);

export function parseRequest(input) {
  const { resume: raw, ...request } = input;
  const resume = raw === undefined ? null : validate(raw, resumeSchema, 'resume');
  if (request.action === 'resume') {
    if (!resume) throw new Error('A continuation is required.');
    request.action = resume.taskAction;
  }
  if (request.mode === undefined) request.mode = resume?.mode ?? 'collaborate';
  if (request.action === undefined) request.action = resume?.taskAction ?? (request.mode === 'collaborate' ? 'execute' : undefined);
  const task = validate(request, requestSchema, 'task');
  if (resume && task.mode !== resume.mode) throw new Error('Continuation mode changed.');
  if (resume?.action === 'execute') {
    if (task.action !== 'execute' || !task.instructions) throw new Error('An explicit App execution brief is required.');
  } else if (resume && task.action !== resume.taskAction) throw new Error('Continuation action changed.');
  return { task, resume };
}

// Only the execution instructions, planned files and tests may be added at handoff.
// Re-parse to preserve the canonical field order used by the checkpoint digest.
export function planningScope({ instructions, paths, checks, ...task }) {
  return requestSchema.parse({ ...task, action: 'plan' });
}

// Keep the response schema within the strict JSON subset supported by AGY.
export function outputSchema(schema) {
  const { $schema, ...json } = z.toJSONSchema(schema, { override({ jsonSchema }) {
    delete jsonSchema.minimum;
    delete jsonSchema.maximum;
  } });
  return json;
}

export function validate(value, schema, field = 'response') {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid ' + [field, ...parsed.error.issues[0].path].join('.'));
  return parsed.data;
}

export function parseOutput(raw, schema) {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); }
    catch { throw new Error('Expected a single JSON result.'); }
  }
  return validate(raw, schema);
}
