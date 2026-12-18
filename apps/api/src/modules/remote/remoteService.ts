import { ErrorCode } from "@/common/models/errorCodes";
import { ServiceResponse } from "@/common/models/serviceResponse";
import { logger } from "@/common/utils/logger";
import {
	daemonFor,
	type RcloneClient,
	RcloneError,
	rclone,
	rcloneTerabox,
	TERABOX_KIND,
} from "@/integrations/rclone/client";
import { uploadRepository } from "@/modules/upload/uploadRepository";
import type { OAuthKind, RemoteKind } from "./remoteModel";
import { remoteRepository } from "./remoteRepository";
import { explainTeraboxError, normaliseTeraboxCookie, teraboxDomain } from "./terabox";

/**
 * The daemon that owns a remote. A name with no metadata goes to the main one,
 * which is where every remote lived before there were two.
 */
export async function daemonForRemote(name: string): Promise<RcloneClient> {
	return daemonFor((await remoteRepository.get(name))?.kind);
}

/**
 * Names are unique across BOTH daemons.
 *
 * Metadata is keyed by name alone, so a second remote with the same name on the
 * other daemon would overwrite the first one's kind, and from then on every
 * call for either would go to whichever daemon the last one lives on.
 */
async function nameTaken(name: string): Promise<boolean> {
	const [meta, main, terabox] = await Promise.all([
		remoteRepository.get(name),
		rclone.listRemotes().catch(() => [] as string[]),
		rcloneTerabox.listRemotes().catch(() => [] as string[]),
	]);
	return meta !== null || main.includes(name) || terabox.includes(name);
}

const nameTakenFailure = (name: string) =>
	ServiceResponse.failure(
		`There is already a storage called "${name}"`,
		null,
		ErrorCode.VALIDATION_ERROR,
		"REMOTE_EXISTS",
	);

const teraboxUnavailable = () =>
	ServiceResponse.failure(
		"TeraBox support is not running on this server",
		null,
		ErrorCode.INTERNAL_ERROR,
		"TERABOX_UNAVAILABLE",
	);

const trimSlashes = (s: string | undefined) => (s ?? "").replace(/^\/+|\/+$/g, "");

interface CreateInput {
	name: string;
	kind: RemoteKind;
	accessKeyId: string;
	secretAccessKey: string;
	bucket: string;
	endpoint?: string;
	region?: string;
	prefix?: string;
}

/**
 * Maps a preset to rclone's own backend and provider values.
 *
 * Backblaze is the odd one: it is S3-compatible, but rclone ships a dedicated
 * `b2` backend that knows about its application keys and lifecycle rules, and
 * rclone's own S3 provider list does not include it. Use the backend that was
 * written for it.
 */
