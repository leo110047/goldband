import { MAX_REVIEW_DIFF_BYTES, MAX_REVIEW_PROMPT_OVERHEAD_BYTES } from '../lib/review-runtime-contract';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { defineWorkflow } from '../workflows/definition';
import {
  assertFakeOnPath,
  makeFakeExecutable,
  prependFakeBin,
} from '../../scripts/lib/fake-executable.mjs';
import { digest, evidencePath, stateRoot } from '../workflows/evidence';
import { evaluateStopConditions, runWorkflowLoop } from '../workflows/loop';
import {
  CORE_WORKFLOWS,
  getWorkflow,
  integratedWorkflows,
} from '../workflows/registry';
import { findingsSchema, objectSchema } from '../workflows/schema';
import { runWorkflow } from '../workflows/runtime';
import { WorkMapStore } from '../workflows/work-map-store';
import {
  prepareSafetyGate,
  verifySafetyGate,
} from '../workflows/safety-gates';
import type { EvaluationSignalSnapshot } from '../workflows/types';
import {
  buildReviewPrompt,
  changedFilesFromPatch,
  reviewSignalFromOutput,
  reviewSteps,
  untrackedFileDiff,
} from '../workflows/review';
import { qaChecksSchema } from '../workflows/schema';
import {
  adapterFor,
  claudeRunJsonArgs,
  codexRunJsonArgs,
  MAX_HOST_DIAGNOSTIC_BYTES,
  MAX_HOST_STRUCTURED_OUTPUT_BYTES,
  parseClaudeJson,
  parseCodexUsage,
  runProcess,
} from '../workflows/host-adapter';
import {
  organizeReviewFindings,
} from '../workflows/review-engine';
import {
  MAX_REVIEW_RULES_BYTES,
  assertRulesPayloadBudget,
  buildReviewPromptTelemetry,
  coreReviewRules,
} from '../workflows/review-rules';
import {
  DEFAULT_REVIEW_HOST_TIMEOUT_MS,
  createReviewTimeBudget,
  resolveReviewTimeoutPolicy,
} from '../workflows/review-timeouts';
import {
  DEFAULT_METERED_CLAUDE_REVIEW_MAX_BUDGET_USD,
  resolveClaudeReviewBudgetPolicy,
} from '../workflows/review-budgets';

const ROOT = resolve(import.meta.dir, '..');
const PROJECT_ROOT = resolve(ROOT, '..');
let tmpHome: string;
beforeEach(() => { tmpHome = mkdtempSync(join(tmpdir(), 'goldband-workflows-')); });
afterEach(() => { rmSync(tmpHome, { recursive: true, force: true }); });

