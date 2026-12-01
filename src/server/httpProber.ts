import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import type { TLSSocket } from 'node:tls';
import { isPrivateOrBlockedIp } from '../lib/securityAndDocker';
import type {
  ProbeAppStatus,
  ProbeDatabaseStatus,
  ProbeDiagnosisCode,
} from '../types/health';

export const PROBE_TIMEOUT_MS = 5_000;
export const PROBE_MAX_REDIRECTS = 3;
export const PROBE_MAX_BODY_BYTES = 64 * 1024;
export const TLS_EXPIRY_ALERT_DAYS = 14;

export interface SafeProbeResult {
  reachable: boolean;
  httpStatus: number | null;
  appStatus: ProbeAppStatus;
  databaseStatus: ProbeDatabaseStatus;
  diagnosisCode: ProbeDiagnosisCode;
  diagnosisLabel: string;
  appTimestamp: string | null;
  latencyMs: number;
  tlsValid: boolean;
  tlsExpiresAt: string | null;
  tlsDaysRemaining: number | null;
  tlsExpiringSoon: boolean;
  serverHeader: string;
  errorMessage?: string;
}

export interface StagingEvaluationResult {
  appStatus: ProbeAppStatus;
  databaseStatus: ProbeDatabaseStatus;
  diagnosisCode: ProbeDiagnosisCode;
  diagnosisLabel: string;
  appTimestamp: string | null;
  errorMessage?: string;
}

export type LookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family: number }>>;

const defaultLookup: LookupFn = async (hostname) => {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results;
};

/**
 * Evaluates the Chang'e staging /api/health contract:
 * - Healthy ONLY when HTTP 200 + valid JSON with status === "healthy" AND database === "connected".
 * - Degraded when HTTP 200 + valid JSON with database === "disconnected" or status === "degraded".
 * - Unavailable with explicit diagnostic code for 401/403/404/5xx, HTML, invalid/truncated JSON,
 *   or unexpected JSON payloads.
 */
