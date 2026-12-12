import { z } from "zod";
import type { IncidentSeverity, IncidentStatus, ServiceStatus } from "./domain";
import { ulid } from "./ids";

// Public status pages (docs/status-pages.md). Browser-safe: the API, the
// worker and both the admin and the public web pages use these.

// ---------------------------------------------------------------------------
// Public service states
// ---------------------------------------------------------------------------

export const PUBLIC_SERVICE_STATUSES = [
  "operational",
  "under_maintenance",
  "degraded_performance",
  "partial_outage",
  "major_outage",
] as const;
export type PublicServiceStatus = (typeof PUBLIC_SERVICE_STATUSES)[number];

export const PUBLIC_SERVICE_STATUS_LABEL: Record<PublicServiceStatus, string> = {
  operational: "Operational",
  under_maintenance: "Under maintenance",
  degraded_performance: "Degraded performance",
  partial_outage: "Partial outage",
  major_outage: "Major outage",
};

// Worst wins. Maintenance ranks below real problems: an outage during a
// maintenance window is still shown as the outage.
const RANK: Record<PublicServiceStatus, number> = {
  operational: 0,
  under_maintenance: 1,
  degraded_performance: 2,
  partial_outage: 3,
  major_outage: 4,
};

export function worstPublicStatus(statuses: Iterable<PublicServiceStatus>): PublicServiceStatus {
  let worst: PublicServiceStatus = "operational";
  for (const s of statuses) if (RANK[s] > RANK[worst]) worst = s;
  return worst;
}

// The public impact an internal incident implies, from its severity and
// state alone (never its title, alerts or notes):
//   SEV1 -> major outage, SEV2 -> partial outage, SEV3 -> degraded performance,
//   SEV4 -> no customer-visible impact.
// Once mitigated (customer impact stopped, not yet resolved) it is at most
// "degraded performance"; once resolved it has no impact.
export function publicImpactOf(severity: IncidentSeverity, status: IncidentStatus): PublicServiceStatus {
  if (status === "resolved") return "operational";
  const bySeverity: Record<IncidentSeverity, PublicServiceStatus> = {
    sev1: "major_outage",
    sev2: "partial_outage",
    sev3: "degraded_performance",
    sev4: "operational",
  };
  const impact = bySeverity[severity];
  if (status === "mitigated" && RANK[impact] > RANK.degraded_performance) return "degraded_performance";
  return impact;
}

export type ServiceStatusInputs = {
  // Page setting: derive state from open internal incidents.
  autoStatus: boolean;
  // The internal service's own status ("maintenance" is the manual toggle on
  // the Services page) and its open incidents.
  internalStatus: ServiceStatus;
  openIncidents: { severity: IncidentSeverity; status: IncidentStatus }[];
  // Impacts of unresolved incidents published on this page that affect it.
  publishedImpacts: PublicServiceStatus[];
  // A published maintenance window affecting it is under way.
  inMaintenance: boolean;
};

// A public service's current state. Published posts always count; internal
// incidents only when the page has automatic status on.
export function publicServiceStatus(input: ServiceStatusInputs): PublicServiceStatus {
  const candidates: PublicServiceStatus[] = [...input.publishedImpacts];
  if (input.inMaintenance) candidates.push("under_maintenance");
  if (input.autoStatus) {
    if (input.internalStatus === "maintenance") candidates.push("under_maintenance");
    for (const i of input.openIncidents) candidates.push(publicImpactOf(i.severity, i.status));
  }
  return worstPublicStatus(candidates);
}

// Banner at the top of the page.
export function overallStatusText(status: PublicServiceStatus) {
  switch (status) {
    case "operational":
      return "All systems operational";
    case "under_maintenance":
      return "Scheduled maintenance in progress";
    case "degraded_performance":
      return "Some systems are experiencing degraded performance";
    case "partial_outage":
      return "Partial system outage";
    case "major_outage":
      return "Major system outage";
  }
}

// ---------------------------------------------------------------------------
// Public incidents and maintenance
// ---------------------------------------------------------------------------

export const PUBLIC_INCIDENT_STATUSES = ["investigating", "identified", "monitoring", "resolved"] as const;
export type PublicIncidentStatus = (typeof PUBLIC_INCIDENT_STATUSES)[number];
export const MAINTENANCE_STATUSES = ["scheduled", "in_progress", "completed", "cancelled"] as const;
export type MaintenanceStatus = (typeof MAINTENANCE_STATUSES)[number];
export type PublicPostStatus = PublicIncidentStatus | MaintenanceStatus;

