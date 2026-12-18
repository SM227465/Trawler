import { describe, expect, it } from "vitest";
import { daemonFor, RcloneClient, rclone, rcloneTerabox, redactConfig, teraboxUrl } from "@/integrations/rclone/client";
import { CreateTeraboxRemoteSchema } from "../remoteModel";
import { explainTeraboxError, normaliseTeraboxCookie, teraboxDomain } from "../terabox";

// Shaped like a real value, but made up.
const NDUS = "Y2xvdWR0b3JyZW50X3Rlc3Rfb25seQ-AbC_123";

describe("normaliseTeraboxCookie", () => {
	it("takes the bare value from the Cookies panel", () => {
		expect(normaliseTeraboxCookie(NDUS)).toBe(NDUS);
		expect(normaliseTeraboxCookie(`  ${NDUS}\n`)).toBe(NDUS);
	});

	it("keeps only ndus out of a whole Cookie header", () => {
		const header = `browserid=abc123; lang=en; ndus=${NDUS}; ndut_fmt=XYZ; csrfToken=deadbeef`;
		expect(normaliseTeraboxCookie(header)).toBe(NDUS);
		expect(normaliseTeraboxCookie(`Cookie: ${header}`)).toBe(NDUS);
		expect(normaliseTeraboxCookie(`cookie:${header}`)).toBe(NDUS);
	});

	it("accepts ndus=value on its own and a quoted paste", () => {
		expect(normaliseTeraboxCookie(`ndus=${NDUS}`)).toBe(NDUS);
		expect(normaliseTeraboxCookie(`"ndus=${NDUS}"`)).toBe(NDUS);
	});

	it("does not mistake a cookie that merely ends in ndus for it", () => {
		expect(normaliseTeraboxCookie(`xndus=${NDUS}; lang=en`)).toBeNull();
		expect(normaliseTeraboxCookie(`ndus_old=${NDUS}`)).toBeNull();
	});

	it("refuses pastes with no ndus in them", () => {
		expect(normaliseTeraboxCookie("BDUSS=abc; STOKEN=def")).toBeNull();
		expect(normaliseTeraboxCookie("")).toBeNull();
		expect(normaliseTeraboxCookie("short")).toBeNull();
		// A space or a semicolon inside the value is a broken paste, not a cookie.
		expect(normaliseTeraboxCookie("abc def ghi jkl mno pqr")).toBeNull();
	});

	it("is what the request schema checks with", () => {
		const ok = CreateTeraboxRemoteSchema.safeParse({ body: { name: "terabox", cookie: `lang=en; ndus=${NDUS}` } });
		expect(ok.success).toBe(true);
		const bad = CreateTeraboxRemoteSchema.safeParse({ body: { name: "terabox", cookie: "lang=en" } });
		expect(bad.success).toBe(false);
	});
});

describe("teraboxDomain", () => {
	it("takes the host out of a URL copied from the address bar", () => {
		expect(teraboxDomain("https://dm.1024terabox.com/main?category=all")).toBe("https://dm.1024terabox.com");
		expect(teraboxDomain("dm.1024terabox.com")).toBe("https://dm.1024terabox.com");
		expect(teraboxDomain(" WWW.TeraBox.com/ ")).toBe("https://www.terabox.com");
		expect(teraboxDomain("https://www.terabox.app")).toBe("https://www.terabox.app");
	});

	it("means the backend's default when nothing is given", () => {
		expect(teraboxDomain(undefined)).toBeUndefined();
		expect(teraboxDomain("  ")).toBeUndefined();
	});

	it("refuses anything that is not TeraBox, because the cookie is sent there", () => {
		expect(teraboxDomain("https://evil.example/terabox.com")).toBeNull();
		expect(teraboxDomain("terabox.com.evil.example")).toBeNull();
		expect(teraboxDomain("notterabox.com")).toBeNull();
		expect(teraboxDomain("http://")).toBeNull();
	});

	it("is what the request schema checks with", () => {
		const base = { name: "terabox", cookie: NDUS };
		expect(CreateTeraboxRemoteSchema.safeParse({ body: { ...base, domain: "dm.1024terabox.com" } }).success).toBe(true);
		expect(CreateTeraboxRemoteSchema.safeParse({ body: base }).success).toBe(true);
		expect(CreateTeraboxRemoteSchema.safeParse({ body: { ...base, domain: "example.com" } }).success).toBe(false);
	});
});

