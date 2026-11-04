import { chmod, mkdir, mkdtemp, open, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import http, { type ClientRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Real sockets, real files, the real router. These bugs live in how a response
 * ends: a cancelled download used to keep its slot for good, so two cancels meant
 * a 503 on every later zip until the API restarted. Mocking the response would
 * test nothing that matters.
 */

/** Far more than socket buffers hold, so an unread response really does stall. Sparse, so it costs no disk. */
const BIG = 64 * 1024 * 1024;
/** The end-of-central-directory record, which is what makes a zip finished. */
const END_OF_ZIP = Buffer.from([0x50, 0x4b, 0x05, 0x06]);

let root: string;
let server: Server;
let base: string;
let sign: (dirPath: string) => Promise<string>;
let slotsInUse: () => number;

type Open = { req: ClientRequest; res: IncomingMessage };

/** Resolves once headers arrive. Unread after that, so the server stalls on backpressure. */
const request = (dir: string, method = "GET"): Promise<Open> =>
	sign(dir).then(
		(token) =>
			new Promise((resolve, reject) => {
				const req = http.request(`${base}/zip/${token}/x.zip`, { method, agent: false }, (res) =>
					resolve({ req, res }),
				);
				req.on("error", reject);
				req.end();
			}),
	);

const readAll = (res: IncomingMessage): Promise<Buffer> =>
	new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		res.on("data", (c: Buffer) => chunks.push(c));
		res.on("end", () => resolve(Buffer.concat(chunks)));
		res.on("error", reject);
		// A stream paused by firstChunk does not restart just because of a new listener.
		res.resume();
	});

/** Waits for the first bytes, then stops reading: the server stalls on backpressure, right there. */
const firstChunk = (res: IncomingMessage) =>
	new Promise<void>((resolve) => {
		res.once("data", () => {
			res.pause();
			resolve();
		});
	});

/** Cancels the way a browser does: reads a little, then drops the connection. */
const cancelMidway = async (dir: string) => {
	const { req, res } = await request(dir);
	expect(res.statusCode).toBe(200);
	await firstChunk(res);
	req.destroy();
};

const eventually = async (check: () => Promise<boolean>, ms = 5000) => {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error("condition was not met in time");
};

const slotsFree = () => eventually(async () => slotsInUse() === 0);

const openFilesInRoot = async () => {
	const links = await Promise.all(
		(await readdir("/proc/self/fd")).map((fd) => readlink(`/proc/self/fd/${fd}`).catch(() => "")),
	);
	return links.filter((l) => l.startsWith(root)).length;
};

const big = async (file: string) => {
	const h = await open(file, "w");
	await h.truncate(BIG);
	await h.close();
};

