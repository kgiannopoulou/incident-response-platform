import { describe, expect, it } from "vitest";
import {
  createStatusPageSchema,
  maintenanceActive,
  maintenanceTransition,
  publicImpactOf,
  publicServiceStatus,
  renderSubscriberUpdateEmail,
  scheduleMaintenanceSchema,
  serviceHistory,
  sniffLogoType,
  updateStatusPageSchema,
  utcDays,
  worstPublicStatus,
} from "../src";

describe("public service state", () => {
  it("maps severity and incident state to a public impact", () => {
    expect(publicImpactOf("sev1", "triggered")).toBe("major_outage");
    expect(publicImpactOf("sev1", "investigating")).toBe("major_outage");
    expect(publicImpactOf("sev2", "acknowledged")).toBe("partial_outage");
    expect(publicImpactOf("sev3", "triggered")).toBe("degraded_performance");
    expect(publicImpactOf("sev4", "triggered")).toBe("operational");
    // Mitigated: impact stopped, at most degraded.
    expect(publicImpactOf("sev1", "mitigated")).toBe("degraded_performance");
    expect(publicImpactOf("sev3", "mitigated")).toBe("degraded_performance");
    expect(publicImpactOf("sev1", "resolved")).toBe("operational");
  });

  it("takes the worst state, with maintenance below any real problem", () => {
    expect(worstPublicStatus([])).toBe("operational");
    expect(worstPublicStatus(["under_maintenance", "degraded_performance"])).toBe("degraded_performance");
    expect(worstPublicStatus(["operational", "under_maintenance"])).toBe("under_maintenance");
    expect(worstPublicStatus(["partial_outage", "major_outage", "degraded_performance"])).toBe("major_outage");
  });

  it("counts internal incidents only with automatic status, published posts always", () => {
    const base = { internalStatus: "operational" as const, openIncidents: [{ severity: "sev1" as const, status: "triggered" as const }], publishedImpacts: [], inMaintenance: false };
    expect(publicServiceStatus({ ...base, autoStatus: true })).toBe("major_outage");
    expect(publicServiceStatus({ ...base, autoStatus: false })).toBe("operational");
    expect(publicServiceStatus({ ...base, autoStatus: false, publishedImpacts: ["partial_outage"] })).toBe("partial_outage");
    expect(publicServiceStatus({ ...base, autoStatus: false, inMaintenance: true })).toBe("under_maintenance");
    expect(publicServiceStatus({ ...base, openIncidents: [], autoStatus: true, internalStatus: "maintenance" })).toBe("under_maintenance");
    expect(publicServiceStatus({ ...base, openIncidents: [], autoStatus: false, internalStatus: "maintenance" })).toBe("operational");
  });
});

describe("maintenance windows", () => {
  const start = new Date("2026-12-12T10:00:00Z");
  const end = new Date("2026-12-12T12:00:00Z");
  const at = (iso: string) => new Date(iso);

  it("is active while in progress or inside its open window", () => {
    expect(maintenanceActive({ status: "scheduled", scheduledStart: start, scheduledEnd: end }, at("2026-12-12T09:59:00Z"))).toBe(false);
    expect(maintenanceActive({ status: "scheduled", scheduledStart: start, scheduledEnd: end }, at("2026-12-12T11:00:00Z"))).toBe(true);
    expect(maintenanceActive({ status: "scheduled", scheduledStart: start, scheduledEnd: end }, at("2026-12-12T12:00:00Z"))).toBe(false);
    expect(maintenanceActive({ status: "in_progress", scheduledStart: start, scheduledEnd: end }, at("2026-12-12T13:00:00Z"))).toBe(true);
    expect(maintenanceActive({ status: "cancelled", scheduledStart: start, scheduledEnd: end }, at("2026-12-12T11:00:00Z"))).toBe(false);
  });

  it("knows when to start and complete", () => {
    const m = (status: "scheduled" | "in_progress" | "completed") => ({ status, scheduledStart: start, scheduledEnd: end });
    expect(maintenanceTransition(m("scheduled"), at("2026-12-12T09:00:00Z"))).toBeNull();
    expect(maintenanceTransition(m("scheduled"), at("2026-12-12T10:00:00Z"))).toBe("in_progress");
    expect(maintenanceTransition(m("in_progress"), at("2026-12-12T11:00:00Z"))).toBeNull();
    expect(maintenanceTransition(m("in_progress"), at("2026-12-12T12:00:00Z"))).toBe("completed");
    expect(maintenanceTransition(m("scheduled"), at("2026-12-12T13:00:00Z"))).toBe("completed");
    expect(maintenanceTransition(m("completed"), at("2026-12-12T13:00:00Z"))).toBeNull();
  });
});

