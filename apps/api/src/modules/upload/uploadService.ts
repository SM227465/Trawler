import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { v7 as uuidv7 } from "uuid";
import { ErrorCode } from "@/common/models/errorCodes";
import { ServiceResponse } from "@/common/models/serviceResponse";
import { env } from "@/common/utils/envConfig";
import { logger } from "@/common/utils/logger";
import { daemonFor } from "@/integrations/rclone/client";
import { egressRepository } from "@/modules/egress/egressRepository";
import { resolveDownloadPath, resolveRealPath } from "@/modules/file/filePath";
import { remoteRepository } from "@/modules/remote/remoteRepository";
import { daemonForRemote, remoteFs } from "@/modules/remote/remoteService";
import { uploadRepository } from "./uploadRepository";

/** rclone addresses the local side by a real path inside its own container. */
const LOCAL_ROOT = env.DOWNLOADS_DIR;

/** Drizzle wraps driver errors, so the SQLSTATE lives one level down. */
function pgErrorCode(err: unknown): string | undefined {
	const direct = (err as { code?: string }).code;
	if (direct) return direct;
	return (err as { cause?: { code?: string } }).cause?.code;
}

/** Stats are bucketed per upload so progress is per-transfer, not global. */
export const groupFor = (id: string) => `upload/${id}`;

/**
 * What to add to the month's egress for a transfer that has reached `bytes`.
 *
 * A watermark, not a total: `bytesDone` is what has already been banked, so
 * each tick charges only the movement since the last one. Banking the total at
 * the end instead meant an in-flight copy was invisible to the guard for
 * however many hours it ran, and a transfer that failed or was cancelled was
 * never counted at all — while Oracle counted every byte that left the NIC.
 *
 * Never negative: rclone forgets a group when it restarts and the stats come
 * back as zero, which is a lost counter rather than returned bytes.
 *
 * Only uploads. A restore is inbound traffic, which is not metered — counting
 * it would inflate the number that decides whether this box costs money.
 */
export function egressDelta(row: { bytesDone: number; direction: string }, bytes: number): number {
	if (row.direction !== "up") return 0;
	return Math.max(0, bytes - row.bytesDone);
}

/**
 * How many transfers may run at once.
 *
 * Two, because rclone itself is configured with --transfers=2 and this box has
 * 954 MB of RAM: the limit that matters is the upstream link and the buffers,
 * neither of which gets bigger by starting more copies.
 */
const MAX_RUNNING = 2;

const UNITS = ["B", "KB", "MB", "GB", "TB"];

/** Binary units, to match every size the web app prints. */
function human(bytes: number): string {
	let v = bytes;
	let i = 0;
	while (v >= 1024 && i < UNITS.length - 1) {
		v /= 1024;
		i++;
	}
	return `${i === 0 ? v.toFixed(0) : v.toFixed(v >= 100 ? 0 : 1)} ${UNITS[i]}`;
}

/**
 * What the transfer will actually move.
 *
 * Symlinks are skipped rather than followed — rclone does not follow them
 * either by default, so counting them would inflate the total and refuse
 * transfers that would have fitted. Files that vanish mid-walk are skipped for
 * the same reason a torrent can be deleted between queueing and starting.
 */
export async function sizeOnDisk(absPath: string): Promise<number> {
	let st: Awaited<ReturnType<typeof stat>>;
	try {
		st = await stat(absPath);
	} catch {
		return 0;
	}
	if (!st.isDirectory()) return st.size;

	let total = 0;
	const entries = await readdir(absPath, { withFileTypes: true }).catch(() => []);
	for (const e of entries) {
		if (e.isSymbolicLink()) continue;
		total += await sizeOnDisk(path.join(absPath, e.name));
	}
	return total;
}