export function evaluateStagingHealthResponse(input: {
  statusCode: number;
  contentType?: string;
  bodyText: string;
  bodyTruncated?: boolean;
}): StagingEvaluationResult {
  const { statusCode, contentType = '', bodyText, bodyTruncated = false } = input;

  if (statusCode === 401 || statusCode === 403) {
    return {
      appStatus: 'unavailable',
      databaseStatus: 'unknown',
      diagnosisCode: 'http_auth_error',
      diagnosisLabel: `Acesso negado (HTTP ${statusCode})`,
      appTimestamp: null,
      errorMessage: `Endpoint de saúde retornou HTTP ${statusCode} (autenticação ou permissão rejeitada).`,
    };
  }

  if (statusCode === 404) {
    return {
      appStatus: 'unavailable',
      databaseStatus: 'unknown',
      diagnosisCode: 'http_not_found',
      diagnosisLabel: 'Endpoint não encontrado (HTTP 404)',
      appTimestamp: null,
      errorMessage: 'Endpoint de saúde retornou HTTP 404 (rota ausente ou proxy mal roteado).',
    };
  }

  if (statusCode >= 500) {
    return {
      appStatus: 'unavailable',
      databaseStatus: 'unknown',
      diagnosisCode: 'http_server_error',
      diagnosisLabel: `Erro no servidor (HTTP ${statusCode})`,
      appTimestamp: null,
      errorMessage: `Endpoint de saúde respondeu com erro de servidor HTTP ${statusCode}.`,
    };
  }

  if (statusCode !== 200) {
    return {
      appStatus: 'unavailable',
      databaseStatus: 'unknown',
      diagnosisCode: 'http_unexpected_status',
      diagnosisLabel: `Status HTTP inesperado (${statusCode})`,
      appTimestamp: null,
      errorMessage: `Esperado HTTP 200 no endpoint de saúde, mas recebido HTTP ${statusCode}.`,
    };
  }

  const trimmed = bodyText.trim();
  const normalizedCt = contentType.toLowerCase();
  const looksLikeHtml =
    normalizedCt.includes('text/html') ||
    trimmed.toLowerCase().startsWith('<!doctype') ||
    trimmed.toLowerCase().startsWith('<html') ||
    (trimmed.startsWith('<') && !trimmed.startsWith('{'));

  if (looksLikeHtml) {
    return {
      appStatus: 'unavailable',
      databaseStatus: 'unknown',
      diagnosisCode: 'invalid_html_response',
      diagnosisLabel: 'HTML recebido no lugar de JSON',
      appTimestamp: null,
      errorMessage:
        'HTTP 200 retornou HTML em vez do JSON de saúde esperado (possível página de fallback, login ou CDN).',
    };
  }

  if (bodyTruncated) {
    return {
      appStatus: 'unavailable',
      databaseStatus: 'unknown',
      diagnosisCode: 'invalid_json',
      diagnosisLabel: 'Corpo da resposta excedeu o limite permitido',
      appTimestamp: null,
      errorMessage: `Resposta excedeu o limite máximo de ${PROBE_MAX_BODY_BYTES} bytes e foi truncada.`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      appStatus: 'unavailable',
      databaseStatus: 'unknown',
      diagnosisCode: 'invalid_json',
      diagnosisLabel: 'JSON inválido na resposta de saúde',
      appTimestamp: null,
      errorMessage: 'HTTP 200 recebido, mas o corpo não contém JSON válido.',
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      appStatus: 'unavailable',
      databaseStatus: 'unknown',
      diagnosisCode: 'unexpected_payload',
      diagnosisLabel: 'Payload JSON inesperado',
      appTimestamp: null,
      errorMessage: 'HTTP 200 retornou JSON fora do formato de objeto esperado.',
    };
  }

  const record = parsed as Record<string, unknown>;
  const rawStatus = typeof record.status === 'string' ? record.status.trim().toLowerCase() : '';
  const rawDb = typeof record.database === 'string' ? record.database.trim().toLowerCase() : '';
  const appTimestamp =
    typeof record.timestamp === 'string' && record.timestamp.trim().length > 0
      ? record.timestamp.trim()
      : null;

  if (rawStatus === 'healthy' && rawDb === 'connected') {
    return {
      appStatus: 'healthy',
      databaseStatus: 'connected',
      diagnosisCode: 'healthy',
      diagnosisLabel: 'Saudável · PostgreSQL conectado',
      appTimestamp,
    };
  }

  if (rawDb === 'disconnected' || rawStatus === 'degraded') {
    const dbStatus: ProbeDatabaseStatus =
      rawDb === 'disconnected'
        ? 'disconnected'
        : rawDb === 'connected'
        ? 'connected'
        : 'unknown';
    return {
      appStatus: 'degraded',
      databaseStatus: dbStatus,
      diagnosisCode: 'database_disconnected',
      diagnosisLabel:
        dbStatus === 'disconnected'
          ? 'Degradado · PostgreSQL desconectado'
          : 'Aplicação em estado degradado',
      appTimestamp,
      errorMessage:
        dbStatus === 'disconnected'
          ? 'Endpoint respondeu HTTP 200, mas o PostgreSQL reportou status "disconnected".'
          : `Endpoint respondeu HTTP 200 com status "${rawStatus || 'degraded'}".`,
    };
  }

  return {
    appStatus: 'unavailable',
    databaseStatus: rawDb === 'connected' ? 'connected' : rawDb === 'disconnected' ? 'disconnected' : 'unknown',
    diagnosisCode: 'unexpected_payload',
    diagnosisLabel: 'Payload JSON inesperado',
    appTimestamp,
    errorMessage: `Contrato de saúde inesperado em HTTP 200 (status="${rawStatus || 'ausente'}", database="${rawDb || 'ausente'}").`,
  };
}