function toRcloneConfig(input: CreateInput): { type: string; parameters: Record<string, string> } {
	if (input.kind === "b2") {
		return {
			type: "b2",
			parameters: { account: input.accessKeyId, key: input.secretAccessKey },
		};
	}

	const provider = { r2: "Cloudflare", wasabi: "Wasabi", aws: "AWS", "s3-other": "Other" }[input.kind] ?? "Other";
	const parameters: Record<string, string> = {
		provider,
		access_key_id: input.accessKeyId,
		secret_access_key: input.secretAccessKey,
	};
	if (input.endpoint) parameters.endpoint = input.endpoint.replace(/^https?:\/\//, "");
	// R2 has one region and rejects anything else; rclone's own docs use "auto".
	if (input.kind === "r2") parameters.region = "auto";
	else if (input.region) parameters.region = input.region;

	return { type: "s3", parameters };
}

/** `name:bucket/prefix` — what every rclone operation addresses. */
export function remoteFs(name: string, bucket: string, prefix?: string): string {
	const path = [bucket, (prefix ?? "").replace(/^\/+|\/+$/g, "")].filter(Boolean).join("/");
	return `${name}:${path}`;
}

interface CreateOAuthInput {
	name: string;
	kind: OAuthKind;
	token: string;
	clientId?: string;
	clientSecret?: string;
	prefix?: string;
}

class RemoteService {
	async available(): Promise<boolean> {
		return rclone.reachable();
	}

	/**
	 * Remotes from both daemons, as one list.
	 *
	 * `terabox` says whether the TeraBox daemon answered, which is what decides
	 * whether the UI offers TeraBox at all. A daemon that fails to list is left
	 * out rather than failing the whole list: one broken backend must not hide
	 * the storage that still works.
	 */
	async list() {
		const [mainUp, teraboxUp] = await Promise.all([rclone.reachable(), rcloneTerabox.reachable()]);
		if (!mainUp && !teraboxUp) {
			return ServiceResponse.success("External storage is not running", {
				available: false,
				terabox: false,
				remotes: [],
			});
		}

		const meta = await remoteRepository.all();
		const daemons = [...(mainUp ? [rclone] : []), ...(teraboxUp ? [rcloneTerabox] : [])];
		const detailed = await Promise.all(
			daemons.map(async (daemon) => {
				const remotes = await daemon.remotesWithTypes().catch(() => []);
				return Promise.all(
					remotes.map(async (r) => ({
						name: r.name,
						type: r.type,
						kind: meta[r.name]?.kind ?? null,
						bucket: meta[r.name]?.bucket ?? null,
						prefix: meta[r.name]?.prefix ?? null,
						// Redacted, always. The raw config contains a working secret key.
						config: await daemon.remoteConfigRedacted(r.name).catch(() => ({})),
					})),
				);
			}),
		);
		return ServiceResponse.success("Remotes", { available: true, terabox: teraboxUp, remotes: detailed.flat() });
	}

	/**
	 * Creates the remote, then immediately proves it works.
	 *
	 * A remote that was accepted but cannot reach its bucket is worse than a
	 * rejected one: it sits in the list looking configured until the first upload
	 * fails hours later. So a failing test rolls the remote back out again and
	 * reports the provider's own words.
	 */
	async create(input: CreateInput) {
		if (!(await rclone.reachable())) {
			return ServiceResponse.failure(
				"External storage is not running",
				null,
				ErrorCode.INTERNAL_ERROR,
				"RCLONE_UNAVAILABLE",
			);
		}

		if (await nameTaken(input.name)) return nameTakenFailure(input.name);

		const { type, parameters } = toRcloneConfig(input);

		try {
			await rclone.createRemote(input.name, type, parameters);
		} catch (err) {
			// Configuration is a multi-step conversation with rclone, and each step
			// that succeeds is written to its config — a failure half way leaves a
			// remote behind that was never finished.
			await rclone.deleteRemote(input.name).catch(() => undefined);
			logger.error({ err, name: input.name }, "could not create rclone remote");
			return ServiceResponse.failure(
				err instanceof RcloneError ? err.message : "Could not save the remote",
				null,
				ErrorCode.VALIDATION_ERROR,
				"REMOTE_REJECTED",
			);
		}

		const result = await rclone.testRemote(input.name, [input.bucket, input.prefix].filter(Boolean).join("/"));
		if (!result.ok) {
			await rclone.deleteRemote(input.name).catch(() => undefined);
			return ServiceResponse.failure(result.error, null, ErrorCode.VALIDATION_ERROR, "REMOTE_UNREACHABLE");
		}

		await remoteRepository.set(input.name, {
			kind: input.kind,
			bucket: input.bucket,
			prefix: (input.prefix ?? "").replace(/^\/+|\/+$/g, ""),
		});

		logger.info({ name: input.name, kind: input.kind, type }, "remote configured");
		return ServiceResponse.success("Remote added", { name: input.name, about: result.about });
	}

	/**
	 * Creates a remote from a token obtained elsewhere.
	 *
	 * This server has no browser, so it cannot complete an OAuth round trip
	 * itself. rclone's documented answer is to run `rclone authorize` on a
	 * machine that does have one and carry the token across — which is what this
	 * takes. No redirect URI to register, and the secret never travels through
	 * this app's own auth flow.
	 *
	 * The client id and secret must be the SAME pair given to `rclone authorize`.
	 * A token issued to one client is not valid for another, and the failure
	 * looks like a bad token rather than a mismatched client, so the form says so.
	 */
	async createOAuth(input: CreateOAuthInput) {
		if (!(await rclone.reachable())) {
			return ServiceResponse.failure(
				"External storage is not running",
				null,
				ErrorCode.INTERNAL_ERROR,
				"RCLONE_UNAVAILABLE",
			);
		}

		if (await nameTaken(input.name)) return nameTakenFailure(input.name);

		const parameters: Record<string, string> = { token: input.token.trim() };
		if (input.clientId) parameters.client_id = input.clientId;
		if (input.clientSecret) parameters.client_secret = input.clientSecret;

		try {
			await rclone.createRemote(input.name, input.kind, parameters);
		} catch (err) {
			// Same reason as above: the OAuth flow is several steps, and the ones
			// that already landed are in rclone's config.
			await rclone.deleteRemote(input.name).catch(() => undefined);
			logger.error({ err, name: input.name }, "could not create oauth remote");
			return ServiceResponse.failure(
				err instanceof RcloneError ? err.message : "Could not save the remote",
				null,
				ErrorCode.VALIDATION_ERROR,
				"REMOTE_REJECTED",
			);
		}

		const prefix = (input.prefix ?? "").replace(/^\/+|\/+$/g, "");
		const result = await rclone.testRemote(input.name, prefix);
		if (!result.ok) {
			await rclone.deleteRemote(input.name).catch(() => undefined);
			return ServiceResponse.failure(result.error, null, ErrorCode.VALIDATION_ERROR, "REMOTE_UNREACHABLE");
		}

		// No bucket: for these providers the account is the root and the prefix
		// is the only addressing there is.
		await remoteRepository.set(input.name, { kind: input.kind, bucket: "", prefix });

		logger.info({ name: input.name, kind: input.kind }, "oauth remote configured");
		return ServiceResponse.success("Remote added", { name: input.name, about: result.about });
	}

	/**
	 * Adds a TeraBox remote, on the TeraBox daemon.
	 *
	 * Same shape as the others: create, prove it works, roll back if it does
	 * not. The difference is the credential. It is the browser's `ndus` session
	 * cookie, because TeraBox has no API an individual can get keys for. Only
	 * that one value is stored, even when a whole Cookie header was pasted.
	 */
	async createTerabox(input: { name: string; cookie: string; domain?: string; prefix?: string }) {
		if (!(await rcloneTerabox.reachable())) return teraboxUnavailable();

		const domain = teraboxDomain(input.domain);
		if (domain === null) {
			return ServiceResponse.failure(
				"That is not a TeraBox address",
				null,
				ErrorCode.VALIDATION_ERROR,
				"VALIDATION_ERROR",
			);
		}

		const ndus = normaliseTeraboxCookie(input.cookie);
		if (!ndus) {
			return ServiceResponse.failure(
				"That does not contain an ndus cookie",
				null,
				ErrorCode.VALIDATION_ERROR,
				"VALIDATION_ERROR",
			);
		}
		if (await nameTaken(input.name)) return nameTakenFailure(input.name);

		try {
			await rcloneTerabox.createRemote(input.name, TERABOX_KIND, { cookie: ndus, ...(domain ? { domain } : {}) });
		} catch (err) {
			await rcloneTerabox.deleteRemote(input.name).catch(() => undefined);
			logger.error({ err, name: input.name }, "could not create terabox remote");
			return ServiceResponse.failure(
				err instanceof RcloneError ? explainTeraboxError(err.message) : "Could not save the remote",
				null,
				ErrorCode.VALIDATION_ERROR,
				"REMOTE_REJECTED",
			);
		}

		const prefix = trimSlashes(input.prefix);
		const result = await rcloneTerabox.testRemote(input.name, prefix);
		if (!result.ok) {
			await rcloneTerabox.deleteRemote(input.name).catch(() => undefined);
			return ServiceResponse.failure(
				explainTeraboxError(result.error),
				null,
				ErrorCode.VALIDATION_ERROR,
				"REMOTE_UNREACHABLE",
			);
		}

		await remoteRepository.set(input.name, { kind: TERABOX_KIND, bucket: "", prefix });

		logger.info({ name: input.name }, "terabox remote configured");
		return ServiceResponse.success("Remote added", { name: input.name, about: result.about });
	}

	/**
	 * Swaps in a fresh cookie. The old one stops working on its own, after
	 * some days, or as soon as the browser it came from logs out.
	 *
	 * An update rather than remove-and-add: the backend has written its own
	 * state into the remote's config since, and the remote's history and
	 * archive settings stay attached to the name. A cookie that fails the test
	 * is rolled back, so a bad paste cannot replace one that still works.
	 */
	async updateTeraboxCookie(name: string, cookie: string) {
		const meta = await remoteRepository.get(name);
		if (!meta || meta.kind !== TERABOX_KIND) {
			return ServiceResponse.failure(
				"No TeraBox storage by that name",
				null,
				ErrorCode.RESOURCE_NOT_FOUND,
				"REMOTE_NOT_FOUND",
			);
		}
		if (!(await rcloneTerabox.reachable())) return teraboxUnavailable();

		const ndus = normaliseTeraboxCookie(cookie);
		if (!ndus) {
			return ServiceResponse.failure(
				"That does not contain an ndus cookie",
				null,
				ErrorCode.VALIDATION_ERROR,
				"VALIDATION_ERROR",
			);
		}

		const before = await rcloneTerabox.remoteConfig(name).catch(() => null);
		// The backend saves a jsToken scraped with the OLD session. Left in place,
		// every request would carry it alongside the new cookie.
		await rcloneTerabox.updateRemote(name, { cookie: ndus, jsToken: "" });

		const result = await rcloneTerabox.testRemote(name, meta.prefix);
		if (!result.ok) {
			if (before?.cookie) {
				await rcloneTerabox
					.updateRemote(name, { cookie: before.cookie, jsToken: before.jsToken ?? "" })
					.catch((err) => logger.error({ err, name }, "could not restore the previous terabox cookie"));
			}
			return ServiceResponse.failure(
				explainTeraboxError(result.error),
				null,
				ErrorCode.VALIDATION_ERROR,
				"REMOTE_UNREACHABLE",
			);
		}

		logger.info({ name }, "terabox cookie replaced");
		return ServiceResponse.success("Cookie updated", { name, about: result.about });
	}

	async test(name: string) {
		const meta = await remoteRepository.get(name);
		const path = meta ? [meta.bucket, meta.prefix].filter(Boolean).join("/") : "";
		const result = await daemonFor(meta?.kind).testRemote(name, path);
		if (result.ok) return ServiceResponse.success("Reachable", { ok: true, about: result.about });

		const error = meta?.kind === TERABOX_KIND ? explainTeraboxError(result.error) : result.error;
		return ServiceResponse.failure(error, { ok: false }, ErrorCode.VALIDATION_ERROR, "REMOTE_UNREACHABLE");
	}

	/**
	 * Lists one directory of a remote, so an archived torrent can be found and
	 * brought back.
	 *
	 * Paths are relative to the remote's own bucket and prefix, exactly like the
	 * local file browser is relative to the downloads root. The caller never
	 * addresses the bucket directly, so a share of the same bucket with other
	 * software stays out of reach.
	 */
	async browse(name: string, rawPath: string | undefined) {
		const meta = await remoteRepository.get(name);
		if (!meta) {
			return ServiceResponse.failure("No such storage", null, ErrorCode.RESOURCE_NOT_FOUND, "REMOTE_NOT_FOUND");
		}

		// `..` would escape the prefix this remote is confined to.
		const rel = (rawPath ?? "").replace(/^\/+/, "").replace(/\/+$/, "");
		if (rel.split("/").includes("..")) {
			return ServiceResponse.failure("Invalid path", null, ErrorCode.VALIDATION_ERROR, "VALIDATION_ERROR");
		}

		const parent = rel === "" ? null : rel.split("/").slice(0, -1).join("/");

		try {
			const entries = await daemonFor(meta.kind).listPath(remoteFs(name, meta.bucket, meta.prefix), rel);
			return ServiceResponse.success("Listing", {
				path: rel,
				parent,
				entries: entries
					.map((e) => ({
						name: e.Name,
						path: rel ? `${rel}/${e.Name}` : e.Name,
						type: e.IsDir ? ("dir" as const) : ("file" as const),
						sizeBytes: e.IsDir ? 0 : e.Size,
						modifiedAt: e.ModTime,
					}))
					.sort((a, b) =>
						a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.type === "dir" ? -1 : 1,
					),
			});
		} catch (err) {
			// A folder that does not exist yet is empty, not broken. Nothing is
			// created at the provider when a remote is added — rclone makes the
			// folder on the first copy into it — so browsing a newly connected
			// remote hit rclone's own "directory not found" and made a working
			// setup look like a failed one.
			if (err instanceof RcloneError && /directory not found/i.test(err.message)) {
				return ServiceResponse.success("Listing", { path: rel, parent, entries: [] });
			}

			logger.warn({ err, name, rel }, "remote listing failed");
			const message = err instanceof RcloneError ? err.message : "Could not read that folder";
			return ServiceResponse.failure(
				meta.kind === TERABOX_KIND ? explainTeraboxError(message) : message,
				null,
				ErrorCode.INTERNAL_ERROR,
				"REMOTE_UNREACHABLE",
			);
		}
	}

	/**
	 * Forgets the remote here. NOTHING is deleted at the provider — the same rule
	 * the rest of the app follows, and doubly so for data on someone else's disk
	 * that this app did not pay for.
	 */
	async remove(name: string) {
		// Not while it is in use. A transfer's job id only means something to the
		// daemon that owns the remote, and with the remote's record gone there
		// is no way left to tell which daemon that was. The reconcile job would
		// then ask the wrong one, and get an answer about a different transfer.
		const busy = (await uploadRepository.active()).filter((r) => r.remoteName === name).length;
		if (busy > 0) {
			return ServiceResponse.failure(
				`${name} has ${busy} transfer${busy === 1 ? "" : "s"} queued or running. Cancel ${busy === 1 ? "it" : "them"} first.`,
				null,
				ErrorCode.VALIDATION_ERROR,
				"REMOTE_BUSY",
			);
		}

		// From both daemons: names are unique across them, so this can only ever
		// remove the one, and it also clears a remote left behind without a
		// record, which would otherwise hold the name forever.
		await Promise.all([rclone, rcloneTerabox].map((d) => d.deleteRemote(name).catch(() => undefined)));
		await remoteRepository.remove(name);
		logger.info({ name }, "remote removed - nothing deleted at the provider");
		return ServiceResponse.success("Remote removed", { name });
	}
}

export const remoteService = new RemoteService();
