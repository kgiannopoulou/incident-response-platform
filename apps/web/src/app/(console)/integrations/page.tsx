"use client";

import { useState, type FormEvent } from "react";
import {
  ALERT_SEVERITIES,
  INTEGRATION_AUTH,
  INTEGRATION_PROVIDER_LABEL,
  INTEGRATION_PROVIDERS,
  type AlertSeverity,
  type IntegrationDeliveryOutcome,
  type IntegrationProvider,
} from "@irp/shared";
import { Button, Card, cx, Empty, ErrorState, inputClass, Loading } from "@/components/ui";
import { API_URL, apiFetch, patch, post, put } from "@/lib/api";
import { useUser } from "@/lib/auth";
import { timeAgo } from "@/lib/format";
import { useApi } from "@/lib/use-api";

type Integration = {
  id: number;
  public_id: string;
  provider: IntegrationProvider;
  name: string;
  service_id: number;
  service_name: string;
  service_slug: string;
  route_by_service: boolean;
  default_severity: AlertSeverity;
  config: { branches?: string[]; workflows?: string[] };
  enabled: boolean;
  created_at: string;
  secret_rotated_at: string | null;
  secret_hint: string;
  webhook_path: string;
  last_delivery: { outcome: IntegrationDeliveryOutcome; httpStatus: number; event: string; message: string; at: string } | null;
  failures_24h: number;
  alerts_24h: number;
};

type DeliveryResult = {
  deduplicationKey: string;
  action: "trigger" | "resolve";
  service: string;
  decision?: string;
  incidentNumber?: number | null;
  replayed?: boolean;
  title?: string;
};

type Delivery = {
  id: number;
  delivery_id: string | null;
  event: string;
  outcome: IntegrationDeliveryOutcome;
  http_status: number;
  message: string;
  results: DeliveryResult[];
  duration_ms: number | null;
  received_at: string;
};

type Service = { id: number; name: string; slug: string };

const OUTCOME_STYLE: Record<IntegrationDeliveryOutcome, string> = {
  accepted: "text-emerald-300",
  ignored: "text-zinc-400",
  test: "text-sky-300",
  rejected: "text-amber-300",
  failed: "text-red-300",
};

const PROVIDER_MARK: Record<IntegrationProvider, { short: string; style: string }> = {
  prometheus: { short: "PR", style: "bg-orange-600/20 text-orange-300 ring-orange-500/40" },
  grafana: { short: "GF", style: "bg-amber-500/20 text-amber-200 ring-amber-500/40" },
  sentry: { short: "SE", style: "bg-violet-600/20 text-violet-300 ring-violet-500/40" },
  github: { short: "GH", style: "bg-zinc-700/60 text-zinc-100 ring-zinc-500/40" },
};

const webhookUrl = (i: Pick<Integration, "webhook_path">) => `${API_URL}${i.webhook_path}`;

// Where to paste the URL and secret, per provider.
function setupSteps(provider: IntegrationProvider, url: string, secret: string) {
  switch (provider) {
    case "prometheus":
      return {
        intro: "Add a receiver to alertmanager.yml and route the alerts you want paged to it:",
        code: `receivers:
  - name: fireline
    webhook_configs:
      - url: ${url}
        send_resolved: true
        http_config:
          authorization:
            type: Bearer
            credentials: ${secret}`,
      };
    case "grafana":
      return {
        intro: "Alerting → Contact points → New → Webhook. Use the HMAC signature option (recommended) or the Authorization header:",
        code: `URL:                   ${url}
HMAC signature secret: ${secret}
HMAC signature header: X-Grafana-Alerting-Signature
Timestamp header:      X-Grafana-Alerting-Timestamp
# or, instead of HMAC:
Authorization header:  Bearer ${secret}`,
      };
    case "sentry":
      return {
        intro:
          "Settings → Developer Settings → New Internal Integration. Sentry generates the signing secret: copy its Client Secret and use \"Set secret\" below. Then add \"Send a notification via <your integration>\" to your alert rules.",
        code: `Webhook URL:          ${url}
Alert Rule Action:    on
Permissions:          Issue & Event → Read
Webhooks:             issue, error
Client Secret:        (paste into Fireline → Set secret)`,
      };
    case "github":
      return {
        intro: "Repository (or organization) → Settings → Webhooks → Add webhook:",
        code: `Payload URL:   ${url}
Content type:  application/json
Secret:        ${secret}
Events:        Let me select individual events → Workflow runs`,
      };
  }
}

