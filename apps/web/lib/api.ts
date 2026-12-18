import type { components } from "./api-schema";
import type { PlaybackCheck } from "./media";

/** Domain types come from the OpenAPI spec the API generates from its zod
 *  schemas — never hand-written. Regenerate with `pnpm gen:api`. */
export type Torrent = components["schemas"]["Torrent"] & {
	/** Present on every row; declared here until `pnpm gen:api` is re-run. */
	lastAccessedAt?: string | null;
	/** Bytes in files not set to skip. Null until the poller first sees the torrent. */
	selectedBytes?: number | null;
};
export type PublicUser = components["schemas"]["PublicUser"];

export type TorrentStatus = Torrent["status"];

export interface Envelope<T> {
	success: boolean;
	message: string;
	responseObject: T;
	statusCode: number;
	code?: string;
	requestId?: string;
}

export interface Paginated<T> {
	items: T[];
	pagination: { total: number; limit: number; offset: number; hasMore: boolean };
}

export interface StorageStatus {
	disk: { totalBytes: number; freeBytes: number; usedBytes: number; usedPct: number } | null;
	settings: {
		budgetBytes: number;
		ttlHours: number;
		highWatermarkPct: number;
		lowWatermarkPct: number;
		enabled: boolean;
		archiveRemote: string;
	};
	libraryBytes: number;
	pressure: { overBudget: boolean; overDisk: boolean; active: boolean };
	atRisk: { count: number; bytes: number; torrents: Array<{ id: string; name: string; sizeBytes: number }> };
	egress: {
		monthToDateBytes: number;
		torrentBytes: number;
		remoteBytes: number;
		totalBytes: number;
		softAlertBytes: number;
		hardStopBytes: number;
		level: "ok" | "warn" | "stop";
		usedPct: number;
		daily: Array<{ day: string; bytes: number }>;
	} | null;
}

export interface Share {
	id: string;
	scope: "file" | "torrent";
	torrentId: string | null;
	fileId: string | null;
	label: string | null;
	hasPassword: boolean;
	allowStream: boolean;
	allowDownload: boolean;
	maxBytes: number | null;
	bytesServed: number;
	requestCount: number;
	expiresAt: string | null;
	revokedAt: string | null;
	lastAccessedAt: string | null;
	createdAt: string;
	url: string;
	state: "active" | "revoked" | "expired" | "quota";
}

export interface CreateShareInput {
	fileId?: string;
	torrentId?: string;
	label?: string;
	password?: string;
	expiresInHours?: number | null;
	maxBytes?: number | null;
	allowDownload?: boolean;
	allowStream?: boolean;
}

export interface BatchResult {
	results: Array<{
		input: string;
		status: "added" | "duplicate" | "failed";
		id: string | null;
		name: string | null;
		error: string | null;
	}>;
	added: number;
	duplicates: number;
	failed: number;
}

export interface BrowseEntry {
	name: string;
	path: string;
	type: "dir" | "file";
	sizeBytes: number;
	modifiedAt: string;
	/** Present only when the path is a completed file of a tracked torrent. */
	fileId?: string;
	/** ffprobe's verdict. Absent means not probed yet — fall back to the guess. */
	playback?: "direct" | "remux" | "incompatible" | "not_media";
	durationSeconds?: number | null;
	/** What to ask the device before playing. Present only alongside a playable verdict. */
	playbackCheck?: PlaybackCheck | null;
	/** Worth requesting a grid thumbnail for. The file may still turn out to have none. */
	thumbnail?: boolean;
}

/**
 * A browsed file's grid thumbnail. Authenticated by the access cookie like any
 * GET, so a plain <img> can load it. The mtime in the URL is what lets the
 * browser keep it for a week: a changed file is a different URL.
 */
export const browseThumbUrl = (entry: Pick<BrowseEntry, "path" | "modifiedAt">) =>
	`/api/v1/files/browse/thumb?path=${encodeURIComponent(entry.path)}&v=${Date.parse(entry.modifiedAt)}`;

