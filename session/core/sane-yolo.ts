
const SANE_YOLO_PATH_ENV = 'GLIMMERVOID_SANE_YOLO_PATH';
const ANTIGRAVITY_SANE_YOLO_FLAVOR = 'antigravity';
const CODEX_SANE_YOLO_FLAVOR = 'codex';
const CLAUDE_SANE_YOLO_FLAVOR = 'claude';
const SANE_YOLO_HOST_FLAGS: Readonly<Record<string, string>> = {
  [CLAUDE_SANE_YOLO_FLAVOR]: '--coding-cli',
  [ANTIGRAVITY_SANE_YOLO_FLAVOR]: '--agy-cli',
  [CODEX_SANE_YOLO_FLAVOR]: '--codex',
};

function saneYoloHostFlag(agentFlavor: string): string {
  return SANE_YOLO_HOST_FLAGS[agentFlavor] ?? SANE_YOLO_HOST_FLAGS[CLAUDE_SANE_YOLO_FLAVOR];
}

function saneYoloPolicy(sessionTempRoots: readonly string[], unreadablePaths: readonly string[]) {
  return {
    version: 1,
    destructive_command_protection: {
      enabled: true,
      overrides: {
        'git.branch-force-delete': 'off',
        'git.merge-abort': 'off',
        'git.rebase-abort': 'off',
        'network.upload-remote': 'on',
        'rm.recursive-force-dynamic-target': 'on',
      },
      allow_paths: [...sessionTempRoots],
    },
    secret_protection: { enabled: true, deny_paths: [...unreadablePaths] },
  };
}

const SANE_YOLO_RULES = { version: 1, rules: ['infra', 'git', 'glimmervoid'], overrides: {}, transparent_wrappers: ['rtk', 'npx'] };
const INFRA_REASON = 'Sane YOLO blocks infrastructure teardown; run this command by hand.';
const TERRAFORM_DESTROY_FLAGS = ['-destroy', '--destroy', '-destroy=true', '--destroy=true'];
const SANE_YOLO_INFRA_RULEBOOK = {
  rulebook_version: 1,
  name: 'infra',
  version: '1.1.0',
  allowed_commands: ['terraform', 'tofu', 'pulumi', 'kubectl'],
  rules: [
    { name: 'terraform-destroy', command: 'terraform', subcommand: 'destroy', block_args: ['destroy'], reason: INFRA_REASON },
    { name: 'terraform-apply-destroy', command: 'terraform', subcommand: 'apply', block_args: TERRAFORM_DESTROY_FLAGS, reason: INFRA_REASON },
    { name: 'tofu-destroy', command: 'tofu', subcommand: 'destroy', block_args: ['destroy'], reason: INFRA_REASON },
    { name: 'tofu-apply-destroy', command: 'tofu', subcommand: 'apply', block_args: TERRAFORM_DESTROY_FLAGS, reason: INFRA_REASON },
    { name: 'pulumi-destroy', command: 'pulumi', subcommand: 'destroy', block_args: ['destroy'], reason: INFRA_REASON },
    { name: 'pulumi-down', command: 'pulumi', subcommand: 'down', block_args: ['down'], reason: INFRA_REASON },
    { name: 'kubectl-delete-namespace', command: 'kubectl', subcommand: 'delete', block_args: ['ns', 'namespace', 'namespaces'], reason: INFRA_REASON },
  ],
};

const STASH_REASON = 'Sane YOLO blocks git stash: every worktree shares one stash stack. Set work aside with a WIP commit, or undo an edit with git show HEAD:<path> > <path>.';
const SANE_YOLO_GIT_RULEBOOK = {
  rulebook_version: 2,
  name: 'git',
  version: '2.0.0',
  allowed_commands: ['git'],
  options_with_values: {
    git: ['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source'],
  },
  rules: [{ name: 'stash', command: 'git', match: { command_path: ['stash'] }, reason: STASH_REASON }],
};

const SETTINGS_FILE_REASON = 'Sane YOLO blocks glimmervoid settings set --file in a session: it writes config keys the single-setting set refuses. Use glimmervoid settings set <path> <value>, or ask the operator to run it.';
const SANE_YOLO_GLIMMERVOID_RULEBOOK = {
  rulebook_version: 1,
  name: 'glimmervoid',
  version: '1.0.0',
  allowed_commands: ['glimmervoid'],
  rules: [{ name: 'settings-set-file', command: 'glimmervoid', subcommand: 'settings', block_args: ['--file'], reason: SETTINGS_FILE_REASON }],
};

function saneYoloFiles(sessionTempRoots: readonly string[], unreadablePaths: readonly string[]) {
  return {
    'policy.json': saneYoloPolicy(sessionTempRoots, unreadablePaths),
    'rules/rule.json': SANE_YOLO_RULES,
    'rules/infra/rulebook.json': SANE_YOLO_INFRA_RULEBOOK,
    'rules/git/rulebook.json': SANE_YOLO_GIT_RULEBOOK,
    'rules/glimmervoid/rulebook.json': SANE_YOLO_GLIMMERVOID_RULEBOOK,
  };
}

function saneYoloEnv(homeDir: string): Record<string, string> {
  return {
    CC_SAFETY_NET_HOME: homeDir,
    CC_SAFETY_NET_PROJECT_TIGHTEN_ONLY: '1',
    CC_SAFETY_NET_AUDIT_HOME: homeDir,
    CC_SAFETY_NET_AUDIT_SCOPE: 'blocked',
  };
}

export { ANTIGRAVITY_SANE_YOLO_FLAVOR, CODEX_SANE_YOLO_FLAVOR, SANE_YOLO_PATH_ENV, saneYoloEnv, saneYoloFiles, saneYoloHostFlag };