function SetupPanel({ integration, secret, onDone }: { integration: Integration; secret: string | null; onDone?: () => void }) {
  const url = webhookUrl(integration);
  const steps = setupSteps(integration.provider, url, secret ?? `<secret ending …${integration.secret_hint}>`);
  return (
    <div className={cx("rounded-md border p-4 text-sm", secret ? "border-amber-500/40 bg-amber-500/10" : "border-zinc-800 bg-zinc-950/40")}>
      {secret && (
        <>
          <p className="font-medium text-amber-200">Secret — shown once</p>
          <code className="mt-2 block break-all rounded bg-zinc-950 px-2 py-1.5 font-mono text-amber-100">{secret}</code>
        </>
      )}
      <p className={cx("text-zinc-300", secret && "mt-3")}>{steps.intro}</p>
      <pre className="mt-2 overflow-x-auto rounded bg-zinc-950 p-3 text-xs text-zinc-300">{steps.code}</pre>
      <p className="mt-2 text-xs text-zinc-500">Authentication: {INTEGRATION_AUTH[integration.provider]}</p>
      <div className="mt-3 flex gap-2">
        <Button variant="ghost" onClick={() => navigator.clipboard?.writeText(url)}>
          Copy URL
        </Button>
        {secret && (
          <>
            <Button variant="ghost" onClick={() => navigator.clipboard?.writeText(secret)}>
              Copy secret
            </Button>
            <Button onClick={onDone}>I&apos;ve stored it</Button>
          </>
        )}
      </div>
    </div>
  );
}

function ResultLine({ r }: { r: DeliveryResult }) {
  return (
    <li className="flex flex-wrap gap-x-2 text-xs text-zinc-400">
      <span className={r.action === "resolve" ? "text-emerald-300" : "text-zinc-200"}>{r.action}</span>
      <code className="text-zinc-500">{r.deduplicationKey}</code>
      <span>→ {r.service}</span>
      {r.decision && <span className="text-zinc-300">{r.decision.replace("_", " ")}</span>}
      {r.incidentNumber && (
        <a className="text-sky-300 hover:underline" href={`/incidents/${r.incidentNumber}`}>
          INC-{r.incidentNumber}
        </a>
      )}
      {r.replayed && <span className="text-zinc-500">(replayed)</span>}
      {r.title && <span className="truncate text-zinc-300">“{r.title}”</span>}
    </li>
  );
}