export const PUBLIC_POST_STATUS_LABEL: Record<PublicPostStatus, string> = {
  investigating: "Investigating",
  identified: "Identified",
  monitoring: "Monitoring",
  resolved: "Resolved",
  scheduled: "Scheduled",
  in_progress: "In progress",
  completed: "Completed",
  cancelled: "Cancelled",
};

// Suggested wording for each step, prefilled in the composer.
export const PUBLIC_UPDATE_TEMPLATES: Record<PublicPostStatus, string> = {
  investigating: "We are investigating reports of an issue and will post an update as soon as we know more.",
  identified: "We have identified the cause of the issue and are working on a fix.",
  monitoring: "A fix has been applied and we are monitoring the results.",
  resolved: "This incident has been resolved. Thank you for your patience.",
  scheduled: "We will be performing scheduled maintenance during this window.",
  in_progress: "Scheduled maintenance is now in progress.",
  completed: "Scheduled maintenance has been completed.",
  cancelled: "This scheduled maintenance has been cancelled.",
};

export const PUBLIC_IMPACTS = ["degraded_performance", "partial_outage", "major_outage"] as const;
export type PublicImpact = (typeof PUBLIC_IMPACTS)[number];

export const isFinalPostStatus = (status: PublicPostStatus) =>
  status === "resolved" || status === "completed" || status === "cancelled";

export const newStatusPagePostId = () => `spi_${ulid()}`;
export const STATUS_PAGE_POST_ID_PATTERN = /^spi_[0-9A-HJKMNP-TV-Z]{26}$/;

// A maintenance window affects services while it is in progress, or while
// its scheduled window is open and nobody completed or cancelled it.
export function maintenanceActive(
  m: { status: MaintenanceStatus; scheduledStart: Date; scheduledEnd: Date },
  now = new Date()
) {
  if (m.status === "in_progress") return true;
  return m.status === "scheduled" && m.scheduledStart <= now && now < m.scheduledEnd;
}

// What the worker should do with a maintenance window right now.
export function maintenanceTransition(
  m: { status: MaintenanceStatus; scheduledStart: Date; scheduledEnd: Date },
  now = new Date()
): "in_progress" | "completed" | null {
  if ((m.status === "scheduled" || m.status === "in_progress") && now >= m.scheduledEnd) return "completed";
  if (m.status === "scheduled" && now >= m.scheduledStart) return "in_progress";
  return null;
}

// ---------------------------------------------------------------------------
// Request schemas
// ---------------------------------------------------------------------------

export const STATUS_PAGE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]$/;

const pageSlug = z
  .string()
  .trim()
  .toLowerCase()
  .regex(STATUS_PAGE_SLUG_PATTERN, "2–50 lower-case letters, digits and dashes, e.g. acme or acme-cloud");

const httpsUrl = z
  .string()
  .trim()
  .max(500)
  .url()
  .refine((u) => u.startsWith("https://"), "must be an https:// URL");

export const createStatusPageSchema = z.object({
  name: z.string().trim().min(1).max(80),
  slug: pageSlug,
  description: z.string().trim().max(500).default(""),
});

export const updateStatusPageSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    slug: pageSlug,
    description: z.string().trim().max(500),
    supportUrl: httpsUrl.nullable(),
    published: z.boolean(),
    autoStatus: z.boolean(),
    subscriptionsEnabled: z.boolean(),
  })
  .partial();

export const statusPageLogoSchema = z.object({
  // data:image/png;base64,... (PNG, JPEG or WebP; at most 64 KB decoded)
  dataUrl: z.string().max(100_000),
});

export const statusPageServicesSchema = z.object({
  services: z
    .array(
      z.object({
        serviceId: z.number().int().positive(),
        displayName: z.string().trim().min(1).max(80),
        description: z.string().trim().max(200).default(""),
      })
    )
    .max(100),
});

const message = z.string().trim().min(1).max(5000);
// Public services of the page (status_page_services ids) the post affects.
const affected = z.array(z.number().int().positive()).max(100);

export const publishIncidentSchema = z.object({
  // Internal incident this post is about (INC-number). Optional: a post can
  // also be written without one.
  incidentNumber: z.number().int().positive().optional(),
  title: z.string().trim().min(1).max(200),
  impact: z.enum(PUBLIC_IMPACTS),
  status: z.enum(PUBLIC_INCIDENT_STATUSES).default("investigating"),
  message,
  serviceIds: affected.min(1, "choose at least one affected service"),
  notify: z.boolean().default(true),
});

export const scheduleMaintenanceSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    message,
    scheduledStart: z.coerce.date(),
    scheduledEnd: z.coerce.date(),
    serviceIds: affected.min(1, "choose at least one affected service"),
    notify: z.boolean().default(true),
  })
  .refine((m) => m.scheduledEnd > m.scheduledStart, { message: "the window must end after it starts", path: ["scheduledEnd"] });