beforeAll(async () => {
	root = await realpath(await mkdtemp(path.join(os.tmpdir(), "trawler-zip-")));
	await mkdir(path.join(root, "Small/sub"), { recursive: true });
	await writeFile(path.join(root, "Small/a.txt"), "first file contents");
	await writeFile(path.join(root, "Small/empty.txt"), "");
	await writeFile(path.join(root, "Small/sub/b.txt"), "nested file contents");
	await mkdir(path.join(root, "Big"));
	await big(path.join(root, "Big/one.bin"));
	await big(path.join(root, "Big/two.bin"));
	await mkdir(path.join(root, "Empty"));

	// The downloads root is read once, at import.
	vi.stubEnv("DOWNLOADS_DIR", root);
	vi.resetModules();
	const { zipRouter } = await import("../zipRouter");
	const { signDownloadToken } = await import("../downloadToken");
	({ zipSlotsInUse: slotsInUse } = await import("../zipService"));
	sign = (dirPath) => signDownloadToken({ dirPath, userId: "test-user" });

	const app = express();
	app.use("/zip", zipRouter);
	await new Promise<void>((resolve) => {
		server = app.listen(0, "127.0.0.1", () => resolve());
	});
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

describe("folder zip downloads", { timeout: 20_000 }, () => {
	it("streams a complete archive, and several in a row never run out of slots", async () => {
		for (let i = 0; i < 4; i++) {
			const { res } = await request("Small");
			expect(res.statusCode).toBe(200);
			expect(res.headers["content-type"]).toBe("application/zip");
			const zip = await readAll(res);

			// Stored, not deflated, so the bytes are there verbatim.
			for (const text of [
				"Small/a.txt",
				"Small/sub/b.txt",
				"Small/empty.txt",
				"first file contents",
				"nested file contents",
			]) {
				expect(zip.includes(text)).toBe(true);
			}
			expect(zip.includes(END_OF_ZIP)).toBe(true);
			await slotsFree();
		}
	});

	it("gives a cancelled download's slot back", async () => {
		await cancelMidway("Big");
		await cancelMidway("Big");
		await slotsFree();

		const { res } = await request("Small");
		expect(res.statusCode).toBe(200);
		await readAll(res);
	});

	it("still refuses a third download while two are really running, and says why", async () => {
		await slotsFree();
		const running = [await request("Big"), await request("Big")];
		expect(running.map((r) => r.res.statusCode)).toEqual([200, 200]);

		const third = await request("Small");
		expect(third.res.statusCode).toBe(503);
		expect(third.res.headers["retry-after"]).toBe("30");
		expect((await readAll(third.res)).toString()).toContain("already being zipped");

		for (const r of running) r.req.destroy();
		await slotsFree();
	});

	it("answers a HEAD from the headers, taking no slot and reading nothing", async () => {
		await slotsFree();
		const running = [await request("Big"), await request("Big")];

		// Both slots are busy, so this can only succeed by not needing one.
		const { res } = await request("Small", "HEAD");
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toBe("application/zip");
		expect(res.headers["accept-ranges"]).toBe("none");
		expect((await readAll(res)).length).toBe(0);

		expect((await request("Empty", "HEAD")).res.statusCode).toBe(404);

		for (const r of running) r.req.destroy();
		await slotsFree();
	});

	it("releases the slot for an empty folder", async () => {
		await slotsFree();
		for (let i = 0; i < 3; i++) {
			const { res } = await request("Empty");
			expect(res.statusCode).toBe(404);
			res.resume();
		}
		await slotsFree();
	});

	it.runIf(process.platform === "linux")("leaves no file open after a cancel, and holds one at a time", async () => {
		await slotsFree();
		await eventually(async () => (await openFilesInRoot()) === 0);

		const { req, res } = await request("Big");
		await firstChunk(res);
		// Two big files in the folder, stalled in the first: only that one is open.
		expect(await openFilesInRoot()).toBe(1);

		req.destroy();
		await eventually(async () => (await openFilesInRoot()) === 0);
	});

	it("leaves out a file deleted during the zip, and finishes the rest", async () => {
		await slotsFree();
		await mkdir(path.join(root, "Vanishing"));
		await big(path.join(root, "Vanishing/one.bin"));
		await big(path.join(root, "Vanishing/two.bin"));

		const { res } = await request("Vanishing");
		await firstChunk(res);
		// Whichever came first stays readable through its open descriptor. The
		// other is gone by the time its turn comes.
		await rm(path.join(root, "Vanishing/one.bin"));
		await rm(path.join(root, "Vanishing/two.bin"));

		// The central directory at the end lists what actually went in.
		const zip = await readAll(res);
		const names = ["Vanishing/one.bin", "Vanishing/two.bin"].filter((n) => zip.includes(n));
		expect(names).toHaveLength(1);
		expect(zip.includes(END_OF_ZIP)).toBe(true);
		await slotsFree();
	});

	// Root reads anything, so there the file would simply be zipped.
	it.skipIf(process.getuid?.() === 0)(
		"cuts the transfer on an unreadable file, rather than crashing the API",
		async () => {
			await slotsFree();
			await mkdir(path.join(root, "Locked"));
			await writeFile(path.join(root, "Locked/secret.txt"), "nope");
			await chmod(path.join(root, "Locked/secret.txt"), 0o000);

			// A failed download, never a clean end on a short zip. Unhandled, this error
			// is an uncaught exception, which would fail this run and kill a real server.
			await expect(request("Locked").then(({ res }) => readAll(res))).rejects.toThrow();
			await slotsFree();
		},
	);
});