export interface BrowseListing {
	path: string;
	parent: string | null;
	root: string;
	entries: BrowseEntry[];
}

export interface AuditEntry {
	id: number;
	action: string;
	targetType: string | null;
	targetId: string | null;
	ip: string | null;
	userAgent: string | null;
	metadata: Record<string, unknown> | null;
	at: string;
}

export type RemoteKind = "r2" | "b2" | "wasabi" | "aws" | "s3-other";
export type OAuthKind = "drive" | "onedrive" | "dropbox" | "pcloud";

export interface Remote {
	name: string;
	type: string;
	kind: RemoteKind | OAuthKind | "terabox" | null;
	bucket: string | null;
	prefix: string | null;
	config: Record<string, string>;
}

export interface RemoteEntry {
	name: string;
	path: string;
	type: "dir" | "file";
	sizeBytes: number;
	modifiedAt: string;
}

export interface RemoteListing {
	path: string;
	parent: string | null;
	entries: RemoteEntry[];
}

export interface RemoteList {
	available: boolean;
	/** Whether the opt-in TeraBox daemon is running. TeraBox is offered only when it is. */
	terabox: boolean;
	remotes: Remote[];
}

export interface CreateRemoteInput {
	name: string;
	kind: RemoteKind;
	accessKeyId: string;
	secretAccessKey: string;
	bucket: string;
	endpoint?: string;
	region?: string;
	prefix?: string;
}

export interface Upload {
	id: string;
	remoteName: string;
	srcPath: string;
	dstFs: string;
	direction: "up" | "down";
	status: "queued" | "running" | "completed" | "failed" | "cancelled";
	bytesTotal: number;
	bytesDone: number;
	speedBps?: number;
	etaSeconds?: number | null;
	error: string | null;
	createdAt: string;
	finishedAt: string | null;
}

export interface CreateOAuthRemoteInput {
	name: string;
	kind: OAuthKind;
	token: string;
	clientId?: string;
	clientSecret?: string;
	prefix?: string;
}

export interface CreateTeraboxRemoteInput {
	name: string;
	/** The `ndus` value, or a whole Cookie header containing it. */
	cookie: string;
	/** The site the account is on, as in the address bar. Empty means www.terabox.com. */
	domain?: string;
	prefix?: string;
}

export interface ShareAccessEntry {
	id: number;
	kind: "view" | "download" | "denied" | "unlock_failed";
	status: number;
	reason: string | null;
	ip: string | null;
	userAgent: string | null;
	bytes: number;
	at: string;
}

export interface ShareAccess {
	summary: {
		views: number;
		downloads: number;
		denied: number;
		unlockFailed: number;
		visitors: number;
		lastAt: string | null;
	};
	entries: ShareAccessEntry[];
}

export interface ShareAccessFeedEntry extends ShareAccessEntry {
	shareId: string;
	shareLabel: string | null;
}

export interface ShareAccessFeedPage {
	entries: ShareAccessFeedEntry[];
	nextCursor: number | null;
}

export interface AuditPage {
	entries: AuditEntry[];
	nextCursor: number | null;
}

export interface WebdavAccess {
	enabled: boolean;
	url: string;
	username: string;
	password: string;
	readOnly: boolean;
}

export interface TransferSettings {
	dlLimitBps: number;
	upLimitBps: number;
	altEnabled: boolean;
	maxRatio: number;
	maxRatioEnabled: boolean;
	maxSeedingMinutes: number;
	maxSeedingTimeEnabled: boolean;
}

export interface SystemSample {
	t: number;
	cpuPct: number;
	perCorePct: number[];
	memUsedBytes: number;
	memTotalBytes: number;
	netRxBps: number;
	netTxBps: number;
	dlBps: number;
	upBps: number;
}

