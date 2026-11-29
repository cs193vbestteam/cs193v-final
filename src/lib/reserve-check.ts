import "server-only";

/**
 * Whether a restaurant's website is there, checked once when the plan is decided, so the plan
 * does not offer a link that leads nowhere (reserve.ts).
 *
 * The address is whatever the owner typed on Google, so it is treated as untrusted: only a
 * public http(s) host is ever requested, no redirect is followed, and nothing of the answer is
 * read but its status. Many restaurant sites refuse programs and work fine in a browser, so
 * only a clear "gone" counts against a site: the name does not resolve, nothing answers, or the
 * page is 404 or 410. A refusal, an error page or a slow answer is not proof, and the link stays.
 */

const GONE = new Set([404, 410]);

/** A host on the public web: a name with a dot, not an address, not a name that only resolves inside a network. */
export function isPublicHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") || host.includes(":")) return false;
  if (/^[\d.]+$/.test(host)) return false;
  return !/(?:^|\.)(?:localhost|local|internal|lan|home|corp|test|invalid|example)$/.test(host);
}

export async function websiteWorks(url: string, fetcher: typeof fetch = fetch): Promise<boolean> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  if ((target.protocol !== "https:" && target.protocol !== "http:") || !isPublicHost(target.hostname)) return false;
  try {
    const res = await fetcher(target, {
      redirect: "manual",
      signal: AbortSignal.timeout(4000),
      headers: { accept: "text/html", "user-agent": "Mozilla/5.0 (compatible; Settle link check)" },
    });
    // Only the status is wanted.
    void res.body?.cancel().catch(() => {});
    return !GONE.has(res.status);
  } catch (err) {
    // Too slow to say: not proof that it is gone.
    const name = (err as Error)?.name;
    return name === "TimeoutError" || name === "AbortError";
  }
}

/** The same places with every website that is gone taken off. Checked together; never throws. */
export async function withWorkingWebsites<T extends { website?: string }>(
  places: Record<string, T>,
  fetcher: typeof fetch = fetch,
): Promise<Record<string, T>> {
  const entries = await Promise.all(
    Object.entries(places).map(async ([id, place]) => {
      if (!place.website || (await websiteWorks(place.website, fetcher))) return [id, place] as const;
      const rest = { ...place };
      delete rest.website;
      return [id, rest] as const;
    }),
  );
  return Object.fromEntries(entries);
}
