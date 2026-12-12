"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { API_URL } from "@/lib/api";

// The few interactive parts of the public status pages. They call the public
// API without credentials: a visitor's console session (if any) is never sent.

async function publicPost(path: string, body: unknown) {
  let res: Response;
  try {
    res = await fetch(`${API_URL}/api/public/status/${path}`, {
      method: "POST",
      credentials: "omit",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error("Couldn't reach the server. Try again in a moment.");
  }
  const data = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
  // "Invalid request" is a validation failure; the only field anyone types is the email address.
  if (!res.ok) throw new Error(data.error === "Invalid request" ? "Enter a valid email address." : (data.error ?? "Something went wrong."));
  return data.message ?? "Done.";
}

// Re-renders the page from the server every minute, so an open tab follows
// the incident without a manual reload.
export function AutoRefresh({ seconds = 60 }: { seconds?: number }) {
  const router = useRouter();
  useEffect(() => {
    const timer = setInterval(() => router.refresh(), seconds * 1000);
    return () => clearInterval(timer);
  }, [router, seconds]);
  return null;
}

export function SubscribeForm({ slug, pageName }: { slug: string; pageName: string }) {
  const [email, setEmail] = useState("");
  const [state, setState] = useState<{ kind: "idle" | "busy" | "done" | "error"; message?: string }>({ kind: "idle" });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setState({ kind: "busy" });
    try {
      setState({ kind: "done", message: await publicPost(`${slug}/subscribe`, { email }) });
    } catch (err) {
      setState({ kind: "error", message: (err as Error).message });
    }
  }

  return (
    <section id="subscribe" className="rounded-lg border border-zinc-200 bg-white p-5 shadow-sm">
      <h2 className="text-base font-semibold">Get email updates</h2>
      <p className="mt-1 text-sm text-zinc-600">We&apos;ll email you when {pageName} publishes an incident or maintenance update. You can unsubscribe at any time.</p>
      {state.kind === "done" ? (
        <p role="status" className="mt-3 rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
          {state.message}
        </p>
      ) : (
        <form onSubmit={submit} className="mt-3 flex flex-wrap gap-2">
          <label className="sr-only" htmlFor="subscribe-email">
            Email address
          </label>
          <input
            id="subscribe-email"
            type="email"
            required
            autoComplete="email"
            placeholder="you@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm focus:border-zinc-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={state.kind === "busy"}
            className="rounded-md bg-zinc-900 px-4 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50"
          >
            {state.kind === "busy" ? "Subscribing…" : "Subscribe"}
          </button>
        </form>
      )}
      {state.kind === "error" && (
        <p role="alert" className="mt-2 text-sm text-red-700">
          {state.message}
        </p>
      )}
    </section>
  );
}

// Confirm / unsubscribe pages: the link only opens the page; a click does
// the change, so mail scanners that prefetch links can't subscribe or
// unsubscribe anyone.
export function TokenAction({ slug, token, action, label }: { slug: string; token: string | null; action: "confirm" | "unsubscribe"; label: string }) {
  const [state, setState] = useState<{ kind: "idle" | "busy" | "done" | "error"; message?: string }>({ kind: "idle" });
  if (!token) return <p className="text-sm text-red-700">This link is incomplete. Open it again from the email.</p>;

  async function run() {
    setState({ kind: "busy" });
    try {
      setState({ kind: "done", message: await publicPost(`${slug}/subscribers/${action}`, { token }) });
    } catch (err) {
      setState({ kind: "error", message: (err as Error).message });
    }
  }

  if (state.kind === "done") {
    return (
      <p role="status" className="rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
        {state.message}
      </p>
    );
  }
  return (
    <div className="space-y-2">
      <button
        onClick={run}
        disabled={state.kind === "busy"}
        className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50"
      >
        {state.kind === "busy" ? "One moment…" : label}
      </button>
      {state.kind === "error" && (
        <p role="alert" className="text-sm text-red-700">
          {state.message}
        </p>
      )}
    </div>
  );
}
