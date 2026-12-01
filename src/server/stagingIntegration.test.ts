import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApiApp } from '../../server';
import { COMPOSE_PROJECT_LABEL } from './dockerClient';
import {
  HealthMonitorStore,
  parseMonitorSyncIntervalMs,
  STAGING_ENDPOINT_INCIDENT_ID,
} from './healthStore';
import {
  classifyTransportError,
  evaluateStagingHealthResponse,
  runSafeHttpProbe,
  type SafeProbeResult,
} from './httpProber';
import type { NotificationResult } from './notifiers';

function createTempDataDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function encodeDockerStderrFrame(line: string): Buffer {
  const payload = Buffer.from(line, 'utf-8');
  const header = Buffer.alloc(8);
  header[0] = 2; // stderr stream
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function makeHealthyProbeResult(overrides: Partial<SafeProbeResult> = {}): SafeProbeResult {
  return {
    reachable: true,
    httpStatus: 200,
    appStatus: 'healthy',
    databaseStatus: 'connected',
    diagnosisCode: 'healthy',
    diagnosisLabel: 'Saudável · PostgreSQL conectado',
    appTimestamp: new Date().toISOString(),
    latencyMs: 38,
    tlsValid: true,
    tlsExpiresAt: new Date(Date.now() + 60 * 86_400_000).toISOString(),
    tlsDaysRemaining: 60,
    tlsExpiringSoon: false,
    serverHeader: 'staging-edge',
    ...overrides,
  };
}

test('evaluateStagingHealthResponse & runSafeHttpProbe validate full Chang’e staging contract', async (t) => {
  let mockMode = 'healthy';
  let slowDelayMs = 250;

  const mockServer = http.createServer((req, res) => {
    if (req.url === '/redirect-evil') {
      res.writeHead(302, { Location: 'http://evil.example.com/api/health' });
      res.end();
      return;
    }

    if (req.url === '/redirect-ok') {
      res.writeHead(302, { Location: '/api/health' });
      res.end();
      return;
    }

    if (mockMode === 'healthy') {
      res.writeHead(200, { 'Content-Type': 'application/json', Server: 'nginx-staging' });
      res.end(
        JSON.stringify({
          status: 'healthy',
          database: 'connected',
          timestamp: '2026-12-01T20:00:00Z',
        })
      );
      return;
    }

    if (mockMode === 'degraded_db') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'degraded',
          database: 'disconnected',
          timestamp: '2026-12-01T20:01:00Z',
        })
      );
      return;
    }

    if (mockMode === '401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (mockMode === '403') {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }

    if (mockMode === '404') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }

    if (mockMode === '503') {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('Service Unavailable');
      return;
    }

    if (mockMode === 'html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body>Login required</body></html>');
      return;
    }

    if (mockMode === 'invalid_json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"status":"healthy", broken');
      return;
    }

    if (mockMode === 'unexpected_json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'something-else' }));
      return;
    }

    if (mockMode === 'oversized') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'healthy', database: 'connected', pad: 'x'.repeat(2048) }));
      return;
    }

    if (mockMode === 'timeout') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'healthy', database: 'connected' }));
        }
      }, slowDelayMs);
      return;
    }

    res.writeHead(500);
    res.end();
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  t.after(() => mockServer.close());

  const addr = mockServer.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const probeOpts = {
    allowedHosts: ['127.0.0.1'],
    allowHttpForTest: true,
    allowPrivateIpForTest: true,
    lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
  };

  // 200 healthy + database connected
  mockMode = 'healthy';
  const healthy = await runSafeHttpProbe({ targetUrl: `${baseUrl}/api/health`, ...probeOpts });
  assert.equal(healthy.reachable, true);
  assert.equal(healthy.httpStatus, 200);
  assert.equal(healthy.appStatus, 'healthy');
  assert.equal(healthy.databaseStatus, 'connected');
  assert.equal(healthy.diagnosisCode, 'healthy');
  assert.equal(healthy.appTimestamp, '2026-12-01T20:00:00Z');

  // 200 degraded + database disconnected
  mockMode = 'degraded_db';
  const degraded = await runSafeHttpProbe({ targetUrl: `${baseUrl}/api/health`, ...probeOpts });
  assert.equal(degraded.reachable, true);
  assert.equal(degraded.httpStatus, 200);
  assert.equal(degraded.appStatus, 'degraded');
  assert.equal(degraded.databaseStatus, 'disconnected');
  assert.equal(degraded.diagnosisCode, 'database_disconnected');

  // 401 & 403 -> never healthy
  for (const code of ['401', '403'] as const) {
    mockMode = code;
    const res = await runSafeHttpProbe({ targetUrl: `${baseUrl}/api/health`, ...probeOpts });
    assert.equal(res.httpStatus, Number(code));
    assert.equal(res.appStatus, 'unavailable');
    assert.equal(res.diagnosisCode, 'http_auth_error');
  }

  // 404 -> http_not_found
  mockMode = '404';
  const notFound = await runSafeHttpProbe({ targetUrl: `${baseUrl}/api/health`, ...probeOpts });
  assert.equal(notFound.httpStatus, 404);
  assert.equal(notFound.appStatus, 'unavailable');
  assert.equal(notFound.diagnosisCode, 'http_not_found');

  // 503 -> http_server_error
  mockMode = '503';
  const srvErr = await runSafeHttpProbe({ targetUrl: `${baseUrl}/api/health`, ...probeOpts });
  assert.equal(srvErr.httpStatus, 503);
  assert.equal(srvErr.appStatus, 'unavailable');
  assert.equal(srvErr.diagnosisCode, 'http_server_error');

  // 200 HTML -> invalid_html_response
  mockMode = 'html';
  const htmlRes = await runSafeHttpProbe({ targetUrl: `${baseUrl}/api/health`, ...probeOpts });
  assert.equal(htmlRes.httpStatus, 200);
  assert.equal(htmlRes.appStatus, 'unavailable');
  assert.equal(htmlRes.diagnosisCode, 'invalid_html_response');

  // 200 invalid JSON -> invalid_json
  mockMode = 'invalid_json';
  const badJson = await runSafeHttpProbe({ targetUrl: `${baseUrl}/api/health`, ...probeOpts });
  assert.equal(badJson.httpStatus, 200);
  assert.equal(badJson.appStatus, 'unavailable');
  assert.equal(badJson.diagnosisCode, 'invalid_json');

  // 200 unexpected JSON -> unexpected_payload
  mockMode = 'unexpected_json';
  const weirdJson = await runSafeHttpProbe({ targetUrl: `${baseUrl}/api/health`, ...probeOpts });
  assert.equal(weirdJson.httpStatus, 200);
  assert.equal(weirdJson.appStatus, 'unavailable');
  assert.equal(weirdJson.diagnosisCode, 'unexpected_payload');

  // Oversized body cap
  mockMode = 'oversized';
  const oversized = await runSafeHttpProbe({
    targetUrl: `${baseUrl}/api/health`,
    maxBodyBytes: 256,
    ...probeOpts,
  });
  assert.equal(oversized.appStatus, 'unavailable');
  assert.equal(oversized.diagnosisCode, 'invalid_json');

  // Timeout enforcement
  mockMode = 'timeout';
  slowDelayMs = 450;
  const timedOut = await runSafeHttpProbe({
    targetUrl: `${baseUrl}/api/health`,
    timeoutMs: 120,
    ...probeOpts,
  });
  assert.equal(timedOut.reachable, false);
  assert.equal(timedOut.appStatus, 'unavailable');
  assert.equal(timedOut.diagnosisCode, 'timeout');

  // Redirect to same allowlisted host succeeds
  mockMode = 'healthy';
  const redirectOk = await runSafeHttpProbe({ targetUrl: `${baseUrl}/redirect-ok`, ...probeOpts });
  assert.equal(redirectOk.appStatus, 'healthy');
  assert.equal(redirectOk.databaseStatus, 'connected');

  // Redirect to non-allowlisted host is BLOCKED on hop 1
  const redirectEvil = await runSafeHttpProbe({
    targetUrl: `${baseUrl}/redirect-evil`,
    ...probeOpts,
  });
  assert.equal(redirectEvil.reachable, false);
  assert.equal(redirectEvil.appStatus, 'unavailable');
  assert.equal(redirectEvil.diagnosisCode, 'ssrf_blocked');

  // Direct unit check on DNS & TLS transport classification + 200 status/database contract
  const dnsErr = Object.assign(new Error('getaddrinfo ENOTFOUND staging.chang-e.app'), {
    code: 'ENOTFOUND',
  });
  assert.equal(classifyTransportError(dnsErr).diagnosisCode, 'dns_error');

  const tlsErr = Object.assign(new Error('unable to verify the first certificate'), {
    code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  });
  assert.equal(classifyTransportError(tlsErr).diagnosisCode, 'tls_error');

  const pureEval = evaluateStagingHealthResponse({
    statusCode: 200,
    contentType: 'application/json',
    bodyText: '{"status":"healthy","database":"disconnected"}',
  });
  assert.equal(pureEval.appStatus, 'degraded');
  assert.equal(pureEval.diagnosisCode, 'database_disconnected');
});