export function classifyTransportError(error: unknown): {
  diagnosisCode: ProbeDiagnosisCode;
  diagnosisLabel: string;
  errorMessage: string;
} {
  const errObj = error as (Error & { code?: string }) | null;
  const code = String(errObj?.code || '').toUpperCase();
  const message =
    errObj instanceof Error && errObj.message
      ? errObj.message
      : 'Falha de rede ao consultar endpoint.';
  const lowerMsg = message.toLowerCase();

  if (
    lowerMsg.includes('ssrf') ||
    lowerMsg.includes('probe_allowed_hosts') ||
    lowerMsg.includes('bloqueado') ||
    lowerMsg.includes('não autorizado') ||
    lowerMsg.includes('protocolo')
  ) {
    return {
      diagnosisCode: 'ssrf_blocked',
      diagnosisLabel: 'Destino bloqueado por política de segurança',
      errorMessage: message,
    };
  }

  if (lowerMsg.includes('timeout') || code === 'ETIMEDOUT' || code === 'ABORT_ERR') {
    return {
      diagnosisCode: 'timeout',
      diagnosisLabel: 'Timeout na verificação HTTP',
      errorMessage: message,
    };
  }

  if (
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'ENODATA' ||
    lowerMsg.includes('resolver dns') ||
    lowerMsg.includes('getaddrinfo')
  ) {
    return {
      diagnosisCode: 'dns_error',
      diagnosisLabel: 'Falha de resolução DNS',
      errorMessage: message,
    };
  }

  if (
    code.startsWith('ERR_TLS') ||
    code.startsWith('CERT_') ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'HOSTNAME_MISMATCH' ||
    lowerMsg.includes('certificate') ||
    lowerMsg.includes('tls') ||
    lowerMsg.includes('ssl')
  ) {
    return {
      diagnosisCode: 'tls_error',
      diagnosisLabel: 'Falha de verificação TLS',
      errorMessage: message,
    };
  }

  return {
    diagnosisCode: 'network_error',
    diagnosisLabel: 'Erro de conectividade',
    errorMessage: message,
  };
}

export async function assertSafeResolvedHost(
  urlObj: URL,
  allowedHosts: string[],
  lookupFn: LookupFn = defaultLookup,
  options?: { allowHttpForTest?: boolean; allowPrivateIpForTest?: boolean }
): Promise<Array<{ address: string; family: number }>> {
  const allowHttp = Boolean(options?.allowHttpForTest);
  const allowPrivateIp = Boolean(options?.allowPrivateIpForTest);

  if (allowHttp) {
    if (urlObj.protocol !== 'https:' && urlObj.protocol !== 'http:') {
      throw new Error('Protocolo não permitido para verificação HTTP.');
    }
  } else if (urlObj.protocol !== 'https:') {
    throw new Error('Apenas protocolo HTTPS é permitido para verificação do alvo.');
  }

  const host = urlObj.hostname.toLowerCase();
  if (
    !allowPrivateIp &&
    (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal'))
  ) {
    throw new Error('Host local ou interno bloqueado por proteção SSRF.');
  }

  const normalizedAllowed = allowedHosts
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);

  if (normalizedAllowed.length > 0 && !normalizedAllowed.includes(host)) {
    throw new Error(`Host "${host}" não autorizado em PROBE_ALLOWED_HOSTS.`);
  }

  const resolved = await lookupFn(host);
  if (!resolved || resolved.length === 0) {
    throw new Error(`Não foi possível resolver DNS para ${host}.`);
  }

  if (!allowPrivateIp) {
    for (const record of resolved) {
      if (isPrivateOrBlockedIp(record.address)) {
        throw new Error(
          `Endereço IP resolvido (${record.address}) bloqueado por proteção SSRF.`
        );
      }
    }
  }

  return resolved;
}

