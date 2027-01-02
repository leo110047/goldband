import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarizeHooks } from './plugin-hook-summary.mjs';

export const ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
export const PLUGIN_ROOT_PATH = path.join(
  ROOT_DIR,
  'plugin-assets',
  'claude-code-plugin',
);
const ROOT_PLUGIN_MANIFEST_PATH = path.join(
  ROOT_DIR,
  '.claude-plugin',
  'plugin.json',
);
const MARKETPLACE_PATH = path.join(
  ROOT_DIR,
  '.claude-plugin',
  'marketplace.json',
);
export const PLUGIN_HOOKS_PATH = path.join(
  PLUGIN_ROOT_PATH,
  'hooks',
  'hooks.json',
);
const PLUGIN_MANIFEST_PATH = path.join(
  PLUGIN_ROOT_PATH,
  '.claude-plugin',
  'plugin.json',
);
const ROOT_PLUGIN_HOOKS_PATH = path.join(
  ROOT_DIR,
  'hooks',
  'plugin-hooks.json',
);
export const EXPECTED_ASSETS_PATH = path.join(
  ROOT_DIR,
  'docs',
  'reports',
  'plugin-expected-assets.json',
);
const GENERATED_RULE_SKILL_PATH = path.join(
  PLUGIN_ROOT_PATH,
  'skills',
  'goldband-rules',
  'SKILL.md',
);

// The Claude mod replaces this markdown command for plugin installs; the
// installer still links it from commands/.
const MOD_REPLACED_COMMANDS = ['commands/goldband-language.md'];
const MOD_SOURCE_DIR = 'hooks/mod';
const MOD_MODULE = './mod/register.ts';
// Mod tests run from a temporary copy (check-plugin-distribution.mjs) and are
// not shipped.
export const MOD_TESTS_DIR = 'tests';
export const MOD_SOURCE_PATH = path.join(ROOT_DIR, MOD_SOURCE_DIR);

const MANAGED_COMMANDS = [
  '.claude-plugin/plugin.json',
  '.claude-plugin/marketplace.json',
  'hooks/plugin-hooks.json',
  'docs/reports/plugin-expected-assets.json',
  'plugin-assets/claude-code-plugin/**',
  'codex/hooks/cross-review-gate.js',
  'codex/hooks/cross-review-request.cjs',
  'hooks/scripts/lib/hook-router/cross-review-request.cjs',
  'codex/hooks/module-loader.js',
  'codex/hooks/telemetry-schema.cjs',
  'codex/hooks/review-launch-advisory.js',
  'codex/hooks/issue-read-rules.js',
  'codex/hooks/style-gate-advisory.js',
  'codex/hooks/freeze-mode-rules.js',
  'hooks/scripts/lib/telemetry-schema.cjs',
  'codex/hooks/secret-patterns.js',
  'codex/hooks/shell-commands.js',
  'codex/hooks/shell-policy.js',
  'codex/hooks/gate-protection.js',
  'codex/hooks/gate-bypass-rules.js',
  'codex/hooks/protected-surfaces.js',
  'codex/hooks/shell-write-targets.js',
  'codex/hooks/shell-braces.js',
  'codex/hooks/git-aliases.js',
  'codex/hooks/git-config-args.js',
  'codex/hooks/git-config-files.js',
  'codex/hooks/path-variants.js',
  'codex/hooks/scratch-paths.js',
  'codex/hooks/git-no-verify.js',
  'codex/hooks/shell-word-syntax.js',
  'codex/hooks/shell-output.js',
  'codex/hooks/shell-invocation.js',
  'codex/hooks/retained-jsonl.js',
  'codex/hooks/utils.js',
  'codex/hooks/workflow-telemetry.js',
  'goldband-loop/lib/secret-patterns.cjs',
];