class UploadService {
	/**
	 * Queues a copy of one path to a remote.
	 *
	 * Validates the path the same way browsing and downloading do — traversal and
	 * symlink escapes refused before anything is queued, because this one hands a
	 * path to a process that will read whatever it is given.
	 */
	async queue(remoteName: string, rawPath: string, direction: "up" | "down" = "up") {
		const meta = await remoteRepository.get(remoteName);
		if (!meta) {
			return ServiceResponse.failure("No such storage", null, ErrorCode.RESOURCE_NOT_FOUND, "REMOTE_NOT_FOUND");
		}

		const rel = (rawPath ?? "").replace(/^\/+/, "").replace(/\/+$/, "");
		if (!rel) {
			return ServiceResponse.failure("Nothing to transfer", null, ErrorCode.VALIDATION_ERROR, "VALIDATION_ERROR");
		}
		if (rel.split("/").includes("..")) {
			return ServiceResponse.failure("Invalid path", null, ErrorCode.VALIDATION_ERROR, "VALIDATION_ERROR");
		}

		// Uploading reads a local path, so it must exist and be inside the
		// downloads root. Restoring WRITES there, so the source is the remote and
		// there is nothing local to resolve yet — but the destination still has to
		// be contained, which resolveDownloadPath checks without requiring the
		// path to exist.
		let sizeBytes = 0;

		if (direction === "up") {
			const resolved = await resolveRealPath(rel);
			if (!resolved.ok) {
				logger.warn({ rawPath, reason: resolved.reason }, "upload refused");
				return ServiceResponse.failure("Path not found", null, ErrorCode.RESOURCE_NOT_FOUND, "RESOURCE_NOT_FOUND");
			}

			// Measured once, used twice: the fit check below, and the progress bar.
			// rclone does not report a total until a transfer ends, so without this
			// the UI can only pulse for the hours a large copy takes.
			sizeBytes = await sizeOnDisk(resolved.absPath);

			// Refuse a transfer that cannot finish, rather than discovering it an
			// hour in. A 38 GB upload into a 15 GB Drive fails at the provider
			// somewhere near the end, having spent the time and the egress, and
			// leaves a part-uploaded file occupying the account.
			//
			// Only when the provider actually reports free space: S3 has no such
			// number, and `about` returning nothing means unknown, not full.
			const about = await daemonFor(meta.kind).about(remoteFs(remoteName, meta.bucket, meta.prefix));
			if (about?.free != null && sizeBytes > about.free) {
				logger.info({ remoteName, rel, sizeBytes, free: about.free }, "upload refused - will not fit");
				return ServiceResponse.failure(
					`That is ${human(sizeBytes)} and ${remoteName} has only ${human(about.free)} free`,
					{ sizeBytes, freeBytes: about.free },
					ErrorCode.VALIDATION_ERROR,
					"REMOTE_FULL",
				);
			}
		} else {
			const contained = resolveDownloadPath(rel);
			if (!contained.ok) {
				logger.warn({ rawPath, reason: contained.reason }, "restore refused - destination escapes the downloads root");
				return ServiceResponse.failure("Invalid path", null, ErrorCode.VALIDATION_ERROR, "VALIDATION_ERROR");
			}
		}

		// Mirrors the source layout under the remote's prefix, so a bucket shared
		// with other things stays navigable. dstFs always names the REMOTE side;
		// which end is source and which is destination is decided by `direction`.
		const dstFs = `${remoteFs(remoteName, meta.bucket, meta.prefix)}/${rel}`.replace(/\/+$/, "");

		try {
			const [row] = await uploadRepository.create({
				id: uuidv7(),
				remoteName,
				srcPath: rel,
				dstFs,
				direction,
				status: "queued",
				// A restore has no local source to measure, so it stays 0 and the bar
				// stays indeterminate — which is the truth, not a missing feature.
				bytesTotal: sizeBytes,
			});
			return ServiceResponse.success(direction === "up" ? "Upload queued" : "Restore queued", row);
		} catch (err) {
			// The partial unique index rejects a second live upload of the same
			// path. That is the intended answer, not an error worth 500ing over.
			//
			// The code is on err.cause, not err: drizzle wraps the driver error in
			// its own, so checking err.code silently never matched and a duplicate
			// came back as a 500.
			if (pgErrorCode(err) === "23505") {
				return ServiceResponse.failure(
					"That is already transferring",
					null,
					ErrorCode.VALIDATION_ERROR,
					"UPLOAD_IN_PROGRESS",
				);
			}
			throw err;
		}
	}

