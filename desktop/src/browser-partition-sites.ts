/**
 * A browser profile's sign-ins, site by site.
 *
 * "Signed in" is read off the profile's cookie jar: every host that holds a
 * cookie. Signing out of a site removes its cookies (the host and everything
 * under it) and the data its pages stored (local storage, IndexedDB, service
 * workers, cache), then nothing else: other sites on the same profile keep
 * theirs, and no other profile is touched.
 *
 * The server asks for this over the bridge (server-bridge-browser.ts,
 * "lax:browser-partition-sites") for one personal agent's own profile. The
 * shared signed-in profile can be listed, never signed out from here: taking
 * a site away from one agent must not sign the user out of it.
 *
 * The jar and the storage clear are passed in, so the rules are tested without
 * Electron.
 */

export interface SiteCookie {
	name: string;
	domain?: string;
	path?: string;
	secure?: boolean;
}

export interface CookieJar {
	get(filter: Record<string, never>): Promise<SiteCookie[]>;
	remove(url: string, name: string): Promise<void>;
	flushStore(): Promise<void>;
}

/** The host a cookie belongs to: its domain without the leading dot. */
export function cookieHost(cookie: SiteCookie): string {
	return (cookie.domain ?? "").replace(/^\./, "").toLowerCase();
}

/** Is `host` the target, or under it? */
export function hostIsUnder(host: string, target: string): boolean {
	return host === target || host.endsWith(`.${target}`);
}

/** Every host that holds a cookie on the profile, once, sorted. */
export async function cookieHostsOf(jar: CookieJar): Promise<string[]> {
	const hosts = new Set<string>();
	for (const cookie of await jar.get({})) {
		const host = cookieHost(cookie);
		if (host) hosts.add(host);
	}
	return [...hosts].sort();
}

/** The address a cookie is removed by: its own host and path, on its scheme. */
function cookieUrl(cookie: SiteCookie): string {
	return `http${cookie.secure ? "s" : ""}://${cookieHost(cookie)}${cookie.path || "/"}`;
}

/**
 * Sign the profile out of `targets` (each a host; everything under it goes
 * too). Returns the hosts that were signed out. `clearOrigin` clears what one
 * origin's pages stored.
 */
export async function signOutOfHosts(
	jar: CookieJar,
	clearOrigin: (origin: string) => Promise<void>,
	targets: readonly string[],
): Promise<string[]> {
	const wanted = targets.map((target) => target.trim().toLowerCase().replace(/^\./, "")).filter(Boolean);
	if (wanted.length === 0) return [];
	const cleared = new Set<string>();
	for (const cookie of await jar.get({})) {
		const host = cookieHost(cookie);
		if (!host || !wanted.some((target) => hostIsUnder(host, target))) continue;
		await jar.remove(cookieUrl(cookie), cookie.name);
		cleared.add(host);
	}
	// A site's own host may hold stored data and no cookie.
	for (const host of new Set([...cleared, ...wanted])) {
		await clearOrigin(`https://${host}`);
		await clearOrigin(`http://${host}`);
	}
	await jar.flushStore();
	return [...cleared].sort();
}
