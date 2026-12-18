/**
 * TeraBox has no API an individual can use. The rclone-extra backend signs in
 * the way the website does, with the `ndus` session cookie, which is the only
 * cookie it needs (it adds `lang=en` itself).
 */

/** What an `ndus` value is made of. Anything else is a bad paste, not a cookie. */
const NDUS_VALUE = /^[A-Za-z0-9._~%+/=-]{16,1024}$/;

/**
 * The `ndus` value out of whatever was pasted, or null if there is none.
 *
 * People paste one of three things: the bare value from the Cookies panel, the
 * whole `Cookie:` request header from the Network tab, or that header without
 * its name. All three are accepted, and only `ndus` is kept: the rest of a
 * full header carries other session cookies the backend never sends, and
 * holding a credential that is never used only means more to lose.
 */
export function normaliseTeraboxCookie(input: string): string | null {
	let s = input.trim().replace(/^cookie:\s*/i, "");
	if (s.length > 1 && s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1).trim();

	let value = s;
	// The backend treats anything containing "=" as a cookie string, so this does
	// too. A bare value with "=" in it would otherwise mean two different things.
	if (s.includes("=")) {
		const pair = s
			.split(";")
			.map((p) => p.trim())
			.find((p) => p.slice(0, p.indexOf("=")).trim() === "ndus");
		if (!pair) return null;
		value = pair.slice(pair.indexOf("=") + 1).trim();
	}

	return NDUS_VALUE.test(value) ? value : null;
}

/** TeraBox's own sites: terabox.com, 1024terabox.com, teraboxapp.com, terabox.app, and their subdomains. */
const TERABOX_HOST = /^([a-z0-9-]+\.)*(1024)?terabox(app)?\.(com|app)$/;

/**
 * The site to talk to, as `https://host`, from whatever was pasted: a bare
 * host or a whole URL copied from the address bar. Undefined when nothing was
 * given (the backend's default, www.terabox.com); null when it is not TeraBox.
 *
 * Accounts live on different hosts: one real account is served from
 * dm.1024terabox.com. The backend can follow a redirect hint to another host,
 * but it builds the new name from its own default domain, so it would end up
 * on dm.terabox.com, not the host the browser actually uses. Giving it the
 * browser's host avoids guessing.
 *
 * Restricted to TeraBox's own domains because the daemon sends the cookie to
 * whatever host this is.
 */
export function teraboxDomain(input: string | undefined): string | null | undefined {
	const raw = (input ?? "").trim();
	if (!raw) return undefined;
	let host: string;
	try {
		host = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase();
	} catch {
		return null;
	}
	return TERABOX_HOST.test(host) ? `https://${host}` : null;
}

/**
 * The fork's error text, translated into the one thing to do about it.
 *
 * The fork passes on TeraBox's own messages, which describe the symptom ("Failed to
 * login, please try again later") rather than the cause. Trying again later
 * never fixes an expired cookie, and the cookie expiring is the failure this
 * backend will have most often.
 */
export function explainTeraboxError(message: string): string {
	if (/failed to login|verification failed/i.test(message)) {
		return "TeraBox did not accept the cookie. It has probably expired, or the browser it came from logged out. Log in at terabox.com again and paste a fresh ndus value.";
	}
	if (/jstoken not found|need verify/i.test(message)) {
		return "TeraBox wants this account to pass a check, which it asks for after heavy use. Open terabox.com in a browser, then try again in a while.";
	}
	// The client's own wording when the daemon does not answer: the container
	// is stopped, or the compose profile that starts it was turned off.
	if (/rclone unreachable/i.test(message)) {
		return "The TeraBox daemon is not running. Check that the terabox compose profile is enabled.";
	}
	// TeraBox drops connections often: from a residential line, about half of
	// all requests timed out or were reset, from inside Docker and outside it
	// alike. The fork does not retry those, so Go's raw network error reached
	// the form. The generic timeout text from our own client mentions buckets
	// and keys, which TeraBox does not have.
	if (
		/connection reset|timed out|i\/o timeout|did not respond in time|unexpected eof|no such host|tls handshake/i.test(
			message,
		)
	) {
		return "Could not reach TeraBox: the connection was dropped. Try again. If it keeps happening, the network between this server and TeraBox is unreliable.";
	}
	return message;
}
