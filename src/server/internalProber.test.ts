import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { InternalProbeSample } from '../types/health';
import type { DockerInspectContainer } from './dockerClient';
import { HealthMonitorStore } from './healthStore';
import { resolveInternalProbes, runInternalProbe } from './internalProber';

const project = 'chang-staging';
const network = 'chang_staging_network';

function container(service: string, owner = project, ip = '172.20.0.5'): DockerInspectContainer {
  return {
    Id: service,
    Name: `/${service}`,
    State: { Running: true },
    Config: {
      Labels: { 'com.docker.compose.project': owner, 'com.docker.compose.service': service },
    },
    NetworkSettings: { Networks: { [network]: { IPAddress: ip } } },
  };
}

test('internal endpoints are resolved only for inspected services in the configured project and private network', () => {
  assert.deepEqual(resolveInternalProbes(container('backend'), project, network).map((target) => [
    target.port, target.path,
  ]), [[8000, '/health'], [8000, '/api/health']]);
  assert.equal(resolveInternalProbes(container('frontend'), project, network)[0].path, '/healthz');
  assert.equal(resolveInternalProbes(container('caddy'), project, network)[0].port, 80);
  for (const value of [
    container('db'),
    container('backend', 'production'),
    container('backend', project, '169.254.169.254'),
    container('backend', project, '127.0.0.1'),
    { ...container('backend'), State: { Running: false } },
  ]) {
    assert.deepEqual(resolveInternalProbes(value, project, network), []);
  }
  assert.deepEqual(resolveInternalProbes(container('backend'), project, 'other-network'), []);
  assert.deepEqual(resolveInternalProbes(container('backend'), null, network), []);
});

test('internal HTTP transport distinguishes running FastAPI, degraded PostgreSQL, and redirects', async (t) => {
  let redirected = false;
  const service = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/health') {
      res.end(JSON.stringify({ status: 'degraded', database: 'disconnected' }));
    } else if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/other' }).end();
    } else {
      if (req.url === '/other') redirected = true;
      res.end(JSON.stringify({ status: 'healthy' }));
    }
  });
  await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
  t.after(() => service.close());
  const address = service.address();
  assert.ok(address && typeof address === 'object');

  const [liveness, readiness] = resolveInternalProbes(container('backend'), project, network);
  const probe = (target: typeof liveness) =>
    runInternalProbe({ ...target, ipAddress: '127.0.0.1', port: address.port });
  const [alive, database, redirect] = await Promise.all([
    probe(liveness), probe(readiness), probe({ ...liveness, path: '/redirect' }),
  ]);
  assert.equal(alive.status, 'healthy');
  assert.ok((alive.latencyMs ?? -1) > 0);
  assert.equal(database.status, 'degraded');
  assert.equal(redirect.httpStatus, 302);
  assert.equal(redirect.status, 'unavailable');
  assert.equal(redirected, false);
});

test('Docker-backed cards retain independent measurements and alert only after two consecutive samples', async (t) => {
  const fixtures = [container('frontend'), container('backend'), container('caddy'), container('db')];
  const docker = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://docker');
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/containers/json') {
      res.end(JSON.stringify(fixtures.map((item) => ({
        Id: item.Id, Names: [item.Name], Image: item.Id, State: 'running', Status: 'Up',
        Labels: item.Config?.Labels,
      }))));
      return;
    }
    const [, , id, action] = url.pathname.split('/');
    res.end(JSON.stringify(action === 'json' ? fixtures.find((item) => item.Id === id) : {}));
  });
  await new Promise<void>((resolve) => docker.listen(0, '127.0.0.1', resolve));
  t.after(() => docker.close());
  const address = docker.address();
  assert.ok(address && typeof address === 'object');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chang-internal-store-'));
  const sent: string[] = [];
  let ready: InternalProbeSample['status'] = 'degraded';
  let backendMs = 9;
  const store = new HealthMonitorStore({
    demoMode: false,
    allowActions: false,
    authConfigured: true,
    dataDir,
    probeUrl: 'https://staging.chang-e.app/api/health',
    probeAllowedHosts: ['staging.chang-e.app'],
    dockerHost: `tcp://127.0.0.1:${address.port}`,
    dockerComposeProject: project,
    internalProbeNetwork: network,
    internalProbeRunner: async (target) => ({
      checkedAt: new Date().toISOString(),
      status: target.key === 'backend-db' ? ready : 'healthy',
      detail: target.key,
      httpStatus: 200,
      latencyMs: target.key === 'backend' ? backendMs : target.port === 8000 ? 17 : 5,
    }),
    notifiers: {
      sendEmail: async ({ text }) => {
        sent.push(text);
        return { deliveryStatus: 'sent_live', deliveryNote: 'test', latencyMs: 1 };
      },
      sendTelegram: async () => ({ deliveryStatus: 'sent_live', deliveryNote: 'test', latencyMs: 1 }),
    },
  });
  t.after(async () => {
    await store.shutdown();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  assert.equal(await store.refreshRealDockerContainers(), true);
  const first = store.getSnapshot();
  const backend = first.containers.find((item) => item.id === 'backend');
  assert.equal(backend?.latencyMs, 9);
  assert.equal(backend?.status, 'healthy');
  assert.equal(backend?.internalProbes?.[1].samples[0].status, 'degraded');
  assert.equal(first.containers.find((item) => item.id === 'db')?.latencyMs, 0);
  assert.equal(first.containers.find((item) => item.id === 'db')?.internalProbes, undefined);
  assert.equal(first.incidents.length, 0);
  assert.equal(sent.length, 0);

  const refresh = store.refreshRealDockerContainers();
  assert.equal(store.refreshRealDockerContainers(), refresh);
  assert.equal(await refresh, true);
  assert.equal(store.getSnapshot().incidents[0].category, 'Falha na sonda interna');
  assert.equal(sent.length, 1);
  await store.refreshRealDockerContainers();
  assert.equal(sent.length, 1);

  ready = 'healthy';
  backendMs = 650;
  await store.refreshRealDockerContainers();
  assert.equal(store.getSnapshot().incidents[0].status, 'resolved');
  assert.equal(sent.length, 2);
  await store.refreshRealDockerContainers();
  assert.equal(store.getSnapshot().incidents[0].category, 'Latência interna elevada');
  assert.equal(sent.length, 3);
  assert.equal(store.getSnapshot().containers.find((item) => item.id === 'backend')?.internalProbes?.[0].samples.length, 5);
});