export function buildPluginArtifacts() {
  const commands = markdownFiles('commands').filter(
    (command) => !MOD_REPLACED_COMMANDS.includes(command),
  );
  const sourceSkills = skillDirs('skills/global');
  const rules = markdownFiles('rules');
  const hookConfig = buildPluginHooks();
  const manifest = buildManifest();
  const marketplace = buildMarketplace(manifest);
  const expectedAssets = buildExpectedAssets({
    commands,
    hookConfig,
    rules,
    sourceSkills,
  });
  const artifacts = new Map([
    [ROOT_PLUGIN_MANIFEST_PATH, stableJson(manifest)],
    [PLUGIN_MANIFEST_PATH, stableJson(manifest)],
    [MARKETPLACE_PATH, stableJson(marketplace)],
    [PLUGIN_HOOKS_PATH, stableJson(hookConfig)],
    [ROOT_PLUGIN_HOOKS_PATH, stableJson(hookConfig.hooks)],
    [EXPECTED_ASSETS_PATH, stableJson(expectedAssets)],
    [GENERATED_RULE_SKILL_PATH, buildRuleSkill(rules)],
  ]);

  addSourceDirectoryArtifacts(artifacts);
  addSharedAdapterArtifacts(artifacts);
  return artifacts;
}

function addSourceDirectoryArtifacts(artifacts) {
  addDirectoryArtifacts(
    artifacts,
    'commands',
    path.join(PLUGIN_ROOT_PATH, 'commands'),
    (relative) => !MOD_REPLACED_COMMANDS.includes(`commands/${relative}`),
  );
  addDirectoryArtifacts(
    artifacts,
    'skills/global',
    path.join(PLUGIN_ROOT_PATH, 'skills'),
  );
  addDirectoryArtifacts(
    artifacts,
    'hooks/scripts',
    path.join(PLUGIN_ROOT_PATH, 'hooks', 'scripts'),
  );
  addDirectoryArtifacts(
    artifacts,
    'rules',
    path.join(PLUGIN_ROOT_PATH, 'rules'),
  );
  addDirectoryArtifacts(
    artifacts,
    MOD_SOURCE_DIR,
    path.join(PLUGIN_ROOT_PATH, 'hooks', 'mod'),
    (relative) => !relative.startsWith(`${MOD_TESTS_DIR}/`),
  );
}

const HOOK_ROUTER_DIR = 'hooks/scripts/lib/hook-router';
const HOOK_LIB_DIR = 'hooks/scripts/lib';

// Single-source files copied verbatim into other runtime layouts:
// [source, destination relative to ROOT_DIR or the Claude plugin root].
const SHARED_ADAPTER_COPIES = [
  ...[
    'shell-commands.js',
    'shell-output.js',
    'shell-invocation.js',
    'shell-policy.js',
    'gate-protection.js',
    'gate-bypass-rules.js',
    'protected-surfaces.js',
    'shell-write-targets.js',
    'shell-braces.js',
    'git-aliases.js',
    'git-config-args.js',
    'git-config-files.js',
    'path-variants.js',
    'scratch-paths.js',
    'git-no-verify.js',
    'shell-word-syntax.js',
    'secret-patterns.js',
    'retained-jsonl.js',
    'workflow-telemetry.js',
    'cross-review-gate.js',
    'module-loader.js',
    'review-launch-advisory.js',
    'issue-read-rules.js',
    'style-gate-advisory.js',
    'freeze-mode-rules.js',
  ].map((file) => [`${HOOK_ROUTER_DIR}/${file}`, `codex/hooks/${file}`]),
  ['hooks/scripts/lib/utils.js', 'codex/hooks/utils.js'],
  ['scripts/lib/telemetry-schema.cjs', 'codex/hooks/telemetry-schema.cjs'],
  ['scripts/lib/telemetry-schema.cjs', `${HOOK_LIB_DIR}/telemetry-schema.cjs`],
  [
    'scripts/lib/telemetry-schema.cjs',
    { plugin: `${HOOK_LIB_DIR}/telemetry-schema.cjs` },
  ],
  [
    `${HOOK_ROUTER_DIR}/secret-patterns.js`,
    'goldband-loop/lib/secret-patterns.cjs',
  ],
  ...[
    `${HOOK_ROUTER_DIR}/cross-review-request.cjs`,
    'codex/hooks/cross-review-request.cjs',
    { plugin: `${HOOK_ROUTER_DIR}/cross-review-request.cjs` },
  ].map((destination) => [
    'goldband-loop/cross-review/cross-review-request.cjs',
    destination,
  ]),
];