export interface SystemStatus {
	history: SystemSample[];
	latest: SystemSample | null;
	sampleIntervalMs: number;
	host: {
		platform: string;
		arch: string;
		cpuModel: string;
		cpuCount: number;
		load: { one: number; five: number; fifteen: number; perCore: number };
		uptimeSeconds: number;
	};
	memory: { totalBytes: number; freeBytes: number; usedBytes: number; source: "cgroup" | "host" };
	disk: { totalBytes: number; freeBytes: number; usedBytes: number; usedPct: number } | null;
	process: { uptimeSeconds: number; rssBytes: number; nodeVersion: string };
	services: { qbittorrent: { reachable: boolean; version: string | null } };
}

export interface DownloadLink {
	url: string;
	absoluteUrl: string;
	filename: string;
	sizeBytes: number;
	expiresAt: string;
	aria2c: string;
	/** Same token, through ffmpeg. Present when the API offers a remux route. */
	remuxPath?: string;
	remuxUrl?: string;
}

export interface TorrentFile {
	id: string;
	torrentId: string;
	qbtIndex: number;
	path: string;
	sizeBytes: number;
	progress: number;
	priority: number;
	isComplete: boolean;
	contentType: string | null;
	/** ffprobe's verdict, once the file is complete and probed. Absent means not yet. */
	playback?: "direct" | "remux" | "incompatible" | "not_media";
	durationSeconds?: number | null;
	/** What to ask the device before playing. Present only alongside a playable verdict. */
	playbackCheck?: PlaybackCheck | null;
}

const BASE = "/api/v1";

export class ApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code?: string,
	) {
		super(message);
		this.name = "ApiError";
	}
}

/**
 * The access token lives in memory only — never localStorage, which is
 * readable by any injected script. It is lost on reload and re-obtained from
 * the httpOnly refresh cookie, which is the point of the rotation design.
 */
let accessToken: string | null = null;
let refreshing: Promise<boolean> | null = null;

export const setAccessToken = (t: string | null) => {
	accessToken = t;
};
export const getAccessToken = () => accessToken;

async function refreshSession(): Promise<boolean> {
	if (refreshing) return refreshing;
	refreshing = (async () => {
		try {
			const res = await fetch(`${BASE}/auth/refresh`, { method: "POST", credentials: "include" });
			if (!res.ok) return false;
			const body = (await res.json()) as Envelope<{ accessToken: string }>;
			accessToken = body.responseObject?.accessToken ?? null;
			return Boolean(accessToken);
		} catch {
			return false;
		} finally {
			refreshing = null;
		}
	})();
	return refreshing;
}

async function raw(path: string, init: RequestInit): Promise<Response> {
	const headers = new Headers(init.headers);
	if (accessToken) headers.set("authorization", `Bearer ${accessToken}`);
	// FormData must keep the browser-generated multipart boundary.
	if (init.body && !(init.body instanceof FormData) && !headers.has("content-type")) {
		headers.set("content-type", "application/json");
	}
	return fetch(`${BASE}${path}`, { ...init, headers, credentials: "include" });
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
	let res = await raw(path, init);

	// One transparent refresh-and-retry. The 15-minute access token expiring
	// mid-session must never surface to the user.
	if (res.status === 401 && !path.startsWith("/auth/")) {
		if (await refreshSession()) res = await raw(path, init);
	}

	const body = (await res.json().catch(() => null)) as Envelope<T> | null;

	if (!res.ok || !body?.success) {
		throw new ApiError(body?.message ?? `Request failed (${res.status})`, res.status, body?.code);
	}
	return body.responseObject;
}

// ── endpoints ──────────────────────────────────────────────────────────────