	/**
	 * Starts as many queued transfers as there is room for.
	 *
	 * Every click used to start a copy immediately, so five clicks were five
	 * concurrent rclone jobs, each running its own --transfers=2, sharing one
	 * upstream on a 954 MB box. They do not finish sooner that way — they finish
	 * later, and the box swaps while they do. Two at a time, oldest first, and
	 * `queued` finally means what it says.
	 *
	 * claim() is what makes this safe to call from anywhere: the status check is
	 * in its WHERE clause, so two pumps racing cannot start the same row twice.
	 * The worst a race can do is overshoot the limit by one for a few seconds.
	 */
	async pump(): Promise<void> {
		const slots = MAX_RUNNING - (await uploadRepository.countRunning());
		if (slots <= 0) return;

		for (const row of await uploadRepository.queued(slots)) {
			await this.start(row.id);
		}
	}

	/**
	 * Starts the rclone transfer for a queued row.
	 *
	 * Called by the job handler. Returns immediately — rclone runs the copy
	 * asynchronously and progress is read back from its stats, so nothing here
	 * holds a worker slot for the length of a multi-gigabyte transfer.
	 */
	async start(id: string): Promise<void> {
		const row = await uploadRepository.claim(id);
		if (!row) return; // already running, or cancelled before it began

		try {
			// rclone needs different endpoints for a file and a directory, and it
			// will not work it out for us. Resolve again here rather than trusting
			// what was true at queue time — a torrent can finish, or be deleted,
			// between the two.
			const localFs = `${LOCAL_ROOT}/${row.srcPath}`;
			const group = groupFor(row.id);
			const rclone = await daemonForRemote(row.remoteName);

			// Which end is a directory decides the endpoint, and only the local
			// side can be stat'd. Uploading: ask the filesystem. Restoring: ask
			// rclone, because the answer lives at the provider.
			let isDir: boolean;
			if (row.direction === "up") {
				const resolved = await resolveRealPath(row.srcPath);
				if (!resolved.ok) throw new Error("The source no longer exists");
				isDir = (await stat(resolved.absPath)).isDirectory();
			} else {
				const parent = row.dstFs.slice(0, row.dstFs.lastIndexOf("/"));
				const leaf = row.dstFs.slice(row.dstFs.lastIndexOf("/") + 1);
				const siblings = await rclone.listPath(parent, "");
				const match = siblings.find((e) => e.Name === leaf);
				if (!match) throw new Error("That is no longer on the remote");
				isDir = match.IsDir;
			}

			const from = row.direction === "up" ? localFs : row.dstFs;
			const to = row.direction === "up" ? row.dstFs : localFs;

			const jobid = isDir
				? await rclone.copyDir({ srcFs: from, dstFs: to, group })
				: await rclone.copyFile({
						// Parent plus leaf on each side, which is what copyfile takes.
						srcFs: from.slice(0, from.lastIndexOf("/")),
						srcRemote: from.slice(from.lastIndexOf("/") + 1),
						dstFs: to.slice(0, to.lastIndexOf("/")),
						dstRemote: to.slice(to.lastIndexOf("/") + 1),
						group,
					});
			await uploadRepository.update(row.id, { rcloneJobId: jobid });
			logger.info({ uploadId: row.id, jobid, direction: row.direction, dst: row.dstFs }, "transfer started");
		} catch (err) {
			await uploadRepository.update(row.id, {
				status: "failed",
				error: (err as Error).message.slice(0, 500),
				finishedAt: new Date(),
			});
			logger.error({ err, uploadId: row.id }, "upload could not start");
		}
	}

