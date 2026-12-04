import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  cloudRegistryFile,
  currentCloudOwner,
  readCloudRegistry,
  registerCloudSession,
  unregisterCloudSession,
  type CloudOwner,
} from '../../src/cloud/registry.js';

const OWNER: CloudOwner = { pid: 4242, port: 9224, host: 'mac' };
const A = { id: 'sess-a', wsEndpoint: 'ws://nas:8083?sessionId=sess-a', machinePort: 8083, manager: 'http://nas:3011', createdAt: '2026-12-04T04:00:00.000Z' };
const B = { ...A, id: 'sess-b', machinePort: 8082, manager: 'http://other:3011' };

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'xb-cloud-registry-'));
  file = join(dir, 'cloud-sessions.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('cloud session registry', () => {
  it('reads an empty list when nothing is registered, without creating the file', () => {
    expect(readCloudRegistry(file)).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  it('registers a session with its owner and takes it off again', () => {
    registerCloudSession(A, OWNER, file);
    expect(readCloudRegistry(file)).toEqual([{ ...A, owner: OWNER }]);

    unregisterCloudSession('sess-a', A.manager, file);
    expect(readCloudRegistry(file)).toEqual([]);
  });

  it('keeps the other sessions, across managers, when one is removed', () => {
    registerCloudSession(A, OWNER, file);
    registerCloudSession(B, OWNER, file);
    expect(readCloudRegistry(file).map((e) => e.id).sort()).toEqual(['sess-a', 'sess-b']);

    unregisterCloudSession('sess-b', B.manager, file);
    expect(readCloudRegistry(file).map((e) => e.id)).toEqual(['sess-a']);
  });

  it('re-registering a session replaces its entry instead of adding a second one', () => {
    registerCloudSession(A, OWNER, file);
    registerCloudSession(A, { ...OWNER, pid: 777 }, file);
    const entries = readCloudRegistry(file);
    expect(entries).toHaveLength(1);
    expect(entries[0].owner.pid).toBe(777);
  });

  it('does not rewrite the file when asked to remove a session it does not have', () => {
    registerCloudSession(A, OWNER, file);
    const before = readFileSync(file, 'utf8');
    unregisterCloudSession('nope', undefined, file);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('survives a corrupt or half-written file: nothing is registered then', () => {
    writeFileSync(file, '{"version":1,"sessions":[{"id":"sess-a"');
    expect(readCloudRegistry(file)).toEqual([]);
    registerCloudSession(A, OWNER, file);
    expect(readCloudRegistry(file)).toHaveLength(1);
  });

  it('skips entries that are not whole sessions rather than failing on them', () => {
    writeFileSync(file, JSON.stringify({ version: 1, sessions: [null, { id: 7 }, A] }));
    expect(readCloudRegistry(file).map((e) => e.id)).toEqual(['sess-a']);
  });

  it('locates the file under ~/.xbrowser unless XBROWSER_CLOUD_REGISTRY says otherwise', () => {
    expect(cloudRegistryFile({ XBROWSER_CLOUD_REGISTRY: ' /tmp/elsewhere.json ' })).toBe('/tmp/elsewhere.json');
    expect(cloudRegistryFile({})).toMatch(/\.xbrowser\/cloud-sessions\.json$/);
  });

  it('names the current process and its daemon port as the owner', () => {
    expect(currentCloudOwner({ XBROWSER_DAEMON_PORT: '9333' })).toEqual({ pid: process.pid, port: 9333, host: currentCloudOwner({}).host });
    expect(currentCloudOwner({}).port).toBe(9224);
  });
});