test('server-side periodic monitor runs without browser, shares single-flight probe, alerts on failure and recovers once', async (t) => {
  assert.equal(parseMonitorSyncIntervalMs(undefined), 30_000);
  assert.equal(parseMonitorSyncIntervalMs(''), 30_000);
  assert.equal(parseMonitorSyncIntervalMs('2000'), 10_000);
  assert.equal(parseMonitorSyncIntervalMs('45000'), 45_000);

  const dataDir = createTempDataDir('change-staging-periodic-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const emailCalls: Array<{ subject: string; text: string }> = [];
  const telegramCalls: Array<{ message: string }> = [];

  const mockEmail = async (opts: {
    recipients: string[];
    subject: string;
    text: string;
  }): Promise<NotificationResult> => {
    emailCalls.push({ subject: opts.subject, text: opts.text });
    return {
      deliveryStatus: 'sent_live',
      deliveryNote: 'Mock SMTP aceito',
      latencyMs: 5,
    };
  };

  const mockTelegram = async (opts: { message: string }): Promise<NotificationResult> => {
    telegramCalls.push({ message: opts.message });
    return {
      deliveryStatus: 'sent_live',
      deliveryNote: 'Mock Telegram aceito',
      latencyMs: 4,
    };
  };

  // Sequence of probe results: healthy -> degraded -> degraded (no spam) -> healthy (recovery once) -> healthy (no extra alerts)
  const sequence: SafeProbeResult[] = [
    makeHealthyProbeResult(),
    makeHealthyProbeResult({
      appStatus: 'degraded',
      databaseStatus: 'disconnected',
      diagnosisCode: 'database_disconnected',
      diagnosisLabel: 'Degradado · PostgreSQL desconectado',
      errorMessage: 'PostgreSQL reportou disconnected',
    }),
    makeHealthyProbeResult({
      appStatus: 'degraded',
      databaseStatus: 'disconnected',
      diagnosisCode: 'database_disconnected',
      diagnosisLabel: 'Degradado · PostgreSQL desconectado',
      errorMessage: 'PostgreSQL ainda disconnected',
    }),
    makeHealthyProbeResult(),
    makeHealthyProbeResult(),
  ];

  let probeCalls = 0;
  const firstProbeGate: { release: (() => void) | null } = { release: null };

  const store = new HealthMonitorStore({
    demoMode: false,
    allowActions: false,
    authConfigured: true,
    dataDir,
    probeUrl: 'https://staging.chang-e.app/api/health',
    probeAllowedHosts: ['staging.chang-e.app'],
    dockerEnabled: false,
    syncIntervalMs: 40,
    probeRunner: async () => {
      const idx = probeCalls;
      probeCalls += 1;
      if (idx === 0) {
        await new Promise<void>((resolve) => {
          firstProbeGate.release = resolve;
        });
      }
      return sequence[Math.min(idx, sequence.length - 1)];
    },
    notifiers: {
      sendEmail: mockEmail,
      sendTelegram: mockTelegram,
    },
  });

  store.startBackgroundMonitors();

  // Wait briefly for the startup check to enter probeRunner
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(probeCalls, 1, 'startup must initiate initial background probe automatically');

  // Trigger a concurrent manual probe while the startup check is in-flight: must share the same execution
  const manualPromise = store.runLiveProbe();
  assert.equal(probeCalls, 1, 'manual probe must share in-flight background probe without overlapping');

  firstProbeGate.release?.();
  const afterFirst = await manualPromise;
  assert.equal(afterFirst.probe.appStatus, 'healthy');
  assert.equal(afterFirst.incidents.length, 0);

  // Let background ticks run through degraded -> degraded -> healthy -> healthy without any browser open
  const waitUntil = Date.now() + 2000;
  while (probeCalls < 5 && Date.now() < waitUntil) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(probeCalls >= 5, `expected at least 5 background checks, got ${probeCalls}`);

  await store.shutdown();
  const callsAtShutdown = probeCalls;

  // Confirm poller stays stopped after shutdown
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(probeCalls, callsAtShutdown, 'background poller must stop cleanly on shutdown');

  const finalSnap = store.getSnapshot();
  assert.equal(finalSnap.probe.appStatus, 'healthy');

  const stagingIncidents = finalSnap.incidents.filter(
    (inc) => inc.containerId === STAGING_ENDPOINT_INCIDENT_ID
  );
  assert.equal(stagingIncidents.length, 1, 'must record exactly 1 incident for degraded window');
  assert.equal(stagingIncidents[0].status, 'resolved');
  assert.equal(stagingIncidents[0].recoveryNotified, true);

  // 1 failure alert + 1 recovery alert per channel (email & telegram)
  assert.equal(emailCalls.length, 2, 'SMTP must receive 1 failure + 1 recovery alert');
  assert.equal(telegramCalls.length, 2, 'Telegram must receive 1 failure + 1 recovery alert');
  assert.ok(
    emailCalls[0].text.includes('staging.chang-e.app'),
    'email alert must reference monitored staging URL'
  );
  assert.ok(
    telegramCalls[0].message.includes('staging.chang-e.app'),
    'telegram alert must reference monitored staging URL'
  );
});

test('single-container initial mode works without DOCKER_HOST, keeps /api/health public, enforces auth and blocks actions', async (t) => {
  const dataDir = createTempDataDir('change-staging-single-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const store = new HealthMonitorStore({
    demoMode: false,
    allowActions: false,
    authConfigured: true,
    dataDir,
    probeUrl: 'https://staging.chang-e.app/api/health',
    probeAllowedHosts: ['staging.chang-e.app'],
    dockerEnabled: false,
    dockerComposeProject: 'chang-staging',
    probeRunner: async () => makeHealthyProbeResult(),
  });

  await store.runLiveProbe();

  const token = 'staging-admin-token-test-999';
  const app = createApiApp({
    store,
    adminToken: token,
    demoMode: false,
    allowActions: false,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.close();
    await store.shutdown();
  });

  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // Public /api/health returns 200 {"status":"ok"}
  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), { status: 'ok' });

  // Snapshot without Bearer returns 401
  const unauthSnap = await fetch(`${baseUrl}/api/health/snapshot`);
  assert.equal(unauthSnap.status, 401);

  // Snapshot with Bearer returns 200 (NOT 503) in single-container mode
  const authSnap = await fetch(`${baseUrl}/api/health/snapshot`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(authSnap.status, 200);
  const body = (await authSnap.json()) as {
    containers: unknown[];
    probe: { appStatus: string; databaseStatus: string };
    capabilities: {
      dockerMode: string;
      dockerEnabled: boolean;
      dockerUnavailable: boolean;
      actionsEnabled: boolean;
      dockerComposeProject: string | null;
    };
  };
  assert.equal(body.capabilities.dockerMode, 'disabled');
  assert.equal(body.capabilities.dockerEnabled, false);
  assert.equal(body.capabilities.dockerUnavailable, false);
  assert.equal(body.capabilities.actionsEnabled, false);
  assert.equal(body.capabilities.dockerComposeProject, 'chang-staging');
  assert.equal(body.containers.length, 0);
  assert.equal(body.probe.appStatus, 'healthy');
  assert.equal(body.probe.databaseStatus, 'connected');

  // Destructive/admin routes blocked with 403 and demo simulation returns 404
  const restartRes = await fetch(`${baseUrl}/api/containers/abc123/restart`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(restartRes.status, 403);

  const deleteRes = await fetch(`${baseUrl}/api/containers/abc123`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(deleteRes.status, 403);

  const simRes = await fetch(`${baseUrl}/api/containers/abc123/simulate-failure`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ scenario: 'oom' }),
  });
  assert.equal(simRes.status, 404);
});

