import './helpers/isolate-home.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';

import { sessionRosterOf } from '../public/focus-view/roster-groups-core.ts';
import { orderRoster } from '../public/attention-core.ts';
import { HOME_SERVER } from '../public/server-key-core.ts';
import { deviceOptionsOf } from '../public/session-card/switch-model-core.ts';
import { createSessionServers, RECEIVER_BY_MESSAGE_TYPE } from '../public/state/session-servers-core.ts';
import { isLastKnown, isRemoteRow, isRowPressable, joinedRosterRows, machinesGroupOf } from '../public/machines/machines-core.ts';
import { remoteRowDisplay } from '../public/machines/remote-row-core.ts';
import { stateChip } from '../public/dom-helpers.ts';
import { clampLegacyDisplayPayload, isLegacyDisplayHomeHeaders } from '../server/control/control-seq.ts';
import { listingOf } from '../server/machines/core/session-summary-core.ts';
import { packageVersion } from '../server/runtime-paths.ts';
import { ClientMessage, type ServerMessage, type ServerMessageOf } from '../shared/contracts/control-messages.ts';
import { DISPLAY_WIDE_TEXT_MIN_PROTOCOL, LINKED_HOME_HEADER, LINKED_HOME_PROTOCOL_HEADER, MACHINE_CLI_VERSION, MACHINE_LINK_MIN_PROTOCOL_VERSION, MACHINE_LINK_PROTOCOL_VERSION, MACHINE_ROW_LIMITS, MachineReply, machineForCli } from '../shared/contracts/machines.ts';
import type { LinkedMachine, ListedMachine, MachineFeedFrame, SessionSummary } from '../shared/contracts/machines.ts';
import { closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { bootLinkedPair, stopLinkedPair } from './helpers/linked-pair.ts';
import { LINK_DEADLINE_MS, NAVIGATION, openDashboard, openForwardedSocket, openViewer, PAGE_FETCH, pairPhone, runTurn, startRecordingRelay } from './helpers/machine-frames.ts';
import { createMachine, editConfig, FAKE_ROW, linkFakeMachine, listMachines, mintPairingLink, pairingsOf, remoteUrl, runMachine, sessionNames, startDesktopProcess, stopDesktopProcess, storedCredentials } from './helpers/machine-pair.ts';
import type { LinkedPair } from './helpers/machine-pair.ts';
import { registerMachineChildTests } from './helpers/placed-child-restarts.ts';
import { waitFor } from './helpers/wait-for.ts';

const remoteSockets = new Set<Socket>();
const booted: { pair: LinkedPair | null } = { pair: null };

function linkedPair(): LinkedPair {
  if (booted.pair === null) throw new Error('the two machines were never booted');
  return booted.pair;
}

async function waitForMachine(testContext: TestContext, name: string, isExpected: (view: ListedMachine) => boolean, label: string, viewer = linkedPair().home): Promise<ListedMachine> {
  let latest: ListedMachine | undefined;
  await waitFor(async () => {
    latest = (await listMachines(testContext, viewer)).find((view) => view.entry.name === name);
    return latest !== undefined && isExpected(latest);
  }, label, LINK_DEADLINE_MS);
  assert.ok(latest);
  return latest;
}

test.before(async () => { booted.pair = await bootLinkedPair(remoteSockets); });
test.after(async () => { if (booted.pair !== null) await stopLinkedPair(booted.pair); });

test('two machines link through a pairing and list each other\'s sessions', async (testContext) => {
  const { home, desktop } = linkedPair();
  const dashboard = await openDashboard(testContext, linkedPair().home.localPort);
  await waitFor(() => dashboard.received.some((frame) => String(frame.type) === 'snapshot'), 'the snapshot arrived');
  await dashboard.waitForFrame((frame) => frame.type === 'machines-snapshot' && frame.machines.length === 0, 'an empty list clears links removed offline');
  const pairingLink = mintPairingLink(desktop);
  const added = await runMachine(testContext, home, 'add', 'Desk Top', remoteUrl(desktop), pairingLink);
  assert.equal(added.exitCode, 0, added.output);
  assert.match(added.output, /Desk Top has no link back to this machine: remote\.publicHost is not set/);
  await dashboard.waitForHeader('connected', null);

  const [desktopView] = await listMachines(testContext, home);
  assert.equal(desktopView.state, 'connected', desktopView.problem ?? '');
  assert.equal(desktopView.entry.id, 'desk-top');
  assert.deepEqual(sessionNames(desktopView), ['renderer', 'scratch']);
  assert.match(desktopView.info?.build ?? '', /^\d+\.\d+\.\d+\+/);
  const printedList = await runMachine(testContext, home, 'list');
  for (const expected of ['connected', desktopView.info?.build ?? '', `link protocol ${MACHINE_LINK_PROTOCOL_VERSION}`, 'renderer']) assert.ok(printedList.output.includes(expected), `the list names ${expected}`);

  const { deviceCookie } = storedCredentials(home)['desk-top'];
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home.folder, 'machine-links.json')).mode & 0o777, 0o600);
  const secret = deviceCookie.split('.')[1];
  for (const seen of [added.output, printedList.output, JSON.stringify(desktopView), fs.readFileSync(home.configPath, 'utf8')]) assert.ok(!seen.includes(secret), 'the credential stays in its own file');

  const back = await runMachine(testContext, desktop, 'add', 'laptop', remoteUrl(home), mintPairingLink(home));
  assert.equal(back.exitCode, 0, back.output);
  assert.deepEqual(sessionNames((await listMachines(testContext, desktop))[0]), ['laptop-notes']);

  const reused = await runMachine(testContext, home, 'add', 'again', remoteUrl(desktop), pairingLink);
  assert.equal(reused.exitCode, 1);
  assert.match(reused.output, /already used, has expired/);
});

test('a headless machine opens the sockets of its sessions through the link and serves no dashboard file', async (testContext) => {
  const { home, desktop } = linkedPair();
  const viewer = await openViewer(testContext, home.localPort, null);
  const framePath = (await viewer.askForPath('desk-top')).path ?? '';
  const { token } = JSON.parse((await viewer.load(`${framePath}control-token`, PAGE_FETCH)).text);
  const [control, ...sessionSockets] = ['control', 'terminals/desktop-renderer', 'transfer'].map((route) => openForwardedSocket(testContext, home.localPort, `${framePath}${route}?token=${encodeURIComponent(token)}`));
  await waitFor(() => control.received.includes('desktop-renderer') && sessionSockets.every(({ isOpened }) => isOpened), 'the headless machine answers on every session socket');
  for (const dashboardPath of ['/', '/index.html', '/assets/app.js']) {
    const answer = await fetch(`http://127.0.0.1:${desktop.localPort}${dashboardPath}`);
    assert.deepEqual([answer.status, answer.headers.get('content-type'), (await answer.text()).startsWith('This Glimmervoid runs headless')], [404, 'text/plain; charset=utf-8', true], dashboardPath);
  }
});

test('the link routes answer paired devices on the remote listener only', async () => {
  const { home, desktop } = linkedPair();
  const cookie = `glimmervoid_device=${storedCredentials(home)['desk-top'].deviceCookie}`;
  const infoStatus = async (port: number, headers: Record<string, string>) => (await fetch(`http://127.0.0.1:${port}/machine-link/info`, { headers })).status;
  assert.equal(await infoStatus(desktop.remotePort, { cookie }), 200);
  assert.equal(await infoStatus(desktop.remotePort, {}), 401);
  assert.equal(await infoStatus(desktop.localPort, { cookie }), 404);

  const isFeedOpened = (port: number, headers: Record<string, string>) => new Promise<boolean>((resolve) => {
    const feed = new WebSocket(`ws://127.0.0.1:${port}/machine-link/feed`, { headers });
    feed.on('open', () => { feed.terminate(); resolve(true); });
    feed.on('error', () => resolve(false));
  });
  assert.equal(await isFeedOpened(desktop.remotePort, { cookie }), true);
  assert.equal(await isFeedOpened(desktop.remotePort, {}), false);
  assert.equal(await isFeedOpened(desktop.localPort, { cookie }), false);

  assert.equal((await fetch(`http://127.0.0.1:${desktop.localPort}/linked-machines`)).status, 403, 'the registry needs the page token');
  assert.equal((await fetch(`http://127.0.0.1:${desktop.remotePort}/linked-machines`, { headers: { cookie } })).status, 403, 'a paired device cannot reach the registry');
});