describe("history", () => {
  const now = new Date("2026-12-12T12:00:00Z");

  it("lists 90 UTC days, oldest first, ending today", () => {
    const days = utcDays(now, 90);
    expect(days).toHaveLength(90);
    expect(days.at(-1)).toBe("2026-12-12");
    expect(days[0]).toBe("2026-09-14");
  });

  it("marks each day with its worst published impact and counts outage time once", () => {
    const { days, uptimePercent } = serviceHistory(
      [
        { impact: "major_outage", from: new Date("2026-12-10T10:00:00Z"), to: new Date("2026-12-10T22:00:00Z") },
        // Overlaps the first: the 12 h aren't counted twice.
        { impact: "partial_outage", from: new Date("2026-12-10T12:00:00Z"), to: new Date("2026-12-10T20:00:00Z") },
        { impact: "under_maintenance", from: new Date("2026-12-11T01:00:00Z"), to: new Date("2026-12-11T02:00:00Z") },
        // Still open.
        { impact: "degraded_performance", from: new Date("2026-12-12T11:00:00Z"), to: null },
      ],
      now
    );
    const byDate = Object.fromEntries(days.map((d) => [d.date, d.status]));
    expect(byDate["2026-12-09"]).toBe("operational");
    expect(byDate["2026-12-10"]).toBe("major_outage");
    expect(byDate["2026-12-11"]).toBe("under_maintenance");
    expect(byDate["2026-12-12"]).toBe("degraded_performance");
    const total = now.getTime() - Date.parse("2026-09-14T00:00:00Z");
    expect(uptimePercent).toBe(Math.round(((total - 12 * 3600_000) / total) * 10_000) / 100);
  });
});

describe("logos", () => {
  it("recognises PNG, JPEG and WebP by their bytes and nothing else", () => {
    expect(sniffLogoType(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe("image/png");
    expect(sniffLogoType(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffLogoType(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))).toBe("image/webp");
    expect(sniffLogoType(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(sniffLogoType(new TextEncoder().encode("GIF89a"))).toBeNull();
  });
});

describe("schemas", () => {
  it("accepts URL-safe slugs only", () => {
    expect(createStatusPageSchema.parse({ name: "Acme", slug: " ACME-Cloud " }).slug).toBe("acme-cloud");
    for (const slug of ["a", "-acme", "acme-", "acme_cloud", "acme/x", "x".repeat(51)]) {
      expect(createStatusPageSchema.safeParse({ name: "Acme", slug }).success, slug).toBe(false);
    }
  });

  it("allows only https support links", () => {
    expect(updateStatusPageSchema.safeParse({ supportUrl: "https://help.acme.test" }).success).toBe(true);
    expect(updateStatusPageSchema.safeParse({ supportUrl: "http://help.acme.test" }).success).toBe(false);
    expect(updateStatusPageSchema.safeParse({ supportUrl: "javascript:alert(1)" }).success).toBe(false);
  });

  it("requires a maintenance window that ends after it starts", () => {
    const base = { title: "Upgrade", message: "x", serviceIds: [1] };
    expect(scheduleMaintenanceSchema.safeParse({ ...base, scheduledStart: "2026-12-12T10:00:00Z", scheduledEnd: "2026-12-12T09:00:00Z" }).success).toBe(false);
    expect(scheduleMaintenanceSchema.safeParse({ ...base, scheduledStart: "2026-12-12T10:00:00Z", scheduledEnd: "2026-12-12T11:00:00Z" }).success).toBe(true);
  });
});

describe("update emails", () => {
  it("keeps titles on one subject line and escapes HTML", () => {
    const email = renderSubscriberUpdateEmail({
      pageName: "Acme\r\nBcc: victim@example.com",
      pageUrl: "https://x.test/status/acme",
      postUrl: "https://x.test/status/acme/incidents/spi_1",
      unsubscribeUrl: "https://x.test/status/acme/unsubscribe?token=t",
      post: { kind: "maintenance", title: "DB <upgrade>", scheduledStart: new Date("2026-12-12T10:00:00Z"), scheduledEnd: new Date("2026-12-12T11:00:00Z"), affectedServices: ["Payments"] },
      update: { status: "scheduled", message: "<script>x</script>", createdAt: new Date() },
    });
    expect(email.subject).toBe("[Acme Bcc: victim@example.com] Maintenance scheduled: DB <upgrade>");
    expect(email.subject).not.toMatch(/[\r\n]/);
    expect(email.html).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(email.html).not.toContain("<script>");
    expect(email.text).toContain("Window: 2026-12-12 10:00 – 2026-12-12 11:00 UTC");
  });
});