function singleHopRequest(
  urlObj: URL,
  resolvedIps: Array<{ address: string; family: number }>,
  remainingTimeoutMs: number,
  maxBodyBytes: number
): Promise<{
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
  bodyTruncated: boolean;
  tlsValid: boolean;
  tlsExpiresAt: string | null;
  tlsDaysRemaining: number | null;
}> {
  return new Promise((resolve, reject) => {
    const isHttps = urlObj.protocol === 'https:';
    const transport = isHttps ? https : http;
    const port = urlObj.port ? Number(urlObj.port) : isHttps ? 443 : 80;
    const effectiveTimeout = Math.max(100, remainingTimeoutMs);

    let settled = false;
    let totalTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (
      err: Error | null,
      value?: {
        statusCode: number;
        headers: http.IncomingHttpHeaders;
        bodyText: string;
        bodyTruncated: boolean;
        tlsValid: boolean;
        tlsExpiresAt: string | null;
        tlsDaysRemaining: number | null;
      }
    ) => {
      if (settled) return;
      settled = true;
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
      if (err) reject(err);
      else if (value) resolve(value);
    };

    const req = transport.request(
      {
        hostname: urlObj.hostname,
        port,
        path: `${urlObj.pathname || '/'}${urlObj.search || ''}`,
        method: 'GET',
        timeout: effectiveTimeout,
        headers: {
          Host: urlObj.host,
          'User-Agent': 'Change-Health-Monitor/1.0',
          Accept: 'application/json, text/plain;q=0.5, */*;q=0.1',
          // Avoid compressed transfer complexity when parsing small JSON health responses
          'Accept-Encoding': 'identity',
        },
        // Pin socket lookup to the already SSRF-validated IPs to prevent DNS rebinding.
        // Handles both Node 22 Happy Eyeballs ({ all: true }) and legacy single-address lookups.
        lookup: (_host, opts, cb) => {
          const wantsAll = Boolean(opts && typeof opts === 'object' && opts.all);
          if (wantsAll) {
            (
              cb as unknown as (
                err: NodeJS.ErrnoException | null,
                addresses: Array<{ address: string; family: number }>
              ) => void
            )(
              null,
              resolvedIps.map((item) => ({ address: item.address, family: item.family }))
            );
            return;
          }
          const primary = resolvedIps[0];
          cb(null, primary.address, primary.family);
        },
        ...(isHttps ? { servername: urlObj.hostname, rejectUnauthorized: true } : {}),
      },
      (res) => {
        let tlsValid = false;
        let tlsExpiresAt: string | null = null;
        let tlsDaysRemaining: number | null = null;

        if (isHttps) {
          const tlsSocket = res.socket as TLSSocket;
          tlsValid = Boolean(tlsSocket.authorized);
          const cert = tlsSocket.getPeerCertificate?.();
          if (cert && cert.valid_to) {
            const expMs = Date.parse(cert.valid_to);
            if (!Number.isNaN(expMs)) {
              tlsExpiresAt = new Date(expMs).toISOString();
              tlsDaysRemaining = Math.floor((expMs - Date.now()) / 86_400_000);
            }
          }
        }

        const statusCode = res.statusCode ?? 0;
        const isRedirect =
          statusCode >= 300 &&
          statusCode < 400 &&
          typeof res.headers.location === 'string' &&
          res.headers.location.trim().length > 0;

        if (isRedirect) {
          res.resume();
          finish(null, {
            statusCode,
            headers: res.headers,
            bodyText: '',
            bodyTruncated: false,
            tlsValid,
            tlsExpiresAt,
            tlsDaysRemaining,
          });
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let truncated = false;

        res.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (totalBytes + buf.length > maxBodyBytes) {
            const allowed = Math.max(0, maxBodyBytes - totalBytes);
            if (allowed > 0) {
              chunks.push(buf.subarray(0, allowed));
              totalBytes += allowed;
            }
            truncated = true;
            res.destroy();
            finish(null, {
              statusCode,
              headers: res.headers,
              bodyText: Buffer.concat(chunks).toString('utf-8'),
              bodyTruncated: true,
              tlsValid,
              tlsExpiresAt,
              tlsDaysRemaining,
            });
            return;
          }
          chunks.push(buf);
          totalBytes += buf.length;
        });

        res.on('end', () => {
          finish(null, {
            statusCode,
            headers: res.headers,
            bodyText: Buffer.concat(chunks).toString('utf-8'),
            bodyTruncated: truncated,
            tlsValid,
            tlsExpiresAt,
            tlsDaysRemaining,
          });
        });

        res.on('error', (err) => {
          if (truncated) return;
          finish(err);
        });
      }
    );

    totalTimer = setTimeout(() => {
      const err = new Error(`Timeout de ${effectiveTimeout}ms excedido na verificação HTTP.`);
      req.destroy(err);
      finish(err);
    }, effectiveTimeout);

    req.on('timeout', () => {
      const err = new Error(`Timeout de ${effectiveTimeout}ms excedido na verificação HTTP.`);
      req.destroy(err);
      finish(err);
    });
    req.on('error', (err) => {
      finish(err);
    });
    req.end();
  });
}