test('a linked machine answers only through the path of the viewer that asked, until that viewer or the machine is gone', async (testContext) => {
  const { home, desktop } = linkedPair();
  const recorded = await startRecordingRelay(testContext, home.relayPort, home.remotePort);
  const added = await runMachine(testContext, desktop, 'add', 'relayed', `http://127.0.0.1:${home.relayPort}`, mintPairingLink(home));
  assert.equal(added.exitCode, 0, added.output);
  const machineCookie = storedCredentials(desktop).relayed.deviceCookie;
  const [machineDeviceId, machineSecret] = machineCookie.split('.');
  const phoneToken = pairingsOf(desktop).mintPending({ name: 'phone' })?.token ?? '';
  const phoneLogin = await pairPhone(remoteUrl(desktop), phoneToken);
  const local = await openViewer(testContext, desktop.localPort, null);
  const phone = await openViewer(testContext, desktop.remotePort, phoneLogin.cookie);
  const localPath = (await local.askForPath('relayed')).path ?? '';
  const phonePath = (await phone.askForPath('relayed')).path ?? '';
  assert.match(localPath, /^\/frames\/[0-9a-f]{64}\/machines\/relayed\/local\/$/);
  assert.match(phonePath, /^\/frames\/[0-9a-f]{64}\/machines\/relayed\/(?!local)[^/]+\/$/, 'the viewer comes from the socket, never the message');
  assert.equal((await local.askForPath('nobody')).ok, false);

  const seenByBrowsers: string[] = [];
  for (const [viewer, ownPath, otherPath] of [[local, localPath, phonePath], [phone, phonePath, localPath]] as const) {
    const tokenPath = `${ownPath}control-token`;
    const tokenAnswer = await viewer.load(tokenPath, { ...PAGE_FETCH, authorization: 'Bearer home-secret', referer: `http://home.test${ownPath}` });
    assert.equal(tokenAnswer.status, 200, tokenAnswer.text);
    assert.match(String(tokenAnswer.headers['content-security-policy']), /sandbox allow-scripts allow-forms allow-downloads$/);
    assert.equal(tokenAnswer.headers['referrer-policy'], 'no-referrer');
    assert.equal(tokenAnswer.headers['set-cookie'], undefined);
    assert.equal(tokenAnswer.headers['access-control-allow-origin'], 'null');
    assert.equal((await viewer.load(ownPath, NAVIGATION)).status, 404, 'no page shows the dashboard of a machine');
    assert.equal((await viewer.load(tokenPath, {})).status, 404, 'a request without fetch metadata is refused');
    assert.equal((await viewer.load(`${otherPath}control-token`, PAGE_FETCH)).status, 404, 'the path of another viewer is refused');
    assert.equal((await viewer.load(tokenPath.replace(/[0-9a-f]{64}/, '0'.repeat(64)), PAGE_FETCH)).status, 404);
    seenByBrowsers.push(JSON.stringify(tokenAnswer), JSON.stringify(viewer.received));
  }

  const machineToken = JSON.parse((await local.load(`${localPath}control-token`, PAGE_FETCH)).text).token;
  const socketPath = (framePath: string) => `${framePath}control?token=${encodeURIComponent(machineToken)}`;
  const localSocket = openForwardedSocket(testContext, desktop.localPort, socketPath(localPath));
  const phoneSocket = openForwardedSocket(testContext, desktop.remotePort, socketPath(phonePath), phoneLogin.cookie);
  await waitFor(() => [localSocket, phoneSocket].every(({ received }) => received.includes('laptop-notes')), 'both viewers hear the linked machine');
  assert.ok(![...seenByBrowsers, localSocket.received, phoneSocket.received].join().includes(machineSecret), 'the machine credential reaches no browser');
  assert.ok(recorded.toMachine.includes(machineSecret), 'the relay saw the credential go to the machine');
  for (const withheld of [phoneLogin.secret, 'home-secret', 'home.test', localPath, phonePath]) assert.ok(!recorded.toMachine.includes(withheld), `the machine never receives ${withheld}`);

  const [phoneDevice] = pairingsOf(desktop).listDevices().filter(({ name }) => name === 'phone');
  assert.ok(pairingsOf(desktop).revokeDevice(phoneDevice.id).ok);
  await waitFor(() => phoneSocket.isClosed, 'the revoked phone lost its forwarded socket');
  assert.equal((await phone.load(`${phonePath}control-token`, PAGE_FETCH)).status, 404);
  assert.equal(localSocket.isClosed, false, 'the other viewer keeps its socket');
  assert.equal((await runMachine(testContext, desktop, 'remove', 'relayed')).exitCode, 0);
  await waitFor(() => localSocket.isClosed, 'the removed machine closed its forwarded socket');
  assert.equal((await local.load(`${localPath}control-token`, PAGE_FETCH)).status, 404);
  assert.ok(pairingsOf(home).revokeDevice(machineDeviceId).ok);
});

test('a linked machine path never reaches its pairing or link routes, and a nested page gets a narrower path', async (testContext) => {
  const { home, desktop } = linkedPair();
  await waitForMachine(testContext, 'Desk Top', (view) => view.state === 'connected', 'the link is up');
  const laptop = await openViewer(testContext, home.localPort, null);
  const framePath = (await laptop.askForPath('desk-top')).path ?? '';
  assert.equal((await laptop.load(`${framePath}assets/none.js`, PAGE_FETCH)).status, 404);
  const spellings = ['pair/x', 'PAIR/x', '/pair/x', '%2fpair/x', 'pair%2Fx', '%70air/x', '%2570air/x', 'assets/../pair/x', 'assets/%2e%2e/pair/x', 'assets/..%2fpair/x', '.%5cpair/x', 'machine-link/info', 'Machine-Link/info', '//machine-link/info', 'x/%252e%252e/machine-link/info'];
  for (const spelling of spellings) {
    const refused = await laptop.load(`${framePath}${spelling}`, PAGE_FETCH);
    assert.equal(refused.text, 'This page of a linked machine cannot be opened here.', spelling);
  }
  const feedSocket = openForwardedSocket(testContext, home.localPort, `${framePath}machine-link/feed`);
  await waitFor(() => feedSocket.isRefused, 'the machine feed is refused through the path');

  const frameKey = 'a'.repeat(64);
  const machineFrame = await laptop.load(`${framePath}frames/${frameKey}/machines/laptop/local/`, NAVIGATION);
  assert.equal(machineFrame.status, 404, 'a machine frame of the linked machine is one hop too many');
  const statusByAsker = [await laptop.load(`${framePath}control-token`, PAGE_FETCH), await laptop.load(`${framePath}control-token`, { ...PAGE_FETCH, [LINKED_HOME_HEADER]: '1' })].map(({ status }) => status);
  assert.deepEqual(statusByAsker, [200, 404], 'a machine serves no machine frame to another home');
  for (const outsideEntry of ['control-token', 'index.html', 'frames/open/machines/laptop/local/']) assert.equal((await laptop.load(`${framePath}${outsideEntry}`, NAVIGATION)).status, 404, outsideEntry);

  const opened = await laptop.load(`${framePath}frames/open/whiteboards/pages/${'b'.repeat(64)}/index.html?theme=dark`, NAVIGATION);
  const narrowPath = opened.headers.location ?? '';
  assert.equal(opened.status, 302, opened.text);
  assert.match(narrowPath, /^\/frames\/[0-9a-f]{64}\/machine-pages\/desk-top\/local\/[0-9a-f]{64}\/whiteboards\/pages\/b{64}\/index\.html\?theme=dark$/);
  assert.ok(!JSON.stringify(opened).includes(framePath.split('/')[2]), 'a nested page never learns the full path');
  const openedByHome = await fetch(`${remoteUrl(desktop)}/frames/open/whiteboards/pages/${'b'.repeat(64)}/index.html`, { redirect: 'manual', headers: { cookie: `glimmervoid_device=${storedCredentials(home)['desk-top'].deviceCookie}` } });
  const machineKey = openedByHome.headers.get('location')?.split('/')[2] ?? '';
  assert.match(machineKey, /^[0-9a-f]{64}$/);
  const fetched = await laptop.load(`${framePath}frames/open/whiteboards/pages/${'b'.repeat(64)}/index.html?theme=dark`, PAGE_FETCH);
  assert.deepEqual([fetched.status, fetched.headers.location, fetched.text], [302, narrowPath, ''], 'a page fetch of the same address gets the narrower path too, and no body');
  assert.ok(!JSON.stringify([opened, fetched]).includes(machineKey), 'a viewer never learns the key the linked machine gave its home');
  const openSocket = openForwardedSocket(testContext, home.localPort, `${framePath}frames/open/whiteboards/pages/${'b'.repeat(64)}/index.html`);
  await waitFor(() => openSocket.isRefused, 'a socket to the same address is refused');
  assert.match((await laptop.load(narrowPath, NAVIGATION)).headers['content-security-policy']?.toString() ?? '', /sandbox/);
  const narrowScope = narrowPath.slice(0, narrowPath.indexOf('index.html'));
  const redirected = await laptop.load(`${framePath}frames/${machineKey}/whiteboards/pages/${'b'.repeat(64)}/index.html`, NAVIGATION);
  assert.equal(redirected.headers.location, `${narrowScope}index.html`, 'a keyed page moves to the same narrower path');
  for (const outsidePath of [`${narrowScope}../../../../control-token`, `${narrowScope}%2e%2e/%2e%2e/control-token`, narrowPath.replace('b'.repeat(64), 'c'.repeat(64)), `${narrowPath.split('/').slice(0, 6).join('/')}/control-token`]) {
    assert.equal((await laptop.load(outsidePath, PAGE_FETCH)).text, 'This page of a linked machine cannot be opened here.', outsidePath);
  }
});

test('the local machine CLI preserves a live name across either upgrade order', () => {
  const name = 'Review the new onboarding flow for accounts with multiple linked machines';
  const machine: ListedMachine = {
    entry: { id: 'desk', name: 'Desk', url: 'https://desk.example', wakeDeadlineSeconds: null, idleSleepMinutes: null },
    state: 'connected', reason: null, info: null, sessions: [{ ...FAKE_ROW, name }], isPartial: false, problem: null, failedSleep: null,
  };
  const legacy = machineForCli(machine, undefined).sessions[0];
  assert.ok(legacy.name.length <= 64);
  assert.ok('taskTitle' in legacy && legacy.taskTitle === name);
  const reply = MachineReply.parse({ machine: { ...machine, sessions: [{ ...legacy, name: 'Configured' }] } });
  assert.deepEqual(reply.machine.sessions, machine.sessions);
  assert.deepEqual(machineForCli(machine, MACHINE_CLI_VERSION).sessions, machine.sessions);
});