function Deliveries({ integrationId }: { integrationId: number }) {
  const deliveries = useApi<{ deliveries: Delivery[] }>(`/admin/integrations/${integrationId}/deliveries`);
  if (deliveries.error) return <ErrorState message={deliveries.error} onRetry={deliveries.reload} />;
  if (deliveries.loading) return <Loading />;
  if (deliveries.data!.deliveries.length === 0) return <Empty>Nothing received yet. Send a test, or trigger an alert in the provider.</Empty>;
  return (
    <div className="space-y-2">
      <div className="flex justify-end">
        <button className="text-xs text-zinc-400 hover:text-zinc-100" onClick={deliveries.reload}>
          Refresh
        </button>
      </div>
      <ul className="divide-y divide-zinc-800 text-sm">
        {deliveries.data!.deliveries.map((d) => (
          <li key={d.id} className="py-2">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className={cx("w-16 font-medium", OUTCOME_STYLE[d.outcome])}>{d.outcome}</span>
              <code className="text-xs text-zinc-300">{d.event}</code>
              <span className="text-xs text-zinc-500">
                HTTP {d.http_status}
                {d.duration_ms !== null && ` · ${d.duration_ms} ms`} · {timeAgo(d.received_at)}
              </span>
              {d.delivery_id && <code className="ml-auto truncate text-[11px] text-zinc-600">{d.delivery_id}</code>}
            </div>
            {d.message && <p className={cx("mt-0.5 text-xs", d.outcome === "rejected" || d.outcome === "failed" ? OUTCOME_STYLE[d.outcome] : "text-zinc-400")}>{d.message}</p>}
            {d.results.length > 0 && (
              <ul className="mt-1 space-y-0.5">
                {d.results.map((r, i) => (
                  <ResultLine key={i} r={r} />
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function LastDelivery({ d }: { d: Integration["last_delivery"] }) {
  if (!d) return <span>never</span>;
  return (
    <span>
      <span className={OUTCOME_STYLE[d.outcome]}>{d.outcome}</span> <code className="text-zinc-400">{d.event}</code> (HTTP {d.httpStatus}) {timeAgo(d.at)}
      {d.message && <span className="block text-zinc-500">{d.message}</span>}
    </span>
  );
}

function SettingsForm({ integration, services, onSave }: { integration: Integration; services: Service[]; onSave: (body: Record<string, unknown>) => Promise<void> }) {
  const [name, setName] = useState(integration.name);
  const [serviceId, setServiceId] = useState(integration.service_id);
  const [routeByService, setRouteByService] = useState(integration.route_by_service);
  const [severity, setSeverity] = useState(integration.default_severity);
  const [branches, setBranches] = useState((integration.config.branches ?? []).join(", "));
  const [workflows, setWorkflows] = useState((integration.config.workflows ?? []).join(", "));
  const list = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

  return (
    <form
      className="grid gap-3 sm:grid-cols-2"
      onSubmit={(e) => {
        e.preventDefault();
        void onSave({
          name,
          serviceId,
          routeByService,
          defaultSeverity: severity,
          ...(integration.provider === "github" ? { config: { branches: list(branches), workflows: list(workflows) } } : {}),
        });
      }}
    >
      <label className="text-xs text-zinc-400">
        Name
        <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} required />
      </label>
      <label className="text-xs text-zinc-400">
        Service
        <select className={inputClass} value={serviceId} onChange={(e) => setServiceId(Number(e.target.value))}>
          {services.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      <label className="text-xs text-zinc-400">
        Severity when the provider sends none
        <select className={inputClass} value={severity} onChange={(e) => setSeverity(e.target.value as AlertSeverity)}>
          {ALERT_SEVERITIES.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </label>
      <label className="flex items-center gap-2 self-end pb-2 text-xs text-zinc-300">
        <input type="checkbox" checked={routeByService} onChange={(e) => setRouteByService(e.target.checked)} />
        Route by the service the alert names
      </label>
      {integration.provider === "github" && (
        <>
          <label className="text-xs text-zinc-400">
            Branches (comma-separated; empty = default branch)
            <input className={inputClass} value={branches} onChange={(e) => setBranches(e.target.value)} placeholder="main, release" />
          </label>
          <label className="text-xs text-zinc-400">
            Workflows (empty = all)
            <input className={inputClass} value={workflows} onChange={(e) => setWorkflows(e.target.value)} placeholder="Deploy, CI" />
          </label>
        </>
      )}
      <div className="sm:col-span-2">
        <Button type="submit">Save settings</Button>
      </div>
    </form>
  );
}

function SecretForm({ onSave }: { onSave: (secret: string) => Promise<void> }) {
  const [secret, setSecret] = useState("");
  return (
    <form
      className="flex gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void onSave(secret).then(() => setSecret(""));
      }}
    >
      <input className={inputClass} type="password" placeholder="Paste the provider's secret (16+ characters)" value={secret} onChange={(e) => setSecret(e.target.value)} minLength={16} required />
      <Button type="submit">Set</Button>
    </form>
  );
}

type Panel = "setup" | "deliveries" | "settings" | "secret";

export default function IntegrationsPage() {
  const user = useUser();
  const isAdmin = user?.role === "admin";
  const integrations = useApi<{ integrations: Integration[] }>(isAdmin ? "/admin/integrations" : null, (e) => e.type === "alert.received");
  const services = useApi<{ services: Service[] }>(isAdmin ? "/services" : null);
  const [error, setError] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<{ id: number; secret: string } | null>(null);
  const [open, setOpen] = useState<{ id: number; panel: Panel } | null>(null);
  const [testResult, setTestResult] = useState<{ id: number; ok: boolean; message: string; alerts: DeliveryResult[] } | null>(null);

  const [provider, setProvider] = useState<IntegrationProvider>("prometheus");
  const [name, setName] = useState("");
  const [serviceId, setServiceId] = useState<number | "">("");

  async function run(fn: () => Promise<unknown>) {
    setError(null);
    try {
      await fn();
      integrations.reload();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function create(e: FormEvent) {
    e.preventDefault();
    await run(async () => {
      const res = await post<{ integration: Integration; secret: string }>("/admin/integrations", {
        provider,
        name: name || INTEGRATION_PROVIDER_LABEL[provider],
        serviceId: Number(serviceId || services.data?.services[0]?.id),
      });
      setRevealed({ id: res.integration.id, secret: res.secret });
      setName("");
    });
  }

  const toggle = (id: number, panel: Panel) => setOpen(open?.id === id && open.panel === panel ? null : { id, panel });

  if (user && !isAdmin) return <ErrorState message="Integrations are managed by admins." />;
  const serviceList = services.data?.services ?? [];

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-semibold">Integrations</h1>
        <p className="text-sm text-zinc-400">
          Connect your monitoring tools: their alerts are verified, converted to Fireline alerts and go through the same deduplication, rules and escalation as
          everything else.
        </p>
      </div>
      {error && <ErrorState message={error} />}

      <div className="grid gap-5 lg:grid-cols-[1fr_340px]">
        <div className="space-y-4">
          {integrations.error ? (
            <ErrorState message={integrations.error} onRetry={integrations.reload} />
          ) : integrations.loading ? (
            <Loading />
          ) : integrations.data!.integrations.length === 0 ? (
            <Card>
              <Empty>No integrations yet. Connect Prometheus, Grafana, Sentry or GitHub Actions to turn their alerts into incidents.</Empty>
            </Card>
          ) : (
            integrations.data!.integrations.map((i) => (
              <Card
                key={i.id}
                title={
                  <span className="flex items-center gap-2">
                    <span className={cx("grid h-6 w-7 place-items-center rounded text-[10px] font-bold ring-1", PROVIDER_MARK[i.provider].style)}>{PROVIDER_MARK[i.provider].short}</span>
                    <span>{i.name}</span>
                    <span className="text-xs font-normal text-zinc-500">{INTEGRATION_PROVIDER_LABEL[i.provider]}</span>
                  </span>
                }
                actions={
                  <div className="flex shrink-0 items-center gap-2">
                    <span className={cx("flex items-center gap-1.5 text-xs", i.enabled ? "text-emerald-300" : "text-zinc-500")}>
                      <span className={cx("h-2 w-2 rounded-full", i.enabled ? "bg-emerald-500" : "bg-zinc-600")} />
                      {i.enabled ? "Enabled" : "Disabled"}
                    </span>
                    <Button
                      variant="ghost"
                      onClick={() =>
                        run(async () => {
                          const res = await post<{ ok: boolean; message: string; alerts: DeliveryResult[] }>(`/admin/integrations/${i.id}/test`);
                          setTestResult({ id: i.id, ...res });
                        })
                      }
                    >
                      Send test
                    </Button>
                    <Button variant="ghost" onClick={() => run(() => patch(`/admin/integrations/${i.id}`, { enabled: !i.enabled }))}>
                      {i.enabled ? "Disable" : "Enable"}
                    </Button>
                  </div>
                }
              >
                <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
                  <div>
                    <dt className="text-xs uppercase tracking-wide text-zinc-500">Service</dt>
                    <dd className="text-zinc-200">
                      {i.service_name}
                      {i.route_by_service && <span className="text-xs text-zinc-500"> · routes by alert&apos;s service</span>}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs uppercase tracking-wide text-zinc-500">Last 24 h</dt>
                    <dd className="text-zinc-200">
                      {i.alerts_24h} alert{i.alerts_24h === 1 ? "" : "s"}
                      {i.failures_24h > 0 && <span className="text-red-300"> · {i.failures_24h} rejected/failed</span>}
                    </dd>
                  </div>
                  <div className="sm:col-span-2">
                    <dt className="text-xs uppercase tracking-wide text-zinc-500">Webhook URL</dt>
                    <dd className="break-all font-mono text-xs text-zinc-300">{webhookUrl(i)}</dd>
                  </div>
                  <div className="sm:col-span-2">
                    <dt className="text-xs uppercase tracking-wide text-zinc-500">Last delivery</dt>
                    <dd className="text-xs text-zinc-300">
                      <LastDelivery d={i.last_delivery} />
                    </dd>
                  </div>
                </dl>

                {testResult?.id === i.id && (
                  <div className={cx("mt-3 rounded-md border p-3 text-xs", testResult.ok ? "border-sky-500/40 bg-sky-500/10" : "border-red-500/40 bg-red-500/10")}>
                    <p className={testResult.ok ? "text-sky-200" : "text-red-200"}>{testResult.message}</p>
                    <ul className="mt-1 space-y-0.5">
                      {testResult.alerts.map((r, n) => (
                        <ResultLine key={n} r={r} />
                      ))}
                    </ul>
                  </div>
                )}
                {revealed?.id === i.id && (
                  <div className="mt-3">
                    <SetupPanel integration={i} secret={revealed.secret} onDone={() => setRevealed(null)} />
                  </div>
                )}

                <div className="mt-3 flex flex-wrap gap-3 border-t border-zinc-800 pt-3 text-xs">
                  {(["setup", "deliveries", "settings", "secret"] as const).map((panel) => (
                    <button
                      key={panel}
                      className={cx("hover:text-white", open?.id === i.id && open.panel === panel ? "text-white" : "text-zinc-400")}
                      onClick={() => toggle(i.id, panel)}
                    >
                      {{ setup: "Setup instructions", deliveries: "Recent deliveries", settings: "Settings", secret: "Set secret" }[panel]}
                    </button>
                  ))}
                  <button
                    className="text-zinc-400 hover:text-white"
                    onClick={() => run(async () => setRevealed({ id: i.id, secret: (await post<{ secret: string }>(`/admin/integrations/${i.id}/rotate-secret`)).secret }))}
                  >
                    Generate new secret
                  </button>
                  <button className="ml-auto text-zinc-500 hover:text-red-300" onClick={() => run(() => apiFetch(`/admin/integrations/${i.id}`, { method: "DELETE" }))}>
                    Delete
                  </button>
                </div>
                {open?.id === i.id && (
                  <div className="mt-3">
                    {open.panel === "setup" && <SetupPanel integration={i} secret={null} />}
                    {open.panel === "deliveries" && <Deliveries integrationId={i.id} />}
                    {open.panel === "settings" && (
                      <SettingsForm integration={i} services={serviceList} onSave={(body) => run(() => patch(`/admin/integrations/${i.id}`, body))} />
                    )}
                    {open.panel === "secret" && (
                      <div className="space-y-2">
                        <p className="text-xs text-zinc-400">
                          {i.provider === "sentry"
                            ? "Paste the Client Secret of your Sentry internal integration — Sentry signs every webhook with it."
                            : "Use your own secret instead of a generated one (e.g. one already configured in the provider)."}{" "}
                          Current secret ends in <code>…{i.secret_hint}</code>.
                        </p>
                        <SecretForm onSave={(secret) => run(() => put(`/admin/integrations/${i.id}/secret`, { secret }).then(() => setOpen(null)))} />
                      </div>
                    )}
                  </div>
                )}
              </Card>
            ))
          )}
        </div>

        <div className="space-y-4">
          <Card title="Connect a provider">
            <form onSubmit={create} className="space-y-3">
              <div className="grid grid-cols-2 gap-2">
                {INTEGRATION_PROVIDERS.map((p) => (
                  <button
                    type="button"
                    key={p}
                    onClick={() => setProvider(p)}
                    className={cx(
                      "flex items-center gap-2 rounded-md border px-2 py-2 text-left text-xs",
                      provider === p ? "border-zinc-400 bg-zinc-800 text-white" : "border-zinc-800 text-zinc-400 hover:border-zinc-600"
                    )}
                  >
                    <span className={cx("grid h-5 w-6 place-items-center rounded text-[9px] font-bold ring-1", PROVIDER_MARK[p].style)}>{PROVIDER_MARK[p].short}</span>
                    {INTEGRATION_PROVIDER_LABEL[p]}
                  </button>
                ))}
              </div>
              <input className={inputClass} placeholder={`Name, e.g. ${INTEGRATION_PROVIDER_LABEL[provider]} (prod)`} value={name} onChange={(e) => setName(e.target.value)} />
              <select className={inputClass} value={serviceId} onChange={(e) => setServiceId(Number(e.target.value))} required={!serviceList.length}>
                {serviceList.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
              <p className="text-xs text-zinc-500">{INTEGRATION_AUTH[provider]}</p>
              <Button type="submit" disabled={!serviceList.length}>
                Connect
              </Button>
            </form>
          </Card>
          <Card title="How alerts flow">
            <ol className="list-decimal space-y-1 pl-4 text-xs text-zinc-400">
              <li>The provider POSTs its own format to the integration&apos;s URL.</li>
              <li>Fireline checks the secret or HMAC signature; bad ones get 401.</li>
              <li>The payload is converted into Fireline&apos;s alert format: service, title, severity, source, deduplication key, metadata.</li>
              <li>Each alert goes through normal ingestion — grouped by key, rules, maintenance, escalation.</li>
              <li>Resolutions in the provider resolve the matching alerts (and the incident, with auto-resolve).</li>
            </ol>
          </Card>
        </div>
      </div>
    </div>
  );
}
