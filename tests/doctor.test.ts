import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileAsync, execFileSync } from '../server/child-process-safe.ts';

const ROOT = path.join(import.meta.dirname, '..');

test('doctor reports every builtin agent and a loading node-pty', () => {
  const npmPrefix = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-doctor-'));
  try {
    const stdout = execFileSync(process.execPath, ['bin/glimmervoid.ts', 'doctor'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, HOME: npmPrefix, USERPROFILE: npmPrefix, GLIMMERVOID_HOME: npmPrefix, npm_config_prefix: npmPrefix },
    });
    assert.match(stdout, /claude-code \(Claude Code\)/);
    assert.match(stdout, /codex \(Codex CLI\)/);
    assert.match(stdout, /antigravity \(Antigravity CLI\)/);
    assert.match(stdout, /glimmervoid-relay\s+not used: relays run through node/);
    assert.match(stdout, /Sane YOLO/);
    const pinnedSafetyNetVersion = String(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).dependencies['cc-safety-net']);
    assert.match(stdout, new RegExp(`cc-safety-net version\\s+${pinnedSafetyNetVersion.replaceAll('.', '\\.')}\\s`));
    assert.match(stdout, /inactive unless Codex trusts/);
    assert.match(stdout, /node-pty\s+loads OK/);
    assert.doesNotMatch(stdout, /NOT on your PATH/);
    assert.doesNotMatch(stdout, /(npm|pnpm) global bin/);
    assert.doesNotMatch(stdout, /ACP AGENTS/);
    assert.match(stdout, /PACKAGE MANAGERS[\s\S]*npm\s+(\S+ \((on PATH|from your login shell PATH|in a usual install folder)\)|not found)/);
  } finally {
    fs.rmSync(npmPrefix, { recursive: true, force: true });
  }
});

test('doctor reports the config file named by --config, not the default one', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-doctor-config-'));
  try {
    const configPath = path.join(scratch, 'alternate-config.json');
    fs.writeFileSync(configPath, JSON.stringify({ projects: [] }));
    const stdout = execFileSync(process.execPath, ['bin/glimmervoid.ts', 'doctor', '--config', configPath], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, HOME: scratch, USERPROFILE: scratch, GLIMMERVOID_HOME: scratch, npm_config_prefix: scratch, GLIMMERVOID_CONFIG: '' },
    });
    const resolvedConfigLine = stdout.split('\n').find((outputLine) => outputLine.includes('resolved config'));
    assert.ok(resolvedConfigLine?.includes(configPath), stdout);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('removed pack command exits with usage before server startup', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-unknown-command-'));
  try {
    const configPath = path.join(scratch, 'config.json');
    assert.throws(() => execFileSync(process.execPath, ['bin/glimmervoid.ts', 'pack'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 3000,
      env: { ...process.env, HOME: scratch, USERPROFILE: scratch, GLIMMERVOID_HOME: scratch, GLIMMERVOID_CONFIG: configPath },
      stdio: 'pipe',
    }), (error: unknown) => {
      assert.ok(error && typeof error === 'object' && 'status' in error && 'stderr' in error);
      assert.equal(error.status, 1);
      assert.match(String(error.stderr), /Unknown command: pack/);
      assert.match(String(error.stderr), /Usage: glimmervoid/);
      return true;
    });
    assert.equal(fs.existsSync(configPath), false);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('no command prints a pairing link it was given, and pair still prints the one it makes', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-pairing-link-'));
  const environment = { ...process.env, HOME: scratch, USERPROFILE: scratch, GLIMMERVOID_HOME: scratch, GLIMMERVOID_CONFIG: '' };
  const run = (...words: string[]) => execFileAsync(process.execPath, ['bin/glimmervoid.ts', ...words], { cwd: ROOT, encoding: 'utf8', env: environment });
  try {
    fs.writeFileSync(path.join(scratch, 'config.json'), JSON.stringify({ projects: [], remote: { port: 3456, publicHost: 'box.example.ts.net' } }));
    const minted = await run('pair', '--name', 'main');
    const [pairingLink, token] = /https:\/\/box\.example\.ts\.net\/pair\/([\w-]+)/.exec(minted.stdout) ?? [];
    assert.ok(pairingLink && token, minted.stdout);
    const misplacedLinks = [['machine', 'add', 'my', 'box', 'https://box.example.ts.net', pairingLink], ['pair', '--revoke', pairingLink], ['packs', 'check', pairingLink], ['settings', 'get', pairingLink], ['doorman', '--tenants', pairingLink], [pairingLink]];
    await Promise.all(misplacedLinks.map((words) => assert.rejects(run(...words), (refusal: { stdout: string; stderr: string }) => {
      const printed = refusal.stdout + refusal.stderr;
      assert.ok(!printed.includes(token), printed);
      assert.match(printed, /pair\/<hidden>/);
      return true;
    })));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