test('a session refresh keeps the linked machine until its replacement list arrives', () => {
  const machine: LinkedMachine = { id: 'desk-top', name: 'Desk Top', state: 'connected', reason: null, isPartial: false, canWake: false, negotiatedProtocol: MACHINE_LINK_PROTOCOL_VERSION, updateNotice: null };
  execFileSync(process.execPath, ['--conditions=browser', '--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { linkedMachines } from './public/state/collections/machines.ts';
    import { applyCollectionServerMessage } from './public/state/define-collection.ts';
    const machine = JSON.parse(readFileSync(0, 'utf8'));
    const listed = { type: 'machines-snapshot', homeRepositories: [], machines: [{ machine, sessions: [] }] };
    applyCollectionServerMessage('machines', listed);
    applyCollectionServerMessage('machines', { type: 'snapshot', sessions: [] });
    assert.deepEqual(linkedMachines().map(({ machine }) => machine.id), ['desk-top']);
    applyCollectionServerMessage('machines', { ...listed, machines: [] });
    assert.equal(linkedMachines().length, 0);
  `], { cwd: path.join(import.meta.dirname, '..'), input: JSON.stringify(machine) });
});

test('a renamed and a removed session reach the other machine over the open feed', async (testContext) => {
  const { home, desktop } = linkedPair();
  const dashboard = await openDashboard(testContext, linkedPair().home.localPort);
  await dashboard.waitForFrame((frame) => frame.type === 'machines-snapshot', 'the linked machines were listed at connect');
  editConfig(desktop, (config) => {
    config.projects = config.projects.filter((project) => project.name !== 'scratch');
    config.projects[0].name = 'renderer-two';
  });
  const view = await waitForMachine(testContext, 'Desk Top', (candidate) => sessionNames(candidate).join() === 'renderer-two', 'the changed rows arrived');
  assert.equal(view.state, 'connected');
  await dashboard.waitForFrame((frame) => frame.type === 'machine-changed' && frame.removedIds.length > 0, 'the removed row reached the dashboard');
  await waitFor(() => dashboard.changes().some(({ changed }) => changed.length > 0), 'the renamed row reached the dashboard', LINK_DEADLINE_MS);

  const [listed] = dashboard.machineFrames();
  assert.ok(listed.type === 'machines-snapshot');
  assert.deepEqual(listed.machines.map(({ machine }) => machine), [{ id: 'desk-top', name: 'Desk Top', state: 'connected', reason: null, isPartial: false, canWake: false, negotiatedProtocol: MACHINE_LINK_PROTOCOL_VERSION }]);
  assert.deepEqual(listed.machines[0].sessions.map(({ name }) => name).sort(), ['renderer', 'scratch']);
  const changes = dashboard.changes();
  assert.deepEqual(changes.flatMap(({ changed }) => changed.map(({ name }) => name)), ['renderer-two'], 'only the renamed row crossed');
  assert.deepEqual(changes.flatMap(({ removedIds }) => removedIds), ['desktop-scratch']);
  const sent = JSON.stringify(dashboard.machineFrames());
  for (const withheld of [storedCredentials(home)['desk-top'].deviceCookie.split('.')[1], `:${desktop.remotePort}`, '127.0.0.1', 'wakeCommand']) assert.ok(!sent.includes(withheld), `no frame carries ${withheld}`);
});

test('an unreachable machine keeps its last known sessions and reconnects by itself', async (testContext) => {
  const pair = linkedPair();
  const dashboard = await openDashboard(testContext, linkedPair().home.localPort);
  await stopDesktopProcess(pair.desktopProcess);
  const lost = await waitForMachine(testContext, 'Desk Top', (view) => view.state === 'unreachable' && /cannot be reached/.test(view.problem ?? ''), 'the machine shows as unreachable');
  assert.deepEqual(sessionNames(lost), ['renderer-two']);
  assert.ok(lost.info, 'its build stays known');
  await dashboard.waitForHeader('reconnecting', null);
  assert.deepEqual(dashboard.changes().flatMap(({ changed, removedIds }) => [...changed, ...removedIds]), [], 'the dashboard keeps the last known rows');

  pair.desktopProcess = await startDesktopProcess(pair.desktop);
  const back = await waitForMachine(testContext, 'Desk Top', (view) => view.state === 'connected', 'the link came back by itself');
  assert.equal(back.problem, null);
  assert.notEqual(back.info?.build, lost.info.build, 'another build of the same protocol links');
});

test('a session that returns to its state from before a dropped link still reaches the other machine', async (testContext) => {
  const { home, homeServers: [, remoteServer], desktop } = linkedPair();
  const renameHomeSession = (name: string) => editConfig(home, (config) => { config.projects[0].name = name; });
  const waitForName = (name: string) => waitForMachine(testContext, 'laptop', (view) => view.state === 'connected' && sessionNames(view).join() === name, `the desktop shows ${name}`, desktop);
  renameHomeSession('before-drop');
  await waitForName('before-drop');

  const closed = closeServer(remoteServer);
  for (const socket of remoteSockets) socket.destroy();
  await closed;
  await waitForMachine(testContext, 'laptop', (view) => view.state === 'unreachable', 'the desktop lost the link', desktop);
  renameHomeSession('while-dropped');
  await waitFor(() => linkedPair().homeBackend.getSession('home-laptop-notes')?.name === 'while-dropped', 'the home applied the rename', LINK_DEADLINE_MS);
  await listenOnLoopback(remoteServer, home.remotePort);
  await waitForName('while-dropped');
  renameHomeSession('before-drop');
  await waitForName('before-drop');
});

test('a session of a linked machine alerts when that machine decides to, under its name, and neither a reconnect nor a self-woken finish alerts again', async (testContext) => {
  const { homeBackend, desktop } = linkedPair();
  const dashboard = await openDashboard(testContext, desktop.localPort);
  await dashboard.waitForFrame((frame) => frame.type === 'machines-snapshot', 'the desktop lists the laptop');
  const session = homeBackend.getSession('home-laptop-notes') ?? assert.fail('the laptop has no session');
  const alertsOnceRaised = async (lastCategory: string) => {
    await waitFor(() => dashboard.alerts().at(-1)?.category === lastCategory, `the ${lastCategory} alert arrived`, LINK_DEADLINE_MS);
    return dashboard.alerts().map(({ session: alertedId, category, message }) => [alertedId, category, message]);
  };
  for (const event of ['user_start', 'spawn_success', 'first_output', 'new_output', 'prompt_detected']) session.transition(event, { spawnCwdExists: true });
  const waitingAlert = ['remote:laptop:home-laptop-notes', 'waiting', 'laptop: before-drop is waiting for your reply'];
  assert.deepEqual(await alertsOnceRaised('waiting'), [waitingAlert]);

  for (const socket of remoteSockets) socket.destroy();
  await dashboard.waitForHeader('reconnecting', null);
  await waitFor(() => dashboard.changes().at(-1)?.machine.state === 'connected', 'the desktop is linked again', LINK_DEADLINE_MS);
  for (const prompt of ['go on', '<task-notification>done</task-notification>', 'once more']) await runTurn(session, prompt, dashboard);
  session.transition('process_exit_fail');
  const finishedAlert = [waitingAlert[0], 'complete', 'laptop: go on finished working'];
  assert.deepEqual(await alertsOnceRaised('failed'), [waitingAlert, finishedAlert, finishedAlert, [waitingAlert[0], 'failed', 'laptop: go on failed']]);
});

function verifyMachineUpdateLineModels(floorMachine: LinkedMachine, additiveMachine: LinkedMachine): void {
  const linked = [
    { machine: floorMachine, sessions: [FAKE_ROW] },
    { machine: additiveMachine, sessions: [FAKE_ROW] },
    { machine: { ...floorMachine, id: 'syncing-peer', name: 'Syncing', updateNotice: { direction: 'update-that-machine' as const, state: 'syncing' as const, detail: null } }, sessions: [FAKE_ROW] },
    { machine: { ...additiveMachine, id: 'waiting-self', name: 'Waiting', updateNotice: { direction: 'update-this-machine' as const, state: 'waiting-for-idle' as const, detail: null } }, sessions: [FAKE_ROW] },
    { machine: { ...floorMachine, id: 'failed-peer', name: 'Failed', updateNotice: { direction: 'update-that-machine' as const, state: 'failed' as const, detail: 'Platform mismatch.' } }, sessions: [FAKE_ROW] },
    { machine: { id: 'blocked-peer', name: 'Blocked', state: 'needs-update' as const, reason: { code: 'update-that-machine' as const }, isPartial: false, canWake: false, negotiatedProtocol: null, updateNotice: null }, sessions: [FAKE_ROW] },
  ];
  const rowByMachine = new Map(joinedRosterRows([], linked).filter(isRemoteRow).map((row) => [row.machineId, row]));
  for (const id of [floorMachine.id, additiveMachine.id, 'syncing-peer', 'waiting-self', 'failed-peer']) {
    const row = rowByMachine.get(id) ?? assert.fail(`missing row ${id}`);
    assert.equal(isLastKnown(row.mark), false);
    assert.equal(isRowPressable(row.mark), true);
    assert.equal(row.mark.stateText, null, 'remote session rows stay uncluttered during additive skew');
  }
  const blockedRow = rowByMachine.get('blocked-peer') ?? assert.fail('missing blocked row');
  assert.equal(isLastKnown(blockedRow.mark), true);
  assert.equal(isRowPressable(blockedRow.mark), false);

  const group = machinesGroupOf(linked, new Set()) ?? assert.fail('missing machines group');
  assert.equal(group.header.hasWaitingSession, true);
  const lineById = new Map(group.lines.map((line) => [line.id, line]));
  const lineOfId = (id: string) => lineById.get(id) ?? assert.fail(`missing line ${id}`);
  assert.equal(lineOfId(floorMachine.id).canUpdate, true);
  const syncingLine = lineOfId('syncing-peer');
  assert.deepEqual([syncingLine.stateText, syncingLine.updateStatus?.tone, syncingLine.canUpdate, syncingLine.canRestartSelf], ['Updating', 'busy', false, false]);
  const waitingLine = lineOfId('waiting-self');
  assert.deepEqual([waitingLine.stateText, waitingLine.canRestartSelf, waitingLine.canUpdate], ['Update ready', true, false]);
  const failedLine = lineOfId('failed-peer');
  assert.deepEqual([failedLine.stateText, failedLine.updateStatus, failedLine.canUpdate], ['Update failed', { tone: 'error', text: 'Platform mismatch.' }, true]);
  const blockedLine = lineOfId('blocked-peer');
  assert.deepEqual([blockedLine.stateText, blockedLine.canUpdate, blockedLine.reasonText], ['Needs update', true, 'Update Glimmervoid on that machine.']);

  const edgeGroup = machinesGroupOf([
    { machine: { ...floorMachine, id: 'sleep-err', name: 'Sleepy', reason: { code: 'sleep-failed', detail: 'exit 1' } }, sessions: [FAKE_ROW] },
    { machine: { id: 'asleep-peer', name: 'Asleep', state: 'asleep', reason: null, isPartial: false, canWake: true, updateNotice: { direction: 'update-that-machine', state: 'failed', detail: 'old failure' } }, sessions: [FAKE_ROW] },
    { machine: { id: 'lost-peer', name: 'Lost', state: 'unreachable', reason: { code: 'pairing-lost' }, isPartial: false, canWake: false, updateNotice: { direction: 'update-that-machine', state: 'failed', detail: 'old failure' } }, sessions: [FAKE_ROW] },
    { machine: { ...floorMachine, id: 'blank-detail', name: 'Blank', updateNotice: { direction: 'update-that-machine', state: 'failed', detail: '   ' } }, sessions: [FAKE_ROW] },
  ], new Set()) ?? assert.fail('missing edge machines group');
  const edgeById = new Map(edgeGroup.lines.map((line) => [line.id, line]));
  const edgeOf = (id: string) => edgeById.get(id) ?? assert.fail(`missing edge line ${id}`);
  assert.equal(edgeOf('sleep-err').reasonText, 'It was not put to sleep: exit 1.');
  assert.deepEqual([edgeOf('asleep-peer').canUpdate, edgeOf('asleep-peer').updateStatus], [false, null]);
  assert.deepEqual([edgeOf('lost-peer').canUpdate, edgeOf('lost-peer').updateStatus, edgeOf('lost-peer').reasonText], [false, null, 'Its pairing is gone. Remove this machine and link it again.']);
  assert.equal(edgeOf('blank-detail').updateStatus?.text, 'Automatic update did not complete. Update Glimmervoid on Blank.');
  const failedOnlyGroup = machinesGroupOf([{ machine: { ...floorMachine, id: 'only-failed', updateNotice: { direction: 'update-that-machine', state: 'failed', detail: 'boom' } }, sessions: [FAKE_ROW] }], new Set());
  assert.equal(failedOnlyGroup?.header.hasWaitingSession, true);
}

test('a machine on another link protocol shows as needing an update with both versions', async (testContext) => {
  const { home } = linkedPair();
  const dashboard = await openDashboard(testContext, linkedPair().home.localPort);
  await linkFakeMachine(testContext, home, 'newer', [], { infoAnswer: { protocol: MACHINE_LINK_PROTOCOL_VERSION + 1, build: '9.9.9+newer' } });
  const view = (await listMachines(testContext, home)).find((candidate) => candidate.entry.name === 'newer');
  assert.equal(view?.state, 'incompatible');
  assert.match(view?.problem ?? '', new RegExp(`needs an update: it runs Glimmervoid 9\\.9\\.9\\+newer \\(link protocol ${MACHINE_LINK_PROTOCOL_VERSION + 1}\\) and this machine runs \\d+\\.\\d+\\.\\d+\\+\\w+ \\(link protocol ${MACHINE_LINK_PROTOCOL_VERSION}\\)`));
  await dashboard.waitForHeader('needs-update', 'update-this-machine');
  assert.equal((await runMachine(testContext, home, 'remove', 'newer')).exitCode, 0);
  await dashboard.waitForFrame((frame) => frame.type === 'machine-removed' && frame.id === 'newer', 'the dashboard drops the removed machine');
});

const FLOOR_IS_BEHIND = MACHINE_LINK_MIN_PROTOCOL_VERSION < MACHINE_LINK_PROTOCOL_VERSION;
const BEHIND_NOTICE = { direction: 'update-that-machine', state: 'idle', detail: null } as const;

test('overlapping link protocol ranges stay connected with negotiatedProtocol, while below-floor or invalid ranges are refused', async (testContext) => {
  const { home } = linkedPair();
  const dashboard = await openDashboard(testContext, home.localPort);

  const floorInfo = { protocol: MACHINE_LINK_MIN_PROTOCOL_VERSION, name: 'floor-peer', build: `${packageVersion()}+floor`, liveSessionCount: 1, memoryAvailableMb: null, nextSessionWakeAt: null };
  await linkFakeMachine(testContext, home, 'floor-peer', [{ type: 'rows', info: floorInfo, changed: [], removedIds: [] }], {
    infoAnswer: floorInfo,
  });
  await waitForMachine(testContext, 'floor-peer', (view) => view.state === 'connected' && view.info?.protocol === MACHINE_LINK_MIN_PROTOCOL_VERSION, 'a pre-floor machine at minProtocol connects');
  await dashboard.waitForFrame(
    (frame) => frame.type === 'machine-changed' && frame.machine.id === 'floor-peer' && frame.machine.negotiatedProtocol === MACHINE_LINK_MIN_PROTOCOL_VERSION,
    'dashboard receives connected floor-peer header',
  );
  const floorChange = dashboard.changes().findLast((frame) => frame.machine.id === 'floor-peer');
  assert.equal(floorChange?.machine.state, 'connected');
  assert.equal(floorChange?.machine.negotiatedProtocol, MACHINE_LINK_MIN_PROTOCOL_VERSION);
  assert.deepEqual(floorChange?.machine.updateNotice, FLOOR_IS_BEHIND ? BEHIND_NOTICE : undefined);

  const additiveInfo = { protocol: MACHINE_LINK_PROTOCOL_VERSION + 1, minProtocol: MACHINE_LINK_PROTOCOL_VERSION, name: 'additive-peer', build: '0.78.0+next', liveSessionCount: 1, memoryAvailableMb: null, nextSessionWakeAt: null };
  await linkFakeMachine(testContext, home, 'additive-peer', [{ type: 'rows', info: additiveInfo, changed: [], removedIds: [] }], {
    infoAnswer: additiveInfo,
  });
  await waitForMachine(testContext, 'additive-peer', (view) => view.state === 'connected' && view.info?.protocol === MACHINE_LINK_PROTOCOL_VERSION + 1, 'an additive newer peer connects');
  await dashboard.waitForFrame(
    (frame) => frame.type === 'machine-changed' && frame.machine.id === 'additive-peer' && frame.machine.updateNotice?.direction === 'update-this-machine',
    'dashboard receives connected additive-peer header',
  );
  const additiveChange = dashboard.changes().findLast((frame) => frame.machine.id === 'additive-peer');
  assert.equal(additiveChange?.machine.state, 'connected');
  assert.equal(additiveChange?.machine.negotiatedProtocol, MACHINE_LINK_PROTOCOL_VERSION);
  assert.deepEqual(additiveChange?.machine.updateNotice, { direction: 'update-this-machine', state: 'idle', detail: null });

  await linkFakeMachine(testContext, home, 'too-old', [], {
    infoAnswer: { protocol: MACHINE_LINK_MIN_PROTOCOL_VERSION - 1, build: '0.75.0+old' },
  });
  const tooOldView = (await listMachines(testContext, home)).find((candidate) => candidate.entry.name === 'too-old');
  assert.equal(tooOldView?.state, 'incompatible');
  assert.equal(tooOldView?.reason?.code, 'update-that-machine');

  await linkFakeMachine(testContext, home, 'bad-range', [], {
    infoAnswer: { protocol: MACHINE_LINK_PROTOCOL_VERSION, minProtocol: MACHINE_LINK_PROTOCOL_VERSION + 1, build: '0.99.0+bad' },
  });
  const badRangeView = (await listMachines(testContext, home)).find((candidate) => candidate.entry.name === 'bad-range');
  assert.equal(badRangeView?.state, 'incompatible');
  assert.equal(badRangeView?.reason?.code, 'not-understood');

  const peer18: LinkedMachine = { id: 'p18', name: 'P18', state: 'connected', reason: null, isPartial: false, canWake: false, negotiatedProtocol: 18 };
  const peer19: LinkedMachine = { id: 'p19', name: 'P19', state: 'connected', reason: null, isPartial: false, canWake: false, negotiatedProtocol: 19 };
  const peer18Reconnecting: LinkedMachine = { id: 'p18', name: 'P18', state: 'reconnecting', reason: null, isPartial: false, canWake: false };
  const peerNullProto: LinkedMachine = { id: 'pnull', name: 'PNull', state: 'connected', reason: null, isPartial: false, canWake: false, negotiatedProtocol: null };
  assert.deepEqual(deviceOptionsOf(HOME_SERVER, [peer18]).map(({ server }) => server), []);
  assert.deepEqual(deviceOptionsOf('p18', [peer18, peer19]).map(({ server }) => server), []);
  assert.deepEqual(deviceOptionsOf('p18', [peer18Reconnecting, peer19]).map(({ server }) => server), [], 'reconnecting protocol-18 peer stays fail-closed');
  assert.deepEqual(deviceOptionsOf('missing', [peer19]).map(({ server }) => server), [], 'missing current machine stays fail-closed');
  assert.deepEqual(deviceOptionsOf(HOME_SERVER, [peerNullProto]).map(({ server }) => server), [], 'null negotiatedProtocol stays fail-closed');
  assert.deepEqual(deviceOptionsOf(HOME_SERVER, [peer18, peer19]).map(({ server }) => server), [HOME_SERVER, 'p19']);

  assert.ok(floorChange !== undefined && additiveChange !== undefined);
  verifyMachineUpdateLineModels({ ...floorChange.machine, updateNotice: BEHIND_NOTICE }, additiveChange.machine);

  const baitPeer = await linkFakeMachine(
    testContext,
    home,
    'bait-feed',
    [{ type: 'rows', info: { protocol: MACHINE_LINK_MIN_PROTOCOL_VERSION - 1, name: 'bait-feed', build: '0.75.0+bait', liveSessionCount: 1, memoryAvailableMb: null, nextSessionWakeAt: null }, changed: [], removedIds: [] }],
  );
  await waitForMachine(testContext, 'bait-feed', (view) => view.state === 'incompatible' && view.reason?.code === 'update-that-machine', 'below-floor feed info revokes the link');
  const baitViewer = await openViewer(testContext, home.localPort, null);
  assert.equal((await baitViewer.askForPath('bait-feed')).ok, false, 'frameAccess revoked after incompatible feed info');
  assert.ok(baitPeer.url.length > 0);
});

test('unknown client control requests receive an immediate unsupported error, and linked-machine clients ignore unknown broadcasts', async (testContext) => {
  const { home } = linkedPair();
  const homeOrigin = `http://127.0.0.1:${home.localPort}`;
  const { token } = await (await fetch(`${homeOrigin}/control-token`, { headers: { origin: homeOrigin } })).json() as { token: string };
  const socket = new WebSocket(`ws://127.0.0.1:${home.localPort}/control?token=${encodeURIComponent(token)}`, { origin: homeOrigin });
  testContext.after(() => socket.terminate());
  const received: Record<string, unknown>[] = [];
  socket.on('message', (bytes) => { received.push(JSON.parse(String(bytes)) as Record<string, unknown>); });
  await waitFor(() => socket.readyState === WebSocket.OPEN, 'control socket opened');
  socket.send(JSON.stringify({ type: 'future-additive-action', requestId: 'req-unknown-1' }));
  await waitFor(
    () => received.some((frame) => frame.type === 'error' && frame.requestId === 'req-unknown-1' && frame.scope === 'unsupported'),
    'unknown client request answered immediately with unsupported error',
  );
  const warnings: string[] = [];
  const warnMock = testContext.mock.method(console, 'warn', (line: unknown) => { warnings.push(typeof line === 'string' ? line : JSON.stringify(line)); });
  const oversizedRequestId = 'r'.repeat(512);
  socket.send(JSON.stringify({ type: `huge\n[forged]-${'x'.repeat(200)}`, requestId: oversizedRequestId }));
  socket.send(JSON.stringify({ type: 'ping', requestId: 'ping-after-oversized' }));
  await waitFor(() => received.some((frame) => frame.type === 'pong' && frame.requestId === 'ping-after-oversized'), 'control socket stayed healthy after oversized unknown type');
  warnMock.mock.restore();
  assert.ok(warnings.some((line) => line.includes('\\n[forged]') && line.length < 200), 'unknown type warning is escaped and capped');
  assert.ok(!received.some((frame) => frame.requestId === oversizedRequestId), 'oversized requestId is not echoed');

  const server = http.createServer((request, response) => {
    if (request.url?.startsWith('/control-token')) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ token: 'tok' }));
      return;
    }
    response.writeHead(404).end();
  });
  const wss = new WebSocketServer({ server, path: '/control' });
  wss.on('connection', (peerSocket) => {
    peerSocket.send(JSON.stringify({ type: 'future-broadcast-only', seq: 7, payload: { x: 1 } }));
    peerSocket.send(JSON.stringify({ type: 'pong', requestId: 'ping-after-unknown' }));
    peerSocket.on('message', (bytes) => {
      const parsed = JSON.parse(bytes.toString('utf8')) as { type?: string; requestId?: string };
      if (parsed.type === 'ping') peerSocket.send(JSON.stringify({ type: 'pong', requestId: parsed.requestId }));
      if (parsed.type === 'dismiss') peerSocket.send(JSON.stringify({ type: 'future-unknown-reply', requestId: parsed.requestId }));
    });
  });
  const port = await listenOnLoopback(server);
  const origin = `http://127.0.0.1:${port}`;
  const realFetch = globalThis.fetch;
  const previousGlobals = { location: Reflect.get(globalThis, 'location'), WebSocket: globalThis.WebSocket, fetch: globalThis.fetch };
  Object.assign(globalThis, {
    location: new URL(`${origin}/`),
    WebSocket,
    fetch: (input: string | URL | Request, init?: RequestInit) => realFetch(typeof input === 'string' ? new URL(input, origin) : input, init),
  });
  const { createControlClient } = await import('../public/control-ws.ts');
  const { forgetServerToken } = await import('../public/ws-token.ts');
  const { setForwardingPath } = await import('../public/server-url.ts');
  setForwardingPath('peer-unknown', '/');
  let unreadableCount = 0;
  let lastHeardSeq = 0;
  const client = createControlClient({
    server: 'peer-unknown',
    onMessage: () => {},
    onAnswerSeq: (seq) => { lastHeardSeq = Math.max(lastHeardSeq, seq); },
    onUnreadableMessage: () => { unreadableCount += 1; },
  });
  let homeUnreadableCount = 0;
  const homeClient = createControlClient({
    server: HOME_SERVER,
    onMessage: () => {},
    onUnreadableMessage: () => { homeUnreadableCount += 1; },
  });
  testContext.after(async () => {
    client.close();
    homeClient.close();
    forgetServerToken('peer-unknown');
    forgetServerToken(HOME_SERVER);
    setForwardingPath('peer-unknown', null);
    Object.assign(globalThis, previousGlobals);
    wss.close();
    await closeServer(server);
  });
  client.connect();
  homeClient.connect();
  await waitFor(() => client.isOpen() && homeClient.isOpen(), 'peer and home control clients connected');
  const pong = await client.request('ping', {}, { timeoutMs: 3000 });
  assert.equal(pong.type, 'pong');
  assert.equal(unreadableCount, 0, 'unknown linked-machine broadcast did not trigger unreadable warning');
  assert.equal(lastHeardSeq, 7, 'ignored unknown linked-machine frame still advances seq');
  await assert.rejects(() => client.request('dismiss', { id: 's1' }, { timeoutMs: 3000 }), /could not read the answer|Reload the page/);
  await assert.rejects(() => homeClient.request('dismiss', { id: 's1' }, { timeoutMs: 3000 }), /could not read the answer|Reload the page/);
  assert.ok(homeUnreadableCount >= 1, 'unknown reply on HOME_SERVER still triggers onUnreadableMessage');
});