function addSharedAdapterArtifacts(artifacts) {
  for (const [source, destination] of SHARED_ADAPTER_COPIES) {
    const target =
      typeof destination === 'string'
        ? path.join(ROOT_DIR, destination)
        : path.join(PLUGIN_ROOT_PATH, destination.plugin);
    addFileArtifact(artifacts, source, target);
  }
}

function buildManifest() {
  const packageJson = readJson(path.join(ROOT_DIR, 'package.json'));
  return {
    name: 'goldband',
    displayName: 'Goldband',
    version: packageJson.version,
    description:
      'Production-focused Claude Code config with portable skills, commands, and hook guardrails.',
    author: {
      name: 'Leo',
    },
    license: 'MIT',
    homepage: 'https://github.com/leo110047/goldband',
    repository: 'https://github.com/leo110047/goldband',
    keywords: [
      'claude-code',
      'hooks',
      'skills',
      'guardrails',
      'operations',
      'security',
      'telemetry',
    ],
    commands: './commands/',
    skills: './skills/',
  };
}

function buildMarketplace(manifest) {
  return {
    name: 'goldband',
    description:
      'Goldband Claude Code plugin marketplace for local distribution.',
    owner: {
      name: 'Leo',
    },
    plugins: [
      {
        name: 'goldband',
        source: './plugin-assets/claude-code-plugin',
        description: manifest.description,
        version: manifest.version,
        author: manifest.author,
      },
    ],
  };
}

const REVIEW_RULE_RUNTIME_FILES = ['rules-resolver.js'];

function runtimeDependencyPaths(prefix) {
  return REVIEW_RULE_RUNTIME_FILES.map((file) => `${prefix}/${file}`);
}

function buildExpectedCodexAssets() {
  return {
    distribution: 'installer',
    reviewRuntimeDependencies: runtimeDependencyPaths('hooks/scripts/lib'),
    hookRuntimeDependencies: [
      'codex/hooks/cross-review-gate.js',
      'codex/hooks/high-risk-policy.js',
      'codex/hooks/module-loader.js',
      'codex/hooks/telemetry.js',
      'codex/hooks/telemetry-schema.cjs',
      'codex/hooks/review-launch-advisory.js',
      'codex/hooks/issue-read-rules.js',
      'codex/hooks/secret-patterns.js',
      'codex/hooks/style-gate-advisory.js',
      'codex/hooks/freeze-mode-rules.js',
      'codex/hooks/shell-commands.js',
      'codex/hooks/shell-policy.js',
      'codex/hooks/gate-protection.js',
      'codex/hooks/gate-bypass-rules.js',
      'codex/hooks/protected-surfaces.js',
      'codex/hooks/shell-write-targets.js',
      'codex/hooks/shell-braces.js',
      'codex/hooks/git-aliases.js',
      'codex/hooks/git-config-args.js',
      'codex/hooks/git-config-files.js',
      'codex/hooks/path-variants.js',
      'codex/hooks/scratch-paths.js',
      'codex/hooks/git-no-verify.js',
      'codex/hooks/shell-word-syntax.js',
      'codex/hooks/shell-output.js',
      'codex/hooks/shell-invocation.js',
      'codex/hooks/retained-jsonl.js',
      'codex/hooks/utils.js',
      'codex/hooks/workflow-telemetry.js',
    ],
    reason:
      'Codex plugins exist but package Codex skills/apps/MCP, not Claude Code settings. Root Codex install remains install.sh.',
  };
}

