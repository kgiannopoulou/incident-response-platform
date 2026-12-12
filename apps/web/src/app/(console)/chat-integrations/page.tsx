"use client";

import { useState } from "react";
import { CHAT_EVENT_LABEL, CHAT_EVENTS, CHAT_PROVIDER_LABEL, type ChatEvent, type ChatIntegrationStatus, type ChatProvider } from "@irp/shared";
import { Button, Card, cx, Empty, ErrorState, inputClass, Loading } from "@/components/ui";
import { API_URL, apiFetch, patch, post } from "@/lib/api";
import { useUser } from "@/lib/auth";
import { timeAgo } from "@/lib/format";
import { useApi } from "@/lib/use-api";

// Chat Integrations: connect Slack workspaces / Discord servers, pick the
// channel each one posts to and which incident events it hears about, and
// link your own chat account so the buttons act as you.

type Integration = {
  id: number;
  public_id: string;
  provider: ChatProvider;
  workspace_id: string;
  workspace_name: string;
  channel_id: string | null;
  channel_name: string | null;
  events: ChatEvent[];
  status: ChatIntegrationStatus;
  status_reason?: string | null;
  enabled: boolean;
  created_at: string;
  installed_by_name: string | null;
  last_delivery: { status: string; event: string; error: string | null; at: string } | null;
  failures_24h: number;
  linked_users: number;
};

type Link = { id: number; provider: ChatProvider; workspace_name: string | null; provider_user_name: string; created_at: string };

type Overview = {
  configured: Record<ChatProvider, boolean>;
  interactionUrls: Record<ChatProvider, string>;
  integrations: Integration[];
  links: Link[];
};

type Delivery = {
  id: number;
  event: string;
  status: "queued" | "sent" | "failed" | "skipped";
  attempts: number;
  last_error: string | null;
  error_code: string | null;
  created_at: string;
  incident_number: number | null;
};

const STATUS_TEXT: Record<ChatIntegrationStatus, { label: string; className: string }> = {
  active: { label: "Connected", className: "bg-emerald-500" },
  needs_reconnect: { label: "Needs reconnect", className: "bg-red-500" },
  channel_unavailable: { label: "Channel unavailable", className: "bg-amber-500" },
};

const DELIVERY_STYLE = { queued: "text-zinc-400", sent: "text-emerald-300", failed: "text-red-300", skipped: "text-zinc-500" };

const PROVIDER_BADGE: Record<ChatProvider, string> = { slack: "bg-[#4A154B] text-white", discord: "bg-[#5865F2] text-white" };

function ProviderBadge({ provider }: { provider: ChatProvider }) {
  return <span className={cx("rounded px-1.5 py-0.5 text-[11px] font-semibold", PROVIDER_BADGE[provider])}>{CHAT_PROVIDER_LABEL[provider]}</span>;
}

function ChannelPicker({ integration, onSaved, onError }: { integration: Integration; onSaved: () => void; onError: (m: string) => void }) {
  const channels = useApi<{ channels: { id: string; name: string; isPrivate: boolean }[] }>(`/chat-integrations/${integration.id}/channels`);
  const [channelId, setChannelId] = useState(integration.channel_id ?? "");
  if (channels.error) return <p className="text-xs text-red-300">Couldn&apos;t list channels: {channels.error}</p>;
  if (channels.loading) return <Loading label="Loading channels…" />;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select className={cx(inputClass, "w-auto")} value={channelId} onChange={(e) => setChannelId(e.target.value)}>
        <option value="">Pick a channel…</option>
        {channels.data!.channels.map((c) => (
          <option key={c.id} value={c.id}>
            {c.isPrivate ? "🔒 " : "#"}
            {c.name}
          </option>
        ))}
      </select>
      <Button
        disabled={!channelId || channelId === integration.channel_id}
        onClick={() => patch(`/chat-integrations/${integration.id}`, { channelId }).then(onSaved, (e) => onError(e.message))}
      >
        Save channel
      </Button>
    </div>
  );
}