export const api = {
	login: (email: string, password: string) =>
		apiFetch<{ accessToken: string; user: PublicUser }>("/auth/login", {
			method: "POST",
			body: JSON.stringify({ email, password }),
		}),

	logout: () => apiFetch<null>("/auth/logout", { method: "POST" }),

	me: () => apiFetch<PublicUser>("/auth/me"),

	listTorrents: (params: { status?: string; q?: string; limit?: number; offset?: number } = {}) => {
		const qs = new URLSearchParams();
		for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") qs.set(k, String(v));
		const suffix = qs.toString() ? `?${qs}` : "";
		return apiFetch<Paginated<Torrent>>(`/torrents${suffix}`);
	},

	getTorrent: (id: string) => apiFetch<Torrent>(`/torrents/${id}`),

	addTorrent: (magnet: string) => apiFetch<Torrent>("/torrents", { method: "POST", body: JSON.stringify({ magnet }) }),

	addMagnets: (magnets: string[]) =>
		apiFetch<BatchResult>("/torrents/batch", { method: "POST", body: JSON.stringify({ magnets }) }),

	addTorrentFiles: (files: File[]) => {
		const form = new FormData();
		for (const f of files) form.append("torrents", f);
		return apiFetch<BatchResult>("/torrents/files", { method: "POST", body: form });
	},

	addTorrentFile: (file: File) => {
		const form = new FormData();
		form.append("torrent", file);
		// No content-type header — the browser sets the multipart boundary.
		return apiFetch<Torrent>("/torrents/file", { method: "POST", body: form });
	},

	torrentFiles: (id: string) => apiFetch<TorrentFile[]>(`/torrents/${id}/files`),

	fileLink: (fileId: string) => apiFetch<DownloadLink>(`/files/${fileId}/link`),

	/** qBittorrent's levels: 0 skip, 1 normal, 6 high, 7 maximum. */
	setFilePriority: (fileId: string, priority: 0 | 1 | 6 | 7) =>
		apiFetch<TorrentFile>(`/files/${fileId}`, { method: "PATCH", body: JSON.stringify({ priority }) }),

	/** One priority for many files of one torrent, in a single qBittorrent call. */
	setFilePriorities: (torrentId: string, fileIds: string[], priority: 0 | 1 | 6 | 7) =>
		apiFetch<TorrentFile[]>(`/torrents/${torrentId}/files`, {
			method: "PATCH",
			body: JSON.stringify({ fileIds, priority }),
		}),

	storage: () => apiFetch<StorageStatus>("/storage"),

	remotes: () => apiFetch<RemoteList>("/remotes"),

	uploads: () => apiFetch<Upload[]>("/uploads"),

	uploadHistory: (opts: { status?: string; limit: number; offset: number }) => {
		const q = new URLSearchParams({ limit: String(opts.limit), offset: String(opts.offset) });
		if (opts.status) q.set("status", opts.status);
		return apiFetch<{ items: Upload[]; total: number }>(`/uploads/history?${q}`);
	},

	browseRemote: (name: string, path: string) =>
		apiFetch<RemoteListing>(`/remotes/${encodeURIComponent(name)}/browse?path=${encodeURIComponent(path)}`),

	restoreFromRemote: (remote: string, path: string) =>
		apiFetch<Upload>("/uploads", {
			method: "POST",
			body: JSON.stringify({ remote, path, direction: "down" }),
		}),

	startUpload: (remote: string, path: string) =>
		apiFetch<Upload>("/uploads", { method: "POST", body: JSON.stringify({ remote, path }) }),

	cancelUpload: (id: string) => apiFetch<Upload>(`/uploads/${id}`, { method: "DELETE" }),

	retryUpload: (id: string) => apiFetch<Upload>(`/uploads/${id}/retry`, { method: "POST" }),

	clearFinishedUploads: () => apiFetch<{ removed: number }>("/uploads/finished", { method: "DELETE" }),

	createRemote: (body: CreateRemoteInput) =>
		apiFetch<{ name: string }>("/remotes", { method: "POST", body: JSON.stringify(body) }),

	createOAuthRemote: (body: CreateOAuthRemoteInput) =>
		apiFetch<{ name: string }>("/remotes/oauth", { method: "POST", body: JSON.stringify(body) }),

	createTeraboxRemote: (body: CreateTeraboxRemoteInput) =>
		apiFetch<{ name: string }>("/remotes/terabox", { method: "POST", body: JSON.stringify(body) }),

	updateTeraboxCookie: (name: string, cookie: string) =>
		apiFetch<{ name: string }>(`/remotes/${encodeURIComponent(name)}/cookie`, {
			method: "PUT",
			body: JSON.stringify({ cookie }),
		}),

	testRemote: (name: string) =>
		apiFetch<{ ok: boolean }>(`/remotes/${encodeURIComponent(name)}/test`, { method: "POST" }),

	deleteRemote: (name: string) =>
		apiFetch<{ name: string }>(`/remotes/${encodeURIComponent(name)}`, { method: "DELETE" }),

	listShares: () => apiFetch<Share[]>("/shares"),

	createShare: (input: CreateShareInput) => apiFetch<Share>("/shares", { method: "POST", body: JSON.stringify(input) }),

	revokeShare: (id: string) => apiFetch<Share>(`/shares/${id}`, { method: "DELETE" }),

	system: () => apiFetch<SystemStatus>("/system"),

	transferSettings: () => apiFetch<TransferSettings>("/settings/transfer"),

	webdav: () => apiFetch<WebdavAccess>("/settings/webdav"),

	browse: (path: string) => apiFetch<BrowseListing>(`/files/browse?path=${encodeURIComponent(path)}`),

	deleteBrowsePath: (path: string) =>
		apiFetch<{ path: string; type: "dir" | "file" }>(`/files/browse?path=${encodeURIComponent(path)}`, {
			method: "DELETE",
		}),

	browseLink: (path: string) =>
		apiFetch<{ path: string; url: string; filename: string; sizeBytes: number }>(
			`/files/browse/link?path=${encodeURIComponent(path)}`,
		),

	browseZipLink: (path: string) =>
		apiFetch<{ path: string; url: string; filename: string; fileCount: number; approxBytes: number }>(
			`/files/browse/zip-link?path=${encodeURIComponent(path)}`,
		),

	updateTransferSettings: (patch: Partial<TransferSettings>) =>
		apiFetch<TransferSettings>("/settings/transfer", { method: "PATCH", body: JSON.stringify(patch) }),

	runEviction: () => apiFetch<unknown>("/storage/evict", { method: "POST" }),

	shareAccess: (id: string) => apiFetch<ShareAccess>(`/shares/${id}/access`),

	clearDeadShares: () => apiFetch<{ removed: number }>("/shares/dead", { method: "DELETE" }),

	clearAudit: (target: "audit" | "shares") =>
		apiFetch<{ removed: number }>(target === "shares" ? "/audit/shares" : "/audit", { method: "DELETE" }),

	shareAccessFeed: (opts: { limit?: number; before?: number; kind?: string } = {}) => {
		const q = new URLSearchParams({ limit: String(opts.limit ?? 50) });
		if (opts.before !== undefined) q.set("before", String(opts.before));
		if (opts.kind) q.set("kind", opts.kind);
		return apiFetch<ShareAccessFeedPage>(`/audit/shares?${q}`);
	},

	audit: (opts: { limit?: number; before?: number; action?: string } = {}) => {
		const q = new URLSearchParams({ limit: String(opts.limit ?? 50) });
		if (opts.before !== undefined) q.set("before", String(opts.before));
		if (opts.action) q.set("action", opts.action);
		return apiFetch<AuditPage>(`/audit?${q}`);
	},

	updateStorageSettings: (patch: Partial<StorageStatus["settings"]>) =>
		apiFetch<StorageStatus["settings"]>("/storage/settings", {
			method: "PATCH",
			body: JSON.stringify(patch),
		}),

	action: (id: string, verb: "pause" | "resume" | "recheck" | "pin" | "unpin") =>
		apiFetch<null>(`/torrents/${id}/${verb}`, { method: "POST" }),

	removeTorrent: (id: string, deleteFiles: boolean) =>
		apiFetch<null>(`/torrents/${id}?deleteFiles=${deleteFiles}`, { method: "DELETE" }),
};

export { refreshSession };
