import Link from "next/link";

export default function StatusNotFound() {
  return (
    <main className="status-page grid min-h-screen place-items-center bg-slate-50 px-5 text-zinc-900">
      <div className="max-w-sm text-center">
        <h1 className="text-xl font-semibold">Status page not found</h1>
        <p className="mt-2 text-sm text-zinc-600">This status page doesn&apos;t exist or isn&apos;t public. Check the address and try again.</p>
        <Link href="/" className="mt-4 inline-block text-sm text-zinc-500 underline">
          Fireline
        </Link>
      </div>
    </main>
  );
}
