import { z } from "zod";
import { normaliseTeraboxCookie, teraboxDomain } from "./terabox";

/**
 * The providers phase 1 ships.
 *
 * Every one of these is S3-compatible except Backblaze, which has its own
 * rclone backend and is better served by it. Choosing from a list rather than
 * asking for a provider string keeps the endpoint format out of the user's
 * hands — getting that wrong is the single most common S3 setup failure.
 */
export const REMOTE_KINDS = ["r2", "b2", "wasabi", "aws", "s3-other"] as const;
export type RemoteKind = (typeof REMOTE_KINDS)[number];

/**
 * Providers reached by OAuth rather than a key pair.
 *
 * Separate from the S3 list because the setup is a different shape: there is no
 * bucket, no endpoint and no secret to type — instead a token obtained on a
 * machine that HAS a browser, which this server does not.
 */
export const OAUTH_KINDS = ["drive", "onedrive", "dropbox", "pcloud"] as const;
export type OAuthKind = (typeof OAUTH_KINDS)[number];

/**
 * rclone remote names appear in paths as `name:bucket/path`, so a colon or a
 * space makes an unusable remote. Restricted rather than escaped: there is no
 * reason a user needs punctuation here, and a name that round-trips cleanly is
 * worth more than the freedom.
 */
export const remoteName = z
	.string()
	.min(1)
	.max(32)
	.regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, "Letters, numbers, dashes and underscores only");

export const CreateRemoteSchema = z.object({
	body: z
		.object({
			name: remoteName,
			kind: z.enum(REMOTE_KINDS),
			accessKeyId: z.string().min(1),
			secretAccessKey: z.string().min(1),
			/** Bucket is required — a remote with nowhere to put things is not usable. */
			bucket: z.string().min(1).max(255),
			/** R2 and s3-other need one; AWS and Wasabi derive it from the region. */
			endpoint: z.string().max(255).optional(),
			region: z.string().max(64).optional(),
			/** Everything lands under this prefix, so one bucket can serve several boxes. */
			prefix: z.string().max(255).optional(),
		})
		.superRefine((b, ctx) => {
			// Checked here rather than at rclone, so the error names the field.
			if ((b.kind === "r2" || b.kind === "s3-other") && !b.endpoint) {
				ctx.addIssue({ code: "custom", path: ["endpoint"], message: "This provider needs an endpoint URL" });
			}
			if (b.kind === "aws" && !b.region) {
				ctx.addIssue({ code: "custom", path: ["region"], message: "AWS needs a region" });
			}
		}),
});

export const CreateOAuthRemoteSchema = z.object({
	body: z.object({
		name: remoteName,
		kind: z.enum(OAUTH_KINDS),
		/**
		 * The JSON blob printed by `rclone authorize`. Validated as parseable
		 * here so a truncated paste — the most likely mistake by far — is caught
		 * with a useful message instead of failing at the provider later.
		 */
		token: z
			.string()
			.min(10)
			.refine((t) => {
				try {
					const parsed = JSON.parse(t.trim());
					return typeof parsed === "object" && parsed !== null && "access_token" in parsed;
				} catch {
					return false;
				}
			}, "That does not look like the token from `rclone authorize` — paste everything between the arrows, including the braces"),
		/**
		 * Google is retiring rclone's shared client during 2026, so Drive
		 * effectively requires your own. The SAME pair must have been passed to
		 * `rclone authorize`, or the token will not match the client.
		 */
		clientId: z.string().max(255).optional(),
		clientSecret: z.string().max(255).optional(),
		/** Everything lands under this folder. No bucket — the account is the root. */
		prefix: z.string().max(255).optional(),
	}),
});

/**
 * The bare `ndus` value, or a whole pasted Cookie header that contains one.
 *
 * Only CHECKED here: validateRequest discards the parsed result, so the service
 * extracts the value itself with the same function.
 */
const teraboxCookie = z
	.string()
	.min(1)
	.max(8192)
	.refine(
		(raw) => normaliseTeraboxCookie(raw) !== null,
		"That does not contain an ndus cookie. Copy the value of `ndus` from terabox.com's cookies.",
	);

export const CreateTeraboxRemoteSchema = z.object({
	body: z.object({
		name: remoteName,
		cookie: teraboxCookie,
		/** The site the account is served from, as in the browser's address bar. */
		domain: z
			.string()
			.max(2048)
			.optional()
			.refine(
				(v) => teraboxDomain(v) !== null,
				"That is not a TeraBox address. Copy it from the address bar, e.g. dm.1024terabox.com",
			),
		/** Everything lands under this folder. No bucket: the account is the root. */
		prefix: z.string().max(255).optional(),
	}),
});

export const UpdateTeraboxCookieSchema = z.object({
	params: z.object({ name: remoteName }),
	body: z.object({ cookie: teraboxCookie }),
});

export const RemoteNameParams = z.object({ params: z.object({ name: remoteName }) });

export const RemoteSchema = z.object({
	name: z.string(),
	type: z.string(),
	kind: z.string().nullable(),
	bucket: z.string().nullable(),
	prefix: z.string().nullable(),
	config: z.record(z.string(), z.string()),
});