describe("explainTeraboxError", () => {
	it("turns the login failure into 'paste a fresh cookie'", () => {
		expect(explainTeraboxError("Failed to login, please try again later")).toMatch(/fresh ndus/);
	});

	it("explains the check TeraBox demands after heavy use", () => {
		expect(explainTeraboxError("jsToken not found")).toMatch(/pass a check/);
		expect(explainTeraboxError("need verify (jsToken expired)")).toMatch(/pass a check/);
	});

	it("says the daemon is not running rather than repeating a fetch error", () => {
		expect(explainTeraboxError("rclone unreachable: fetch failed")).toMatch(/compose profile/);
	});

	it("turns a dropped connection into 'try again', not a Go error", () => {
		// Verbatim from a real run against TeraBox.
		const reset =
			'Get "https://www.terabox.com/api/check/login?app_id=250528&channel=dubox&clienttype=0": read tcp 172.19.0.2:37118->98.98.225.137:443: read: connection reset by peer';
		expect(explainTeraboxError(reset)).toMatch(/connection was dropped/);
		expect(explainTeraboxError("The provider did not respond in time — check the endpoint, keys and bucket")).toMatch(
			/connection was dropped/,
		);
	});

	it("passes anything else through untouched", () => {
		expect(explainTeraboxError("Your space is insufficient")).toBe("Your space is insufficient");
	});
});

describe("TeraBox remotes in rclone config", () => {
	it("never shows the cookie or the scraped jsToken", () => {
		const out = redactConfig({ type: "terabox", cookie: NDUS, jsToken: "abc", baseURL: "https://www.terabox.com" });
		expect(out.cookie).not.toContain(NDUS);
		expect(out.jsToken).not.toBe("abc");
		expect(out.baseURL).toBe("https://www.terabox.com");
		expect(out.type).toBe("terabox");
	});

	it("find the daemon only when the profile is on, without asking the network", async () => {
		expect(teraboxUrl({ RCLONE_TERABOX_URL: "", COMPOSE_PROFILES: "" })).toBe("");
		expect(teraboxUrl({ RCLONE_TERABOX_URL: "", COMPOSE_PROFILES: "terabox" })).toBe("http://rclone-terabox:5572");
		expect(teraboxUrl({ RCLONE_TERABOX_URL: "", COMPOSE_PROFILES: "debug, terabox" })).toBe(
			"http://rclone-terabox:5572",
		);
		expect(teraboxUrl({ RCLONE_TERABOX_URL: "", COMPOSE_PROFILES: "teraboxish" })).toBe("");
		expect(teraboxUrl({ RCLONE_TERABOX_URL: "http://elsewhere:5572", COMPOSE_PROFILES: "" })).toBe(
			"http://elsewhere:5572",
		);

		// Switched off answers at once. Asking Docker's DNS for a missing
		// container took ~2.8 s, on every Storage page load.
		const off = new RcloneClient("");
		const t0 = Date.now();
		expect(await off.reachable()).toBe(false);
		expect(await off.listRemotes().catch((e: Error) => e.message)).toMatch(/not configured/);
		expect(Date.now() - t0).toBeLessThan(50);
	});

	it("are addressed on the TeraBox daemon, and everything else on the main one", () => {
		expect(daemonFor("terabox")).toBe(rcloneTerabox);
		for (const kind of ["drive", "r2", "s3-other", null, undefined]) {
			expect(daemonFor(kind)).toBe(rclone);
		}
		expect(rcloneTerabox).not.toBe(rclone);
	});
});