export const postUpdateSchema = z.object({
  status: z.enum([...PUBLIC_INCIDENT_STATUSES, ...MAINTENANCE_STATUSES]),
  message,
  // Incidents only: change the impact with this update.
  impact: z.enum(PUBLIC_IMPACTS).optional(),
  notify: z.boolean().default(true),
});

export const editPostSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    serviceIds: affected.min(1),
  })
  .partial();

export const subscribeSchema = z.object({
  email: z.string().trim().toLowerCase().max(254).email(),
});

export const subscriberTokenSchema = z.object({ token: z.string().min(10).max(500) });

// ---------------------------------------------------------------------------
// Logos
// ---------------------------------------------------------------------------

export const STATUS_PAGE_LOGO_MAX_BYTES = 65_536;
export type StatusPageLogoType = "image/png" | "image/jpeg" | "image/webp";

// Identifies a raster image by its magic bytes, regardless of what the
// upload claims to be. SVG (which can carry script) and anything else is null.
export function sniffLogoType(bytes: Uint8Array): StatusPageLogoType | null {
  const starts = (...sig: number[]) => sig.every((b, i) => bytes[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Public API shapes (what /api/public/status returns; nothing else leaves)
// ---------------------------------------------------------------------------

export type PublicStatusUpdate = { status: PublicPostStatus; message: string; createdAt: string };

export type PublicStatusPost = {
  id: string; // spi_...
  kind: "incident" | "maintenance";
  title: string;
  impact: PublicImpact | "under_maintenance";
  status: PublicPostStatus;
  startedAt: string;
  resolvedAt: string | null;
  scheduledStart: string | null;
  scheduledEnd: string | null;
  affectedServices: string[];
  updates: PublicStatusUpdate[]; // newest first
};

export type PublicStatusDay = { date: string; status: PublicServiceStatus };

export type PublicStatusService = {
  name: string;
  description: string;
  status: PublicServiceStatus;
  // Last 90 days, oldest first: the worst published impact of each day.
  days: PublicStatusDay[];
  // Share of the 90 days without a published partial or major outage.
  uptimePercent: number;
};

export type PublicStatusPage = {
  page: {
    name: string;
    slug: string;
    description: string;
    logo: string | null; // data: URL
    supportUrl: string | null;
    subscriptionsEnabled: boolean;
  };
  status: { indicator: PublicServiceStatus; description: string };
  services: PublicStatusService[];
  activeIncidents: PublicStatusPost[];
  maintenance: PublicStatusPost[]; // in progress and upcoming
  generatedAt: string;
};

// Calendar days (UTC) between `from` and `to`, oldest first.
export function utcDays(to: Date, count: number) {
  const end = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  return Array.from({ length: count }, (_, i) => new Date(end - (count - 1 - i) * 86_400_000).toISOString().slice(0, 10));
}

// Per-day worst impact and uptime share of one service over the last
// `count` days, from published posts only (an internal incident that was
// never published leaves no mark on the history).
export function serviceHistory(
  posts: { impact: PublicServiceStatus; from: Date; to: Date | null }[],
  now = new Date(),
  count = 90
): { days: PublicStatusDay[]; uptimePercent: number } {
  const dates = utcDays(now, count);
  const windowStart = Date.parse(`${dates[0]}T00:00:00Z`);
  const windowEnd = now.getTime();
  const days = dates.map((date) => {
    const dayStart = Date.parse(`${date}T00:00:00Z`);
    const dayEnd = dayStart + 86_400_000;
    const hits = posts.filter((p) => p.from.getTime() < dayEnd && (p.to?.getTime() ?? windowEnd) > dayStart).map((p) => p.impact);
    return { date, status: worstPublicStatus(hits) };
  });
  // Merge partial / major outage intervals, so overlapping posts aren't counted twice.
  const outages = posts
    .filter((p) => p.impact === "partial_outage" || p.impact === "major_outage")
    .map((p) => [Math.max(p.from.getTime(), windowStart), Math.min(p.to?.getTime() ?? windowEnd, windowEnd)] as const)
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let down = 0;
  let cursor = windowStart;
  for (const [a, b] of outages) {
    const start = Math.max(a, cursor);
    if (b > start) {
      down += b - start;
      cursor = b;
    }
  }
  const total = windowEnd - windowStart;
  const uptimePercent = total > 0 ? Math.round(((total - down) / total) * 10_000) / 100 : 100;
  return { days, uptimePercent };
}

// ---------------------------------------------------------------------------
// Subscriber emails
// ---------------------------------------------------------------------------

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

// Strips CR/LF so a title can't inject headers into the subject line.
const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").trim();

export const statusPageUrl = (webOrigin: string, slug: string) => `${webOrigin.replace(/\/$/, "")}/status/${slug}`;

export function renderSubscriberConfirmEmail(input: { pageName: string; pageUrl: string; confirmUrl: string }) {
  const name = oneLine(input.pageName);
  const subject = `Confirm your subscription to ${name} status updates`;
  const text = [
    `Someone (hopefully you) asked to receive status updates from ${name} at this address.`,
    "",
    `Confirm: ${input.confirmUrl}`,
    "",
    "If this wasn't you, ignore this email: you won't be subscribed.",
    "",
    `${name} status: ${input.pageUrl}`,
  ].join("\n");
  const html = `<div style="font-family:system-ui,sans-serif;max-width:560px">
<p>Someone (hopefully you) asked to receive status updates from <strong>${escapeHtml(name)}</strong> at this address.</p>
<p><a href="${escapeHtml(input.confirmUrl)}" style="display:inline-block;background:#18181b;color:#fff;padding:8px 14px;border-radius:6px;text-decoration:none">Confirm subscription</a></p>
<p style="font-size:13px;color:#666">If this wasn't you, ignore this email: you won't be subscribed.</p>
<p style="font-size:12px;color:#888"><a href="${escapeHtml(input.pageUrl)}">${escapeHtml(name)} status</a></p>
</div>`;
  return { subject, text, html };
}

export function renderSubscriberUpdateEmail(input: {
  pageName: string;
  pageUrl: string;
  postUrl: string;
  unsubscribeUrl: string;
  post: { kind: "incident" | "maintenance"; title: string; scheduledStart: Date | null; scheduledEnd: Date | null; affectedServices: string[] };
  update: { status: PublicPostStatus; message: string; createdAt: Date };
}) {
  const name = oneLine(input.pageName);
  const label = PUBLIC_POST_STATUS_LABEL[input.update.status];
  const prefix = input.post.kind === "maintenance" ? "Maintenance" : "Incident";
  const subject = `[${name}] ${prefix} ${label.toLowerCase()}: ${oneLine(input.post.title)}`;
  const window =
    input.post.kind === "maintenance" && input.post.scheduledStart && input.post.scheduledEnd
      ? `${input.post.scheduledStart.toISOString().replace("T", " ").slice(0, 16)} – ${input.post.scheduledEnd.toISOString().replace("T", " ").slice(0, 16)} UTC`
      : null;
  const affected = input.post.affectedServices.join(", ");
  const text = [
    `${label}: ${input.post.title}`,
    "",
    input.update.message,
    "",
    ...(window ? [`Window: ${window}`] : []),
    ...(affected ? [`Affected: ${affected}`] : []),
    `Details: ${input.postUrl}`,
    "",
    `You are receiving this because you subscribed to ${name} status updates.`,
    `Unsubscribe: ${input.unsubscribeUrl}`,
  ].join("\n");
  const html = `<div style="font-family:system-ui,sans-serif;max-width:560px">
<p style="font-size:13px;color:#666;margin:0">${escapeHtml(name)} · ${escapeHtml(prefix)}</p>
<p style="font-size:18px;margin:8px 0 16px"><strong>${escapeHtml(label)}</strong> — ${escapeHtml(input.post.title)}</p>
<p style="white-space:pre-wrap;font-size:15px">${escapeHtml(input.update.message)}</p>
<table style="font-size:14px;border-collapse:collapse">
${window ? `<tr><td style="color:#666;padding-right:12px">Window</td><td>${escapeHtml(window)}</td></tr>` : ""}
${affected ? `<tr><td style="color:#666;padding-right:12px">Affected</td><td>${escapeHtml(affected)}</td></tr>` : ""}
</table>
<p><a href="${escapeHtml(input.postUrl)}">View on the status page</a></p>
<p style="font-size:12px;color:#888">You are receiving this because you subscribed to ${escapeHtml(name)} status updates.
<a href="${escapeHtml(input.unsubscribeUrl)}">Unsubscribe</a></p>
</div>`;
  return { subject, text, html };
}

// Purposes of the HMAC tokens in subscriber links (signToken in "@irp/shared/crypto").
export const SUBSCRIBER_CONFIRM_PURPOSE = "status-subscriber-confirm";
export const SUBSCRIBER_UNSUBSCRIBE_PURPOSE = "status-subscriber-unsubscribe";
export const SUBSCRIBER_CONFIRM_TTL_SECONDS = 7 * 24 * 3600;
// Unsubscribe links stay valid for as long as emails are kept around.
export const SUBSCRIBER_UNSUBSCRIBE_TTL_SECONDS = 5 * 365 * 24 * 3600;