// Claude hook runtime files listed in the expected-assets report.
const CLAUDE_RUNTIME_DEPENDENCIES = [
  'hooks/scripts/lib/telemetry-schema.cjs',
  'hooks/scripts/lib/hook-router/secret-patterns.js',
  'hooks/scripts/lib/hook-router/shell-commands.js',
  'hooks/scripts/lib/hook-router/shell-policy.js',
  'hooks/scripts/lib/hook-router/gate-protection.js',
  'hooks/scripts/lib/hook-router/gate-bypass-rules.js',
  'hooks/scripts/lib/hook-router/protected-surfaces.js',
  'hooks/scripts/lib/hook-router/shell-write-targets.js',
  'hooks/scripts/lib/hook-router/shell-braces.js',
  'hooks/scripts/lib/hook-router/git-aliases.js',
  'hooks/scripts/lib/hook-router/git-config-args.js',
  'hooks/scripts/lib/hook-router/git-config-files.js',
  'hooks/scripts/lib/hook-router/path-variants.js',
  'hooks/scripts/lib/hook-router/scratch-paths.js',
  'hooks/scripts/lib/hook-router/git-no-verify.js',
  'hooks/scripts/lib/hook-router/shell-word-syntax.js',
  'hooks/scripts/lib/hook-router/shell-output.js',
  'hooks/scripts/lib/hook-router/shell-invocation.js',
];

function buildExpectedAssets({ commands, hookConfig, rules, sourceSkills }) {
  return {
    schemaVersion: 1,
    generatedBy: 'scripts/sync-plugin-assets.mjs',
    plugin: {
      name: 'goldband',
      marketplace: 'goldband',
      root: 'plugin-assets/claude-code-plugin',
      manifest: relativePath(PLUGIN_MANIFEST_PATH),
      rootCompatibilityManifest: relativePath(ROOT_PLUGIN_MANIFEST_PATH),
      marketplaceManifest: relativePath(MARKETPLACE_PATH),
    },
    claude: {
      commands,
      skills: [...sourceSkills, 'goldband-rules'],
      hooks: summarizeHooks(hookConfig.hooks),
      runtimeDependencies: [
        ...CLAUDE_RUNTIME_DEPENDENCIES,
        ...runtimeDependencyPaths('hooks/scripts/lib'),
      ],
      hookScripts: [
        'hooks/scripts/hooks/hook-router.js',
        'hooks/scripts/hooks/skill-activation-suggestions.js',
      ],
      modules: hookConfig.modules.map((module) =>
        path.posix.join('hooks', module),
      ),
      modReplacedCommands: MOD_REPLACED_COMMANDS,
      rules,
      rulesManifest: 'rules/manifest.json',
      generatedRuleSkill: relativePath(GENERATED_RULE_SKILL_PATH),
    },
    codex: buildExpectedCodexAssets(),
    outOfScope: [
      'goldband-loop workflow runtime',
      'Playwright/browser/iOS toolchains',
      'public marketplace submission',
    ],
  };
}

export function writeArtifacts(artifacts = buildPluginArtifacts()) {
  fs.rmSync(PLUGIN_ROOT_PATH, { force: true, recursive: true });
  for (const [filePath, content] of artifacts) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
  }
}

export function diffArtifacts(artifacts = buildPluginArtifacts()) {
  const diffs = [];
  for (const [filePath, expected] of artifacts) {
    const actual = fs.existsSync(filePath)
      ? fs.readFileSync(filePath, 'utf8')
      : null;
    if (actual !== expected) {
      diffs.push(relativePath(filePath));
    }
  }
  for (const extraFile of generatedPluginExtras(artifacts)) {
    diffs.push(extraFile);
  }
  return diffs;
}

export function readExpectedAssets() {
  return JSON.parse(fs.readFileSync(EXPECTED_ASSETS_PATH, 'utf8'));
}

export function managedGeneratedFiles() {
  return MANAGED_COMMANDS;
}

function buildPluginHooks() {
  const source = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'hooks', 'hooks.json'), 'utf8'),
  );
  const hooks = JSON.parse(JSON.stringify(source.hooks || {}));
  rewriteHookCommands(hooks);
  return { hooks, modules: [MOD_MODULE] };
}