test('snapshot and manual HTTPS probe answer while the Docker inventory is still pending', async () => {
  const dataDir = createTempDataDir('change-staging-pending-docker-');
  let inventoryRequests = 0;
  let releaseInventory!: () => void;
  const inventoryGate = new Promise<void>((resolve) => { releaseInventory = resolve; });
  let inventoryRequested!: () => void;
  const inventoryStarted = new Promise<void>((resolve) => { inventoryRequested = resolve; });
  const docker = http.createServer(async (_req, res) => {
    inventoryRequests += 1;
    inventoryRequested();
    await inventoryGate;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('[]');
  });
  await new Promise<void>((resolve) => docker.listen(0, '127.0.0.1', resolve));
  const dockerAddress = docker.address();
  assert.ok(dockerAddress && typeof dockerAddress === 'object');

  const token = 'pending-docker-test-token';
  const store = new HealthMonitorStore({
    demoMode: false,
    allowActions: false,
    authConfigured: true,
    dataDir,
    probeUrl: 'https://staging.chang-e.app/api/health',
    probeAllowedHosts: ['staging.chang-e.app'],
    dockerHost: `tcp://127.0.0.1:${dockerAddress.port}`,
    probeRunner: async () => makeHealthyProbeResult(),
  });
  const app = createApiApp({ store, adminToken: token, demoMode: false, allowActions: false });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const endpoint = `http://127.0.0.1:${address.port}/api/health`;
    const headers = { Authorization: `Bearer ${token}` };
    const refresh = store.refreshRealDockerContainers();
    await inventoryStarted;

    for (const [path, method] of [['snapshot', 'GET'], ['probe', 'POST']]) {
      const response = await fetch(`${endpoint}/${path}`, {
        method,
        headers,
        signal: AbortSignal.timeout(1000),
      });
      assert.equal(response.status, 503);
      assert.equal((await response.json()).code, 'DOCKER_UNAVAILABLE');
    }
    assert.equal(store.getSnapshot().probe.appStatus, 'healthy');
    assert.equal(inventoryRequests, 1);

    releaseInventory();
    assert.equal(await refresh, true);
    const result = await fetch(`${endpoint}/snapshot`, { headers });
    assert.equal(result.status, 200);
    assert.equal((await result.json()).capabilities.dockerMode, 'docker_live');
  } finally {
    releaseInventory();
    await store.shutdown();
    server.close();
    docker.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('project-scoped Docker observation strictly isolates chang-staging from app in inventory, events, logs, and actions', async (t) => {
  const dataDir = createTempDataDir('change-staging-docker-scope-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const stagingId = '111111111111abcdef';
  const prodAppId = '222222222222fedcba';

  const statsRequestedFor: string[] = [];
  const logsRequestedFor: string[] = [];
  const restartRequestedFor: string[] = [];
  const eventStreamRef: { res: http.ServerResponse | null } = { res: null };

  const allContainers = [
    {
      Id: stagingId,
      Names: ['/chang-staging-api'],
      Image: 'ghcr.io/change/api:staging',
      State: 'running',
      Status: 'Up 2 hours (healthy)',
      Labels: { [COMPOSE_PROJECT_LABEL]: 'chang-staging' },
      Ports: [{ PrivatePort: 3000 }],
      NetworkSettings: { Networks: { chang_staging_net: {} } },
    },
    {
      Id: prodAppId,
      Names: ['/app-prod-api'],
      Image: 'ghcr.io/change/api:prod',
      State: 'running',
      Status: 'Up 14 days (healthy)',
      Labels: { [COMPOSE_PROJECT_LABEL]: 'app' },
      Ports: [{ PrivatePort: 3000 }],
      NetworkSettings: { Networks: { app_prod_net: {} } },
    },
  ];

  // Mock Docker Engine HTTP server intentionally returning unfiltered lists too, to test client-side defense-in-depth
  const dockerServer = http.createServer((req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');

    if (urlObj.pathname === '/containers/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(allContainers));
      return;
    }

    if (urlObj.pathname === `/containers/${stagingId}/json`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          Id: stagingId,
          Name: '/chang-staging-api',
          Config: {
            Image: 'ghcr.io/change/api:staging',
            Labels: { [COMPOSE_PROJECT_LABEL]: 'chang-staging' },
          },
          HostConfig: { Memory: 512 * 1024 * 1024 },
          RestartCount: 0,
          State: {
            Status: 'running',
            Running: true,
            ExitCode: 0,
            OOMKilled: false,
            StartedAt: new Date(Date.now() - 3600_000).toISOString(),
            Health: { Status: 'healthy' },
          },
          NetworkSettings: { Networks: { chang_staging_net: {} } },
        })
      );
      return;
    }

    if (urlObj.pathname === `/containers/${prodAppId}/json`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          Id: prodAppId,
          Name: '/app-prod-api',
          Config: {
            Image: 'ghcr.io/change/api:prod',
            Labels: { [COMPOSE_PROJECT_LABEL]: 'app' },
          },
          HostConfig: { Memory: 1024 * 1024 * 1024 },
          RestartCount: 0,
          State: {
            Status: 'running',
            Running: true,
            ExitCode: 0,
            OOMKilled: false,
            StartedAt: new Date(Date.now() - 86400_000).toISOString(),
            Health: { Status: 'healthy' },
          },
          NetworkSettings: { Networks: { app_prod_net: {} } },
        })
      );
      return;
    }

    const statsMatch = urlObj.pathname.match(/^\/containers\/([^/]+)\/stats$/);
    if (statsMatch) {
      statsRequestedFor.push(statsMatch[1]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          cpu_stats: {
            cpu_usage: { total_usage: 200_000_000 },
            system_cpu_usage: 1_000_000_000,
            online_cpus: 2,
          },
          precpu_stats: {
            cpu_usage: { total_usage: 150_000_000 },
            system_cpu_usage: 500_000_000,
          },
          memory_stats: {
            usage: 128 * 1024 * 1024,
            limit: 512 * 1024 * 1024,
          },
        })
      );
      return;
    }

    const logsMatch = urlObj.pathname.match(/^\/containers\/([^/]+)\/logs$/);
    if (logsMatch) {
      logsRequestedFor.push(logsMatch[1]);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(encodeDockerStderrFrame('FATAL: staging worker crashed with OOM'));
      return;
    }

    const restartMatch = urlObj.pathname.match(/^\/containers\/([^/]+)\/restart$/);
    if (restartMatch && req.method === 'POST') {
      restartRequestedFor.push(restartMatch[1]);
      res.writeHead(204);
      res.end();
      return;
    }

    if (urlObj.pathname === '/events') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      eventStreamRef.res = res;
      res.write('\n');
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => dockerServer.listen(0, '127.0.0.1', resolve));
  const dockerAddr = dockerServer.address();
  assert.ok(dockerAddr && typeof dockerAddr === 'object');

  const alertsSentFor: string[] = [];

  const store = new HealthMonitorStore({
    demoMode: false,
    allowActions: true,
    authConfigured: true,
    dataDir,
    probeUrl: 'https://staging.chang-e.app/api/health',
    probeAllowedHosts: ['staging.chang-e.app'],
    dockerEnabled: true,
    dockerHost: `tcp://127.0.0.1:${dockerAddr.port}`,
    dockerComposeProject: 'chang-staging',
    syncIntervalMs: 60_000,
    probeRunner: async () => makeHealthyProbeResult(),
    notifiers: {
      sendEmail: async (opts) => {
        alertsSentFor.push(`email:${opts.subject}`);
        return { deliveryStatus: 'sent_live', deliveryNote: 'ok', latencyMs: 3 };
      },
      sendTelegram: async (opts) => {
        alertsSentFor.push(`telegram:${opts.message}`);
        return { deliveryStatus: 'sent_live', deliveryNote: 'ok', latencyMs: 3 };
      },
    },
  });

  t.after(async () => {
    eventStreamRef.res?.end();
    await store.shutdown();
    dockerServer.close();
  });

  // 1. Inventory refresh must include ONLY chang-staging and never query stats for app
  const refreshed = await store.refreshRealDockerContainers();
  assert.equal(refreshed, true);
  const snap = store.getSnapshot();
  assert.equal(snap.capabilities.dockerMode, 'docker_live');
  assert.equal(snap.containers.length, 1);
  assert.equal(snap.containers[0].name, 'chang-staging-api');
  assert.equal(snap.containers[0].composeProject, 'chang-staging');
  assert.deepEqual(statsRequestedFor, [stagingId]);

  // 2. Start /events stream and emit die events for BOTH app (out-of-scope) and chang-staging (in-scope)
  store.startBackgroundMonitors();
  const waitStream = Date.now() + 1000;
  while (!eventStreamRef.res && Date.now() < waitStream) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(eventStreamRef.res, 'mock Docker /events stream must connect');

  // Out-of-scope event (project=app) must be completely ignored
  eventStreamRef.res.write(
    `${JSON.stringify({
      Type: 'container',
      Action: 'die',
      Actor: {
        ID: prodAppId,
        Attributes: {
          name: 'app-prod-api',
          [COMPOSE_PROJECT_LABEL]: 'app',
        },
      },
    })}\n`
  );

  // In-scope event (project=chang-staging) must trigger stderr read, incident, and alerts
  eventStreamRef.res.write(
    `${JSON.stringify({
      Type: 'container',
      Action: 'oom',
      Actor: {
        ID: stagingId,
        Attributes: {
          name: 'chang-staging-api',
          [COMPOSE_PROJECT_LABEL]: 'chang-staging',
        },
      },
    })}\n`
  );

  const waitIncident = Date.now() + 1500;
  while (store.getSnapshot().incidents.length === 0 && Date.now() < waitIncident) {
    await new Promise((r) => setTimeout(r, 25));
  }

  const afterEvents = store.getSnapshot();
  assert.equal(afterEvents.incidents.length, 1, 'only chang-staging failure should create an incident');
  assert.equal(afterEvents.incidents[0].containerName, 'chang-staging-api');
  assert.deepEqual(logsRequestedFor, [stagingId], 'must never read stderr logs of app project');
  assert.ok(
    alertsSentFor.every((entry) => !entry.includes('app-prod-api')),
    'alerts must never fire for out-of-scope project app'
  );
  assert.ok(
    alertsSentFor.some((entry) => entry.includes('chang-staging-api')),
    'alerts must fire for in-scope chang-staging container'
  );

  // 3. Action against out-of-scope project "app" must be rejected even if allowActions=true
  await assert.rejects(
    () => store.restartContainer(prodAppId),
    /não pertence ao projeto Docker "chang-staging"/
  );
  assert.deepEqual(restartRequestedFor, [], 'Docker restart API must never be called for app');
});