test('a preview nested in a linked machine loads its own files, and a machine on another protocol gets no page', async (testContext) => {
  const { home } = linkedPair();
  const previewBase = `/frames/${'a'.repeat(64)}/previews/session/4000/`;
  const pageHalves = [`<script src="${previewBase.slice(0, 30)}`, `${previewBase.slice(30)}main.js"></script>`];
  const { machineInfo, dropFeed } = await linkFakeMachine(testContext, linkedPair().home, 'previewer', [], { answerPage: (request, response) => {
    if (request.url === `${previewBase}events`) return void response.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: reload\n\n');
    if (request.url !== previewBase) {
      const namingItsPath = { link: `<${previewBase}main.js>; rel=preload`, location: `${previewBase}login?next=${previewBase}page` };
      response.writeHead(request.url === `${previewBase}main.js` ? 200 : 404, { 'content-type': 'text/javascript', ...namingItsPath }).end('started');
      return;
    }
    response.writeHead(500, { 'content-type': 'text/html' });
    response.write(pageHalves[0]);
    setTimeout(() => response.end(pageHalves[1]), 50);
  } });
  const viewer = await openViewer(testContext, home.localPort, null);
  const framePath = (await viewer.askForPath('previewer')).path ?? '';
  const moved = await viewer.load(`${framePath}${previewBase.slice(1)}`, NAVIGATION);
  const page = await viewer.load(moved.headers.location ?? '', NAVIGATION);
  const scriptPath = /src="([^"]+)"/.exec(page.text)?.[1] ?? '';
  assert.equal(moved.status, 302);
  const script = await viewer.load(scriptPath, PAGE_FETCH);
  const nestedBase = scriptPath.slice(0, -'main.js'.length);
  assert.equal(script.text, 'started', page.text);
  assert.deepEqual([script.headers.link, script.headers.location], [`<${nestedBase}main.js>; rel=preload`, `${nestedBase}login?next=${nestedBase}page`], 'a header of a nested page names the nested path throughout, never the one the machine answers');
  const events = await fetch(`http://127.0.0.1:${home.localPort}${scriptPath.replace('main.js', 'events')}`, { signal: AbortSignal.timeout(5000) });
  const { value: firstEvent } = await events.body?.getReader().read() ?? {};
  assert.equal(Buffer.from(firstEvent ?? []).toString(), 'data: reload\n\n', 'an open stream passes each event on at once');
  const refused = await viewer.load(`${framePath}frames/open/whiteboards/pages/gone/`, NAVIGATION);
  assert.deepEqual([refused.status, refused.text], [404, 'This page of a linked machine cannot be opened here.']);

  machineInfo.protocol = MACHINE_LINK_PROTOCOL_VERSION + 1;
  dropFeed();
  await waitForMachine(testContext, 'previewer', (view) => view.state === 'incompatible', 'the machine moved to another protocol');
  assert.equal((await viewer.askForPath('previewer')).ok, false);
  assert.equal((await viewer.load(`${framePath}${previewBase.slice(1)}`, NAVIGATION)).status, 404);
  machineInfo.protocol = MACHINE_LINK_PROTOCOL_VERSION;
  await waitForMachine(testContext, 'previewer', (view) => view.state === 'connected', 'the machine is back on this protocol');
  assert.equal((await viewer.askForPath('previewer')).ok, true);
  assert.equal((await viewer.load(`${framePath}${previewBase.slice(1)}`, NAVIGATION)).status, 404, 'a path from before the refusal stays dead');
});