function rewriteHookCommands(node) {
  if (Array.isArray(node)) {
    node.forEach(rewriteHookCommands);
    return;
  }
  if (!node || typeof node !== 'object') {
    return;
  }
  if (typeof node.command === 'string') {
    node.command = node.command
      .replaceAll('${HOOKS_DIR}', '${CLAUDE_PLUGIN_ROOT}/hooks')
      .replaceAll('${CLAUDE_DIR}', '${CLAUDE_PLUGIN_ROOT}/hooks');
  }
  for (const value of Object.values(node)) {
    rewriteHookCommands(value);
  }
}

function buildRuleSkill(rules) {
  const entries = rules.map((rulePath) => {
    const skillRelativeRulePath = path
      .relative(
        path.dirname(GENERATED_RULE_SKILL_PATH),
        path.join(PLUGIN_ROOT_PATH, rulePath),
      )
      .split(path.sep)
      .join('/');
    const content = fs
      .readFileSync(path.join(ROOT_DIR, rulePath), 'utf8')
      .trim();
    const title = content.match(/^#\s+(.+)$/m)?.[1] || rulePath;
    const scope =
      content
        .match(/## Scope\s+([\s\S]*?)(?:\n## |\n# |$)/)?.[1]
        ?.trim()
        .replace(/\s+/g, ' ') ||
      'Load this rule when the task matches its filename and title.';
    return `- \`${skillRelativeRulePath}\` - ${title}. ${scope}`;
  });
  return [
    '---',
    'description: Load goldband shared engineering rules packaged for Claude Code plugin installs.',
    '---',
    '',
    '# Goldband Rules',
    '',
    'This generated skill is an index for the packaged `rules/` directory. Do not edit this file directly; run `node scripts/sync-plugin-assets.mjs` instead.',
    '',
    'Load only the specific rule file needed for the current task. Do not read every rule as startup context.',
    '',
    '## Rule Index',
    '',
    ...entries,
    '',
  ].join('\n');
}

function markdownFiles(dir) {
  return fs
    .readdirSync(path.join(ROOT_DIR, dir), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => `${dir}/${entry.name}`)
    .sort();
}

function skillDirs(dir) {
  return fs
    .readdirSync(path.join(ROOT_DIR, dir), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) =>
      fs.existsSync(path.join(ROOT_DIR, dir, entry.name, 'SKILL.md')),
    )
    .map((entry) => entry.name)
    .sort();
}

function addDirectoryArtifacts(
  artifacts,
  sourceDir,
  destinationDir,
  include = () => true,
) {
  const sourceRoot = path.join(ROOT_DIR, sourceDir);
  for (const sourceFile of listFiles(sourceRoot)) {
    const relative = path.relative(sourceRoot, sourceFile);
    if (!include(relative.split(path.sep).join('/'))) continue;
    const destination = path.join(destinationDir, relative);
    artifacts.set(destination, fs.readFileSync(sourceFile, 'utf8'));
  }
}

function addFileArtifact(artifacts, sourceFile, destinationFile) {
  artifacts.set(
    destinationFile,
    fs.readFileSync(path.join(ROOT_DIR, sourceFile), 'utf8'),
  );
}

function generatedPluginExtras(artifacts) {
  if (!fs.existsSync(PLUGIN_ROOT_PATH)) {
    return [];
  }
  const expected = new Set(
    [...artifacts.keys()]
      .filter((filePath) => filePath.startsWith(PLUGIN_ROOT_PATH))
      .map(relativePath),
  );
  return listFiles(PLUGIN_ROOT_PATH)
    .map(relativePath)
    .filter((filePath) => !expected.has(filePath));
}

function listFiles(rootDir) {
  const files = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (shouldIgnoreGeneratedAsset(entry.name)) {
      continue;
    }
    const entryPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFiles(entryPath));
    } else if (entry.isFile()) {
      files.push(entryPath);
    }
  }
  return files.sort();
}

function shouldIgnoreGeneratedAsset(name) {
  return name === '.DS_Store';
}

function stableJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function relativePath(filePath) {
  return path.relative(ROOT_DIR, filePath).split(path.sep).join('/');
}
