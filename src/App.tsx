import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { CheckCircle2, KeyRound, X, XCircle } from 'lucide-react';
import { AlertsView } from './components/AlertsView';
import { ContainersView } from './components/ContainersView';
import { LogsIncidentsView } from './components/LogsIncidentsView';
import { OverviewView } from './components/OverviewView';
import { TopBar, type NavTab } from './components/TopBar';
import { POLL_INTERVAL_MS, PollScheduler } from './lib/poller';
import type {
  AlertChannel,
  AlertConfiguration,
  FailureScenario,
  MonitorSnapshot,
} from './types/health';

interface FeedbackBanner {
  tone: 'success' | 'error';
  message: string;
}

const SNAPSHOT_TIMEOUT_MS = 10_000;

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('overview');
  const [snapshot, setSnapshot] = useState<MonitorSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isStale, setIsStale] = useState(false);
  const [lastPollAt, setLastPollAt] = useState<string | null>(null);
  const [isProbing, setIsProbing] = useState(false);
  const [busyContainerId, setBusyContainerId] = useState<string | null>(null);
  const [selectedContainerId, setSelectedContainerId] = useState<string>('change-api-core');
  const [logFilterContainerId, setLogFilterContainerId] = useState<string>('all');
  const [feedback, setFeedback] = useState<FeedbackBanner | null>(null);

  const [authRequired, setAuthRequired] = useState(false);
  const [isAuthenticating, setIsAuthenticating] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const authTokenRef = useRef('');
  const authenticatingRef = useRef(false);
  const snapshotRequestRef = useRef(0);
  const hasSnapshotRef = useRef(false);
  hasSnapshotRef.current = snapshot !== null;
  const pollerRef = useRef<PollScheduler | null>(null);

  const showFeedback = useCallback((tone: 'success' | 'error', message: string) => {
    setFeedback({ tone, message });
  }, []);

  const buildHeaders = useCallback((extra?: Record<string, string>): Record<string, string> => {
    const headers: Record<string, string> = { ...(extra ?? {}) };
    if (authTokenRef.current.trim()) {
      headers.Authorization = `Bearer ${authTokenRef.current.trim()}`;
    }
    return headers;
  }, []);

  const applySnapshot = useCallback((data: MonitorSnapshot) => {
    setSnapshot(data);
    setLoadError(null);
    setIsStale(false);
    setAuthRequired(false);
    setAuthError(null);
    setLastPollAt(data.lastUpdatedAt || new Date().toISOString());
    if (data.containers.length > 0) {
      setSelectedContainerId((prev) =>
        data.containers.some((c) => c.id === prev) ? prev : data.containers[0].id
      );
    }
  }, []);

  const fetchSnapshot = useCallback(
    async (signal?: AbortSignal, submittedToken?: string) => {
      const isLogin = submittedToken !== undefined;
      if (!isLogin && authenticatingRef.current) return;

      const requestId = ++snapshotRequestRef.current;
      const isCurrentRequest = () => requestId === snapshotRequestRef.current && !signal?.aborted;
      const token = submittedToken ?? authTokenRef.current;
      const timeout = AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS);

      try {
        const response = await fetch('/api/health/snapshot', {
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        });
        if (!isCurrentRequest()) return;

        if (response.status === 401) {
          authTokenRef.current = '';
          setAuthRequired(true);
          setAuthError(token ? 'Token inválido. Confira o ADMIN_TOKEN e tente novamente.' : null);
          return;
        }

        if (!response.ok && response.status !== 503) {
          throw new Error(`O servidor retornou HTTP ${response.status}.`);
        }

        const data = (await response.json().catch(() => null)) as MonitorSnapshot | null;
        if (!isCurrentRequest()) return;
        if (timeout.aborted) throw timeout.reason;
        if (!data?.capabilities || !data.probe || !Array.isArray(data.containers) ||
            (response.status === 503 && !data.capabilities.dockerUnavailable)) {
          throw new Error('O servidor respondeu em um formato inesperado.');
        }

        if (isLogin) authTokenRef.current = token;
        applySnapshot(data);
      } catch (err) {
        if (!isCurrentRequest()) return;
        const message = timeout.aborted
          ? 'O servidor demorou para responder. Tente novamente.'
          : err instanceof Error ? err.message : 'Erro de conexão com o servidor.';
        if (isLogin) {
          setAuthError(`Não foi possível autenticar. ${message}`);
        } else if (hasSnapshotRef.current) {
          setIsStale(true);
        } else {
          setLoadError(message);
        }
      } finally {
        if (isCurrentRequest()) setLoading(false);
      }
    },
    [applySnapshot]
  );

  useEffect(() => {
    const scheduler = new PollScheduler({
      intervalMs: POLL_INTERVAL_MS,
      isDocumentHidden: () =>
        typeof document !== 'undefined' && document.visibilityState === 'hidden',
      onTick: (signal) => fetchSnapshot(signal),
    });
    pollerRef.current = scheduler;
    scheduler.start();
    void scheduler.triggerNow({ forceWhenHidden: true });

    const onVisibilityChange = () => {
      scheduler.handleVisibilityChange();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      scheduler.stop();
      pollerRef.current = null;
    };
  }, [fetchSnapshot]);

  async function handleUnlockWithToken(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (authenticatingRef.current) return;

    const token = String(new FormData(event.currentTarget).get('adminToken') ?? '').trim();
    if (!token) {
      setAuthError('Informe o token de autenticação.');
      return;
    }

    authenticatingRef.current = true;
    setIsAuthenticating(true);
    setAuthError(null);
    try {
      await fetchSnapshot(undefined, token);
      pollerRef.current?.resetTimer();
    } finally {
      authenticatingRef.current = false;
      setIsAuthenticating(false);
    }
  }

  async function handleRunProbe() {
    setIsProbing(true);
    try {
      const response = await fetch('/api/health/probe', {
        method: 'POST',
        headers: buildHeaders(),
      });
      if (response.status === 401) {
        setAuthRequired(true);
        return;
      }
      const data = await response.json();
      if (!response.ok && !(response.status === 503 && data?.capabilities?.dockerUnavailable)) {
        throw new Error(data.error || 'Erro ao verificar endpoint.');
      }
      const next = data as MonitorSnapshot;
      applySnapshot(next);
      pollerRef.current?.resetTimer();
      const probeHealthy = (next.probe.appStatus ?? (next.probe.reachable ? 'healthy' : 'unavailable')) === 'healthy';
      showFeedback(
        probeHealthy ? 'success' : 'error',
        probeHealthy
          ? `Verificação concluída: ${next.probe.targetUrl} respondeu HTTP ${next.probe.httpStatus} (${next.probe.diagnosisLabel || 'Saudável'}) em ${next.probe.latencyMs}ms.`
          : `Diagnóstico em ${next.probe.targetUrl}: ${next.probe.diagnosisLabel || 'Falha'} — ${next.probe.errorMessage || 'Sem resposta'}.`
      );
    } catch (err) {
      if (hasSnapshotRef.current) {
        setIsStale(true);
      }
      showFeedback('error', err instanceof Error ? err.message : 'Falha na verificação.');
    } finally {
      setIsProbing(false);
    }
  }

  async function handleSimulateFailure(containerId: string, scenario: FailureScenario) {
    setBusyContainerId(containerId);
    try {
      const response = await fetch(
        `/api/containers/${encodeURIComponent(containerId)}/simulate-failure`,
        {
          method: 'POST',
          headers: buildHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ scenario }),
        }
      );
      if (response.status === 401) {
        setAuthRequired(true);
        return;
      }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Erro ao simular falha.');
      applySnapshot(data as MonitorSnapshot);
      showFeedback(
        'error',
        `Interrupção detectada em ${containerId}. Logs de causa raiz gravados e alertas E-mail + Telegram disparados.`
      );
    } catch (err) {
      showFeedback('error', err instanceof Error ? err.message : 'Erro ao simular falha.');
    } finally {
      setBusyContainerId(null);
    }
  }

  async function handleRestartContainer(containerId: string) {
    setBusyContainerId(containerId);
    try {
      const response = await fetch(`/api/containers/${encodeURIComponent(containerId)}/restart`, {
        method: 'POST',
        headers: buildHeaders(),
      });
      if (response.status === 401) {
        setAuthRequired(true);
        return;
      }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Erro ao reiniciar container.');
      applySnapshot(data as MonitorSnapshot);
      showFeedback('success', `Container ${containerId} reiniciado e validado como saudável.`);
    } catch (err) {
      showFeedback('error', err instanceof Error ? err.message : 'Erro ao reiniciar container.');
    } finally {
      setBusyContainerId(null);
    }
  }

  async function handleAddContainer(payload: {
    name: string;
    role: string;
    image: string;
    ports: string;
    healthCommand: string;
    healthEndpoint?: string;
    memoryLimitMb: number;
  }) {
    const response = await fetch('/api/containers', {
      method: 'POST',
      headers: buildHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    if (response.status === 401) {
      setAuthRequired(true);
      throw new Error('Autenticação obrigatória.');
    }
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || 'Erro ao adicionar serviço.');
    }
    const next = data as MonitorSnapshot;
    applySnapshot(next);
    const created = next.containers[next.containers.length - 1];
    if (created) setSelectedContainerId(created.id);
    showFeedback('success', `Serviço ${payload.name} adicionado ao monitoramento.`);
  }

  async function handleRemoveContainer(containerId: string) {
    const response = await fetch(`/api/containers/${encodeURIComponent(containerId)}`, {
      method: 'DELETE',
      headers: buildHeaders(),
    });
    if (response.status === 401) {
      setAuthRequired(true);
      return;
    }
    const data = await response.json();
    if (!response.ok) {
      showFeedback('error', data.error || 'Erro ao remover container.');
      return;
    }
    const next = data as MonitorSnapshot;
    applySnapshot(next);
    if (next.containers[0]) setSelectedContainerId(next.containers[0].id);
    showFeedback('success', `Serviço ${containerId} removido da stack.`);
  }

  async function handleSaveAlertConfig(nextConfig: AlertConfiguration) {
    const response = await fetch('/api/alerts/config', {
      method: 'PUT',
      headers: buildHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(nextConfig),
    });
    if (response.status === 401) {
      setAuthRequired(true);
      throw new Error('Autenticação obrigatória.');
    }
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || 'Não foi possível salvar as regras de alerta.');
    }
    applySnapshot(data as MonitorSnapshot);
    showFeedback('success', 'Configurações de alertas E-mail e Telegram salvas.');
  }

  async function handleSendTestAlert(channel: AlertChannel) {
    const response = await fetch('/api/alerts/test', {
      method: 'POST',
      headers: buildHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ channel }),
    });
    if (response.status === 401) {
      setAuthRequired(true);
      throw new Error('Autenticação obrigatória.');
    }
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || 'Erro ao disparar teste de notificação.');
    }
    applySnapshot(data.snapshot as MonitorSnapshot);
    const label = channel === 'email' ? 'E-mail' : 'Telegram';
    showFeedback(
      data.dispatch?.deliveryStatus === 'failed' ? 'error' : 'success',
      `Teste de alerta via ${label} processado. Consulte o Histórico de Disparos abaixo.`
    );
  }

  const activeIncidentCount = snapshot
    ? snapshot.incidents.filter((inc) => inc.status === 'active').length
    : 0;
  const demoMode = Boolean(snapshot?.capabilities.demoMode);
  const actionsEnabled = Boolean(snapshot?.capabilities.actionsEnabled);
  const dockerUnavailable = Boolean(snapshot?.capabilities.dockerUnavailable);

  return (
    <div className="min-h-screen bg-[#08090B] text-[#F5F5F7] flex flex-col">
      <TopBar
        activeTab={activeTab}
        onSelectTab={(tab) => {
          setActiveTab(tab);
          if (tab === 'logs') setLogFilterContainerId('all');
        }}
        onRunProbe={() => void handleRunProbe()}
        isProbing={isProbing}
        activeIncidentCount={activeIncidentCount}
        demoMode={demoMode}
      />

      <main className="mx-auto w-full max-w-[1320px] flex-1 px-5 py-8 sm:px-8">
        {feedback && (
          <div
            role="status"
            aria-live="polite"
            className={`mb-6 flex items-center justify-between gap-4 rounded-xl border px-4 py-3 text-sm ${
              feedback.tone === 'success'
                ? 'border-[#8057FF]/40 bg-[#121020] text-[#F5F5F7]'
                : 'border-[#F87171]/40 bg-[#1B1015] text-[#F5F5F7]'
            }`}
          >
            <div className="flex items-center gap-2.5">
              {feedback.tone === 'success' ? (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-[#A477FF]" aria-hidden="true" />
              ) : (
                <XCircle className="h-4 w-4 shrink-0 text-[#F87171]" aria-hidden="true" />
              )}
              <span>{feedback.message}</span>
            </div>
            <button
              type="button"
              onClick={() => setFeedback(null)}
              aria-label="Fechar aviso"
              className="rounded-md p-1 text-[#AAB2C0] hover:text-[#F5F5F7]"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        )}

        {authRequired ? (
          <section className="mx-auto max-w-md rounded-xl border border-[#20232B] bg-[#0D0F14] p-7 space-y-5">
            <div className="flex items-center gap-2.5">
              <KeyRound className="h-5 w-5 text-[#A477FF]" aria-hidden="true" />
              <h1 className="text-lg font-semibold text-[#F5F5F7]">Autenticação necessária</h1>
            </div>
            <p className="text-xs leading-relaxed text-[#AAB2C0]">
              Esta instância do Chang’e Health exige o cabeçalho{' '}
              <span className="font-mono text-[#F5F5F7]">Authorization: Bearer</span> com o{' '}
              <span className="font-mono text-[#F5F5F7]">ADMIN_TOKEN</span> configurado no servidor.
              O token permanece apenas na memória desta aba.
            </p>
            {authError && (
              <p role="alert" className="text-xs text-[#F87171]">
                {authError}
              </p>
            )}
            <form onSubmit={handleUnlockWithToken} aria-busy={isAuthenticating} className="space-y-4">
              <div>
                <label htmlFor="admin-token-input" className="block text-xs font-medium text-[#AAB2C0]">
                  ADMIN_TOKEN
                </label>
                <input
                  id="admin-token-input"
                  name="adminToken"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  autoCapitalize="none"
                  disabled={isAuthenticating}
                  placeholder="Cole o token Bearer do servidor"
                  className="mt-1.5 w-full rounded-lg border border-[#20232B] bg-[#08090B] px-3 py-2 font-mono text-sm text-[#F5F5F7] placeholder:text-[#747E91] focus:border-[#8057FF] focus:outline-none"
                />
              </div>
              <button
                type="submit"
                disabled={isAuthenticating}
                className="min-h-11 w-full rounded-lg bg-[#8057FF] px-4 py-2 text-sm font-medium text-[#F5F5F7] transition-colors hover:bg-[#936EFF] disabled:opacity-70"
              >
                {isAuthenticating ? 'Autenticando…' : 'Autenticar sessão'}
              </button>
            </form>
          </section>
        ) : loading && !snapshot ? (
          <div className="space-y-6" aria-label="Carregando telemetria">
            <div className="h-52 animate-pulse rounded-xl border border-[#20232B] bg-[#0D0F14]" />
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-4">
              {[0, 1, 2, 3].map((idx) => (
                <div
                  key={idx}
                  className="h-24 animate-pulse rounded-xl border border-[#20232B] bg-[#0D0F14]"
                />
              ))}
            </div>
            <div className="h-72 animate-pulse rounded-xl border border-[#20232B] bg-[#0D0F14]" />
          </div>
        ) : loadError && !snapshot ? (
          <div className="rounded-xl border border-[#F87171]/40 bg-[#0D0F14] p-8 text-center space-y-4">
            <p className="text-base font-medium text-[#F5F5F7]">{loadError}</p>
            <button
              type="button"
              onClick={() => void fetchSnapshot()}
              className="rounded-lg bg-[#8057FF] px-4 py-2 text-sm font-medium text-[#F5F5F7] hover:bg-[#936EFF]"
            >
              Tentar novamente
            </button>
          </div>
        ) : snapshot ? (
          <>
            {activeTab === 'overview' && (
              <OverviewView
                snapshot={snapshot}
                busyContainerId={busyContainerId}
                lastPollAt={lastPollAt}
                isStale={isStale}
                onInspectContainer={(id) => {
                  setSelectedContainerId(id);
                  setActiveTab('containers');
                }}
                onSimulateFailure={(id, scenario) => void handleSimulateFailure(id, scenario)}
                onRestartContainer={(id) => void handleRestartContainer(id)}
                onOpenLogs={() => {
                  setLogFilterContainerId('all');
                  setActiveTab('logs');
                }}
                onOpenAlerts={() => setActiveTab('alerts')}
              />
            )}

            {activeTab === 'containers' && (
              <ContainersView
                containers={snapshot.containers}
                logs={snapshot.logs}
                selectedContainerId={selectedContainerId}
                busyContainerId={busyContainerId}
                demoMode={demoMode}
                actionsEnabled={actionsEnabled}
                dockerUnavailable={dockerUnavailable}
                dockerMode={snapshot.capabilities.dockerMode}
                dockerComposeProject={snapshot.capabilities.dockerComposeProject}
                onSelectContainer={setSelectedContainerId}
                onSimulateFailure={(id, scenario) => void handleSimulateFailure(id, scenario)}
                onRestartContainer={(id) => void handleRestartContainer(id)}
                onAddContainer={handleAddContainer}
                onRemoveContainer={handleRemoveContainer}
                onViewFullLogs={(id) => {
                  setLogFilterContainerId(id);
                  setActiveTab('logs');
                }}
              />
            )}

            {activeTab === 'logs' && (
              <LogsIncidentsView
                containers={snapshot.containers}
                incidents={snapshot.incidents}
                logs={snapshot.logs}
                initialContainerFilter={logFilterContainerId}
                busyContainerId={busyContainerId}
                actionsEnabled={actionsEnabled}
                onRestartContainer={(id) => void handleRestartContainer(id)}
              />
            )}

            {activeTab === 'alerts' && (
              <AlertsView
                config={snapshot.alertConfig}
                dispatches={snapshot.alertDispatches}
                capabilities={snapshot.capabilities}
                onSaveConfig={handleSaveAlertConfig}
                onSendTest={handleSendTestAlert}
              />
            )}
          </>
        ) : null}
      </main>

      <footer className="border-t border-[#20232B] bg-[#08090B]">
        <div className="mx-auto flex max-w-[1320px] flex-wrap items-center justify-between gap-4 px-5 py-5 text-xs text-[#747E91] sm:px-8">
          <span>Chang’e · Monitoramento Docker &amp; Disponibilidade</span>
          <a
            href="https://chang-e.app/"
            target="_blank"
            rel="noopener noreferrer"
            className="font-mono text-[#AAB2C0] transition-colors hover:text-[#F5F5F7]"
          >
            chang-e.app
          </a>
        </div>
      </footer>
    </div>
  );
}
