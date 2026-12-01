import http from 'node:http';
import { BlockList, isIPv4 } from 'node:net';
import { performance } from 'node:perf_hooks';
import type { InternalProbeSample } from '../types/health';
import { matchesComposeProject, type DockerInspectContainer } from './dockerClient';
import { evaluateStagingHealthResponse } from './httpProber';

const TIMEOUT_MS = 3_000;
const MAX_BODY_BYTES = 64 * 1024;
const privateNetworks = new BlockList();
privateNetworks.addSubnet('10.0.0.0', 8);
privateNetworks.addSubnet('172.16.0.0', 12);
privateNetworks.addSubnet('192.168.0.0', 16);

interface ProbeDefinition {
  key: string;
  label: string;
  port: number;
  path: string;
  contract: 'nginx' | 'liveness' | 'readiness';
}

const serviceProbes: ReadonlyMap<string, readonly ProbeDefinition[]> = new Map([
  ['frontend', [{ key: 'frontend', label: 'Resposta do Nginx', port: 80, path: '/healthz', contract: 'nginx' }]],
  ['backend', [
    { key: 'backend', label: 'Resposta do FastAPI', port: 8000, path: '/health', contract: 'liveness' },
    { key: 'backend-db', label: 'FastAPI com PostgreSQL', port: 8000, path: '/api/health', contract: 'readiness' },
  ]],
  ['caddy', [{ key: 'caddy', label: 'Caddy até o backend e PostgreSQL', port: 80, path: '/api/health', contract: 'readiness' }]],
]);

export interface InternalProbeTarget extends ProbeDefinition {
  ipAddress: string;
}

export function resolveInternalProbes(
  inspect: DockerInspectContainer | null,
  project: string | null,
  network: string | undefined
): InternalProbeTarget[] {
  if (!inspect?.State?.Running || !project || !network || !matchesComposeProject(inspect.Config?.Labels, project)) {
    return [];
  }
  const service = inspect.Config?.Labels?.['com.docker.compose.service'];
  const ipAddress = inspect.NetworkSettings?.Networks?.[network]?.IPAddress;
  if (!service || !ipAddress || !isIPv4(ipAddress) || !privateNetworks.check(ipAddress)) return [];

  return (serviceProbes.get(service) ?? []).map((probe) => ({ ...probe, ipAddress }));
}

export async function runInternalProbe(target: InternalProbeTarget): Promise<InternalProbeSample> {
  const startedAt = performance.now();
  const checkedAt = new Date().toISOString();
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let httpStatus: number | null = null;
  try {
    const result = await new Promise<{ bodyText: string; contentType?: string }>((resolve, reject) => {
      const request = http.get({
        hostname: target.ipAddress,
        port: target.port,
        path: target.path,
        agent: false,
        signal,
      }, (response) => {
        httpStatus = response.statusCode ?? null;
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_BODY_BYTES) {
            request.destroy(new Error('A resposta excedeu o limite de 64 KiB.'));
          } else {
            chunks.push(chunk);
          }
        });
        response.on('error', reject);
        response.on('end', () => resolve({
          bodyText: Buffer.concat(chunks).toString('utf8'),
          contentType: response.headers['content-type'],
        }));
      });
      request.on('error', reject);
    });
    const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));

    if (target.contract === 'readiness') {
      const evaluation = evaluateStagingHealthResponse({ ...result, statusCode: httpStatus ?? 0 });
      return { checkedAt, httpStatus, latencyMs, status: evaluation.appStatus, detail: evaluation.diagnosisLabel };
    }

    let healthy = false;
    if (httpStatus === 200) {
      if (target.contract === 'nginx') {
        healthy = result.bodyText.trim() === 'ok';
      } else {
        try {
          healthy = JSON.parse(result.bodyText)?.status === 'healthy';
        } catch {
          healthy = false;
        }
      }
    }
    return {
      checkedAt,
      httpStatus,
      latencyMs,
      status: healthy ? 'healthy' : 'unavailable',
      detail: healthy ? 'Endpoint saudável' : httpStatus === 200 ? 'Resposta de saúde inesperada' : `HTTP ${httpStatus}`,
    };
  } catch {
    return {
      checkedAt,
      httpStatus,
      latencyMs: null,
      status: 'unavailable',
      detail: signal.aborted ? 'Tempo limite de 3 s excedido' : 'Falha na resposta do serviço',
    };
  }
}