describe('workflow runtime', () => {
  test('core compatibility workflows emit evidence in mock mode', async () => {
    for (const workflow of integratedWorkflows()) {
      const options = workflow.name === 'review/code'
        ? { diffFile: resolve(ROOT, 'test/fixtures/workflows/review.diff') }
        : workflow.name === 'ios/qa'
          ? { inputFile: writeInput('core-ios-qa.json', iosQaInput()) }
            : workflow.name === 'system/upgrade'
            ? {
                inputFile: writeInput('core-system-upgrade.json', {
                  phase: 'preflight',
                }),
              }
			: workflow.name === 'plan/sync'
			  ? { inputFile: writeInput('core-plan-sync.json', { mode: 'preview', workId: 'work-1' }) }
            : {};
      const result = await runWorkflow(workflow, {
        ...options,
        mode: 'mock',
        cwd: workflow.name === 'review/code' ? reviewTargetRepository(tmpHome) : ROOT,
        goldbandHome: tmpHome,
      });
      expect(result.workflow).toBe(workflow.name);
      expect(readJsonl(workflow.name).length).toBeGreaterThan(0);
      if (workflow.entrypointType === 'compatibility') {
        const output = result.output as Record<string, unknown>;
        expect(output.mode).toBe('compatibility');
        expect(typeof output.contractPath).toBe('string');
        expect(typeof output.contractDigest).toBe('string');
      }
    }
    expect(integratedWorkflows().map((entry) => entry.name).sort())
      .toEqual([...CORE_WORKFLOWS].sort());
  });

  test('compatibility workflows fail closed in real mode', async () => {
    await expect(runWorkflow(getWorkflow('investigate/code'), {
      mode: 'real',
      host: 'codex',
      goldbandHome: tmpHome,
      cwd: ROOT,
    })).rejects.toThrow('compatibility runtime only supports mock mode');
  });

  test('experimental workflows are not runnable', async () => {
    await expect(runWorkflow(getWorkflow('release/land'), {
      goldbandHome: tmpHome,
    })).rejects.toThrow('experimental');
  });

  test('owned typed workflows expose action-specific runtime steps', () => {
    const owned = [
      'design/consult',
      'document/generate',
      'safety/guard',
      'safety/freeze',
      'safety/unfreeze',
      'context/save',
      'context/restore',
      'context/retro',
      'knowledge/recall',
      'benchmark/workflow',
      'system/health',
      'system/upgrade',
      'ios/qa',
      'plan/create',
    ];
    for (const name of owned) {
      const workflow = getWorkflow(name);
      expect(workflow.entrypointType).toBe('typed');
      expect(workflow.integrationStatus).toBe('integrated');
      expect(workflow.lifecycle).toBe('public');
      expect(workflow.steps.map((step) => step.name)).toEqual([
        `run-${name.replace('/', '-')}-owner`,
      ]);
    }
  });

  test('blocked high-risk modes stop at safety admission before their owner', async () => {
    await expect(runWorkflow(getWorkflow('ios/qa'), {
      mode: 'mock',
      cwd: ROOT,
      goldbandHome: tmpHome,
      inputFile: writeInput('ios-sync.json', { mode: 'sync' }),
    })).rejects.toThrow('ios/sync: safety gate is blocked-before-runtime');
    expect(readJsonl('ios/qa')).toMatchObject([
      {
        step: 'safety-gate:blocked',
        status: 'failed',
        error: expect.stringContaining('ios/sync'),
      },
    ]);
  });

  test('runtime-owned high-risk actions reject missing contract inputs before their owner', async () => {
    await expect(runWorkflow(getWorkflow('ios/qa'), {
      mode: 'mock',
      cwd: ROOT,
      goldbandHome: tmpHome,
    })).rejects.toThrow('ios/qa input must be an object');
    expect(readJsonl('ios/qa')).toMatchObject([{
      step: 'safety-gate:blocked',
      status: 'failed',
    }]);

    await expect(runWorkflow(getWorkflow('system/upgrade'), {
      mode: 'mock',
      cwd: ROOT,
      goldbandHome: tmpHome,
    })).rejects.toThrow('system/upgrade input must be an object');
    expect(readJsonl('system/upgrade')).toMatchObject([{
      step: 'safety-gate:blocked',
      status: 'failed',
    }]);
  });

  test('mock owners leave high-risk gates pending without successful evidence', async () => {
    const ios = await runWorkflow(getWorkflow('ios/qa'), {
      mode: 'mock',
      cwd: ROOT,
      goldbandHome: tmpHome,
      inputFile: writeInput('ios-qa-mock.json', iosQaInput()),
    });
    expect(ios.output).toMatchObject({ status: 'blocked' });
    expect(readJsonl('ios/qa').map(({ step, status }) => ({ step, status })))
      .toEqual([
        { step: 'run-ios-qa-owner', status: 'ok' },
        { step: 'safety-gate:ios/qa:pending', status: 'skipped' },
        { step: 'workflow-complete', status: 'ok' },
      ]);

    const upgrade = await runWorkflow(getWorkflow('system/upgrade'), {
      mode: 'mock',
      cwd: ROOT,
      goldbandHome: tmpHome,
      inputFile: writeInput('system-upgrade-mock.json', {
        phase: 'preflight',
      }),
    });
    expect(upgrade.output).toMatchObject({ status: 'blocked' });
    expect(
      readJsonl('system/upgrade').map(({ step, status }) => ({ step, status })),
    ).toEqual([
      { step: 'run-system-upgrade-owner', status: 'ok' },
      { step: 'safety-gate:system/upgrade:pending', status: 'skipped' },
      { step: 'workflow-complete', status: 'ok' },
    ]);
  });

  test('runtime gate verification requires declared readback artifacts', () => {
    const request = iosQaInput();
    const admission = prepareSafetyGate(getWorkflow('ios/qa'), request);
    expect(admission).not.toBeNull();
    if (!admission) return;
    const artifactRoot = join(
      stateRoot({ goldbandHome: tmpHome }),
      'workflow-runs',
      'artifacts',
    );
    mkdirSync(artifactRoot, { recursive: true });
    const artifact = join(artifactRoot, 'ios-qa-readback.json');
    const readback = {
      schemaVersion: 1,
      targetScope: request.targetScope,
      checks: request.checks,
      darwinPlatform: true,
      xcodeToolchain: true,
      simulatorInventoryDigest: 'inventory-digest',
      availableDevices: ['iPhone 16'],
      untestedDeviceCoverage: ['iPad Pro'],
    };
    writeFileSync(artifact, `${JSON.stringify(readback)}\n`);
    const output = {
      owner: 'ios qa evidence',
      operation: 'qa',
      status: 'completed',
      summary: 'Verified.',
      evidence: [],
      artifacts: [artifact],
      ...readback,
    };
    expect(verifySafetyGate(admission, request, output, {
      mode: 'real',
      goldbandHome: tmpHome,
    }))
      .toMatchObject({
        operation: 'ios/qa',
        state: 'verified',
        satisfiedPreconditions: admission.preconditions,
        verifiedReadback: admission.readback,
      });
    expect(() => verifySafetyGate(
      admission,
      request,
      { ...output, untestedDeviceCoverage: [] },
      { mode: 'real', goldbandHome: tmpHome },
    )).toThrow('untested device coverage');

    const upgradeRequest = {
      phase: 'readback',
      preflightId: 'preflight-123',
      oldVersion: '1.0.0',
      newVersion: '1.1.0',
      setupVerified: true,
    } as const;
    const upgradeAdmission = prepareSafetyGate(
      getWorkflow('system/upgrade'),
      upgradeRequest,
    );
    expect(upgradeAdmission).not.toBeNull();
    if (!upgradeAdmission) return;
    const upgradeRoot = join(
      stateRoot({ goldbandHome: tmpHome }),
      'system-upgrade',
    );
    mkdirSync(upgradeRoot, { recursive: true });
    const preflight = join(upgradeRoot, 'preflight.json');
    writeFileSync(preflight, `${JSON.stringify({
      schemaVersion: 1,
      status: 'completed',
      preflightId: upgradeRequest.preflightId,
      root: '/trusted/source',
      runtimeRoot: '/trusted/runtime',
      setupPath: '/trusted/runtime/setup',
      oldVersion: upgradeRequest.oldVersion,
      oldHead: 'old-head',
      trustedInstallation: true,
      cleanWorktree: true,
      installationChecks: [
        { id: 'runtime-present', status: 'pass', evidence: 'present' },
        { id: 'runtime-files', status: 'pass', evidence: 'complete' },
        { id: 'runtime-source', status: 'pass', evidence: 'live-link' },
      ],
      createdAt: '2026-07-16T00:00:00.000Z',
      nextCommands: [
        ['git', '-C', '/trusted/source', 'pull', '--ff-only'],
        ['/trusted/runtime/setup', '-q'],
      ],
      newVersion: upgradeRequest.newVersion,
      newHead: 'new-head',
      completedAt: '2026-07-16T00:01:00.000Z',
    })}\n`);
    const upgradeOutput = {
      owner: 'goldband setup',
      operation: 'upgrade',
      status: 'completed',
      summary: 'Verified.',
      evidence: [],
      artifacts: [preflight],
      preflightId: upgradeRequest.preflightId,
      oldVersion: upgradeRequest.oldVersion,
      newVersion: upgradeRequest.newVersion,
      newHead: 'new-head',
      setupVerified: true,
    };
    expect(verifySafetyGate(
      upgradeAdmission,
      upgradeRequest,
      upgradeOutput,
      { mode: 'real', goldbandHome: tmpHome },
    )).toMatchObject({ operation: 'system/upgrade', state: 'verified' });
    expect(() => verifySafetyGate(
      upgradeAdmission,
      upgradeRequest,
      { ...upgradeOutput, newHead: 'unread-head' },
      { mode: 'real', goldbandHome: tmpHome },
    )).toThrow('completed preflight');
  });

  test('plan sync gate verifies the exact published step and checkpoint readback', () => {
    const digest = 'a'.repeat(64);
    const remoteDigest = 'b'.repeat(64);
    const request = { mode: 'publish-step', workId: 'work-1', operationDigest: digest, stepId: 'create:map' };
    const admission = prepareSafetyGate(getWorkflow('plan/sync'), request);
    if (!admission) throw new Error('missing plan/sync safety admission');
    const baseOutput = {
      owner: 'tracker-runtime', operation: 'publish-step', status: 'completed', summary: 'done', evidence: [], artifacts: [], mode: 'publish-step', workId: 'work-1',
    };
    const validReadback = {
      status: 'pending', plan: { operationDigest: digest }, completedSteps: ['create:map'], pendingSteps: ['create:ticket:ticket-1'],
      remote: { digest: remoteDigest }, checkpoint: { operationDigest: digest, completedSteps: ['create:map'], pendingSteps: ['create:ticket:ticket-1'], lastRemoteDigest: remoteDigest },
    };
    expect(verifySafetyGate(admission, request, { ...baseOutput, readback: validReadback }, { mode: 'real' })).toMatchObject({ state: 'verified' });
    expect(() => verifySafetyGate(admission, request, { ...baseOutput, readback: { ...validReadback, completedSteps: [], blockedReason: 'readback failed' } }, { mode: 'real' })).toThrow(/blocked|complete/);
    expect(() => verifySafetyGate(admission, request, { ...baseOutput, readback: { ...validReadback, checkpoint: { ...validReadback.checkpoint, lastRemoteDigest: 'c'.repeat(64) } } }, { mode: 'real' })).toThrow('checkpoint readback mismatch');
  });

  test('design/consult validates decisions before persisting an artifact', async () => {
    await expect(runWorkflow(getWorkflow('design/consult'), {
      mode: 'real',
      host: 'codex',
      cwd: ROOT,
      goldbandHome: tmpHome,
      inputFile: writeInput('design-missing.json', { brief: 'Dashboard' }),
    })).rejects.toThrow('decisions must be an object');

    await expect(runWorkflow(getWorkflow('design/consult'), {
      mode: 'real',
      host: 'codex',
      cwd: ROOT,
      goldbandHome: tmpHome,
      inputFile: writeInput('design-incomplete.json', {
        brief: 'Dashboard',
        decisions: { typography: 'System sans' },
      }),
    })).rejects.toThrow('decisions.color must be a non-empty string');

    const result = await runWorkflow(getWorkflow('design/consult'), {
      mode: 'real',
      host: 'codex',
      cwd: ROOT,
      goldbandHome: tmpHome,
      inputFile: writeInput('design.json', {
        brief: 'Dashboard',
        decisions: {
          typography: 'System sans with tabular numerals',
          color: 'High contrast neutral palette',
          spacing: '8px scale',
          layout: 'Single focal data column',
          motion: 'Reduced-motion-safe transitions',
        },
      }),
    });
    expect(result.output).toMatchObject({
      owner: 'design',
      operation: 'consult',
      status: 'completed',
    });
    expect(readFileSync(result.artifacts[0], 'utf8')).toContain(
      'Single focal data column',
    );
  });

  test('safety freeze and unfreeze share the hook state owner', async () => {
    const oldEnv = {
      CLAUDE_PLUGIN_DATA: process.env.CLAUDE_PLUGIN_DATA,
      CLAUDE_PLUGIN_ROOT: process.env.CLAUDE_PLUGIN_ROOT,
      CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID,
    };
    process.env.CLAUDE_PLUGIN_DATA = tmpHome;
    process.env.CLAUDE_PLUGIN_ROOT = join(tmpHome, 'goldband-plugin');
    process.env.CLAUDE_CODE_SESSION_ID = 'workflow-freeze-test';
    try {
      const frozen = await runWorkflow(getWorkflow('safety/freeze'), {
        mode: 'real',
        host: 'claude',
        cwd: ROOT,
        goldbandHome: tmpHome,
      });
      const stateFile = join(
        tmpHome,
        'hook-router',
        'modes',
        'session-workflow-freeze-test.json',
      );
      expect(frozen.artifacts).toContain(stateFile);
      expect(JSON.parse(readFileSync(stateFile, 'utf8')).modes['freeze-mode'].active)
        .toBe(true);

      const editInput = JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'workflow-freeze-test',
        tool_name: 'Edit',
        tool_input: { file_path: join(ROOT, 'workflows', 'runtime.ts') },
      });
      const blockedEdit = spawnSync(
        process.execPath,
        [resolve(PROJECT_ROOT, 'hooks/scripts/hooks/hook-router.js')],
        {
          cwd: PROJECT_ROOT,
          encoding: 'utf8',
          input: editInput,
          env: { ...process.env, CLAUDE_PLUGIN_DATA: tmpHome },
        },
      );
      expect(blockedEdit.status).toBe(2);
      expect(blockedEdit.stderr).toContain('freeze-mode allows inspection only');

      const unfrozen = await runWorkflow(getWorkflow('safety/unfreeze'), {
        mode: 'real',
        host: 'claude',
        cwd: ROOT,
        goldbandHome: tmpHome,
      });
      expect(unfrozen.output).toMatchObject({ status: 'completed', active: false });

      const allowedEdit = spawnSync(
        process.execPath,
        [resolve(PROJECT_ROOT, 'hooks/scripts/hooks/hook-router.js')],
        {
          cwd: PROJECT_ROOT,
          encoding: 'utf8',
          input: editInput,
          env: { ...process.env, CLAUDE_PLUGIN_DATA: tmpHome },
        },
      );
      expect(allowedEdit.status).toBe(0);
    } finally {
      restoreEnv(oldEnv);
    }
  });

  // Without the goldband plugin's data directory, a write proceeds only when the
  // state file is named or `claude plugin list` confirms the plugin is absent.
  test('safety guard refuses a write the goldband plugin hooks would not read', async () => {
    const bin = join(tmpHome, 'fake-claude-bin');
    mkdirSync(bin, { recursive: true });
    const oldEnv = {
      CLAUDE_PLUGIN_DATA: process.env.CLAUDE_PLUGIN_DATA,
      CLAUDE_PLUGIN_ROOT: process.env.CLAUDE_PLUGIN_ROOT,
      CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID,
      CLAUDE_SESSION_ID: process.env.CLAUDE_SESSION_ID,
      GOLDBAND_DATA_DIR: process.env.GOLDBAND_DATA_DIR,
      HOOK_ROUTER_MODE_STATE_FILE: process.env.HOOK_ROUTER_MODE_STATE_FILE,
      PATH: process.env.PATH,
    };
    delete process.env.CLAUDE_PLUGIN_DATA;
    delete process.env.CLAUDE_PLUGIN_ROOT;
    delete process.env.CLAUDE_SESSION_ID;
    delete process.env.HOOK_ROUTER_MODE_STATE_FILE;
    process.env.CLAUDE_CODE_SESSION_ID = 'workflow-guard-test';
    process.env.GOLDBAND_DATA_DIR = tmpHome;
    process.env.PATH = prependFakeBin(bin, process.env.PATH);
    const stateFile = join(
      tmpHome,
      'hook-router',
      'modes',
      'session-workflow-guard-test.json',
    );
    const guard = () => {
      return runWorkflow(getWorkflow('safety/guard'), {
        mode: 'real',
        host: 'claude',
        cwd: ROOT,
        goldbandHome: tmpHome,
      });
    };
    const fakeClaude = (script: string) => {
      writeFileSync(join(bin, 'claude'), `#!/bin/sh\n${script}\n`);
      makeFakeExecutable(join(bin, 'claude'));
      assertFakeOnPath(join(bin, 'claude'));
    };
    const enabled = `printf '%s' '[{"id":"goldband@goldband","enabled":false},{"id":"goldband@goldband","enabled":true}]'`;
    const disabled = `printf '%s' '[{"id":"goldband@goldband","enabled":false}]'`;
    const expectRefused = async (plugin: string) => {
      const refused = await guard();
      expect(refused.output).toMatchObject({ status: 'blocked' });
      expect(refused.output.evidence).toContain(`goldbandPlugin=${plugin}`);
      expect(existsSync(stateFile)).toBe(false);
    };
    try {
      fakeClaude(enabled);
      await expectRefused('enabled');
      fakeClaude('exit 1');
      await expectRefused('unknown');

      // Another plugin's data directory is neither accepted nor written to.
      const otherData = join(tmpHome, 'other-plugin-data');
      process.env.CLAUDE_PLUGIN_DATA = otherData;
      // tmpHome's own path names goldband, so this root lies outside it.
      process.env.CLAUDE_PLUGIN_ROOT = '/tmp/other-plugin';
      fakeClaude(enabled);
      await expectRefused('enabled');

      fakeClaude(disabled);
      const guarded = await guard();
      expect(guarded.output).toMatchObject({ status: 'completed', active: true });
      expect(guarded.artifacts).toContain(stateFile);
      expect(existsSync(otherData)).toBe(false);

      // A named state file needs no plugin answer; CLAUDE_SESSION_ID still names the session.
      const named = join(tmpHome, 'named-mode-state.json');
      process.env.HOOK_ROUTER_MODE_STATE_FILE = named;
      delete process.env.CLAUDE_CODE_SESSION_ID;
      process.env.CLAUDE_SESSION_ID = 'workflow-guard-legacy';
      fakeClaude('exit 1');
      const pinned = await guard();
      expect(pinned.output).toMatchObject({ status: 'completed', active: true });
      expect(pinned.output.evidence).toContain('sessionId=workflow-guard-legacy');
      expect(pinned.artifacts).toContain(named);
    } finally {
      restoreEnv(oldEnv);
    }
  });

  test('document/generate emits audit artifacts and stops at PR approval', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'goldband-document-audit-'));
    try {
      mkdirSync(join(repo, 'docs'));
      writeFileSync(join(repo, 'docs', 'tutorial-example.md'), '# Tutorial\n');
      writeFileSync(join(repo, 'feature.diff'), [
        'diff --git a/src/example.ts b/src/example.ts',
        '--- a/src/example.ts',
        '+++ b/src/example.ts',
        '@@ -1 +1 @@',
        '-old',
        '+new',
        '',
      ].join('\n'));

      const result = await runWorkflow(getWorkflow('document/generate'), {
        mode: 'real',
        host: 'codex',
        cwd: repo,
        goldbandHome: tmpHome,
        diffFile: 'feature.diff',
      });
      expect(result.output).toMatchObject({
        owner: 'documentation audit',
        operation: 'audit',
        status: 'completed',
        coverage: { coverageStatus: 'documentation-review-required' },
      });
      expect(result.artifacts).toHaveLength(2);
      expect(JSON.parse(readFileSync(result.artifacts[0], 'utf8')))
        .toMatchObject({ changedFiles: ['src/example.ts'] });

      const approval = await runWorkflow(getWorkflow('document/generate'), {
        mode: 'real',
        host: 'codex',
        cwd: repo,
        goldbandHome: tmpHome,
        diffFile: 'feature.diff',
        inputFile: writeInput('document-approval.json', { updatePrBody: true }),
      });
      expect(approval.output).toMatchObject({
        status: 'blocked',
        requiresApproval: { action: 'pr-body-update' },
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('context save and restore preserve git provenance and freshness', async () => {
    const saved = await runWorkflow(getWorkflow('context/save'), {
      mode: 'real',
      host: 'codex',
      cwd: ROOT,
      goldbandHome: tmpHome,
      inputFile: writeInput('context.json', {
        summary: 'Capability convergence implementation',
        decisions: ['Retire standalone aliases'],
        nextSteps: ['Run workflow tests'],
      }),
    });
    expect(saved.output).toMatchObject({
      owner: 'context checkpoint store',
      status: 'completed',
    });

    const restored = await runWorkflow(getWorkflow('context/restore'), {
      mode: 'real',
      host: 'codex',
      cwd: ROOT,
      goldbandHome: tmpHome,
    });
    expect(restored.output).toMatchObject({
      status: 'completed',
      stale: false,
    });
  });

  test('context save remains available without a committed Git HEAD', async () => {
    for (const initializeGit of [false, true]) {
      const directory = mkdtempSync(join(tmpdir(), 'goldband-context-unborn-'));
      try {
        if (initializeGit) {
          spawnSync('git', ['init'], { cwd: directory, encoding: 'utf8' });
        }
        const saved = await saveContext(
          directory,
          initializeGit ? 'Unborn repository context' : 'Non-Git context',
        );
        expect(saved.output).toMatchObject({
          owner: 'context checkpoint store',
          status: 'completed',
        });
        const checkpoint = JSON.parse(readFileSync(saved.artifacts[0], 'utf8'));
        expect(checkpoint).toMatchObject({ head: 'unborn' });
        expect(checkpoint).not.toHaveProperty('activeWorkId');
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  });

  test('context restore selects the newest checkpoint for the current branch', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'goldband-context-branches-'));
    try {
      spawnSync('git', ['init'], { cwd: repo, encoding: 'utf8' });
      writeFileSync(join(repo, 'tracked.txt'), 'initial\n');
      commitAll(repo, 'initial');
      spawnSync('git', ['checkout', '-b', 'branch-a'], {
        cwd: repo,
        encoding: 'utf8',
      });
      await runWorkflow(getWorkflow('context/save'), {
        mode: 'real',
        host: 'codex',
        cwd: repo,
        goldbandHome: tmpHome,
        inputFile: writeInput('context-a.json', { summary: 'Branch A context' }),
      });

      spawnSync('git', ['checkout', '-b', 'branch-b'], {
        cwd: repo,
        encoding: 'utf8',
      });
      await runWorkflow(getWorkflow('context/save'), {
        mode: 'real',
        host: 'codex',
        cwd: repo,
        goldbandHome: tmpHome,
        inputFile: writeInput('context-b.json', { summary: 'Branch B context' }),
      });

      spawnSync('git', ['checkout', 'branch-a'], {
        cwd: repo,
        encoding: 'utf8',
      });
      const restored = await runWorkflow(getWorkflow('context/restore'), {
        mode: 'real',
        host: 'codex',
        cwd: repo,
        goldbandHome: tmpHome,
      });
      expect(restored.output).toMatchObject({
        status: 'completed',
        stale: false,
        saved: { branch: 'branch-a', summary: 'Branch A context' },
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('context save and restore round trip an active Work Map reference', async () => {
    const repo = contextRepo();
    try {
      const plan = await createRuntimeWorkMap(repo, workMapInput());
      const map = (plan.output as { map: { id: string; revision: number } }).map;
      await saveContext(repo, 'active-map-context');
      const restored = await restoreContext(repo);
      expect(restored.output).toMatchObject({
        stale: false,
        staleReasons: [],
        workMap: {
          id: map.id,
          savedRevision: 1,
          currentRevision: 1,
        },
        frontier: ['ticket-a'],
        nextAction: 'Execute frontier ticket ticket-a.',
      });
      const saved = (restored.output as { saved: Record<string, unknown> }).saved;
      expect(saved).toMatchObject({
        activeWorkId: map.id,
        workMapRevision: 1,
        activeTicketId: null,
      });
      expect(saved).not.toHaveProperty('destination');
      expect(saved).not.toHaveProperty('tickets');
      expect(saved).not.toHaveProperty('fog');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('context restore reports git and Work Map revision changes separately', async () => {
    const repo = contextRepo();
    try {
      const plan = await createRuntimeWorkMap(repo, workMapInput());
      const map = (plan.output as { map: { id: string } }).map;
      await saveContext(repo, 'stale-map-context');
      const store = new WorkMapStore({ cwd: repo, goldbandHome: tmpHome });
      store.update(map.id, 1, 'block', 'codex', (currentMap) => ({
        ...currentMap,
        status: 'blocked',
      }));
      writeFileSync(join(repo, 'tracked.txt'), 'changed\n');
      const restored = await restoreContext(repo);
      expect(restored.output).toMatchObject({
        stale: true,
        frontier: ['ticket-a'],
        nextAction: 'Refresh the context checkpoint before executing a frontier ticket.',
      });
      const reasons = (restored.output as { staleReasons: string[] }).staleReasons;
      expect(reasons).toContain('git-worktree-changed');
      expect(reasons).toContain('work-map-revision-changed');
      expect(reasons).toContain('work-map-digest-changed');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('context restore reports a missing referenced Work Map', async () => {
    const repo = contextRepo();
    try {
      const plan = await createRuntimeWorkMap(repo, workMapInput());
      const map = (plan.output as { map: { id: string } }).map;
      await saveContext(repo, 'missing-map-context');
      const store = new WorkMapStore({ cwd: repo, goldbandHome: tmpHome });
      rmSync(store.mapPath(map.id));
      const restored = await restoreContext(repo);
      expect(restored.output).toMatchObject({
        stale: true,
        staleReasons: ['work-map-missing'],
        workMap: null,
        frontier: [],
        nextAction: 'Recreate or explicitly select the missing Work Map.',
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('context restore does not resume a cancelled Work Map', async () => {
    const repo = contextRepo();
    try {
      const plan = await createRuntimeWorkMap(repo, workMapInput());
      const map = (plan.output as { map: { id: string } }).map;
      const store = new WorkMapStore({ cwd: repo, goldbandHome: tmpHome });
      store.update(map.id, 1, 'cancel', 'codex', (currentMap) => ({
        ...currentMap,
        status: 'cancelled',
      }));
      await saveContext(repo, 'cancelled-map-context');
      const restored = await restoreContext(repo);
      expect(restored.output).toMatchObject({
        stale: false,
        workMap: { status: 'cancelled' },
        nextAction: 'Create or select a non-cancelled Work Map before continuing.',
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('context restore does not resume a completed Work Map', async () => {
    const repo = contextRepo();
    try {
      const input = workMapInput();
      input.tickets[0].status = 'cancelled';
      const plan = await createRuntimeWorkMap(repo, input);
      const map = (plan.output as { map: { id: string } }).map;
      const store = new WorkMapStore({ cwd: repo, goldbandHome: tmpHome });
      store.update(map.id, 1, 'execute', 'codex', (currentMap) => ({
        ...currentMap,
        status: 'executing',
      }));
      store.update(map.id, 2, 'verify', 'codex', (currentMap) => ({
        ...currentMap,
        status: 'verifying',
      }));
      store.update(map.id, 3, 'complete', 'codex', (currentMap) => ({
        ...currentMap,
        status: 'completed',
      }));
      await saveContext(repo, 'completed-map-context');
      const restored = await restoreContext(repo);
      expect(restored.output).toMatchObject({
        stale: false,
        workMap: { status: 'completed' },
        frontier: [],
        nextAction: 'Archive the completed Work Map or create a new one for new work.',
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('context save rejects a map that diverges from transition history', async () => {
    const repo = contextRepo();
    try {
      const plan = await createRuntimeWorkMap(repo, workMapInput());
      const map = (plan.output as { map: { id: string } }).map;
      const store = new WorkMapStore({ cwd: repo, goldbandHome: tmpHome });
      const tampered = JSON.parse(readFileSync(store.mapPath(map.id), 'utf8'));
      tampered.destination = 'Tampered but schema-valid Work Map outcome';
      writeFileSync(store.mapPath(map.id), `${JSON.stringify(tampered, null, 2)}\n`);
      await expect(saveContext(repo, 'tampered-map-context')).rejects.toThrow(
        'Work Map history integrity mismatch',
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('context restore returns every frontier ticket without choosing one', async () => {
    const repo = contextRepo();
    try {
      const input = workMapInput();
      input.tickets.push({
        ...input.tickets[0],
        id: 'ticket-b',
        title: 'Create the second artifact',
      });
      await createRuntimeWorkMap(repo, input);
      await saveContext(repo, 'multiple-frontier-context');
      const restored = await restoreContext(repo);
      expect(restored.output).toMatchObject({
        stale: false,
        frontier: ['ticket-a', 'ticket-b'],
        nextAction: 'Select one ticket from the complete frontier before execution.',
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('system/health blocks empty, incomplete, stale, and drifted installs', async () => {
    const home = mkdtempSync(join(tmpdir(), 'goldband-health-home-'));
    const source = mkdtempSync(join(tmpdir(), 'goldband-health-source-'));
    const oldHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const empty = await runWorkflow(getWorkflow('system/health'), {
        mode: 'real',
        host: 'codex',
        cwd: ROOT,
        goldbandHome: tmpHome,
      });
      expect(empty.output).toMatchObject({ status: 'blocked' });
      expect(checkStatus(empty.output, 'runtime-present')).toBe('fail');

      const upgrade = await runWorkflow(getWorkflow('system/upgrade'), {
        mode: 'real',
        host: 'codex',
        cwd: ROOT,
        goldbandHome: tmpHome,
        inputFile: writeInput('upgrade-empty-home.json', {
          phase: 'preflight',
        }),
      });
      expect(upgrade.output).toMatchObject({ status: 'blocked' });
      expect(checkStatus(upgrade.output, 'runtime-present')).toBe('fail');
      expect(readJsonl('system/upgrade').map(({ step, status }) => ({ step, status })))
        .toContainEqual({
          step: 'safety-gate:system/upgrade:pending',
          status: 'skipped',
        });

      const runtime = join(home, '.codex', 'skills', 'goldband');
      mkdirSync(runtime, { recursive: true });
      writeFileSync(join(runtime, 'VERSION'), '0.1.0\n');
      const incomplete = await runWorkflow(getWorkflow('system/health'), {
        mode: 'real',
        host: 'codex',
        cwd: ROOT,
        goldbandHome: tmpHome,
      });
      expect(checkStatus(incomplete.output, 'runtime-files')).toBe('fail');

      writeRuntimeFixture(source, 'source-contract');
      writeRuntimeFixture(runtime, 'source-contract');
      writeFileSync(join(runtime, '.installed-source'), `${source}\n`);
      writeFileSync(join(runtime, '.installed-contract'), 'stale-contract\n');
      const stale = await runWorkflow(getWorkflow('system/health'), {
        mode: 'real',
        host: 'codex',
        cwd: ROOT,
        goldbandHome: tmpHome,
      });
      expect(checkStatus(stale.output, 'installed-contract')).toBe('fail');
      expect(checkStatus(stale.output, 'source-install-drift')).toBe('pass');

      writeFileSync(
        join(runtime, '.installed-contract'),
        `${contractFingerprint(source)}\n`,
      );
      writeFileSync(join(runtime, 'setup'), 'runtime drift\n');
      const drift = await runWorkflow(getWorkflow('system/health'), {
        mode: 'real',
        host: 'codex',
        cwd: ROOT,
        goldbandHome: tmpHome,
      });
      expect(checkStatus(drift.output, 'installed-contract')).toBe('pass');
      expect(checkStatus(drift.output, 'source-install-drift')).toBe('fail');
    } finally {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
      rmSync(home, { recursive: true, force: true });
      rmSync(source, { recursive: true, force: true });
    }
  });

  test('runtime rejects invocations outside manifest hostSupport', async () => {
    await expect(runWorkflow(getWorkflow('safety/freeze'), {
      mode: 'real',
      host: 'codex',
      cwd: ROOT,
      goldbandHome: tmpHome,
    })).rejects.toThrow('safety/freeze: host codex is not supported');
  });

  test('plan/create persists the same typed Work Map for Claude and Codex hosts', async () => {
    for (const host of ['claude', 'codex'] as const) {
      const result = await runWorkflow(getWorkflow('plan/create'), {
        mode: 'real',
        host,
        cwd: ROOT,
        goldbandHome: join(tmpHome, host),
        inputFile: writeInput(`plan-${host}.json`, workMapInput()),
      });
      expect(result.output).toMatchObject({
        owner: 'work-map-store',
        operation: 'create',
        status: 'completed',
        revision: 1,
        frontier: ['ticket-a'],
        mock: false,
      });
      expect(result.artifacts).toHaveLength(4);
    }
  });

  test('benchmark/workflow aggregates supplied measurements without running a shell', async () => {
    const result = await runWorkflow(getWorkflow('benchmark/workflow'), {
      mode: 'real',
      host: 'codex',
      cwd: ROOT,
      goldbandHome: tmpHome,
      inputFile: writeInput('benchmark.json', {
        label: 'manifest generation',
        metric: 'duration_ms',
        conditions: 'Bun 1.3.11, warm checkout',
        sourceEvidence: 'workflow-runs/raw/manifest-generation.jsonl',
        samples: [10, 12, 11, 15],
      }),
    });
    expect(result.output).toMatchObject({
      status: 'completed',
      report: { count: 4, mean: 12, median: 11.5 },
    });
  });

  async function runBenchmark(input: Record<string, unknown>) {
    return runWorkflow(getWorkflow('benchmark/workflow'), {
      mode: 'real',
      host: 'codex',
      cwd: ROOT,
      goldbandHome: tmpHome,
      inputFile: writeInput('benchmark-comparison.json', {
        label: 'manifest generation',
        metric: 'duration_ms',
        conditions: 'Bun 1.3.11, warm checkout',
        sourceEvidence: 'workflow-runs/raw/manifest-generation.jsonl',
        ...input,
      }),
    });
  }

  test('benchmark/workflow reports improved only when sample ranges do not overlap', async () => {
    const improved = await runBenchmark({
      direction: 'lower-is-better',
      baselineSamples: [20, 22, 21],
      samples: [10, 12, 11],
      ceiling: 5,
    });
    expect(improved.output).toMatchObject({
      status: 'completed',
      report: {
        direction: 'lower-is-better',
        verdict: 'improved',
        baseline: { count: 3, min: 20, max: 22, median: 21 },
        median: 11,
        ceiling: 5,
        ceilingGapRatio: 2.2,
      },
    });

    // The candidate mean is lower, but one candidate sample is no better than
    // the best baseline sample, so variation cannot be ruled out.
    const overlapping = await runBenchmark({
      direction: 'lower-is-better',
      baselineSamples: [20, 22, 21],
      samples: [10, 12, 20],
    });
    expect(overlapping.output).toMatchObject({
      status: 'completed',
      report: { verdict: 'inconclusive' },
    });

    const regressed = await runBenchmark({
      direction: 'lower-is-better',
      baselineSamples: [10, 12, 11],
      samples: [20, 22, 21],
    });
    expect(regressed.output).toMatchObject({ report: { verdict: 'regressed' } });
  });

  test('benchmark/workflow orients the verdict and ceiling gap by direction', async () => {
    const improved = await runBenchmark({
      metric: 'items_per_second',
      direction: 'higher-is-better',
      baselineSamples: [100, 110],
      samples: [200, 250],
      ceiling: 900,
    });
    expect(improved.output).toMatchObject({
      report: { verdict: 'improved', ceilingGapRatio: 4 },
    });

    const regressed = await runBenchmark({
      metric: 'items_per_second',
      direction: 'higher-is-better',
      baselineSamples: [200, 250],
      samples: [100, 110],
    });
    expect(regressed.output).toMatchObject({ report: { verdict: 'regressed' } });
  });

  test('benchmark/workflow rejects comparisons it cannot decide', async () => {
    const beatsCeiling = await runBenchmark({
      direction: 'lower-is-better',
      samples: [4, 6],
      ceiling: 5,
    });
    expect(beatsCeiling.output).toMatchObject({
      status: 'blocked',
      summary: expect.stringContaining('beats the stated ceiling'),
    });

    const oneBaselineSample = await runBenchmark({
      direction: 'lower-is-better',
      baselineSamples: [20],
      samples: [10, 12],
    });
    expect(oneBaselineSample.output).toMatchObject({
      status: 'blocked',
      summary: 'At least two baseline samples are required.',
    });

    await expect(
      runBenchmark({ baselineSamples: [20, 22], samples: [10, 12] }),
    ).rejects.toThrow('direction is required');
    await expect(
      runBenchmark({ direction: 'faster', ceiling: 5, samples: [10, 12] }),
    ).rejects.toThrow('direction must be one of');
    await expect(
      runBenchmark({ direction: 'lower-is-better', ceiling: 0, samples: [10, 12] }),
    ).rejects.toThrow('ceiling must be a positive finite number');
  });

  test('system/upgrade fails closed without typed authorization', async () => {
    const result = await runWorkflow(getWorkflow('system/upgrade'), {
      mode: 'real',
      host: 'codex',
      cwd: ROOT,
      goldbandHome: tmpHome,
      inputFile: writeInput('upgrade.json', { phase: 'preflight' }),
    });
    expect(result.output).toMatchObject({
      owner: 'goldband setup',
      operation: 'upgrade',
      status: 'blocked',
    });
    expect(readJsonl('system/upgrade').map((event) => event.step)).toEqual([
      'run-system-upgrade-owner',
      'safety-gate:system/upgrade:pending',
      'workflow-complete',
    ]);
  });

  test('system/upgrade preflight records pending commands without pulling', async () => {
    const home = mkdtempSync(join(tmpdir(), 'goldband-upgrade-home-'));
    const upstream = mkdtempSync(join(tmpdir(), 'goldband-upgrade-upstream-'));
    const source = join(home, 'source');
    const oldHome = process.env.HOME;
    const gitOk = (cwd: string, args: string[]) => {
      const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (result.status !== 0) throw new Error(result.stderr || result.stdout);
      return result.stdout.trim();
    };
    process.env.HOME = home;
    try {
      gitOk(upstream, ['init', '-q', '-b', 'main']);
      gitOk(upstream, ['config', 'user.name', 'Goldband Test']);
      gitOk(upstream, ['config', 'user.email', 'goldband@example.invalid']);
      writeRuntimeFixture(upstream, 'upgrade-contract');
      gitOk(upstream, ['add', '.']);
      gitOk(upstream, ['commit', '-q', '-m', 'base']);
      gitOk(home, ['clone', '-q', upstream, source]);
      writeFileSync(join(upstream, 'VERSION'), '0.2.0\n');
      gitOk(upstream, ['commit', '-q', '-am', 'next']);
      const head = gitOk(source, ['rev-parse', 'HEAD']);
      mkdirSync(join(home, '.codex', 'skills'), { recursive: true });
      symlinkSync(source, join(home, '.codex', 'skills', 'goldband'));

      const result = await runWorkflow(getWorkflow('system/upgrade'), {
        mode: 'real',
        host: 'codex',
        cwd: ROOT,
        goldbandHome: tmpHome,
        inputFile: writeInput('upgrade-preflight.json', { phase: 'preflight' }),
      });
      const output = result.output as Record<string, any>;
      expect(output).toMatchObject({ owner: 'goldband setup', status: 'blocked' });
      expect(output.nextCommands).toContainEqual([
        'git', '-C', realpathSync(source), 'pull', '--ff-only',
      ]);
      expect(output.artifacts).toHaveLength(1);
      const state = JSON.parse(readFileSync(output.artifacts[0], 'utf8'));
      expect(state).toMatchObject({
        status: 'pending',
        preflightId: output.preflightId,
        oldVersion: '0.1.0',
        oldHead: head,
      });
      expect(gitOk(source, ['rev-parse', 'HEAD'])).toBe(head);
    } finally {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
      rmSync(home, { recursive: true, force: true });
      rmSync(upstream, { recursive: true, force: true });
    }
  });

  test('iteration cap and repeated-blocker stop condition are enforced', async () => {
    await expect(runWorkflow(getWorkflow('review/code'), {
      iteration: 3,
      goldbandHome: tmpHome,
    })).rejects.toThrow('iteration cap');

    const result = await runWorkflow(getWorkflow('investigate/code'), {
      repeatedBlocker: true,
      goldbandHome: tmpHome,
      cwd: ROOT,
    });
    expect(readJsonl(result.workflow)).toHaveLength(1);
  });

  test('loop stops at iteration cap with the right reason', async () => {
    const result = await runWorkflowLoop(signalWorkflow({
      stopConditions: ['target-met', 'iteration-cap'],
      signals: [
        { kind: 'generic', score: 2 },
        { kind: 'generic', score: 1 },
      ],
    }), { goldbandHome: tmpHome });

    expect(result.iterationCount).toBe(2);
    expect(result.stopReason).toBe('iteration-cap');
    expect(result.signalTrail.map((entry) => entry.signal.kind)).toEqual(['generic', 'generic']);
  });

  test('iteration cap is an implicit loop stop condition', async () => {
    const result = await runWorkflowLoop(signalWorkflow({
      stopConditions: ['target-met'],
      signals: [
        { kind: 'generic', score: 2 },
        { kind: 'generic', score: 1 },
      ],
    }), { goldbandHome: tmpHome });

    expect(result.iterationCount).toBe(2);
    expect(result.stopReason).toBe('iteration-cap');
  });

  test('target-met can stop the loop after the first iteration', async () => {
    const result = await runWorkflowLoop(signalWorkflow({
      signals: [{ kind: 'generic', score: 0, targetMet: true }],
    }), { goldbandHome: tmpHome });

    expect(result.iterationCount).toBe(1);
    expect(result.stopReason).toBe('target-met');
  });

  test('loop rejects workflows without signal hooks before writing evidence', () => {
    const result = runCli(['investigate/code', '--loop', '--mode', 'mock'], {
      GOLDBAND_HOME: tmpHome,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('does not support --loop');
    expect(existsSync(evidencePath('investigate/code', { goldbandHome: tmpHome }))).toBe(false);
  });

  test('same-blocker-repeated is inferred from consecutive signals', () => {
    const decision = evaluateStopConditions(signalWorkflow({
      stopConditions: ['same-blocker-repeated'],
      signals: [],
    }), {
      iteration: 2,
      previousSignal: { kind: 'generic', score: 5, blockerKey: 'missing-config' },
      stopHistory: [],
    }, { kind: 'generic', score: 5, blockerKey: 'missing-config' });

    expect(decision.matched).toBe(true);
    expect(decision.condition).toBe('same-blocker-repeated');
  });

  test('same-blocker-repeated stops a loop without external flags', async () => {
    const result = await runWorkflowLoop(signalWorkflow({
      stopConditions: ['same-blocker-repeated', 'iteration-cap'],
      signals: [
        { kind: 'generic', score: 5, blockerKey: 'missing-config' },
        { kind: 'generic', score: 5, blockerKey: 'missing-config' },
      ],
    }), { goldbandHome: tmpHome });

    expect(result.iterationCount).toBe(2);
    expect(result.stopReason).toBe('same-blocker-repeated');
  });

  test('review blocker key ignores summary wording changes', () => {
    const workflow = getWorkflow('review/code');
    const previousSignal = reviewSignalFromOutput({ findings: [{
      kind: 'defect',
      file: 'src/example.ts',
      line: 2,
      severity: 'high',
      summary: 'First wording for the defect.',
      evidence: '`+ riskyChange();` is still present.',
    }], diagnostics: [] }, workflowContext(workflow), 'verify-findings');
    const currentSignal = reviewSignalFromOutput({ findings: [{
      kind: 'defect',
      file: 'src/example.ts',
      line: 2,
      severity: 'high',
      summary: 'Different wording for the same defect.',
      evidence: '  `+ riskyChange();`   is still present. ',
    }], diagnostics: [] }, workflowContext(workflow), 'verify-findings');

    expect(previousSignal?.blockerKey).not.toContain('First wording');
    expect(previousSignal?.blockerKey).toBe(currentSignal?.blockerKey);
  });

  test('no-improvement stops when signal score is flat', async () => {
    const result = await runWorkflowLoop(signalWorkflow({
      stopConditions: ['target-met', 'no-improvement', 'iteration-cap'],
      iterationCap: 3,
      signals: [
        { kind: 'generic', score: 1 },
        { kind: 'generic', score: 1 },
      ],
    }), { goldbandHome: tmpHome });

    expect(result.iterationCount).toBe(2);
    expect(result.stopReason).toBe('no-improvement');
  });

  test('schema validation failures write failed evidence', async () => {
    const workflow = defineWorkflow({
      name: 'schema-fails',
      target: 'Fail when step output is malformed.',
      evaluationSignal: 'Runtime throws explicit schema error.',
      iterationCap: 1,
      stopConditions: ['target-met'],
      contractPath: 'README.md',
      entrypointType: 'typed',
      integrationStatus: 'integrated',
      lifecycle: 'public',
      runtimeOwner: 'test-runtime',
      hostSupport: ['claude'],
      riskLevel: 'low',
      evidencePolicy: 'JSONL',
      migrationNotes: 'test',
      nextStep: 'test',
      steps: [{
        name: 'bad-output',
        kind: 'typed',
        produces: objectSchema,
        run: () => 'not-object',
      }],
    });

    await expect(runWorkflow(workflow, { goldbandHome: tmpHome }))
      .rejects.toThrow('expected object output');
    const event = readJsonl('schema-fails')[0];
    expect(event.status).toBe('failed');
    expect(event.error).toContain('expected object output');
  });

  test('review/code typed flow renders validated report', async () => {
    const result = await runWorkflow(getWorkflow('review/code'), {
      mode: 'mock',
      cwd: reviewTargetRepository(tmpHome),
      goldbandHome: tmpHome,
      diffFile: resolve(ROOT, 'test/fixtures/workflows/review.diff'),
    });
    expect(String(result.output)).toContain('Mock review finding');
    expect(String(result.output)).toContain('Code observation: + riskyChange();');
    expect(String(result.output)).toContain('Suggested verification (not executed): Run the focused mock review regression test.');
    const reportArtifact = result.artifacts.find((file) => file.endsWith('-code.md'));
    expect(reportArtifact).toBeDefined();
    const savedReport = readFileSync(reportArtifact as string, 'utf8');
    expect(savedReport).toContain('Code observation: + riskyChange();');
    expect(savedReport).toContain('Suggested verification (not executed): Run the focused mock review regression test.');
    const events = readJsonl('review/code');
    expect(events.map((event) => event.step)).toContain('collect-diff');
    expect(events.map((event) => event.step)).toContain('render-report');
    expect(events.every((event) => event.runId === result.runId)).toBe(true);
    const telemetry = JSON.parse(
      readFileSync(
        join(
          tmpHome,
          'workflow-runs',
          'telemetry',
          `${result.runId}-review-prompt.json`,
        ),
        'utf8',
      ),
    );
    expect(telemetry.host).toBe('mock');
    expect(telemetry.rulesCount).toBeGreaterThan(0);
    expect(telemetry.rulesBytes).toBeGreaterThan(0);
    expect(telemetry.promptBytes).toBeGreaterThan(telemetry.rulesBytes);
    expect(telemetry).not.toHaveProperty('selectedSpecialists');
    expect(telemetry.hostTimeoutMs).toBe(12 * 60 * 1000);
    expect(telemetry.passTimeoutMs).toBe(12 * 60 * 1000);
    expect(telemetry).not.toHaveProperty('specialistMode');
    expect(JSON.stringify(telemetry)).not.toContain('Architecture and Integration Boundaries');
  });

  test('review timeout policy defaults to the single-reviewer budget', () => {
    expect(resolveReviewTimeoutPolicy({})).toEqual({
      hostTimeoutMs: DEFAULT_REVIEW_HOST_TIMEOUT_MS,
      passTimeoutMs: 12 * 60 * 1000,
    });
  });

  test('review timeout overrides fail closed when invalid or internally inconsistent', () => {
    expect(() => resolveReviewTimeoutPolicy({ reviewHostTimeoutMs: 59_000 }))
      .toThrow('--review-host-timeout-seconds must be between 60 and 1800 seconds');
    expect(() => resolveReviewTimeoutPolicy({ reviewPassTimeoutMs: 1_801_000 }))
      .toThrow('--review-pass-timeout-seconds must be between 60 and 1800 seconds');
    expect(() => resolveReviewTimeoutPolicy({
      reviewHostTimeoutMs: 10 * 60 * 1000,
      reviewPassTimeoutMs: 8 * 60 * 1000,
    })).toThrow(
      '--review-host-timeout-seconds cannot exceed --review-pass-timeout-seconds',
    );
  });

  test('review time budget caps host calls at the remaining pass deadline', () => {
    let now = 0;
    const budget = createReviewTimeBudget({}, () => now);
    expect(budget.nextHostTimeoutMs()).toBe(DEFAULT_REVIEW_HOST_TIMEOUT_MS);
    now = 10 * 60 * 1000;
    expect(budget.nextHostTimeoutMs()).toBe(2 * 60 * 1000);
    now = 12 * 60 * 1000;
    expect(() => budget.nextHostTimeoutMs()).toThrow(
      'review/code pass timed out after 720000ms',
    );
    const inherited = createReviewTimeBudget(
      {},
      () => 90_000,
      0,
    );
    expect(inherited.remainingPassTimeoutMs()).toBe(630_000);
  });

  test('review time budget uses monotonic elapsed time instead of wall-clock timestamps', () => {
    const originalDateNow = Date.now;
    let wallClockNow = 10_000_000;
    Date.now = () => wallClockNow;
    try {
      const budget = createReviewTimeBudget({});
      const beforeRollback = budget.remainingPassTimeoutMs();
      wallClockNow -= 60 * 60 * 1000;
      const afterRollback = budget.remainingPassTimeoutMs();
      expect(afterRollback).toBeLessThanOrEqual(beforeRollback);
    } finally {
      Date.now = originalDateNow;
    }
  });

  test('review/code runtime rejects loops before the first model pass', () => {
    const result = runCli(['review/code', '--loop', '--mode', 'mock'], {
      GOLDBAND_HOME: tmpHome,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('review/code does not support --loop');
    expect(existsSync(evidencePath('review/code', { goldbandHome: tmpHome }))).toBe(false);
  });

  test('qa/app loop reruns only failed checks', async () => {
    const result = await runWorkflowLoop(getWorkflow('qa/app'), {
      mode: 'mock',
      cwd: ROOT,
      goldbandHome: tmpHome,
    });

    expect(result.iterationCount).toBe(2);
    expect(result.stopReason).toBe('target-met');
    expect(result.signalTrail.map((entry) => signalCount(entry.signal))).toEqual([1, 0]);

    const events = readJsonl('qa/app').filter((event) => event.runId === result.runId);
    const selectEvents = events.filter((event) => event.step === 'select-checks');
    expect(selectEvents).toHaveLength(2);
    expect(selectEvents[0].outputDigest).not.toBe(selectEvents[1].outputDigest);
    const secondChecks = events.find((event) => event.step === 'run-checks' && event.iteration === 2);
    expect(secondChecks?.signalSnapshot.checkCount).toBe(1);
  });

  test('qa schema errors use qa check field labels', () => {
    expect(() => qaChecksSchema.validate([{ label: 'Missing id' }]))
      .toThrow('qa check.id must be a non-empty string');
  });

  test('loop max iterations cannot exceed registry cap', async () => {
    await expect(runWorkflowLoop(getWorkflow('qa/app'), {
      mode: 'mock',
      cwd: ROOT,
      goldbandHome: tmpHome,
      maxIterations: 3,
    })).rejects.toThrow('cannot exceed registry cap');
  });

  test('CLI rejects real mode without a real host and invalid enums', () => {
    const noHost = runCli(['review/code', '--mode', 'real']);
    expect(noHost.status).toBe(2);
    expect(noHost.stderr).toContain('--mode real requires --host claude or --host codex');

    const badMode = runCli(['review/code', '--mode', 'banana']);
    expect(badMode.status).toBe(2);
    expect(badMode.stderr).toContain('invalid --mode: banana');

    const badHost = runCli(['review/code', '--mode', 'real', '--host', 'mock']);
    expect(badHost.status).toBe(2);
    expect(badHost.stderr).toContain('--mode real requires --host claude or --host codex');

    const removedSpecialists = runCli(['review/code', '--specialists', 'banana']);
    expect(removedSpecialists.status).toBe(2);
    expect(removedSpecialists.stderr).toContain('unknown argument: --specialists');

    const partialTimeout = runCli([
      'review/code',
      '--review-host-timeout-seconds',
      '60seconds',
    ]);
    expect(partialTimeout.status).toBe(2);
    expect(partialTimeout.stderr).toContain(
      '--review-host-timeout-seconds requires a whole number of seconds',
    );

    const excessiveTimeout = runCli([
      'review/code',
      '--review-pass-timeout-seconds',
      '1801',
    ]);
    expect(excessiveTimeout.status).toBe(2);
    expect(excessiveTimeout.stderr).toContain(
      '--review-pass-timeout-seconds must be between 60 and 1800 seconds',
    );

    const invertedTimeouts = runCli([
      'review/code',
      '--review-host-timeout-seconds',
      '600',
      '--review-pass-timeout-seconds',
      '480',
    ]);
    expect(invertedTimeouts.status).toBe(2);
    expect(invertedTimeouts.stderr).toContain(
      '--review-host-timeout-seconds cannot exceed --review-pass-timeout-seconds',
    );

    const wrongWorkflow = runCli([
      'system/health',
      '--review-pass-timeout-seconds',
      '600',
    ]);
    expect(wrongWorkflow.status).toBe(2);
    expect(wrongWorkflow.stderr).toContain(
      'review timeout and budget options are only valid for review/code',
    );

    const invalidBudget = runCli([
      'review/code',
      '--mode',
      'real',
      '--host',
      'claude',
      '--review-claude-max-budget-usd',
      'free',
    ]);
    expect(invalidBudget.status).toBe(2);
    expect(invalidBudget.stderr).toContain(
      '--review-claude-max-budget-usd requires a decimal dollar amount',
    );

    const excessiveBudget = runCli([
      'review/code',
      '--mode',
      'real',
      '--host',
      'claude',
      '--review-claude-max-budget-usd',
      '100.01',
    ]);
    expect(excessiveBudget.status).toBe(2);
    expect(excessiveBudget.stderr).toContain(
      '--review-claude-max-budget-usd must be between 0.01 and 100.00',
    );

    const codexBudget = runCli([
      'review/code',
      '--mode',
      'real',
      '--host',
      'codex',
      '--review-claude-max-budget-usd',
      '3.00',
    ]);
    expect(codexBudget.status).toBe(2);
    expect(codexBudget.stderr).toContain(
      '--review-claude-max-budget-usd requires --host claude',
    );

    for (const scopes of [
      ['--staged', '--diff-file', 'empty.diff'],
      ['--worktree', '--diff-file', 'empty.diff'],
      ['--base', 'origin/main', '--diff-file', 'empty.diff'],
      ['--staged', '--worktree'],
      ['--staged', '--base', 'origin/main'],
      ['--diff-file', 'empty.diff', '--include-untracked'],
    ]) {
      const conflictingScope = runCli(['review/code', ...scopes]);
      expect(conflictingScope.status).toBe(2);
      expect(conflictingScope.stderr).toContain('conflicting review scope flags');
    }
  });

  test('CLI warns when max-iterations is provided without loop', () => {
    const result = runCli([
      'review/code',
      '--mode',
      'mock',
      '--max-iterations',
      '1',
      '--diff-file',
      resolve(ROOT, 'test/fixtures/workflows/review.diff'),
    ], { GOLDBAND_HOME: tmpHome }, reviewTargetRepository(tmpHome));

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('--max-iterations is ignored without --loop');
  });

  test('worktree diff includes safe untracked files', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'goldband-workflow-repo-'));
    try {
      spawnSync('git', ['init'], { cwd: repo, encoding: 'utf8' });
      writeFileSync(join(repo, 'tracked.txt'), 'initial\n');
      commitAll(repo, 'initial');
      writeFileSync(join(repo, 'new-file.txt'), 'hello\n');

      const result = await runWorkflow(getWorkflow('review/code'), {
        mode: 'mock',
        cwd: repo,
        goldbandHome: tmpHome,
        worktree: true,
      });
      const collect = readJsonl('review/code')
        .find((event) => event.runId === result.runId && event.step === 'collect-diff');
      expect(collect?.outputDigest).toBe(digest({
        source: 'git diff HEAD + untracked',
        diff: [
          'diff --git a/new-file.txt b/new-file.txt',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/new-file.txt',
          '@@ -0,0 +1,1 @@',
          '+hello',
          '',
        ].join('\n'),
        changedFiles: ['new-file.txt'],
      }));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('diff-file paths include deletions and decode Git-quoted names', () => {
    const diff = [
      'diff --git "a/deleted\\tfile.ts" "b/deleted\\tfile.ts"',
      '--- "a/deleted\\tfile.ts"',
      '+++ /dev/null',
      'diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"',
      '--- "a/src/caf\\303\\251.ts"',
      '+++ "b/src/caf\\303\\251.ts"',
      'diff --git a/src/space name.ts b/src/space name.ts',
      '--- a/src/space name.ts',
      '+++ b/src/space name.ts',
    ].join('\n');

    expect(changedFilesFromPatch(diff)).toEqual([
      'deleted\tfile.ts',
      'src/café.ts',
      'src/space name.ts',
    ]);
  });

  test('worktree diff includes exact untracked paths containing newline and tab', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'goldband-workflow-repo-'));
    try {
      spawnSync('git', ['init'], { cwd: repo, encoding: 'utf8' });
      writeFileSync(join(repo, 'tracked.txt'), 'initial\n');
      commitAll(repo, 'initial');
      writeFileSync(join(repo, 'line\nbreak.ts'), 'newline filename marker\n');
      writeFileSync(join(repo, 'tab\tname.ts'), 'tab filename marker\n');

      const step = reviewSteps.find((item) => item.name === 'collect-diff');
      const output = await step!.run({
        runId: 'test-run',
        workflow: getWorkflow('review/code'),
        cwd: repo,
        artifacts: [],
        options: { worktree: true },
      });

      const diff = String((output as { diff: string }).diff);
      expect(diff).toContain('newline filename marker');
      expect(diff).toContain('tab filename marker');
      expect(diff).toContain('line\\nbreak.ts');
      expect(diff).toContain('tab\\tname.ts');

      const result = await runWorkflow(getWorkflow('review/code'), {
        mode: 'mock',
        cwd: repo,
        goldbandHome: tmpHome,
        worktree: true,
      });
      expect(String(result.output)).toContain('review/code report');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('base plus worktree diff includes committed and uncommitted changes', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'goldband-workflow-repo-'));
    try {
      spawnSync('git', ['init'], { cwd: repo, encoding: 'utf8' });
      writeFileSync(join(repo, 'tracked.txt'), 'initial\n');
      commitAll(repo, 'initial');
      writeFileSync(join(repo, 'committed.txt'), 'committed change\n');
      commitAll(repo, 'feature commit');
      writeFileSync(join(repo, 'tracked.txt'), 'uncommitted change\n');

      const step = reviewSteps.find((item) => item.name === 'collect-diff');
      expect(step).toBeDefined();
      const output = await step!.run({
        runId: 'test-run',
        workflow: getWorkflow('review/code'),
        cwd: repo,
        artifacts: [],
        options: { base: 'HEAD~1', worktree: true },
      });

      const collected = output as { source: string; diff: string };
      expect(collected.source).toMatch(/^git diff [0-9a-f]+$/);
      expect(collected.diff).toContain('committed.txt');
      expect(collected.diff).toContain('committed change');
      expect(collected.diff).toContain('tracked.txt');
      expect(collected.diff).toContain('uncommitted change');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('tracked diff redacts secret-like spans', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'goldband-workflow-repo-'));
    try {
      spawnSync('git', ['init'], { cwd: repo, encoding: 'utf8' });
      writeFileSync(join(repo, 'tracked.txt'), 'initial\n');
      commitAll(repo, 'initial');
      writeFileSync(join(repo, 'tracked.txt'), 'initial\ntoken=tracked123\nvisible line\n');

      const step = reviewSteps.find((item) => item.name === 'collect-diff');
      expect(step).toBeDefined();
      const output = await step!.run({
        runId: 'test-run',
        workflow: getWorkflow('review/code'),
        cwd: repo,
        artifacts: [],
        options: {},
      });

      const diff = String((output as { diff: string }).diff);
      expect(diff).not.toContain('tracked123');
      expect(diff).toContain(' initial\n+token=[redacted]\n+visible line');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('diff-file input redacts secret-like spans', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'goldband-workflow-repo-'));
    try {
      writeFileSync(join(repo, 'feature.diff'), [
        'diff --git a/.env b/.env',
        '--- a/.env',
        '+++ b/.env',
        '@@ -1 +1,2 @@',
        ' visible line',
        '+token=difffile123',
        '',
      ].join('\n'));

      const step = reviewSteps.find((item) => item.name === 'collect-diff');
      expect(step).toBeDefined();
      const output = await step!.run({
        runId: 'test-run',
        workflow: getWorkflow('review/code'),
        cwd: repo,
        artifacts: [],
        options: { diffFile: 'feature.diff' },
      });

      const result = output as { diff: string; changedFiles: string[] };
      expect(result.diff).not.toContain('difffile123');
      expect(result.diff).toContain(' visible line\n+token=[redacted]');
      expect(result.changedFiles).toEqual(['.env']);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('worktree diff redacts secret-like spans in untracked files', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'goldband-workflow-repo-'));
    try {
      spawnSync('git', ['init'], { cwd: repo, encoding: 'utf8' });
      writeFileSync(join(repo, 'tracked.txt'), 'initial\n');
      commitAll(repo, 'initial');
      writeFileSync(join(repo, 'secret-not-ignored.txt'), 'visible line\ntoken=abc123\n');

      const step = reviewSteps.find((item) => item.name === 'collect-diff');
      expect(step).toBeDefined();
      const output = await step!.run({
        runId: 'test-run',
        workflow: getWorkflow('review/code'),
        cwd: repo,
        artifacts: [],
        options: { worktree: true },
      });

      const diff = String((output as { diff: string }).diff);
      expect(diff).toContain('+visible line\n+token=[redacted]');
      expect(diff).toContain('secret-not-ignored.txt');
      expect(diff).not.toContain('abc123');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('worktree diff never follows an untracked symlink outside the repository', async () => {
    if (process.platform === 'win32') return;
    const repo = mkdtempSync(join(tmpdir(), 'goldband-workflow-repo-'));
    try {
      const external = join(tmpHome, 'outside-customer-records.txt');
      spawnSync('git', ['init'], { cwd: repo, encoding: 'utf8' });
      writeFileSync(join(repo, 'tracked.txt'), 'initial\n');
      commitAll(repo, 'initial');
      writeFileSync(external, 'ordinary confidential customer record\n');
      symlinkSync(external, join(repo, 'notes.txt'));

      const step = reviewSteps.find((item) => item.name === 'collect-diff');
      const output = await step!.run({
        runId: 'test-run',
        workflow: getWorkflow('review/code'),
        cwd: repo,
        artifacts: [],
        options: { worktree: true },
      });

      const diff = String((output as { diff: string }).diff);
      expect(diff).toContain('skipped untracked file: symbolic link');
      expect(diff).toContain('notes.txt');
      expect(diff).not.toContain('ordinary confidential customer record');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('untracked file collection rejects a symlink swap after validation', () => {
    if (process.platform === 'win32') return;
    const repo = mkdtempSync(join(tmpdir(), 'goldband-workflow-repo-'));
    try {
      const file = join(repo, 'notes.txt');
      const external = join(tmpHome, 'outside-swap-target.txt');
      writeFileSync(file, 'safe original\n');
      writeFileSync(external, 'ordinary confidential swap target\n');

      const diff = untrackedFileDiff(
        repo,
        realpathSync(repo),
        'notes.txt',
        { includedBytes: 0 },
        () => {
          rmSync(file);
          symlinkSync(external, file);
        },
      );

      expect(diff).toContain('file changed or became unreadable');
      expect(diff).not.toContain('ordinary confidential swap target');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('untracked file collection rejects same-inode changes during descriptor reads', () => {
    const repo = mkdtempSync(join(tmpdir(), 'goldband-workflow-repo-'));
    try {
      const file = join(repo, 'notes.txt');
      writeFileSync(file, 'original marker\n'.repeat(7_000));

      const diff = untrackedFileDiff(
        repo,
        realpathSync(repo),
        'notes.txt',
        { includedBytes: 0 },
        () => {},
        () => writeFileSync(file, 'replacement marker\n'),
      );

      expect(diff).toContain('file changed or became unreadable');
      expect(diff).not.toContain('original marker');
      expect(diff).not.toContain('replacement marker');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('diff-file rejects a FIFO without blocking', () => {
    if (process.platform === 'win32') return;
    const fifo = join(tmpHome, 'review.diff.fifo');
    const created = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
    expect(created.status).toBe(0);
    const step = reviewSteps.find((item) => item.name === 'collect-diff');

    expect(() => step!.run({
      runId: 'test-run',
      workflow: getWorkflow('review/code'),
      cwd: ROOT,
      artifacts: [],
      options: { diffFile: fifo },
    })).toThrow('review/code diff file must be a regular file');
  });

  test('worktree collection preserves a large combined tracked and untracked diff', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'goldband-workflow-repo-'));
    try {
      spawnSync('git', ['init'], { cwd: repo });
      writeFileSync(join(repo, 'tracked.txt'), 'original\n');
      commitAll(repo, 'initial');
      const tracked = `${'tracked content\n'.repeat(24_000)}tracked tail\n`;
      writeFileSync(join(repo, 'tracked.txt'), tracked);
      for (const name of ['one.txt', 'two.txt', 'three.txt']) {
        writeFileSync(join(repo, name), `${'untracked content\n'.repeat(7_000)}${name} tail\n`);
      }
      const output = await reviewSteps[0]!.run({
        ...workflowContext(), cwd: repo,
        options: { worktree: true, includeUntracked: true },
      }) as { diff: string; changedFiles: string[] };
      const expectedTracked = spawnSync('git', ['diff', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout;
      const state = { includedBytes: 0 };
      const expectedUntracked = ['one.txt', 'three.txt', 'two.txt'].map((name) =>
        untrackedFileDiff(repo, realpathSync(repo), name, state));
      expect(Buffer.byteLength(output.diff)).toBeGreaterThan(700 * 1024);
      expect(output.diff).toBe([expectedTracked, ...expectedUntracked].join('\n'));
      for (const name of ['tracked', 'one.txt', 'two.txt', 'three.txt']) {
        expect(output.diff).toContain(`+${name} tail`);
      }
      expect(buildReviewPrompt({ ...workflowContext(), cwd: repo }, output))
        .toContain(`DIFF_START\n${output.diff}\nDIFF_END`);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('diff-file accepts exactly 2 MiB of UTF-8 bytes and rejects one extra byte', async () => {
    expect(MAX_REVIEW_DIFF_BYTES).toBe(2 * 1024 * 1024);
    const file = join(tmpHome, 'limit.diff');
    const diff = `${'界'.repeat(Math.floor(MAX_REVIEW_DIFF_BYTES / 3))}xx`;
    expect(Buffer.byteLength(diff)).toBe(MAX_REVIEW_DIFF_BYTES);
    writeFileSync(file, diff);
    const ctx = { ...workflowContext(), options: { diffFile: file } };
    const output = await reviewSteps[0]!.run(ctx) as { diff: string; changedFiles: string[] };
    expect(output.diff).toBe(diff);
    expect(buildReviewPrompt(ctx, output)).toContain(`DIFF_START\n${diff}\nDIFF_END`);
    writeFileSync(file, `${diff}x`);
    expect(() => reviewSteps[0]!.run(ctx)).toThrow('byte limit');
  });

  test('large tracked diffs fail with the explicit review size contract', () => {
    const repo = mkdtempSync(join(tmpdir(), 'goldband-workflow-repo-'));
    try {
      spawnSync('git', ['init'], { cwd: repo, encoding: 'utf8' });
      for (const name of ['one.txt', 'two.txt']) {
        writeFileSync(join(repo, name), `${'a'.repeat(700_000)}\n`);
      }
      commitAll(repo, 'initial');
      for (const name of ['one.txt', 'two.txt']) {
        writeFileSync(join(repo, name), `${'b'.repeat(700_000)}\n`);
      }
      const step = reviewSteps.find((item) => item.name === 'collect-diff');

      expect(() => step!.run({
        runId: 'test-run',
        workflow: getWorkflow('review/code'),
        cwd: repo,
        artifacts: [],
        options: { worktree: true },
      })).toThrow(
        `review/code diff exceeds ${MAX_REVIEW_DIFF_BYTES} byte limit; narrow the review scope`,
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('worktree diff includes staged tracked changes', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'goldband-workflow-repo-'));
    try {
      spawnSync('git', ['init'], { cwd: repo, encoding: 'utf8' });
      writeFileSync(join(repo, 'tracked.txt'), 'initial\n');
      commitAll(repo, 'initial');
      writeFileSync(join(repo, 'tracked.txt'), 'changed\n');
      spawnSync('git', ['add', 'tracked.txt'], { cwd: repo, encoding: 'utf8' });

      const step = reviewSteps.find((item) => item.name === 'collect-diff');
      expect(step).toBeDefined();
      const output = await step!.run({
        runId: 'test-run',
        workflow: getWorkflow('review/code'),
        cwd: repo,
        artifacts: [],
        options: { worktree: true },
      });

      const result = output as { source: string; diff: string };
      expect(result.source).toBe('git diff HEAD');
      expect(result.diff).toContain('diff --git a/tracked.txt b/tracked.txt');
      expect(result.diff).toContain('-initial');
      expect(result.diff).toContain('+changed');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('review diff collection disables repository diff.external helpers', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'goldband-workflow-repo-'));
    try {
      const helper = join(repo, 'external-diff.sh');
      const sentinel = join(repo, 'external-diff-ran');
      spawnSync('git', ['init'], { cwd: repo, encoding: 'utf8' });
      writeFileSync(join(repo, 'tracked.txt'), 'initial\n');
      commitAll(repo, 'initial');
      writeFileSync(
        helper,
        `#!/usr/bin/env bash\nprintf touched > ${JSON.stringify(sentinel)}\n`,
      );
      chmodSync(helper, 0o755);
      spawnSync('git', ['config', 'diff.external', helper], {
        cwd: repo,
        encoding: 'utf8',
      });
      writeFileSync(join(repo, 'tracked.txt'), 'changed\n');

      const step = reviewSteps.find((item) => item.name === 'collect-diff');
      const output = await step!.run({
        runId: 'test-run',
        workflow: getWorkflow('review/code'),
        cwd: repo,
        artifacts: [],
        options: { worktree: true },
      });

      expect(String((output as { diff: string }).diff)).toContain('+changed');
      expect(existsSync(sentinel)).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('review diff collection disables repository textconv helpers', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'goldband-workflow-repo-'));
    try {
      const helper = join(repo, 'textconv.sh');
      const sentinel = join(repo, 'textconv-ran');
      spawnSync('git', ['init'], { cwd: repo, encoding: 'utf8' });
      writeFileSync(join(repo, '.gitattributes'), '*.txt diff=malicious\n');
      writeFileSync(join(repo, 'tracked.txt'), 'initial\n');
      commitAll(repo, 'initial');
      writeFileSync(
        helper,
        [
          '#!/usr/bin/env bash',
          `printf touched > ${JSON.stringify(sentinel)}`,
          'cat "$1"',
          '',
        ].join('\n'),
      );
      chmodSync(helper, 0o755);
      spawnSync('git', ['config', 'diff.malicious.textconv', helper], {
        cwd: repo,
        encoding: 'utf8',
      });
      writeFileSync(join(repo, 'tracked.txt'), 'changed\n');

      const step = reviewSteps.find((item) => item.name === 'collect-diff');
      const output = await step!.run({
        runId: 'test-run',
        workflow: getWorkflow('review/code'),
        cwd: repo,
        artifacts: [],
        options: { worktree: true },
      });

      expect(String((output as { diff: string }).diff)).toContain('+changed');
      expect(existsSync(sentinel)).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('review Git collection consumes the workflow pass deadline', () => {
    const fakeBin = mkdtempSync(join(tmpdir(), 'goldband-review-git-'));
    const previousPath = process.env.PATH;
    try {
      const fakeGit = join(fakeBin, 'git');
      writeFileSync(
        fakeGit,
        `#!/usr/bin/env bash\nif [ "\${1:-}" = "rev-parse" ] && [ "\${2:-}" = "--show-toplevel" ]; then printf '%s\\n' ${JSON.stringify(ROOT)}; exit 0; fi\nsleep 1\n`,
      );
      makeFakeExecutable(fakeGit);
      process.env.PATH = prependFakeBin(fakeBin, previousPath);
      const step = reviewSteps.find((item) => item.name === 'collect-diff');

      expect(() => step!.run({
        runId: 'test-run',
        workflow: getWorkflow('review/code'),
        cwd: ROOT,
        passStartedAtMonotonicMs: performance.now() - 59_950,
        artifacts: [],
        options: {
          worktree: true,
          reviewHostTimeoutMs: 60_000,
          reviewPassTimeoutMs: 60_000,
        },
      })).toThrow('review/code pass timed out after 60000ms');
    } finally {
      process.env.PATH = previousPath;
      rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  test('review Git collection disables partial-clone lazy fetches', async () => {
    const fakeBin = mkdtempSync(join(tmpdir(), 'goldband-review-git-'));
    const previousPath = process.env.PATH;
    try {
      const sentinel = join(fakeBin, 'lazy-fetch-env');
      const fakeGit = join(fakeBin, 'git');
      writeFileSync(
        fakeGit,
        `#!/usr/bin/env bash\nif [ "\${1:-}" = "rev-parse" ] && [ "\${2:-}" = "--show-toplevel" ]; then printf '%s\\n' ${JSON.stringify(ROOT)}; exit 0; fi\nprintf '%s' "\${GIT_NO_LAZY_FETCH:-}" > ${JSON.stringify(sentinel)}\n`,
      );
      makeFakeExecutable(fakeGit);
      process.env.PATH = prependFakeBin(fakeBin, previousPath);
      const step = reviewSteps.find((item) => item.name === 'collect-diff');

      await step!.run({
        runId: 'test-run',
        workflow: getWorkflow('review/code'),
        cwd: ROOT,
        artifacts: [],
        options: { staged: true },
      });

      expect(readFileSync(sentinel, 'utf8')).toBe('1');
    } finally {
      process.env.PATH = previousPath;
      rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  test('review prompt template is resolved from the workflow runtime root', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'goldband-workflow-target-'));
    try {
      spawnSync('git', ['init'], { cwd: repo });
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
      spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
      writeFileSync(join(repo, 'app.ts'), 'old\n');
      spawnSync('git', ['add', 'app.ts'], { cwd: repo });
      spawnSync('git', ['commit', '-m', 'base'], { cwd: repo });
      writeFileSync(join(repo, 'review.diff'), `${[
        'diff --git a/app.ts b/app.ts',
        '--- a/app.ts',
        '+++ b/app.ts',
        '@@ -1 +1 @@',
        '-old',
        '+new',
      ].join('\n')}\n`);

      const result = await runWorkflow(getWorkflow('review/code'), {
        mode: 'mock',
        cwd: repo,
        goldbandHome: tmpHome,
        diffFile: 'review.diff',
      });

      expect(String(result.output)).toContain('Mock review finding');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('review drops unsupported speculation without depending on execution evidence', () => {
    const verify = reviewSteps.find(step => step.name === 'verify-findings')!;
    expect(verify.run({ ...workflowContext(), input: [{ kind: 'defect', file: 'src/example.ts', severity: 'high', summary: 'Possibly serious issue.' }] }))
      .toEqual({ findings: [], diagnostics: [] });
  });

  test('core review prompt contains judgment inputs without runtime-owned control prose', () => {
    const ctx = {
      runId: 'rules-prompt-test',
      workflow: getWorkflow('review/code'),
      cwd: PROJECT_ROOT,
      artifacts: [],
      options: { host: 'codex' as const },
    };
    const diff = [
      'diff --git a/scripts/install-auth.ts b/scripts/install-auth.ts',
      '+provider permission installer change',
    ].join('\n');
    const core = buildReviewPrompt(ctx, { diff, changedFiles: ['scripts/install-auth.ts'] });
    expect(core).toContain('# Shared Review Rubric');
    expect(core).toContain('# Semantic Review Checklist');
    expect(core).toContain('RULE_ID: security');
    expect(core).toContain('RULE_ID: git-workflow');
    expect(core).toContain('RULE_ID: semantic-review-criteria');
    expect(core).toContain('# Review Criteria');
    expect(core).toContain('Inspect applicable AGENTS.md and CLAUDE.md');
    expect(core).not.toContain('# Shared Finding Shape');
    expect(core).not.toContain('GOLDBAND_RUNTIME_TASK=review/code');
    expect(core).not.toContain('Read-only review.');
    expect(core).not.toContain('never request command approval');
    expect(core).not.toContain('Never invoke Goldband');
    expect(core).not.toContain('Return only JSON');

    const judgmentOnly = buildReviewPrompt(ctx, { diff: '', changedFiles: [] },
      { ...coreReviewRules(PROJECT_ROOT, '', []), text: '' });
    expect(Buffer.byteLength(judgmentOnly)).toBeLessThanOrEqual(8 * 1024);
    expect(Buffer.byteLength(core) - Buffer.byteLength(diff))
      .toBeLessThanOrEqual(MAX_REVIEW_PROMPT_OVERHEAD_BYTES);
  });

  // Every review-phase Rule is resolved explicitly, so an oversized Rule fails
  // here even when no test diff would select it at runtime.
  test('every review rule fits its criteria budget, independent of install path', () => {
    const resolver = createRequire(import.meta.url)('../../hooks/scripts/lib/rules-resolver.js');
    const snapshot = resolver.createRulesSnapshot({ repoRoot: PROJECT_ROOT });
    const reviewRuleIds = snapshot.manifest.rules
      .filter((rule: { phases: string[] }) => rule.phases.includes('review'))
      .map((rule: { id: string }) => rule.id);
    const allRules = (target: typeof snapshot) =>
      assertRulesPayloadBudget(
        resolver.resolveRules({ repoRoot: PROJECT_ROOT, snapshot: target, ruleIds: reviewRuleIds }),
        'all-review-rules',
        target,
      );
    expect(() => allRules(snapshot)).not.toThrow();

    const longPath = `/${'deep/'.repeat(200)}escalation.md`;
    const relocated = {
      ...snapshot,
      rulesById: {
        ...snapshot.rulesById,
        escalation: { ...snapshot.rulesById.escalation, sourceFile: longPath },
      },
    };
    const relocatedText = allRules(relocated);
    expect(relocatedText).toContain(`Read the full policy at ${longPath} only when`);
    expect(relocatedText).not.toContain('Read the full policy at rules/escalation.md');

    const oversized = {
      ...snapshot,
      manifest: {
        ...snapshot.manifest,
        rules: snapshot.manifest.rules.map((rule: { id: string }) =>
          rule.id === 'session-handoff'
            ? { ...rule, reviewCriteria: ['x'.repeat(2048)] }
            : rule),
      },
    };
    expect(() => allRules(oversized))
      .toThrow('review Criteria exceeds budget for Rule session-handoff');
  });

  test('real review child prompt does not carry launcher or router instructions', () => {
    const ctx = {
      ...workflowContext(),
      options: { mode: 'real' as const, host: 'codex' as const },
    };
    const prompt = buildReviewPrompt(ctx, { diff: 'diff --git a/a.ts b/a.ts', changedFiles: ['a.ts'] });
    expect(prompt).not.toContain('GOLDBAND_RUNTIME_TASK=review/code');
    expect(prompt).not.toContain('$goldband review code');
    expect(prompt).not.toContain('GOLDBAND_TYPED_RUNTIME_ACTIVE');
    expect(prompt).not.toContain('--ask-for-approval');
    expect(prompt).not.toContain('--sandbox');
  });

  test('review rejects retired Work Map scope before collection', () => {
    const collect = reviewSteps[0]!;
    expect(() =>
      collect.run({
        ...workflowContext(),
        options: {
          mode: 'mock',
          host: 'mock',
          workId: 'work-a',
          ticketId: 'ticket-a',
          diffFile: 'unrelated.patch',
        },
      }),
    ).toThrow('no longer manages Work Map tickets');
  });

  test('review Rules payload budget uses measured headroom and fails closed', () => {
    const core = coreReviewRules(PROJECT_ROOT, 'provider installer change', []);
    const coreBytes = Buffer.byteLength(core.text);
    expect(coreBytes).toBeLessThan(MAX_REVIEW_RULES_BYTES);
    expect(MAX_REVIEW_RULES_BYTES).toBe(16 * 1024);
    expect(core.text).toContain('# Review Criteria');
    expect(core.text).not.toContain('## Enforcement Surfaces');

    expect(() =>
      assertRulesPayloadBudget(
        {
          repoRoot: PROJECT_ROOT,
          rules: [
            {
              id: 'oversized-fixture',
              sourceFile: 'rules/fixture.md',
              content: 'x'.repeat(MAX_REVIEW_RULES_BYTES + 1),
              contentHash: 'fixture',
            },
          ],
          ruleIds: ['oversized-fixture'],
          contentHash: 'fixture',
        },
        'oversized-fixture',
      ),
    ).toThrow('Rules payload exceeds budget');

    expect(buildReviewPromptTelemetry({
      host: 'codex',
      corePrompt: core.text,
      coreBundle: core.bundle,
      coreRulesText: core.text,
      diff: '',
    })).toMatchObject({
      aggregateRulesBytes: coreBytes,
    });

    const pathRouted = coreReviewRules(
      PROJECT_ROOT,
      'diff --git a/goldband-loop/example.ts b/goldband-loop/example.ts\n+approval session deploy',
      ['goldband-loop/example.ts'],
    );
    expect(pathRouted.bundle.ruleIds).toContain('loop-engineering');
    expect(pathRouted.bundle.ruleIds).not.toContain('escalation');
    expect(pathRouted.bundle.ruleIds).not.toContain('session-handoff');
    expect(pathRouted.bundle.ruleIds).not.toContain('git-workflow');
  });

  test('finding operation merges duplicate defects, drops unsupported defects, and sorts deterministically', () => {
    const result = organizeReviewFindings([
      {
        kind: 'defect',
        file: 'b.ts',
        line: 3,
        severity: 'high',
        category: 'testing',
        summary: 'Missing regression test.',
        failureScenario: 'Old behavior can return the wrong status.',
        evidence: 'diff adds behavior without a failing test',
        recommendation: 'Add a regression test.',
        suggestedVerification: 'Run bun test b.test.ts',
        blocking: true,
      },
      {
        kind: 'defect',
        file: 'b.ts',
        line: 3,
        severity: 'medium',
        category: 'testing',
        summary: 'Test gap.',
        failureScenario: 'Old behavior can return the wrong status.',
        evidence: 'longer and more specific diff evidence from the second report',
        recommendation: 'Add focused coverage.',
        suggestedVerification: 'Run bun test b.test.ts',
        blocking: false,
        ruleId: 'claim-verification',
        policySource: 'rules/claim-verification.md',
      },
      {
        kind: 'defect',
        file: 'a.ts',
        line: 1,
        severity: 'critical',
        category: 'security',
        summary: 'Possible auth issue.',
        failureScenario: 'Admin route may be reachable.',
        recommendation: 'Verify auth guard.',
        suggestedVerification: 'Run auth regression test.',
        blocking: true,
      },
      {
        kind: 'defect',
        file: 'c.ts',
        line: 4,
        severity: 'medium',
        category: 'correctness-contract',
        summary: 'Candidate violates the requested contract.',
        failureScenario: 'The requested output is absent from the candidate.',
        evidence: 'acceptance criterion is not implemented',
        reproductionStep: 'Request the output.',
        blocking: true,
      },
    ]);

    expect(result.findings.map((finding) => `${finding.severity}:${finding.file}:${finding.category}`)).toEqual([
      'high:b.ts:testing',
      'medium:c.ts:correctness-contract',
    ]);
    expect(result.findings[0].evidence).toBe('longer and more specific diff evidence from the second report');
    expect(result.findings[0].ruleId).toBe('claim-verification');
    expect(result.findings[0].policySource).toBe('rules/claim-verification.md');
    expect(result.findings[0].blocking).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  test('finding operation returns an empty set for no findings', () => {
    expect(organizeReviewFindings([])).toEqual({ findings: [], diagnostics: [] });
  });

  test('finding operation reports every improvement after defects and makes it blocking', () => {
    const defect = {
      kind: 'defect' as const, file: 'a.ts', line: 1, severity: 'low' as const, summary: 'Shared summary.',
      evidence: 'a.ts reads stale state', failureScenario: 'A stale read returns old data.',
      suggestedVerification: 'Read after write.',
    };
    const improvement = (file: string, severity: 'medium' | 'low' | 'info', summary = 'Shared summary.') => ({
      kind: 'improvement' as const, file, line: 1, severity, summary,
      evidence: `${file} repeats the parser`, recommendation: 'Reuse the collected paths.', blocking: true,
    });
    const result = organizeReviewFindings([
      improvement('e.ts', 'info'),
      improvement('a.ts', 'low'),
      improvement('d.ts', 'medium'),
      improvement('d.ts', 'low'),
      improvement('c.ts', 'low'),
      improvement('b.ts', 'medium'),
      defect,
    ]);

    expect(result.findings.map((finding) => `${finding.kind}:${finding.severity}:${finding.file}`)).toEqual([
      'defect:low:a.ts',
      'improvement:medium:b.ts',
      'improvement:medium:d.ts',
      'improvement:low:a.ts',
      'improvement:low:c.ts',
      'improvement:info:e.ts',
    ]);
    expect(result.findings.filter((finding) => finding.kind === 'improvement')
      .every((finding) => finding.blocking === true)).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  test('finding operation discards only invalid improvements and reports why', () => {
    const result = organizeReviewFindings([
      { kind: 'improvement', file: 'a.ts', line: 2, severity: 'high', summary: 'Inflated improvement.',
        evidence: 'a.ts duplicates parsing', recommendation: 'Reuse the parser.' },
      { kind: 'improvement', file: 'b.ts', severity: 'low', summary: 'Unsupported improvement.' },
      { kind: 'improvement', file: 'c.ts', severity: 'low', summary: 'Valid improvement.',
        evidence: 'c.ts duplicates parsing', recommendation: 'Reuse the parser.' },
    ]);

    expect(result.findings.map((finding) => finding.summary)).toEqual(['Valid improvement.']);
    expect(result.diagnostics).toEqual([
      { file: 'a.ts', line: 2, severity: 'high', summary: 'Inflated improvement.',
        reason: 'improvement severity cannot be high' },
      { file: 'b.ts', severity: 'low', summary: 'Unsupported improvement.',
        reason: 'improvement evidence is missing; improvement recommendation is missing' },
    ]);
  });

  test('Codex JSON adapter args enforce read-only sandbox and output schema', () => {
    expect(adapterFor('codex').capabilities).toEqual({
      readOnlyEnforced: true,
      parallelDispatch: false,
    });
    const args = codexRunJsonArgs('/tmp/schema.json', '/tmp/out.json');
    expect(args).toContain('--ignore-user-config');
    expect(args.indexOf('--ignore-user-config')).toBeGreaterThan(args.indexOf('exec'));
    expect(args).toContain('--ephemeral');
    expect(args.slice(args.indexOf('-c'), args.indexOf('-c') + 2)).toEqual([
      '-c',
      'mcp_servers={}',
    ]);
    expect(
      args.slice(
        args.indexOf('--ask-for-approval'),
        args.indexOf('--ask-for-approval') + 2,
      ),
    ).toEqual(['--ask-for-approval', 'never']);
    expect(args.indexOf('--ask-for-approval')).toBeLessThan(args.indexOf('exec'));
    expect(args).toContain('--sandbox');
    expect(args.slice(args.indexOf('--sandbox'), args.indexOf('--sandbox') + 2)).toEqual([
      '--sandbox',
      'read-only',
    ]);
    expect(args).toContain('--output-schema');
    expect(args).toContain('/tmp/schema.json');
    expect(args).toContain('-o');
    expect(args).toContain('/tmp/out.json');
    expect(args.at(-1)).toBe('-');
    expect(args).not.toContain('prompt text');
  });

  test('Claude JSON adapter disables estimated-dollar caps for subscription auth', () => {
    const args = claudeRunJsonArgs(
      { type: 'object' },
      { billingMode: 'subscription' },
    );
    expect(args).toContain('--safe-mode');
    expect(args.slice(args.indexOf('--disallowedTools'), args.indexOf('--disallowedTools') + 2)).toEqual([
      '--disallowedTools',
      'Bash,Edit,Write',
    ]);
    expect(args).not.toContain('--max-budget-usd');
    expect(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 2)).toEqual([
      '--tools',
      'Read,Glob,Grep',
    ]);
    expect(args).not.toContain('prompt text');
  });

  test('Claude JSON adapter retains an explicit cap for metered auth', () => {
    const args = claudeRunJsonArgs(
      { type: 'object' },
      {
        billingMode: 'metered',
        maxBudgetUsd: DEFAULT_METERED_CLAUDE_REVIEW_MAX_BUDGET_USD,
      },
    );
    expect(args.slice(args.indexOf('--max-budget-usd'), args.indexOf('--max-budget-usd') + 2)).toEqual([
      '--max-budget-usd',
      '3.00',
    ]);
  });

  test('Claude review budget policy follows auth precedence without using subscription cost estimates', () => {
    expect(resolveClaudeReviewBudgetPolicy({
      loggedIn: true,
      authMethod: 'claude.ai',
      apiProvider: 'firstParty',
    })).toEqual({ billingMode: 'subscription' });
    expect(resolveClaudeReviewBudgetPolicy({
      loggedIn: true,
      authMethod: 'oauth_token',
      apiProvider: 'firstParty',
    })).toEqual({ billingMode: 'subscription' });
    expect(resolveClaudeReviewBudgetPolicy({
      loggedIn: true,
      authMethod: 'api_key',
      apiProvider: 'firstParty',
    })).toEqual({
      billingMode: 'metered',
      maxBudgetUsd: DEFAULT_METERED_CLAUDE_REVIEW_MAX_BUDGET_USD,
    });
    const awsPolicy = resolveClaudeReviewBudgetPolicy({
      loggedIn: true,
      authMethod: 'claude.ai',
      apiProvider: 'firstParty',
    }, undefined, {
      CLAUDE_CODE_USE_ANTHROPIC_AWS: '1',
    });
    expect(awsPolicy).toEqual({
      billingMode: 'metered',
      maxBudgetUsd: DEFAULT_METERED_CLAUDE_REVIEW_MAX_BUDGET_USD,
    });
    const awsArgs = claudeRunJsonArgs({ type: 'object' }, awsPolicy);
    expect(awsArgs.slice(
      awsArgs.indexOf('--max-budget-usd'),
      awsArgs.indexOf('--max-budget-usd') + 2,
    )).toEqual(['--max-budget-usd', '3.00']);
    expect(resolveClaudeReviewBudgetPolicy({
      loggedIn: true,
      authMethod: 'api_key_helper',
      apiProvider: 'firstParty',
    }, 4.25)).toEqual({
      billingMode: 'metered',
      maxBudgetUsd: 4.25,
    });
    expect(resolveClaudeReviewBudgetPolicy({
      loggedIn: true,
      authMethod: 'oauth_token',
      apiProvider: 'firstParty',
    }, undefined, {
      ANTHROPIC_AUTH_TOKEN: 'present-but-never-retained',
      CLAUDE_CODE_OAUTH_TOKEN: 'lower-precedence-token',
    })).toEqual({
      billingMode: 'metered',
      maxBudgetUsd: DEFAULT_METERED_CLAUDE_REVIEW_MAX_BUDGET_USD,
    });
    expect(resolveClaudeReviewBudgetPolicy({
      loggedIn: true,
      authMethod: 'oauth_token',
      apiProvider: 'firstParty',
    }, undefined, {
      CLAUDE_CODE_OAUTH_TOKEN: 'present-but-never-retained',
    })).toEqual({ billingMode: 'subscription' });
    expect(() => resolveClaudeReviewBudgetPolicy({
      loggedIn: true,
      authMethod: 'claude.ai',
      apiProvider: 'firstParty',
    }, 3)).toThrow('subscription reviews do not use estimated-dollar limits');
    expect(() => resolveClaudeReviewBudgetPolicy({
      loggedIn: false,
      authMethod: 'none',
      apiProvider: 'firstParty',
    })).toThrow('Claude authentication is unavailable');
    expect(() => resolveClaudeReviewBudgetPolicy({
      loggedIn: true,
      authMethod: 'future_auth_method',
      apiProvider: 'firstParty',
    })).toThrow('unsupported Claude authentication method');
  });

  test('host adapters extract numeric usage without retaining event payloads', () => {
    expect(parseCodexUsage([
      '{"type":"item.completed","item":{"text":"ignored"}}',
      '{"type":"turn.completed","usage":{"input_tokens":1200,"cached_input_tokens":800,"output_tokens":75,"total_tokens":1275}}',
    ].join('\n'))).toEqual({
      source: 'codex-jsonl',
      inputTokens: 1200,
      cachedInputTokens: 800,
      cacheCreationInputTokens: undefined,
      outputTokens: 75,
      totalTokens: 1275,
      costUsd: undefined,
      model: undefined,
    });
    expect(parseClaudeJson(JSON.stringify({
      result: '{"findings":[]}',
      model: 'claude-fixture',
      total_cost_usd: 0.12,
      usage: {
        input_tokens: 900,
        cache_read_input_tokens: 500,
        cache_creation_input_tokens: 100,
        output_tokens: 50,
      },
    })).usage).toEqual({
      source: 'claude-json',
      inputTokens: 900,
      cachedInputTokens: 500,
      cacheCreationInputTokens: 100,
      outputTokens: 50,
      totalTokens: undefined,
      costUsd: 0.12,
      model: 'claude-fixture',
    });
  });

  test('Codex and Claude adapters pass prompts above argv limits through stdin', async () => {
    const fakeBin = mkdtempSync(join(tmpdir(), 'goldband-review-hosts-'));
    const previousPath = process.env.PATH;
    const prompt = 'p'.repeat(MAX_REVIEW_DIFF_BYTES + MAX_REVIEW_PROMPT_OVERHEAD_BYTES);
    try {
      const fakeCodex = join(fakeBin, 'codex');
      const fakeClaude = join(fakeBin, 'claude');
      writeFileSync(fakeCodex, [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'output=""',
        'ignored_config=0',
        'stdin_prompt=0',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "-o" ]; then output="$2"; shift 2; continue; fi',
        '  if [ "$1" = "--ignore-user-config" ]; then ignored_config=1; fi',
        '  if [ "$1" = "-" ]; then stdin_prompt=1; fi',
        '  shift',
        'done',
        'test "$ignored_config" = 1',
        'test "$stdin_prompt" = 1',
        'bytes=$(wc -c | tr -d " ")',
        `test "$bytes" -eq ${Buffer.byteLength(prompt)}`,
        'printf \'%s\\n\' \'{"findings":[]}\' > "$output"',
        '',
      ].join('\n'));
      writeFileSync(fakeClaude, [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'if [ "${1:-}" = "auth" ]; then',
        '  printf \'%s\\n\' \'{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}\'',
        '  exit 0',
        'fi',
        'if printf \'%s\\n\' "$@" | grep -q -- \'--max-budget-usd\'; then exit 91; fi',
        'bytes=$(wc -c | tr -d " ")',
        `test "$bytes" -eq ${Buffer.byteLength(prompt)}`,
        'printf \'%s\\n\' \'{"result":"{\\"findings\\":[]}","total_cost_usd":0.72,"usage":{"input_tokens":100,"output_tokens":20}}\'',
        '',
      ].join('\n'));
      makeFakeExecutable(fakeCodex);
      makeFakeExecutable(fakeClaude);
      process.env.PATH = prependFakeBin(fakeBin, previousPath);
      const schema = { type: 'object' };

      const codex = await adapterFor('codex').runJson(
        prompt,
        schema,
        ROOT,
        { timeoutMs: 5_000 },
      );
      const claude = await adapterFor('claude').runJson(
        prompt,
        schema,
        ROOT,
        { timeoutMs: 5_000 },
      );

      expect(codex.parsed).toEqual({ findings: [] });
      expect(claude.parsed).toEqual({ findings: [] });
      expect(claude.usage?.inputTokens).toBe(100);
      expect(claude.usage?.costUsd).toBeUndefined();
      expect(claude.executionPolicy).toEqual({ billingMode: 'subscription' });
    } finally {
      process.env.PATH = previousPath;
      rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  test('Claude adapter applies the configured cap only for metered auth', async () => {
    const fakeBin = mkdtempSync(join(tmpdir(), 'goldband-review-hosts-'));
    const previousPath = process.env.PATH;
    try {
      const fakeClaude = join(fakeBin, 'claude');
      const argsFile = join(fakeBin, 'claude-args.json');
      writeFileSync(fakeClaude, [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const args = process.argv.slice(2);',
        'if (args[0] === "auth") {',
        '  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" }));',
        '  process.exit(0);',
        '}',
        `fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(args));`,
        'process.stdin.resume();',
        'process.stdin.on("end", () => process.stdout.write(JSON.stringify({ result: "{\\"findings\\":[]}" })));',
        '',
      ].join('\n'));
      makeFakeExecutable(fakeClaude);
      process.env.PATH = prependFakeBin(fakeBin, previousPath);

      const result = await adapterFor('claude').runJson(
        'review prompt',
        { type: 'object' },
        ROOT,
        { timeoutMs: 5_000, claudeMaxBudgetUsd: 4.25 },
      );

      const args = JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
      expect(args.slice(args.indexOf('--max-budget-usd'), args.indexOf('--max-budget-usd') + 2)).toEqual([
        '--max-budget-usd',
        '4.25',
      ]);
      expect(result.executionPolicy).toEqual({
        billingMode: 'metered',
        maxBudgetUsd: 4.25,
      });
    } finally {
      process.env.PATH = previousPath;
      rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  test('Claude adapter stops when auth status returns valid JSON with a nonzero exit', async () => {
    const fakeBin = mkdtempSync(join(tmpdir(), 'goldband-review-hosts-'));
    const previousPath = process.env.PATH;
    try {
      const fakeClaude = join(fakeBin, 'claude');
      const invocationsFile = join(fakeBin, 'claude-invocations.txt');
      writeFileSync(fakeClaude, [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const args = process.argv.slice(2);',
        `fs.appendFileSync(${JSON.stringify(invocationsFile)}, args[0] === "auth" ? "auth\\n" : "model\\n");`,
        'if (args[0] === "auth") {',
        '  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }));',
        '  process.exit(1);',
        '}',
        'process.stdout.write(JSON.stringify({ result: "{\\"findings\\":[]}" }));',
        '',
      ].join('\n'));
      makeFakeExecutable(fakeClaude);
      process.env.PATH = prependFakeBin(fakeBin, previousPath);

      await expect(adapterFor('claude').runJson(
        'review prompt',
        { type: 'object' },
        ROOT,
        { timeoutMs: 5_000 },
      )).rejects.toThrow('Claude authentication status check failed (exit status 1)');
      expect(readFileSync(invocationsFile, 'utf8')).toBe('auth\n');
    } finally {
      process.env.PATH = previousPath;
      rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  test('metered budget failures retain safe policy and usage telemetry', async () => {
    const fakeBin = mkdtempSync(join(tmpdir(), 'goldband-review-hosts-'));
    const repo = reviewTargetRepository();
    const previousPath = process.env.PATH;
    try {
      const fakeClaude = join(fakeBin, 'claude');
      writeFileSync(fakeClaude, [
        '#!/usr/bin/env node',
        'const args = process.argv.slice(2);',
        'if (args[0] === "auth") {',
        '  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" }));',
        '  process.exit(0);',
        '}',
        'process.stdin.resume();',
        'process.stdin.on("end", () => {',
        '  process.stdout.write(JSON.stringify({',
        '    type: "result",',
        '    subtype: "error_max_budget_usd",',
        '    total_cost_usd: 3.12,',
        '    usage: { input_tokens: 100, cache_read_input_tokens: 80, output_tokens: 20 }',
        '  }));',
        '  process.exitCode = 1;',
        '});',
        '',
      ].join('\n'));
      makeFakeExecutable(fakeClaude);
      process.env.PATH = prependFakeBin(fakeBin, previousPath);

      await expect(runWorkflow(getWorkflow('review/code'), {
        mode: 'real',
        host: 'claude',
        cwd: repo,
        goldbandHome: tmpHome,
        diffFile: join(ROOT, 'test/fixtures/workflows/review.diff'),
      })).rejects.toThrow('maximum budget reported at the metered $3.00 cap');

      const telemetryDir = join(tmpHome, 'workflow-runs', 'telemetry');
      const usageFiles = readdirSync(telemetryDir)
        .filter((file) => file.endsWith('-review-host-usage.json'));
      expect(usageFiles).toHaveLength(1);
      const telemetry = JSON.parse(readFileSync(
        join(telemetryDir, usageFiles[0]),
        'utf8',
      ));
      expect(telemetry.executionPolicy).toEqual({
        billingMode: 'metered',
        maxBudgetUsd: 3,
      });
      expect(telemetry.available).toBe(true);
      expect(telemetry.inputTokens).toBe(100);
      expect(telemetry.cachedInputTokens).toBe(80);
      expect(telemetry.outputTokens).toBe(20);
      expect(telemetry.costUsd).toBe(3.12);
    } finally {
      process.env.PATH = previousPath;
      rmSync(fakeBin, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('subscription review telemetry retains tokens without estimated dollars', async () => {
    const fakeBin = mkdtempSync(join(tmpdir(), 'goldband-review-hosts-'));
    const repo = reviewTargetRepository();
    const previousPath = process.env.PATH;
    try {
      const fakeClaude = join(fakeBin, 'claude');
      writeFileSync(fakeClaude, [
        '#!/usr/bin/env node',
        'const args = process.argv.slice(2);',
        'if (args[0] === "auth") {',
        '  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" }));',
        '  process.exit(0);',
        '}',
        'if (args.includes("--max-budget-usd")) process.exit(91);',
        'process.stdin.resume();',
        'process.stdin.on("end", () => process.stdout.write(JSON.stringify({',
        '  result: "{\\"findings\\":[]}",',
        '  total_cost_usd: 0.72,',
        '  usage: { input_tokens: 100, cache_read_input_tokens: 80, output_tokens: 20 }',
        '})));',
        '',
      ].join('\n'));
      makeFakeExecutable(fakeClaude);
      process.env.PATH = prependFakeBin(fakeBin, previousPath);

      const result = await runWorkflow(getWorkflow('review/code'), {
        mode: 'real',
        host: 'claude',
        cwd: repo,
        goldbandHome: tmpHome,
        diffFile: join(ROOT, 'test/fixtures/workflows/review.diff'),
      });
      const telemetry = JSON.parse(readFileSync(join(
        tmpHome,
        'workflow-runs',
        'telemetry',
        `${result.runId}-review-host-usage.json`,
      ), 'utf8'));
      expect(telemetry.executionPolicy).toEqual({ billingMode: 'subscription' });
      expect(telemetry.inputTokens).toBe(100);
      expect(telemetry.cachedInputTokens).toBe(80);
      expect(telemetry.outputTokens).toBe(20);
      expect(telemetry).not.toHaveProperty('costUsd');
    } finally {
      process.env.PATH = previousPath;
      rmSync(fakeBin, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('runProcess executes the host in the target cwd', async () => {
    const result = await runProcess(
      process.execPath,
      ['-e', 'process.stdout.write(process.cwd())'],
      {
        timeoutMs: 1000,
        killGraceMs: 100,
        cwd: tmpHome,
        stdoutMaxBytes: MAX_HOST_DIAGNOSTIC_BYTES,
        stderrMaxBytes: MAX_HOST_DIAGNOSTIC_BYTES,
      },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(realpathSync(tmpHome));
  });

  test('runProcess resolves after killing a process that ignores SIGTERM', async () => {
    const started = Date.now();
    const result = await runProcess(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
      {
        timeoutMs: 20,
        killGraceMs: 20,
        stdoutMaxBytes: MAX_HOST_DIAGNOSTIC_BYTES,
        stderrMaxBytes: MAX_HOST_DIAGNOSTIC_BYTES,
      },
    );
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.status).toBeNull();
    expect(result.stderr).toContain('timed out after 20ms');
    expect(result.stderr).toContain('killed after failing to exit on SIGTERM');
  });

  test('runProcess does not leave a descendant that ignores SIGTERM', async () => {
    if (process.platform === 'win32') return;
    const pidFile = join(tmpHome, 'run-process-grandchild.pid');
    const grandchild = [
      'process.on("SIGTERM", () => {});',
      'setInterval(() => {}, 1000);',
    ].join(' ');
    const parent = [
      'const { spawn } = require("node:child_process");',
      'const { writeFileSync } = require("node:fs");',
      `const child = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' });`,
      `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
      'process.on("SIGTERM", () => {});',
      'setInterval(() => {}, 1000);',
    ].join('\n');

    await runProcess(process.execPath, ['-e', parent], {
      timeoutMs: 50,
      killGraceMs: 50,
      stdoutMaxBytes: MAX_HOST_DIAGNOSTIC_BYTES,
      stderrMaxBytes: MAX_HOST_DIAGNOSTIC_BYTES,
    });
    const pid = Number.parseInt(readFileSync(pidFile, 'utf8'), 10);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(pid, 'SIGKILL');
    expect(alive).toBe(false);
  });

  test('Codex adapter ignores bounded JSONL diagnostics and parses the final output file', async () => {
    const fakeBin = mkdtempSync(join(tmpdir(), 'goldband-review-hosts-'));
    const previousPath = process.env.PATH;
    try {
      const fakeCodex = join(fakeBin, 'codex');
      writeFileSync(fakeCodex, [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const args = process.argv.slice(2);',
        'const output = args[args.indexOf("-o") + 1];',
        `process.stdout.write('x'.repeat(${MAX_HOST_DIAGNOSTIC_BYTES * 2}));`,
        'fs.writeFileSync(output, JSON.stringify({ findings: [] }));',
        '',
      ].join('\n'));
      makeFakeExecutable(fakeCodex);
      process.env.PATH = prependFakeBin(fakeBin, previousPath);

      const result = await adapterFor('codex').runJson(
        'review prompt',
        { type: 'object' },
        ROOT,
        { timeoutMs: 5_000 },
      );

      expect(result.parsed).toEqual({ findings: [] });
    } finally {
      process.env.PATH = previousPath;
      rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  test('Codex adapter rejects an oversized final structured result', async () => {
    const fakeBin = mkdtempSync(join(tmpdir(), 'goldband-review-hosts-'));
    const previousPath = process.env.PATH;
    try {
      const fakeCodex = join(fakeBin, 'codex');
      writeFileSync(fakeCodex, [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const args = process.argv.slice(2);',
        'const output = args[args.indexOf("-o") + 1];',
        `fs.writeFileSync(output, 'x'.repeat(${MAX_HOST_STRUCTURED_OUTPUT_BYTES + 1}));`,
        '',
      ].join('\n'));
      makeFakeExecutable(fakeCodex);
      process.env.PATH = prependFakeBin(fakeBin, previousPath);

      await expect(adapterFor('codex').runJson(
        'review prompt',
        { type: 'object' },
        ROOT,
        { timeoutMs: 5_000 },
      )).rejects.toThrow(
        `codex structured output exceeds ${MAX_HOST_STRUCTURED_OUTPUT_BYTES} byte limit`,
      );
    } finally {
      process.env.PATH = previousPath;
      rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  test('Claude workflow retains metered policy when structured stdout exceeds its bound', async () => {
    const fakeBin = mkdtempSync(join(tmpdir(), 'goldband-review-hosts-'));
    const repo = reviewTargetRepository();
    const previousPath = process.env.PATH;
    try {
      const fakeClaude = join(fakeBin, 'claude');
      writeFileSync(fakeClaude, [
        '#!/usr/bin/env node',
        'if (process.argv[2] === "auth") {',
        '  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" }));',
        '  process.exit(0);',
        '}',
        `process.stdout.write('x'.repeat(${MAX_HOST_STRUCTURED_OUTPUT_BYTES + 1}));`,
        '',
      ].join('\n'));
      makeFakeExecutable(fakeClaude);
      process.env.PATH = prependFakeBin(fakeBin, previousPath);

      await expect(runWorkflow(getWorkflow('review/code'), {
        mode: 'real',
        host: 'claude',
        cwd: repo,
        goldbandHome: tmpHome,
        diffFile: join(ROOT, 'test/fixtures/workflows/review.diff'),
      })).rejects.toThrow(
        `claude structured output exceeds ${MAX_HOST_STRUCTURED_OUTPUT_BYTES} byte limit`,
      );
      const telemetryDir = join(tmpHome, 'workflow-runs', 'telemetry');
      const usageFile = readdirSync(telemetryDir)
        .find((file) => file.endsWith('-review-host-usage.json'));
      expect(usageFile).toBeDefined();
      const telemetry = JSON.parse(readFileSync(
        join(telemetryDir, usageFile as string),
        'utf8',
      ));
      expect(telemetry.executionPolicy).toEqual({
        billingMode: 'metered',
        maxBudgetUsd: 3,
      });
    } finally {
      process.env.PATH = previousPath;
      rmSync(fakeBin, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('Claude workflow retains metered policy and safe usage for malformed result JSON', async () => {
    const fakeBin = mkdtempSync(join(tmpdir(), 'goldband-review-hosts-'));
    const repo = reviewTargetRepository();
    const previousPath = process.env.PATH;
    try {
      const fakeClaude = join(fakeBin, 'claude');
      writeFileSync(fakeClaude, [
        '#!/usr/bin/env node',
        'if (process.argv[2] === "auth") {',
        '  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" }));',
        '  process.exit(0);',
        '}',
        'process.stdout.write(JSON.stringify({',
        '  result: "not-json",',
        '  total_cost_usd: 1.25,',
        '  usage: { input_tokens: 120, output_tokens: 25 }',
        '}));',
        '',
      ].join('\n'));
      makeFakeExecutable(fakeClaude);
      process.env.PATH = prependFakeBin(fakeBin, previousPath);

      await expect(runWorkflow(getWorkflow('review/code'), {
        mode: 'real',
        host: 'claude',
        cwd: repo,
        goldbandHome: tmpHome,
        diffFile: join(ROOT, 'test/fixtures/workflows/review.diff'),
      })).rejects.toThrow('Claude review returned invalid structured JSON');
      const telemetryDir = join(tmpHome, 'workflow-runs', 'telemetry');
      const usageFile = readdirSync(telemetryDir)
        .find((file) => file.endsWith('-review-host-usage.json'));
      expect(usageFile).toBeDefined();
      const telemetry = JSON.parse(readFileSync(
        join(telemetryDir, usageFile as string),
        'utf8',
      ));
      expect(telemetry.executionPolicy).toEqual({
        billingMode: 'metered',
        maxBudgetUsd: 3,
      });
      expect(telemetry.inputTokens).toBe(120);
      expect(telemetry.outputTokens).toBe(25);
      expect(telemetry.costUsd).toBe(1.25);
    } finally {
      process.env.PATH = previousPath;
      rmSync(fakeBin, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('review findings schema rejects invalid kinds and optional field types', () => {
    expect(() => findingsSchema.validate([{
      kind: 'defect',
      file: 'src/example.ts',
      severity: 'medium',
      summary: 'Bad blocking type.',
      blocking: 'yes',
    }])).toThrow('optional field must be boolean');
    expect(() => findingsSchema.validate([{
      file: 'src/example.ts',
      severity: 'medium',
      summary: 'Missing kind.',
    }])).toThrow('finding.kind must be a non-empty string');
    expect(() => findingsSchema.validate([{
      kind: 'suggestion',
      file: 'src/example.ts',
      severity: 'medium',
      summary: 'Unknown kind.',
    }])).toThrow('invalid finding kind: suggestion');
  });

  test('workflow evidence state root follows goldband path precedence', () => {
    const oldEnv = {
      GOLDBAND_HOME: process.env.GOLDBAND_HOME,
      GOLDBAND_STATE_DIR: process.env.GOLDBAND_STATE_DIR,
      GOLDBAND_STATE_ROOT: process.env.GOLDBAND_STATE_ROOT,
      CLAUDE_PLUGIN_DATA: process.env.CLAUDE_PLUGIN_DATA,
      CLAUDE_PLUGIN_ROOT: process.env.CLAUDE_PLUGIN_ROOT,
    };
    try {
      delete process.env.GOLDBAND_HOME;
      process.env.GOLDBAND_STATE_DIR = '/tmp/state-dir';
      process.env.GOLDBAND_STATE_ROOT = '/tmp/state-root';
      process.env.CLAUDE_PLUGIN_DATA = '/tmp/plugin-data';
      process.env.CLAUDE_PLUGIN_ROOT = '/tmp/goldband-plugin';
      expect(stateRoot()).toBe('/tmp/state-dir');

      delete process.env.GOLDBAND_STATE_DIR;
      expect(stateRoot()).toBe('/tmp/state-root');

      delete process.env.GOLDBAND_STATE_ROOT;
      expect(stateRoot()).toBe('/tmp/plugin-data');
    } finally {
      restoreEnv(oldEnv);
    }
  });

  test('real LLM evidence fixture keeps JSONL event shape', () => {
    const file = resolve(ROOT, 'test/fixtures/workflows/real-llm-evidence.jsonl');
    const events = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(events.map((event) => event.step)).toContain('run-review');
    for (const event of events) {
      expect(event.runId).toBe('c31e6249-de5d-4266-a3c0-b5dd7199fe11');
      expect(event.workflow).toBe('review/code');
      expect(typeof event.outputDigest).toBe('string');
      expect(['ok', 'failed', 'skipped']).toContain(event.status);
      expect(Array.isArray(event.artifacts)).toBe(true);
    }
  });

  test('real LLM loop evidence fixture keeps convergence readback shape', () => {
    const file = resolve(ROOT, 'test/fixtures/workflows/real-llm-loop-evidence.jsonl');
    const events = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const runIds = new Set(events.map((event) => event.runId));
    const summary = events.find((event) => event.step === 'loop-summary');

    expect(runIds.size).toBe(1);
    expect(summary?.iterationCount).toBe(2);
    expect(summary?.stopReason).toBe('same-blocker-repeated');
    expect(summary?.signalTrail.map((entry: any) => entry.iteration)).toEqual([1, 2]);
    expect(events.filter((event) => event.step === 'run-review').map((event) => event.iteration))
      .toEqual([1, 2]);
  });
});

function runCli(
  args: string[],
  env: Record<string, string | undefined> = {},
  cwd = ROOT,
): { status: number | null; stderr: string } {
  const [first, ...rest] = args;
  const canonicalArgs = first?.includes('/') ? [...first.split('/'), ...rest] : args;
  const result = spawnSync('bun', ['run', resolve(ROOT, 'workflows/run.ts'), ...canonicalArgs], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { status: result.status, stderr: result.stderr };
}

function readJsonl(workflow: string): Array<Record<string, any>> {
  const file = evidencePath(workflow, { goldbandHome: tmpHome });
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function writeInput(name: string, value: unknown): string {
  const file = join(tmpHome, name);
  writeFileSync(file, `${JSON.stringify(value)}\n`);
  return file;
}

function workMapInput() {
  return {
    mode: 'bounded',
    destination: 'Create a versioned cross-session Work Map',
    scope: {
      included: ['Typed Work Map runtime'],
      excluded: ['External issue trackers'],
    },
    decisions: [],
    fog: [],
    tickets: [
      {
        id: 'ticket-a',
        title: 'Create the Work Map',
        delivers: 'A persisted Work Map readback',
        blockedBy: [],
        acceptanceCriteria: ['The runtime returns revision and digest'],
        verificationMode: 'existing-tests',
        verificationCommand: ['bun', 'test'],
        testSeams: ['workflow runtime test'],
        status: 'ready',
      },
    ],
  };
}

function contextRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'goldband-context-map-'));
  spawnSync('git', ['init'], { cwd: repo, encoding: 'utf8' });
  writeFileSync(join(repo, 'tracked.txt'), 'initial\n');
  commitAll(repo, 'initial');
  return repo;
}

async function createRuntimeWorkMap(repo: string, input: unknown) {
  return runWorkflow(getWorkflow('plan/create'), {
    mode: 'real',
    host: 'codex',
    cwd: repo,
    goldbandHome: tmpHome,
    inputFile: writeInput(`plan-${Math.random()}.json`, input),
  });
}

async function saveContext(repo: string, summary: string) {
  return runWorkflow(getWorkflow('context/save'), {
    mode: 'real',
    host: 'codex',
    cwd: repo,
    goldbandHome: tmpHome,
    inputFile: writeInput(`context-${Math.random()}.json`, { summary }),
  });
}

async function restoreContext(repo: string) {
  return runWorkflow(getWorkflow('context/restore'), {
    mode: 'real',
    host: 'codex',
    cwd: repo,
    goldbandHome: tmpHome,
  });
}

function iosQaInput() {
  return {
    targetScope: {
      project: 'Goldband.xcodeproj',
      scheme: 'Goldband',
      devices: ['iPhone 16', 'iPad Pro'],
    },
    checks: [
      {
        id: 'simulator-smoke',
        device: 'iPhone 16',
        status: 'pass',
        evidence: 'Supplied QA fixture evidence.',
      },
    ],
  };
}

function checkStatus(output: unknown, id: string): string | undefined {
  const checks = (output as { checks?: Array<{ id: string; status: string }> })
    .checks ?? [];
  return checks.find((check) => check.id === id)?.status;
}

function writeRuntimeFixture(root: string, contractContent: string): void {
  mkdirSync(join(root, 'generated'), { recursive: true });
  writeFileSync(join(root, 'VERSION'), '0.1.0\n');
  writeFileSync(join(root, 'SKILL.md'), '# Goldband\n');
  writeFileSync(join(root, 'setup'), `${contractContent}\n`);
  writeFileSync(
    join(root, 'generated', 'capability-actions.json'),
    `${JSON.stringify({ contractContent })}\n`,
  );
}

function contractFingerprint(root: string): string {
  const entries = ['setup', 'generated/capability-actions.json'].map((file) => {
    const result = spawnSync('cksum', [join(root, file)], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr || result.stdout);
    const [checksum, bytes] = result.stdout.trim().split(/\s+/);
    return `${checksum}:${bytes}`;
  });
  const combined = spawnSync('cksum', [], {
    encoding: 'utf8',
    input: `${entries.join('\n')}\n`,
  });
  if (combined.status !== 0) {
    throw new Error(combined.stderr || combined.stdout);
  }
  const [checksum, bytes] = combined.stdout.trim().split(/\s+/);
  return `${checksum}:${bytes}`;
}

function restoreEnv(env: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function commitAll(repo: string, message: string): void {
  spawnSync('git', ['add', '.'], { cwd: repo, encoding: 'utf8' });
  const result = spawnSync('git', [
    '-c',
    'user.name=Goldband Test',
    '-c',
    'user.email=goldband-test@example.invalid',
    'commit',
    '-m',
    message,
  ], { cwd: repo, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
}

function reviewTargetRepository(parent = tmpdir()): string {
  const repo = mkdtempSync(join(parent, 'goldband-review-target-'));
  const initialized = spawnSync('git', ['init'], { cwd: repo, encoding: 'utf8' });
  if (initialized.status !== 0) throw new Error(initialized.stderr || initialized.stdout);
  writeFileSync(join(repo, 'fixture.txt'), 'base\n');
  commitAll(repo, 'base');
  return repo;
}

function signalWorkflow(input: {
  signals: EvaluationSignalSnapshot[];
  stopConditions?: string[];
  iterationCap?: number;
}) {
  let index = 0;
  return defineWorkflow({
    name: `signal-workflow-${Math.random()}`,
    target: 'Converge on a generic signal.',
    evaluationSignal: 'Generic score.',
    iterationCap: input.iterationCap ?? 2,
    stopConditions: input.stopConditions ?? ['target-met', 'iteration-cap'],
    contractPath: 'README.md',
    entrypointType: 'typed',
    integrationStatus: 'integrated',
    lifecycle: 'public',
    runtimeOwner: 'test-runtime',
    hostSupport: ['claude'],
    riskLevel: 'low',
    evidencePolicy: 'JSONL',
    migrationNotes: 'test',
    nextStep: 'test',
    steps: [{
      name: 'signal',
      kind: 'typed',
      produces: objectSchema,
      run: () => ({ ok: true }),
    }],
    evaluateSignal: () => input.signals[Math.min(index++, input.signals.length - 1)],
    isTargetMet: (signal) => signal.kind === 'generic' && signal.targetMet === true,
  });
}

function signalCount(signal: EvaluationSignalSnapshot): number {
  if (signal.kind === 'review-findings') return signal.findingCount;
  if (signal.kind === 'qa-checks') return signal.failedCount;
  return signal.score;
}

function workflowContext(workflow = getWorkflow('review/code')) {
  return {
    runId: 'test-run',
    workflow,
    cwd: ROOT,
    options: {},
    artifacts: [],
  };
}