test('a machine that sends more than an honest one does is refused, and an honest one never sends that much', async (testContext) => {
  const { home, desktop } = linkedPair();
  const dashboard = await openDashboard(testContext, linkedPair().home.localPort);
  const rowsFrame = (changed: SessionSummary[]): MachineFeedFrame => ({ type: 'rows', changed, removedIds: [] });
  const batchOfRows = (batch: number) => rowsFrame(Array.from({ length: 150 }, (_, index) => ({ ...FAKE_ROW, id: `row-${batch}-${index}` })));
  const framesByMachineName: Record<string, MachineFeedFrame[]> = {
    'long-title': [rowsFrame([{ ...FAKE_ROW, name: 'x'.repeat(500_000) }])],
    'huge-frame': [rowsFrame([{ ...FAKE_ROW, name: 'x'.repeat(5_000_000) }])],
    'many-rows': [batchOfRows(1), batchOfRows(2)],
  };
  for (const [name, frames] of Object.entries(framesByMachineName)) {
    await linkFakeMachine(testContext, linkedPair().home, name, frames);
    await dashboard.waitForFrame((frame) => frame.type === 'machine-changed' && frame.machine.id === name && frame.machine.reason?.code === 'not-understood', `${name} is refused`);
    const view = (await listMachines(testContext, home)).find((candidate) => candidate.entry.name === name);
    assert.ok(view?.sessions.some(({ id }) => id === 'kept') && view.sessions.length <= 200, 'the last known rows stay, within the cap');
  }
  assert.ok(dashboard.machineFrames().every((frame) => JSON.stringify(frame).length < 100_000), 'no oversized text reached the dashboard');

  const { projects: savedProjects } = JSON.parse(fs.readFileSync(desktop.configPath, 'utf8'));
  editConfig(desktop, (config) => {
    config.projects[0].name = 'n'.repeat(300);
    config.projects.push(...Array.from({ length: 205 }, (_, index) => ({ ...config.projects[0], id: `extra-${index}`, name: `extra-${index}` })));
  });
  const full = await waitForMachine(testContext, 'Desk Top', (view) => view.sessions.length === 200, 'the desktop sends as many rows as the feed holds');
  assert.equal(full.state, 'connected', full.problem ?? '');
  assert.ok(full.isPartial, 'a cut list says so');
  assert.ok(sessionNames(full).every((name) => name.length <= MACHINE_ROW_LIMITS.nameChars), 'a long name is cut before it is sent');
  editConfig(desktop, (config) => { config.projects = savedProjects; });
  await waitForMachine(testContext, 'Desk Top', (view) => view.state === 'connected' && view.sessions.length === savedProjects.length && !view.isPartial, 'the whole list is back once it fits');
});