	/**
	 * Rows plus live progress.
	 *
	 * Progress comes from rclone rather than the database because it changes
	 * every second and persisting that would be a write per second per transfer.
	 * The database holds what must survive a restart; rclone holds what is
	 * happening right now.
	 */
	async list() {
		const rows = await uploadRepository.recent(50);
		const live = rows.filter((r) => r.status === "running");
		// One read for every row, not one per row: this runs on every poll.
		const meta = live.length > 0 ? await remoteRepository.all() : {};

		const stats = new Map<string, { bytes: number; speed: number; eta: number | null }>();
		await Promise.all(
			live.map(async (r) => {
				try {
					const s = await daemonFor(meta[r.remoteName]?.kind).groupStats(groupFor(r.id));
					stats.set(r.id, { bytes: s.bytes ?? 0, speed: s.speed ?? 0, eta: s.eta ?? null });
				} catch {
					/* rclone restarted or the group has expired — fall back to the row */
				}
			}),
		);

		return ServiceResponse.success(
			"Uploads",
			rows.map((r) => {
				const s = stats.get(r.id);
				return {
					...r,
					bytesDone: s ? Math.max(r.bytesDone, s.bytes) : r.bytesDone,
					speedBps: s?.speed ?? 0,
					etaSeconds: s?.eta ?? null,
				};
			}),
		);
	}

	/**
	 * Re-queues a transfer that failed.
	 *
	 * A new row rather than resetting the old one: the failure is part of the
	 * history, and "this failed, then I retried it" is a more useful record than
	 * a row that quietly changed its mind. The partial unique index still
	 * prevents two live transfers of the same path.
	 */
	async retry(id: string) {
		const row = await uploadRepository.byId(id);
		if (!row) return ServiceResponse.failure("Not found", null, ErrorCode.RESOURCE_NOT_FOUND, "RESOURCE_NOT_FOUND");
		if (row.status === "queued" || row.status === "running") {
			return ServiceResponse.success("Already running", row);
		}

		const queued = await this.queue(row.remoteName, row.srcPath, row.direction);
		// Joins the back of the queue like anything else, rather than starting on
		// top of whatever is already running.
		if (queued.success) void this.pump();
		return queued;
	}

	async cancel(id: string) {
		const row = await uploadRepository.byId(id);
		if (!row) return ServiceResponse.failure("Not found", null, ErrorCode.RESOURCE_NOT_FOUND, "RESOURCE_NOT_FOUND");
		if (row.status !== "queued" && row.status !== "running") {
			return ServiceResponse.success("Already finished", row);
		}

		const rclone = await daemonForRemote(row.remoteName);
		if (row.rcloneJobId !== null) await rclone.stopJob(row.rcloneJobId).catch(() => undefined);

		// Whatever was sent before the stop is spent. Reconcile will not see this
		// row again — it is terminal the moment it is written — so the last
		// minute's bytes are banked here or not at all.
		const stats = await rclone.groupStats(groupFor(id)).catch(() => null);
		const bytes = Math.max(row.bytesDone, stats?.bytes ?? 0);
		const delta = egressDelta(row, bytes);

		const [updated] = await uploadRepository.update(id, {
			status: "cancelled",
			bytesDone: bytes,
			finishedAt: new Date(),
		});
		if (delta > 0) await egressRepository.bankRemoteUpload(delta);

		logger.info({ uploadId: id, bytes, delta }, "upload cancelled - partial data at the remote is left alone");
		// A slot just came free.
		void this.pump();
		return ServiceResponse.success("Cancelled", updated);
	}

	/** Finished transfers, paged and filterable — what the Cloud page reads. */
	async history(opts: { status?: "completed" | "failed" | "cancelled"; limit: number; offset: number }) {
		return ServiceResponse.success("History", await uploadRepository.history(opts));
	}

	async clearFinished() {
		const removed = await uploadRepository.clearFinished();
		return ServiceResponse.success("Cleared", { removed });
	}
}

export const uploadService = new UploadService();