function Deliveries({ integrationId }: { integrationId: number }) {
  const deliveries = useApi<{ deliveries: Delivery[] }>(`/chat-integrations/${integrationId}/deliveries`);
  if (deliveries.error) return <ErrorState message={deliveries.error} onRetry={deliveries.reload} />;
  if (deliveries.loading) return <Loading />;
  if (deliveries.data!.deliveries.length === 0) return <Empty>No messages yet. Send a test to check the channel.</Empty>;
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
              <span className={cx("w-16 font-medium", DELIVERY_STYLE[d.status])}>{d.status}</span>
              <code className="text-xs text-zinc-300">{d.event}</code>
              {d.incident_number && <span className="text-xs text-zinc-500">INC-{d.incident_number}</span>}
              <span className="text-xs text-zinc-500">
                {d.attempts} attempt{d.attempts === 1 ? "" : "s"} · {timeAgo(d.created_at)}
                {d.error_code && ` · ${d.error_code}`}
              </span>
            </div>
            {d.last_error && d.status !== "sent" && <p className="mt-0.5 text-xs text-red-300">{d.last_error}</p>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function IntegrationCard({ integration: c, isAdmin, configured, onChange, onError, onReconnect }: {
  integration: Integration;
  isAdmin: boolean;
  configured: boolean;
  onChange: () => void;
  onError: (m: string) => void;
  onReconnect: (p: ChatProvider) => void;
}) {
  const [picking, setPicking] = useState(!c.channel_id);
  const [showDeliveries, setShowDeliveries] = useState(false);
  const status = STATUS_TEXT[c.status];
  const run = (fn: () => Promise<unknown>) => fn().then(onChange, (e) => onError(e.message));
  const toggleEvent = (ev: ChatEvent) => {
    const events = c.events.includes(ev) ? c.events.filter((x) => x !== ev) : [...c.events, ev];
    if (events.length) run(() => patch(`/chat-integrations/${c.id}`, { events }));
  };

  return (
    <Card
      title={
        <span className="flex flex-wrap items-center gap-2">
          <ProviderBadge provider={c.provider} />
          <span className="font-medium">{c.workspace_name || c.workspace_id}</span>
          <span className="flex items-center gap-1.5 text-xs font-normal text-zinc-400">
            <span className={cx("h-2 w-2 rounded-full", c.enabled ? status.className : "bg-zinc-600")} />
            {c.enabled ? status.label : "Paused"}
          </span>
        </span>
      }
      actions={
        isAdmin && (
          <div className="flex shrink-0 gap-2">
            <Button variant="ghost" disabled={!c.channel_id} onClick={() => run(() => post(`/chat-integrations/${c.id}/test`).then(() => setShowDeliveries(true)))}>
              Send test
            </Button>
            <Button variant="ghost" onClick={() => run(() => patch(`/chat-integrations/${c.id}`, { enabled: !c.enabled }))}>
              {c.enabled ? "Pause" : "Resume"}
            </Button>
          </div>
        )
      }
    >
      {c.status !== "active" && c.status_reason && (
        <div className="mb-3 rounded-md border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200">
          {c.status_reason}
          {isAdmin && c.status === "needs_reconnect" && (
            <div className="mt-2">
              <Button disabled={!configured} onClick={() => onReconnect(c.provider)}>
                Reconnect {CHAT_PROVIDER_LABEL[c.provider]}
              </Button>
            </div>
          )}
        </div>
      )}

      <div className="space-y-3 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs uppercase tracking-wide text-zinc-500">Channel</span>
          {c.channel_id ? <span className="font-mono text-zinc-200">#{c.channel_name ?? c.channel_id}</span> : <span className="text-amber-300">none yet — notifications start once you pick one</span>}
          {isAdmin && !picking && (
            <button className="text-xs text-zinc-400 hover:text-white" onClick={() => setPicking(true)}>
              Change
            </button>
          )}
        </div>
        {isAdmin && picking && <ChannelPicker integration={c} onError={onError} onSaved={() => { setPicking(false); onChange(); }} />}

        <fieldset>
          <legend className="mb-1 text-xs uppercase tracking-wide text-zinc-500">Notify on</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {CHAT_EVENTS.map((ev) => (
              <label key={ev} className={cx("flex items-center gap-1.5", isAdmin ? "text-zinc-300" : "text-zinc-500")}>
                <input type="checkbox" disabled={!isAdmin} checked={c.events.includes(ev)} onChange={() => toggleEvent(ev)} />
                {CHAT_EVENT_LABEL[ev]}
              </label>
            ))}
          </div>
        </fieldset>

        <p className="text-xs text-zinc-500">
          Last message:{" "}
          {c.last_delivery ? `${c.last_delivery.status} (${c.last_delivery.event}) ${timeAgo(c.last_delivery.at)}` : "never"}
          {c.failures_24h > 0 && <span className="text-red-300"> · {c.failures_24h} failed in 24 h</span>} · {c.linked_users} linked{" "}
          {c.linked_users === 1 ? "person" : "people"}
          {c.installed_by_name && ` · connected by ${c.installed_by_name} ${timeAgo(c.created_at)}`}
        </p>
      </div>

      {isAdmin && (
        <div className="mt-3 flex flex-wrap gap-3 border-t border-zinc-800 pt-3 text-xs">
          <button className="text-zinc-300 hover:text-white" onClick={() => setShowDeliveries(!showDeliveries)}>
            {showDeliveries ? "Hide messages" : "Recent messages"}
          </button>
          <button
            className="ml-auto text-zinc-500 hover:text-red-300"
            onClick={() => run(() => apiFetch(`/chat-integrations/${c.id}`, { method: "DELETE" }))}
          >
            Disconnect
          </button>
        </div>
      )}
      {showDeliveries && (
        <div className="mt-3">
          <Deliveries integrationId={c.id} />
        </div>
      )}
    </Card>
  );
}

export default function ChatIntegrationsPage() {
  const user = useUser();
  const isAdmin = user?.role === "admin";
  const overview = useApi<Overview>("/chat-integrations");
  const [error, setError] = useState<string | null>(null);

  async function install(provider: ChatProvider) {
    setError(null);
    try {
      const { url } = await post<{ url: string }>(`/chat-integrations/${provider}/install`);
      window.location.assign(url);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const reload = () => {
    setError(null);
    overview.reload();
  };

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-semibold">Chat Integrations</h1>
        <p className="text-sm text-zinc-400">
          Incident alerts in Slack and Discord, with buttons to acknowledge, take the incident or see its details without leaving the chat.
          Every button goes through the same permissions and audit log as the web app.
        </p>
      </div>
      {error && <ErrorState message={error} />}

      {overview.error ? (
        <ErrorState message={overview.error} onRetry={overview.reload} />
      ) : overview.loading ? (
        <Loading />
      ) : (
        <div className="grid gap-5 lg:grid-cols-[1fr_340px]">
          <div className="space-y-4">
            {overview.data!.integrations.length === 0 ? (
              <Card>
                <Empty>
                  No workspace connected yet.{isAdmin ? " Connect Slack or Discord to post incidents to a channel." : " Ask an admin to connect Slack or Discord."}
                </Empty>
              </Card>
            ) : (
              overview.data!.integrations.map((c) => (
                <IntegrationCard key={c.id} integration={c} isAdmin={isAdmin} configured={overview.data!.configured[c.provider]} onChange={reload} onError={setError} onReconnect={install} />
              ))
            )}
          </div>

          <div className="space-y-4">
            {isAdmin && (
              <Card title="Connect a workspace">
                <div className="space-y-3 text-sm">
                  {(["slack", "discord"] as const).map((p) => (
                    <div key={p} className="space-y-1">
                      <Button className="w-full" disabled={!overview.data!.configured[p]} onClick={() => install(p)}>
                        {p === "slack" ? "Add to Slack" : "Add bot to Discord"}
                      </Button>
                      {!overview.data!.configured[p] && (
                        <p className="text-xs text-zinc-500">
                          Not configured on this server: set the {p === "slack" ? "SLACK_*" : "DISCORD_*"} variables and CHAT_CREDENTIALS_KEY (docs/chat-integrations.md).
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              </Card>
            )}

            <Card title="Your chat accounts">
              {overview.data!.links.length === 0 ? (
                <p className="text-sm text-zinc-400">
                  Not linked yet. Click any Fireline button in Slack or Discord and you&apos;ll get a private link that connects that account to you.
                </p>
              ) : (
                <ul className="space-y-2 text-sm">
                  {overview.data!.links.map((l) => (
                    <li key={l.id} className="flex items-center gap-2">
                      <ProviderBadge provider={l.provider} />
                      <span className="text-zinc-200">{l.provider_user_name || "account"}</span>
                      <span className="text-xs text-zinc-500">in {l.workspace_name ?? "a disconnected workspace"}</span>
                      <button
                        className="ml-auto text-xs text-zinc-500 hover:text-red-300"
                        onClick={() => apiFetch(`/chat-integrations/links/${l.id}`, { method: "DELETE" }).then(reload, (e) => setError(e.message))}
                      >
                        Unlink
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            {isAdmin && (
              <Card title="App settings">
                <p className="mb-2 text-xs text-zinc-400">Interaction URLs to enter in the Slack / Discord app configuration:</p>
                <dl className="space-y-2 text-xs">
                  {(["slack", "discord"] as const).map((p) => (
                    <div key={p}>
                      <dt className="text-zinc-500">{CHAT_PROVIDER_LABEL[p]}</dt>
                      <dd>
                        <code className="break-all text-zinc-300">{API_URL + overview.data!.interactionUrls[p]}</code>
                      </dd>
                    </div>
                  ))}
                </dl>
                <p className="mt-3 text-xs text-zinc-500">
                  Requests are verified (Slack signing secret, Discord Ed25519 key), refused when older than 5 minutes and deduplicated by
                  interaction id, so a repeated click never acts twice.
                </p>
              </Card>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