test('a row sits with its parent on the other machine, else with its repository, else alone, and an id a machine picks hides no other row', async (testContext) => {
  const row: SessionSummary = { ...FAKE_ROW, id: 'child', name: 'child', parentSessionId: 'home-laptop-notes' };
  await linkFakeMachine(testContext, linkedPair().home, 'helper', [{ type: 'rows', changed: [{ ...row, id: 'alone', parentSessionId: null }, { ...row, id: 'home-laptop-notes' }, { ...row, id: 'desktop-renderer' }, { ...row, id: 'remote:desk-top:desktop-scratch' }, { ...row, id: 'closed-parent', parentSessionId: 'home-orphan' }], removedIds: [] }], { row });
  let listed: ServerMessageOf<'machines-snapshot'> | null = null;
  await waitFor(async () => {
    const dashboard = await openDashboard(testContext, linkedPair().home.localPort);
    await dashboard.waitForFrame((frame) => frame.type === 'machines-snapshot', 'the snapshot lists the machines');
    listed = dashboard.machineFrames().find((frame) => frame.type === 'machines-snapshot') ?? null;
    const sessions = listed?.machines.flatMap((machine) => machine.sessions) ?? [];
    return listed?.homeRepositories.length === 1 && sessions.some(({ id }) => id === 'alone') && sessions.some(({ repositoryKey }) => repositoryKey === 'example/shared');
  }, 'the snapshot names every repository', LINK_DEADLINE_MS);
  const { machines, homeRepositories } = (listed as ServerMessageOf<'machines-snapshot'> | null) ?? assert.fail('no snapshot arrived');

  const homePath = path.join(linkedPair().home.folder, 'projects', 'laptop-notes');
  const homeRows = [{ id: 'home-laptop-notes', ownerId: null }, { id: 'home-orphan', ownerId: 'closed-parent' }];
  const roster = sessionRosterOf({
    rowsInSavedOrder: orderRoster(joinedRosterRows(homeRows, machines)),
    projectOf: (listedRow) => (isRemoteRow(listedRow) ? null : homePath),
    linked: { homeRepositories, remotePlaceOf: (listedRow) => (isRemoteRow(listedRow) ? listedRow.place : null) },
    boardSplits: {},
    shellSplits: {},
  });
  assert.equal(roster.groupKeyBySessionId.get('remote:helper:child'), homePath, 'the child joins its parent');
  assert.equal(roster.groupKeyBySessionId.get('remote:desk-top:desktop-renderer'), homePath, 'one repository is one group');
  assert.equal(roster.groupKeyBySessionId.get('remote:helper:alone'), 'helper:key');
  const sentRowIds = machines.flatMap(({ machine, sessions }) => sessions.map(({ id }) => `remote:${machine.id}:${id}`));
  assert.deepEqual(roster.order.map(({ id }) => id).sort(), [...homeRows.map(({ id }) => id), ...sentRowIds].sort(), 'every row is listed once');
  assert.ok(!sentRowIds.some((rowId) => rowId.includes('desktop-scratch')), 'a machine lists no row of another machine');
  const listersOfRenderer = machines.filter(({ sessions }) => sessions.some(({ id }) => id === 'desktop-renderer'));
  assert.deepEqual(listersOfRenderer.map(({ machine }) => machine.id), ['desk-top'], 'a session id stays with the machine that listed it first');
});

test('changes a machine sends fast reach the dashboard at a bounded rate, the last one included', async (testContext) => {
  const dashboard = await openDashboard(testContext, linkedPair().home.localPort);
  const renames = Array.from({ length: 200 }, (_, index): MachineFeedFrame => ({ type: 'rows', changed: [{ ...FAKE_ROW, name: `busy-${index + 1}` }], removedIds: [] }));
  const startedAtMs = performance.now();
  await linkFakeMachine(testContext, linkedPair().home, 'fast-sender', renames, { frameGapMs: 5 });
  await dashboard.waitForFrame((frame) => frame.type === 'machine-changed' && frame.changed.some(({ name }) => name === 'busy-200'), 'the last change arrived');
  const elapsedSeconds = Math.ceil((performance.now() - startedAtMs) / 1000);
  const relayedCount = dashboard.changes().filter(({ machine }) => machine.id === 'fast-sender').length;
  assert.ok(relayedCount <= elapsedSeconds + 1, `${relayedCount} frames reached the dashboard in ${elapsedSeconds} s`);
});

