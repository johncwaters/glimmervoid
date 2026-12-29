import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileAsync } from '../server/child-process-safe.ts';

test('remote doctor requires a private Serve route to the paired listener and keeps unrelated routes separate', { skip: process.platform === 'win32' && 'Linux setup uses POSIX commands' }, async (context) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-remote-doctor-'));
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const publicHost = 'node.example.ts.net:8443';
  const config = path.join(home, 'config.json');
  const remote = { port: 3456, publicHost, ownerLogin: 'private@example.com' };
  fs.writeFileSync(config, JSON.stringify({ projects: [], remote }));
  fs.mkdirSync(path.join(home, 'remote-listener'));
  fs.writeFileSync(path.join(home, 'remote-listener', '3000.port'), '3456\n');
  for (const command of ['tailscale', 'ss']) {
    fs.writeFileSync(path.join(home, command), `#!/bin/sh\ncat "$HOME/${command}.txt"\n`, { mode: 0o755 });
  }
  const listeners = 'LISTEN 0 511 127.0.0.1:3000 0.0.0.0:*\nLISTEN 0 511 127.0.0.1:3456 0.0.0.0:*\n';
  fs.writeFileSync(path.join(home, 'ss.txt'), listeners);
  const status = {
    Web: { [publicHost]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3456' } } } },
    TCP: { 8443: { HTTPS: true } },
    AllowFunnel: { 'node.example.ts.net:10000': true },
  };
  const run = (serve: unknown) => {
    fs.writeFileSync(path.join(home, 'tailscale.txt'), JSON.stringify(serve));
    return execFileAsync(process.execPath, ['bin/glimmervoid.ts', 'doctor', '--remote'], {
      cwd: path.join(import.meta.dirname, '..'), encoding: 'utf8',
      env: { ...process.env, PATH: `${home}${path.delimiter}${process.env.PATH}`, HOME: home, GLIMMERVOID_HOME: home, GLIMMERVOID_CONFIG: config, GLIMMERVOID_PORT: '3000' },
    });
  };
  const report = await run(status);
  assert.match(report.stdout, /private HTTPS/);
  assert.match(report.stdout, /owner check configured/);
  assert.doesNotMatch(report.stdout, /private@example/);
  assert.equal(fs.existsSync(path.join(home, 'pairings.json')), false);
  await run({ ...status, Web: { ...status.Web, 'other.example.ts.net:443': { Handlers: {
    '/': { Proxy: 'http://192.0.2.10:3000' }, '/api': { Proxy: 'http://192.0.2.10:3456' },
  } } } });
  await assert.rejects(run({ ...status, AllowFunnel: { [publicHost]: true } }), /Funnel/);
  await assert.rejects(run({ ...status, Foreground: { another: { TCP: { 443: { TCPForward: 'localhost:3000' } } } } }), /local Glimmervoid listener/);
  await assert.rejects(run({ ...status, Services: { other: status } }), /one HTTP proxy/);
  await assert.rejects(run({}), /Missing Tailscale/);
  fs.writeFileSync(path.join(home, 'ss.txt'), listeners.replace('127.0.0.1', '0.0.0.0'));
  await assert.rejects(run(status), /must bind/);
  fs.writeFileSync(path.join(home, 'ss.txt'), listeners);
  fs.writeFileSync(config, JSON.stringify({ projects: [], remote: { ...remote, trustTailscaleLogin: true } }));
  await assert.rejects(run(status), /Automatic pairing/);
  fs.writeFileSync(config, JSON.stringify({ projects: [], remote }));
  fs.writeFileSync(path.join(home, 'pairings.json'), JSON.stringify({ version: 1, devices: [{ id: 'device' }, null], pending: [] }));
  await assert.rejects(run(status), /Cannot verify paired devices/);
});