export async function runSafeHttpProbe(options: {
  targetUrl: string;
  allowedHosts?: string[];
  maxRedirects?: number;
  timeoutMs?: number;
  maxBodyBytes?: number;
  lookupFn?: LookupFn;
  allowHttpForTest?: boolean;
  allowPrivateIpForTest?: boolean;
}): Promise<SafeProbeResult> {
  const startedAt = Date.now();
  const maxRedirects = options.maxRedirects ?? PROBE_MAX_REDIRECTS;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? PROBE_MAX_BODY_BYTES;
  const allowedHosts = options.allowedHosts ?? [];
  const lookupFn = options.lookupFn ?? defaultLookup;

  let currentUrl: URL;
  try {
    currentUrl = new URL(options.targetUrl);
  } catch {
    return {
      reachable: false,
      httpStatus: null,
      appStatus: 'unavailable',
      databaseStatus: 'unknown',
      diagnosisCode: 'ssrf_blocked',
      diagnosisLabel: 'URL de probe inválida',
      appTimestamp: null,
      latencyMs: Math.max(1, Date.now() - startedAt),
      tlsValid: false,
      tlsExpiresAt: null,
      tlsDaysRemaining: null,
      tlsExpiringSoon: false,
      serverHeader: 'desconhecido',
      errorMessage: 'URL de probe inválida.',
    };
  }

  let redirects = 0;

  try {
    while (true) {
      const elapsed = Date.now() - startedAt;
      const remaining = timeoutMs - elapsed;
      if (remaining <= 0) {
        throw new Error(`Timeout de ${timeoutMs}ms excedido na verificação HTTP.`);
      }

      // Enforce allowedHosts, HTTPS scheme, and post-DNS private IP blocking on EVERY hop
      const resolvedIp = await assertSafeResolvedHost(currentUrl, allowedHosts, lookupFn, {
        allowHttpForTest: options.allowHttpForTest,
        allowPrivateIpForTest: options.allowPrivateIpForTest,
      });

      const hop = await singleHopRequest(currentUrl, resolvedIp, remaining, maxBodyBytes);

      const isRedirect =
        hop.statusCode >= 300 &&
        hop.statusCode < 400 &&
        typeof hop.headers.location === 'string' &&
        hop.headers.location.trim().length > 0;

      if (isRedirect) {
        if (redirects >= maxRedirects) {
          throw new Error(`Limite máximo de ${maxRedirects} redirecionamentos excedido.`);
        }
        redirects += 1;
        currentUrl = new URL(hop.headers.location!, currentUrl);
        continue;
      }

      const latencyMs = Math.max(1, Date.now() - startedAt);
      const reachable = hop.statusCode >= 100 && hop.statusCode < 600;
      const contentType = Array.isArray(hop.headers['content-type'])
        ? hop.headers['content-type'].join('; ')
        : String(hop.headers['content-type'] || '');

      const evaluation = evaluateStagingHealthResponse({
        statusCode: hop.statusCode,
        contentType,
        bodyText: hop.bodyText,
        bodyTruncated: hop.bodyTruncated,
      });

      const tlsExpiringSoon =
        hop.tlsDaysRemaining !== null && hop.tlsDaysRemaining < TLS_EXPIRY_ALERT_DAYS;

      return {
        reachable,
        httpStatus: hop.statusCode,
        appStatus: evaluation.appStatus,
        databaseStatus: evaluation.databaseStatus,
        diagnosisCode: evaluation.diagnosisCode,
        diagnosisLabel: evaluation.diagnosisLabel,
        appTimestamp: evaluation.appTimestamp,
        latencyMs,
        tlsValid: hop.tlsValid,
        tlsExpiresAt: hop.tlsExpiresAt,
        tlsDaysRemaining: hop.tlsDaysRemaining,
        tlsExpiringSoon,
        serverHeader: String(hop.headers.server || 'https-edge'),
        errorMessage: evaluation.errorMessage,
      };
    }
  } catch (error) {
    const classified = classifyTransportError(error);
    return {
      reachable: false,
      httpStatus: null,
      appStatus: 'unavailable',
      databaseStatus: 'unknown',
      diagnosisCode: classified.diagnosisCode,
      diagnosisLabel: classified.diagnosisLabel,
      appTimestamp: null,
      latencyMs: Math.max(1, Date.now() - startedAt),
      tlsValid: false,
      tlsExpiresAt: null,
      tlsDaysRemaining: null,
      tlsExpiringSoon: false,
      serverHeader: 'desconhecido',
      errorMessage: classified.errorMessage,
    };
  }
}