registerMachineChildTests(linkedPair);

test('a hand edit of a machine entry or of the projects applies without a restart', async (testContext) => {
  const { home } = linkedPair();
  const dashboard = await openDashboard(testContext, linkedPair().home.localPort);
  editConfig(home, (config) => { Object.assign(config.machines?.[0] ?? {}, { name: 'studio', wakeCommand: ['true'], wakeDeadlineSeconds: 30 }); });
  const view = await waitForMachine(testContext, 'studio', () => true, 'the renamed entry is listed');
  await dashboard.waitForFrame((frame) => frame.type === 'machine-changed' && frame.machine.name === 'studio', 'the dashboard shows the new name');
  assert.equal(view.entry.wakeDeadlineSeconds, 30);
  assert.equal(view.state, 'connected', 'the open link is kept');

  const added = await createMachine(fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-machine-added-')), 'added', ['later'], { later: 'https://github.com/example/later.git' });
  testContext.after(() => fs.rmSync(added.folder, { recursive: true, force: true }));
  const laterPath = path.join(added.folder, 'projects', 'later');
  editConfig(home, (config) => { Object.assign(config.projects, { [config.projects.length]: { id: 'home-later', name: 'later', path: laterPath } }); });
  await waitFor(() => dashboard.received.some((frame) => frame.type === 'home-repositories' && frame.homeRepositories.some(({ repositoryKey }) => repositoryKey === 'example/later')), 'the new project names its repository', LINK_DEADLINE_MS);
});

test('a machine whose entry was deleted while the server was stopped loses its credential at the next start', async (testContext) => {
  const pair = linkedPair();
  const { desktop } = pair;
  await waitForMachine(testContext, 'laptop', () => true, 'the desktop still links the laptop', desktop);
  await stopDesktopProcess(pair.desktopProcess);
  const { laptop } = storedCredentials(desktop);
  assert.ok(laptop, 'the stopped desktop holds the laptop credential');
  const otherConfigPath = path.join(desktop.folder, 'config-trial.json');
  fs.writeFileSync(otherConfigPath, JSON.stringify({ port: desktop.localPort, projects: [], repoRoots: [], remote: { port: desktop.remotePort } }));
  pair.desktopProcess = await startDesktopProcess({ ...desktop, configPath: otherConfigPath });
  await stopDesktopProcess(pair.desktopProcess);
  assert.deepEqual(storedCredentials(desktop), { laptop }, 'a start on another config file in the folder keeps it');

  fs.writeFileSync(path.join(desktop.folder, 'machine-links.json'), JSON.stringify({ laptop, tower: laptop }), { mode: 0o600 });
  editConfig(desktop, (config) => { config.machines = [{ id: 'tower', name: 'tower', url: config.machines?.[0].url }]; });

  pair.desktopProcess = await startDesktopProcess(desktop);
  assert.deepEqual(storedCredentials(desktop), { tower: laptop });
});

test('a refusal the operator must act on is named, and removing drops the credential', async (testContext) => {
  const pair = linkedPair();
  assert.equal((await runMachine(testContext, pair.home, 'remove', 'studio')).exitCode, 0);
  const relinked = await runMachine(testContext, pair.home, 'add', 'studio', remoteUrl(pair.desktop), mintPairingLink(pair.desktop));
  assert.equal(relinked.exitCode, 0, relinked.output);
  const dashboard = await openDashboard(testContext, linkedPair().home.localPort);
  await stopDesktopProcess(pair.desktopProcess);
  editConfig(pair.desktop, (config) => { config.remote.ownerLogin = 'owner@example.test'; });
  pair.desktopProcess = await startDesktopProcess(pair.desktop);
  await waitForMachine(testContext, 'studio', (view) => /only answers its owner's Tailscale login/.test(view.problem ?? ''), 'the owner mismatch is named');
  await dashboard.waitForHeader('unreachable', 'not-owner');

  await stopDesktopProcess(pair.desktopProcess);
  editConfig(pair.desktop, (config) => { delete config.remote.ownerLogin; });
  pair.desktopProcess = await startDesktopProcess(pair.desktop);
  await waitForMachine(testContext, 'studio', (view) => view.state === 'connected', 'the link is back');
  const viewer = await openViewer(testContext, pair.home.localPort, null);
  const framePath = (await viewer.askForPath('studio')).path ?? '';
  const { token } = JSON.parse((await viewer.load(`${framePath}control-token`, PAGE_FETCH)).text);
  const forwarded = openForwardedSocket(testContext, pair.home.localPort, `${framePath}control?token=${encodeURIComponent(token)}`);
  await waitFor(() => forwarded.received !== '', 'the forwarded socket is open', LINK_DEADLINE_MS);
  for (const device of pairingsOf(pair.desktop).listDevices()) assert.ok(pairingsOf(pair.desktop).revokeDevice(device.id).ok);
  const revoked = await waitForMachine(testContext, 'studio', (view) => /no longer accepts this pairing/.test(view.problem ?? ''), 'the revoked pairing closed the open feed and is named');
  assert.equal(revoked.state, 'unreachable');
  await waitFor(() => forwarded.isClosed, 'a revoke on the linked machine closes the forwarded socket', LINK_DEADLINE_MS);
  assert.equal((await viewer.askForPath('studio')).ok, false);
  await dashboard.waitForHeader('unreachable', 'pairing-lost');

  const removed = await runMachine(testContext, pair.home, 'remove', 'studio');
  assert.equal(removed.exitCode, 0, removed.output);
  assert.deepEqual(await listMachines(testContext, pair.home), []);
  assert.deepEqual(storedCredentials(pair.home), {});
});

test('a machine never takes over a session another server holds', () => {
  const servers = createSessionServers();
  const listOf = (...ids: string[]) => ({ type: 'snapshot', sessions: ids.map((id) => ({ id }) as Extract<ServerMessage, { type: 'snapshot' }>['sessions'][number]) }) as ServerMessage;
  const listedIds = (message: ServerMessage | null) => (message?.type === 'snapshot' ? message.sessions.map(({ id }) => id) : null);
  const renamed = (id: string) => ({ type: 'session-renamed', id, newName: 'after', nameSource: 'automatic' }) as ServerMessage;
  servers.noteHomeMessage(listOf('at-home'));
  servers.listMachineSessions([{ machineId: 'home', sessionIds: ['on-desk'] }, { machineId: 'tower', sessionIds: ['on-tower', 'on-desk'] }]);

  assert.deepEqual(listedIds(servers.admitMachineMessage('tower', listOf('at-home', 'on-desk', 'on-tower'))), ['on-tower']);
  assert.equal(servers.admitMachineMessage('tower', renamed('at-home')), null);
  assert.equal(servers.admitMachineMessage('tower', renamed('on-desk')), null);
  assert.deepEqual(['at-home', 'on-desk', 'on-tower'].map(servers.serverOf), [HOME_SERVER, 'home', 'tower']);

  const crowd = Array.from({ length: 250 }, (_, index) => `crowd-${index}`);
  assert.equal(listedIds(servers.admitMachineMessage('home', listOf(...crowd, 'on-desk')))?.length, 200);
  assert.deepEqual(['on-desk', 'on-tower'].map(servers.serverOf), ['home', 'tower'], 'a full list keeps the listed session and leaves the other machine alone');
});

test('every message a dashboard sends about a session says which server receives it', () => {
  const namesASession = ClientMessage.options.filter(({ shape }) => 'id' in shape || 'sessionId' in shape).flatMap(({ shape }) => [...shape.type.values]);
  const neverSentByADashboard = ['kill'];
  assert.deepEqual(namesASession.filter((type) => !Object.hasOwn(RECEIVER_BY_MESSAGE_TYPE, type)), neverSentByADashboard);
});

test('remote session summaries and rows propagate Monitoring status', () => {
  const { sessions } = listingOf(
    [{
      id: 'remote-mon',
      name: 'Monitoring task',
      path: '/tmp/project',
      isWorkspace: false,
      agentId: 'claude',
      state: 'RUNNING',
      attentionOwner: 'operator',
      unseenOutcome: null,
      parent: null,
      backgroundTracking: { activeAgentCount: () => 2, awaitingBackgroundTasks: () => true },
      _conversationApproval: null,
    }],
    { lastWorkedAtOf: () => null, repositoryKeyOf: () => null, alertOf: () => null },
  );
  const summary = sessions[0];
  assert.ok(summary);
  assert.equal(summary.awaitingBackgroundTasks, true);

  const connectedMark = { name: 'pop-os', state: 'connected' as const, stateText: null, canWake: false, canOpenFrame: true };
  const monitoringDisplay = remoteRowDisplay(
    { variant: 'remote', key: 'pop-os/remote-mon', session: summary, mark: connectedMark, isOwned: false, isViewed: false },
    stateChip(summary.state, summary.awaitingBackgroundTasks === true),
  );
  assert.equal(monitoringDisplay.glyphIcon, 'monitoring');
  assert.equal(monitoringDisplay.isMonitoring, true);
  assert.equal(monitoringDisplay.statusLabel, 'MONITORING');
  assert.match(monitoringDisplay.accessibleLabel, /MONITORING/);

  const staleMark = { ...connectedMark, state: 'unreachable' as const, stateText: 'Unreachable' };
  const staleDisplay = remoteRowDisplay(
    { variant: 'remote', key: 'pop-os/remote-mon', session: summary, mark: staleMark, isOwned: false, isViewed: false },
    stateChip(summary.state, summary.awaitingBackgroundTasks === true),
  );
  assert.equal(staleDisplay.isMonitoring, false);

  const olderPeerRow = { ...FAKE_ROW, state: 'RUNNING' as const };
  const olderPeerDisplay = remoteRowDisplay(
    { variant: 'remote', key: 'pop-os/older', session: olderPeerRow, mark: connectedMark, isOwned: false, isViewed: false },
    stateChip(olderPeerRow.state, olderPeerRow.awaitingBackgroundTasks === true),
  );
  assert.equal(olderPeerDisplay.glyphIcon, 'working');
  assert.equal(olderPeerDisplay.isMonitoring, false);
});

test('legacy protocol 26-31 linked homes receive clamped Display text and details while protocol 32+ homes receive full strings', async (testContext) => {
  assert.equal(isLegacyDisplayHomeHeaders({}), false, 'local dashboards never clamp');
  assert.equal(isLegacyDisplayHomeHeaders({ [LINKED_HOME_HEADER]: '1' }), true, 'linked home without protocol header clamps');
  assert.equal(isLegacyDisplayHomeHeaders({ [LINKED_HOME_HEADER]: '1', [LINKED_HOME_PROTOCOL_HEADER]: String(DISPLAY_WIDE_TEXT_MIN_PROTOCOL - 1) }), true, 'protocol 31 linked home clamps');
  assert.equal(isLegacyDisplayHomeHeaders({ [LINKED_HOME_HEADER]: '1', [LINKED_HOME_PROTOCOL_HEADER]: String(DISPLAY_WIDE_TEXT_MIN_PROTOCOL) }), false, 'protocol 32 linked home stays unclamped');

  const longText = 't'.repeat(1200);
  const longDetail = 'd'.repeat(1000);
  const snapshotFrame = JSON.stringify({
    type: 'session-displays-snapshot',
    sessions: {
      s1: {
        display: {
          title: 'Wide',
          root: 'root',
          elements: {
            root: { type: 'stack', children: ['p', 'c', 'tbl', 'fl', 'tr', 'tl', 'ch', 'cl'] },
            p: { type: 'text', text: longText },
            c: { type: 'callout', title: 'Note', text: longText, tone: 'neutral' },
            tbl: { type: 'table', columns: ['A'], rows: [[{ value: 'ok', detail: longDetail }]] },
            fl: { type: 'flow', nodes: [{ id: 'a', label: 'A', detail: longDetail }, { id: 'b', label: 'B' }], edges: [{ from: 'a', to: 'b' }] },
            tr: { type: 'tree', nodes: [{ label: 'root', depth: 0, detail: longDetail }] },
            tl: { type: 'timeline', events: [{ when: 'now', label: 'ev', detail: longDetail }] },
            ch: { type: 'choices', options: [{ label: 'A', detail: longDetail }, { label: 'B' }] },
            cl: { type: 'checklist', items: [{ id: 'i1', label: 'Item', status: 'todo', detail: longDetail }] },
          },
        },
        historyDepth: 0,
        isDismissed: false,
      },
    },
  });
  const clamped = JSON.parse(clampLegacyDisplayPayload(snapshotFrame)) as { sessions: { s1: { display: { elements: Record<string, Record<string, unknown>> } } } };
  const elements = clamped.sessions.s1.display.elements;
  assert.equal((elements.p.text as string).length, 240);
  assert.equal((elements.c.text as string).length, 240);
  assert.equal((((elements.tbl.rows as { detail: string }[][])[0][0]).detail).length, 200);
  assert.equal(((elements.fl.nodes as { detail: string }[])[0].detail).length, 200);
  assert.equal(((elements.tr.nodes as { detail: string }[])[0].detail).length, 200);
  assert.equal(((elements.tl.events as { detail: string }[])[0].detail).length, 200);
  assert.equal(((elements.ch.options as { detail: string }[])[0].detail).length, 200);
  assert.equal(((elements.cl.items as { detail: string }[])[0].detail).length, 200);

  const { home, homeBackend } = linkedPair();
  const homeOrigin = `http://127.0.0.1:${home.localPort}`;
  const { token } = await (await fetch(`${homeOrigin}/control-token`, { headers: { origin: homeOrigin } })).json() as { token: string };
  const openTaggedSocket = async (headers: Record<string, string>) => {
    const socket = new WebSocket(`ws://127.0.0.1:${home.localPort}/control?token=${encodeURIComponent(token)}`, { origin: homeOrigin, headers });
    testContext.after(() => socket.terminate());
    const frames: Record<string, unknown>[] = [];
    socket.on('message', (bytes) => { frames.push(JSON.parse(String(bytes)) as Record<string, unknown>); });
    await waitFor(() => socket.readyState === WebSocket.OPEN, 'tagged control socket opened');
    return { socket, frames };
  };
  const legacy = await openTaggedSocket({ [LINKED_HOME_HEADER]: '1' });
  const modern = await openTaggedSocket({ [LINKED_HOME_HEADER]: '1', [LINKED_HOME_PROTOCOL_HEADER]: String(DISPLAY_WIDE_TEXT_MIN_PROTOCOL) });
  await waitFor(() => modern.frames.some((frame) => frame.type === 'snapshot'), 'modern socket received initial snapshot');
  const snapshot = modern.frames.find((frame) => frame.type === 'snapshot') as { sessions?: { id: string }[] };
  const liveSessionId = snapshot.sessions?.[0]?.id;
  assert.ok(liveSessionId, 'home has a live session for Display broadcast test');
  const liveSession = homeBackend.getSession(liveSessionId);
  assert.ok(liveSession, 'live session is retrievable from homeBackend');
  const agentPort = homeBackend.hookPort();
  assert.ok(agentPort !== null, 'agent ingress port is bound');
  const postDisplay = async (body: Record<string, unknown>) => fetch(`http://127.0.0.1:${agentPort}/agent/${encodeURIComponent(liveSessionId)}/display`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${liveSession.agentToken}` },
    body: JSON.stringify(body),
  });

  const shownResponse = await postDisplay({
    command: 'show',
    title: 'Wide live check',
    root: 'root',
    elements: {
      root: { type: 'stack', children: ['p', 'c', 'tbl'] },
      p: { type: 'text', text: longText },
      c: { type: 'callout', title: 'Note', text: longText, tone: 'neutral' },
      tbl: { type: 'table', columns: ['A'], rows: [[{ value: 'ok', detail: longDetail }]] },
    },
  });
  assert.equal(shownResponse.status, 200);
  testContext.after(async () => { await postDisplay({ command: 'clear' }); });

  const findDisplayChanged = (frames: Record<string, unknown>[]) => frames.find((frame) => frame.type === 'session-displays-changed' && frame.id === liveSessionId && frame.display !== null) as { display: { elements: Record<string, Record<string, unknown>> } } | undefined;
  await waitFor(() => findDisplayChanged(legacy.frames) !== undefined && findDisplayChanged(modern.frames) !== undefined, 'both sockets received session-displays-changed');
  const legacyChanged = findDisplayChanged(legacy.frames);
  const modernChanged = findDisplayChanged(modern.frames);
  assert.ok(legacyChanged && modernChanged);
  assert.equal((legacyChanged.display.elements.p.text as string).length, 240);
  assert.equal((legacyChanged.display.elements.c.text as string).length, 240);
  assert.equal((((legacyChanged.display.elements.tbl.rows as { detail: string }[][])[0][0]).detail).length, 200);
  assert.equal((modernChanged.display.elements.p.text as string).length, 1200);
  assert.equal((modernChanged.display.elements.c.text as string).length, 1200);
  assert.equal((((modernChanged.display.elements.tbl.rows as { detail: string }[][])[0][0]).detail).length, 1000);

  const legacyReconnect = await openTaggedSocket({ [LINKED_HOME_HEADER]: '1' });
  const modernReconnect = await openTaggedSocket({ [LINKED_HOME_HEADER]: '1', [LINKED_HOME_PROTOCOL_HEADER]: String(DISPLAY_WIDE_TEXT_MIN_PROTOCOL) });
  const findSnapshot = (frames: Record<string, unknown>[]) => frames.find((frame) => frame.type === 'session-displays-snapshot') as { sessions: Record<string, { display: { elements: Record<string, Record<string, unknown>> } }> } | undefined;
  await waitFor(() => findSnapshot(legacyReconnect.frames) !== undefined && findSnapshot(modernReconnect.frames) !== undefined, 'reconnected sockets received session-displays-snapshot');
  const legacySnap = findSnapshot(legacyReconnect.frames)?.sessions[liveSessionId];
  const modernSnap = findSnapshot(modernReconnect.frames)?.sessions[liveSessionId];
  assert.ok(legacySnap && modernSnap);
  assert.equal((legacySnap.display.elements.p.text as string).length, 240);
  assert.equal((((legacySnap.display.elements.tbl.rows as { detail: string }[][])[0][0]).detail).length, 200);
  assert.equal((modernSnap.display.elements.p.text as string).length, 1200);
  assert.equal((((modernSnap.display.elements.tbl.rows as { detail: string }[][])[0][0]).detail).length, 1000);
});
