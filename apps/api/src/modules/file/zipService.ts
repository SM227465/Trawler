import type { ReadStream } from "node:fs";
import { type FileHandle, open, readdir, stat } from "node:fs/promises";
import path from "node:path";
// archiver v8 exports named classes; the callable default of v5/v6 is gone.
import { ZipArchive } from "archiver";
import type { Response } from "express";
import { logger } from "@/common/utils/logger";
import { resolveRealPath } from "./filePath";

/**
 * Streamed folder download.
 *
 * This is the ONE place bytes pass through Node, and it is unavoidable: a zip
 * has to be produced by something, and Caddy cannot. Everything here exists to
 * keep that cost as close to a passthrough as possible.
 *
 *   · store, not deflate — the payload is already-compressed video. Compressing
 *     it burns CPU to make the file marginally BIGGER.
 *   · zip64 — a torrent folder can easily exceed the 4 GB / 65535-entry limits.
 *   · a hard concurrency cap — two of these on a 1 GB Oracle box is plenty.
 *
 * No Content-Length and no Range: the size is not known until the last byte is
 * written, so the response is chunked and cannot be resumed. That is inherent to
 * streaming a zip, and the UI says so rather than letting it surprise anyone.
 */

const MAX_CONCURRENT = 2;
let active = 0;

export const zipSlotsInUse = () => active;

export interface ZipEntry {
	absPath: string;
	relPath: string;
	size: number;
}

/** Depth-first walk, refusing anything that escapes the downloads root. */
export async function collectEntries(relDir: string): Promise<ZipEntry[]> {
	const out: ZipEntry[] = [];

	async function walk(rel: string) {
		const resolved = await resolveRealPath(rel);
		if (!resolved.ok) {
			logger.warn({ rel, reason: resolved.reason }, "zip: skipping path outside the downloads root");
			return;
		}

		const dirents = await readdir(resolved.absPath, { withFileTypes: true });
		for (const d of dirents) {
			if (d.name.startsWith(".") || d.name.endsWith(".!qB")) continue;
			const childRel = `${rel}/${d.name}`;

			if (d.isDirectory()) {
				await walk(childRel);
				continue;
			}
			// Symlinks are walked through resolveRealPath, never followed blindly.
			const child = await resolveRealPath(childRel);
			if (!child.ok) continue;

			try {
				const st = await stat(child.absPath);
				if (st.isFile()) {
					out.push({
						absPath: child.absPath,
						relPath: path.relative(relDir, childRel).split(path.sep).join("/"),
						size: st.size,
					});
				}
			} catch {
				/* vanished between readdir and stat */
			}
		}
	}

	await walk(relDir);
	return out;
}

function setZipHeaders(res: Response, name: string) {
	res.setHeader("Content-Type", "application/zip");
	res.setHeader(
		"Content-Disposition",
		`attachment; filename="${name.replace(/["\\]/g, "")}.zip"; filename*=UTF-8''${encodeURIComponent(name)}.zip`,
	);
	// The response is chunked; make it explicit that ranges are not supported.
	res.setHeader("Accept-Ranges", "none");
}

/**
 * Starts the zip and returns; the rest runs on the response's events.
 *
 * The slot belongs to the response: taken here, given back on its `close`, which
 * fires however it ends. It used to wait on archive.finalize(), a promise that
 * never settles once the archive is aborted, so each cancelled download kept its
 * slot for good and the third attempt got a 503 until the API restarted.
 */
export async function streamZip(relDir: string, res: Response): Promise<void> {
	const name = path.basename(relDir) || "download";

	// Express routes HEAD to GET handlers, and Node discards a HEAD's body rather
	// than pushing back. Download managers probe with HEAD first, and that probe
	// used to read the entire folder off disk, holding a slot, for nobody.
	if (res.req.method === "HEAD") {
		const found = (await collectEntries(relDir)).length > 0;
		if (found) setZipHeaders(res, name);
		res.status(found ? 200 : 404).end();
		return;
	}

	if (active >= MAX_CONCURRENT) {
		res
			.status(503)
			.setHeader("Retry-After", "30")
			.type("text/plain")
			.send("Two folders are already being zipped. Try again when one of them finishes.\n");
		return;
	}

	// Before the first await, or two requests can both pass the check above.
	active++;
	const archive = new ZipArchive({ zlib: { level: 0 }, store: true, forceZip64: true });
	let current: ReadStream | null = null;
	let closed = false;

	res.once("close", () => {
		active--;
		closed = true;
		if (res.writableFinished) return;
		// The client went away. Nothing else will ever finish reading this file.
		current?.destroy();
		archive.abort();
		archive.destroy();
	});

	const entries = await collectEntries(relDir);
	if (closed) return;
	if (entries.length === 0) {
		res.status(404).end();
		return;
	}

	// Set headers only once we know there is something to send — after this
	// point an error can no longer become a clean status code.
	setZipHeaders(res, name);

	archive.on("warning", (err: Error) => logger.warn({ err, relDir }, "zip warning"));
	archive.on("error", (err: Error) => {
		logger.error({ err, relDir }, "zip failed mid-stream");
		res.destroy(err);
	});

	// One file open at a time, each opened when its turn comes. Opening them all up
	// front held a descriptor per file for the whole transfer, and with no listener
	// on those streams an unreadable file took the whole API down.
	let next = 0;
	const appendNext = async () => {
		if (closed) return;
		const entry = entries[next++];
		if (!entry) {
			// A rejection here is also an `error` event, handled above.
			archive.finalize().catch(() => {});
			return;
		}

		let file: FileHandle;
		try {
			file = await open(entry.absPath);
		} catch (err) {
			// Deleted since the listing, so it is no longer part of this folder. Hours
			// into a big transfer, that must not cost the rest of the download.
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				logger.warn({ relDir, file: entry.relPath }, "zip skipped a file deleted since the listing");
				return appendNext();
			}
			return cut(err as Error, entry.relPath);
		}
		if (closed) return void file.close();

		current = file.createReadStream();
		current.on("error", (err) => cut(err, entry.relPath));
		archive.append(current, { name: `${name}/${entry.relPath}` });
	};
	// A zip cannot report an error once it has started, so the transfer is cut, which
	// the client sees as a failed download rather than a silently incomplete one.
	const cut = (err: Error, file: string) => {
		logger.error({ err, relDir, file }, "zip could not read a file");
		res.destroy(err);
	};
	archive.on("entry", () => void appendNext());

	archive.pipe(res);
	void appendNext();

	const total = entries.reduce((sum, e) => sum + e.size, 0);
	logger.info({ relDir, files: entries.length, totalBytes: total }, "streaming zip");
}
