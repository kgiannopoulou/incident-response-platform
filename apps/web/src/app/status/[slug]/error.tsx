"use client";

// The status API couldn't be reached (the page itself may be fine).
export default function StatusError({ reset }: { reset: () => void }) {
  return (
    <main className="status-page grid min-h-screen place-items-center bg-slate-50 px-5 text-zinc-900">
      <div className="max-w-sm text-center">
        <h1 className="text-xl font-semibold">Status temporarily unavailable</h1>
        <p className="mt-2 text-sm text-zinc-600">We couldn&apos;t load this status page. Please try again in a moment.</p>
        <button onClick={reset} className="mt-4 rounded-md bg-zinc-900 px-4 py-1.5 text-sm font-medium text-white">
          Try again
        </button>
      </div>
    </main>
  );
}
