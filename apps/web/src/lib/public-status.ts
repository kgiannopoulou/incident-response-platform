// Reads the public status API from the Next.js server. Inside Docker the web
// container reaches the API by its service name (API_INTERNAL_URL); locally
// it is the same URL the browser uses.
const API_BASE = process.env.API_INTERNAL_URL ?? process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

// null = no such (published) page or post: the caller renders a 404.
export async function fetchPublicStatus<T>(path: string): Promise<T | null> {
  const res = await fetch(`${API_BASE}/api/public/status/${path}`, { cache: "no-store" });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Status API answered ${res.status}`);
  return (await res.json()) as T;
}
