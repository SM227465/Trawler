"use client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { api, type CreateTeraboxRemoteInput } from "@/lib/api";
import { cn } from "@/lib/cn";

const inputCls = cn(
	"h-9 w-full rounded-[var(--ct-radius-sm)] border border-border bg-surface-inset px-2.5",
	"text-sm text-fg outline-none transition-colors focus:border-accent placeholder:text-fg-subtle",
);

function Row({ id, label, hint, children }: { id: string; label: string; hint?: string; children: React.ReactNode }) {
	return (
		<div className="flex flex-col gap-1">
			<label htmlFor={id} className="text-xs font-medium text-fg">
				{label}
			</label>
			{children}
			{hint && <span className="text-[0.6875rem] text-fg-subtle">{hint}</span>}
		</div>
	);
}

/** Where the cookie is. Shown both when adding and when a cookie has expired. */
function CookieHelp() {
	return (
		<div className="flex flex-col gap-1.5 rounded-[var(--ct-radius-sm)] border border-border bg-surface-inset p-3 text-xs text-fg-muted">
			<span className="font-medium text-fg">Where to find it</span>
			<ol className="list-decimal space-y-0.5 pl-4">
				<li>Log in at terabox.com in your browser.</li>
				<li>
					Open developer tools (F12), then <span className="text-fg">Application</span> (Firefox:{" "}
					<span className="text-fg">Storage</span>) → <span className="text-fg">Cookies</span> → the TeraBox site.
				</li>
				<li>
					Copy the value of <code className="font-mono text-fg">ndus</code>.
				</li>
			</ol>
			<span className="text-[0.6875rem] text-fg-subtle">
				A whole Cookie header from the Network tab works too. Only ndus is kept.
			</span>
		</div>
	);
}

function ErrorLine({ error }: { error: unknown }) {
	return (
		<p className="rounded-[var(--ct-radius-sm)] bg-status-errored-soft px-3 py-2 text-sm text-status-errored">
			{error instanceof Error ? error.message : "That did not work."}
		</p>
	);
}

export function AddTeraboxRemote({ onDone }: { onDone: () => void }) {
	const qc = useQueryClient();
	const [form, setForm] = useState<CreateTeraboxRemoteInput>({ name: "", cookie: "" });
	const set = (k: keyof CreateTeraboxRemoteInput, v: string) => setForm((f) => ({ ...f, [k]: v }));

	const create = useMutation({
		mutationFn: () => api.createTeraboxRemote(form),
		onSuccess: () => {
			qc.invalidateQueries({ queryKey: ["remotes"] });
			setForm({ name: "", cookie: "" });
			onDone();
		},
	});

	return (
		<div className="flex flex-col gap-4">
			<div className="rounded-[var(--ct-radius-sm)] bg-status-paused-soft px-3 py-2 text-xs text-fg">
				Unofficial. TeraBox has no API for this, so Trawler signs in the way your browser does, with its session cookie.
				The cookie stops working after a while, or when that browser logs out, and you paste a new one. Free accounts
				are slow to upload to, and heavy use can get the account asked to pass a check.
			</div>

			<div className="grid gap-3 sm:grid-cols-2">
				<Row id="tb-name" label="Name" hint="How you refer to it here.">
					<input
						id="tb-name"
						className={inputCls}
						value={form.name}
						onChange={(e) => set("name", e.target.value)}
						placeholder="terabox"
					/>
				</Row>

				<Row id="tb-prefix" label="Folder (optional)" hint="Everything lands under this folder.">
					<input
						id="tb-prefix"
						className={inputCls}
						value={form.prefix ?? ""}
						onChange={(e) => set("prefix", e.target.value)}
						placeholder="Trawler"
					/>
				</Row>
			</div>

			<Row
				id="tb-domain"
				label="TeraBox address (optional)"
				hint="Accounts live on different sites. Paste your address bar if it is not www.terabox.com, e.g. dm.1024terabox.com."
			>
				<input
					id="tb-domain"
					className={inputCls}
					value={form.domain ?? ""}
					onChange={(e) => set("domain", e.target.value)}
					placeholder="www.terabox.com"
					autoComplete="off"
					spellCheck={false}
				/>
			</Row>

			<CookieHelp />

			<Row
				id="tb-cookie"
				label="ndus cookie"
				hint="Anyone holding this is logged in as you. It is kept on this server, outside the database."
			>
				<input
					id="tb-cookie"
					className={cn(inputCls, "font-mono text-xs")}
					type="password"
					value={form.cookie}
					onChange={(e) => set("cookie", e.target.value)}
					autoComplete="off"
					spellCheck={false}
				/>
			</Row>

			{create.isError && <ErrorLine error={create.error} />}

			<div className="flex justify-end gap-2">
				<Button variant="subtle" onClick={onDone}>
					Cancel
				</Button>
				<Button
					variant="primary"
					disabled={!form.name || !form.cookie || create.isPending}
					onClick={() => create.mutate()}
				>
					{create.isPending && <LoaderCircle className="size-4 animate-spin" aria-hidden />}
					{create.isPending ? "Checking…" : "Add storage"}
				</Button>
			</div>
		</div>
	);
}

/**
 * Replaces an expired cookie in place, so the remote keeps its name, its
 * history and any archive setting that points at it. The server tests the new
 * cookie and keeps the old one if the test fails.
 */
export function UpdateTeraboxCookie({
	name,
	open,
	onClose,
	onUpdated,
}: {
	name: string;
	open: boolean;
	onClose: () => void;
	onUpdated: () => void;
}) {
	const qc = useQueryClient();
	const [cookie, setCookie] = useState("");

	const update = useMutation({
		mutationFn: () => api.updateTeraboxCookie(name, cookie),
		onSuccess: () => {
			qc.invalidateQueries({ queryKey: ["remotes"] });
			setCookie("");
			onUpdated();
			onClose();
		},
	});

	return (
		<Dialog
			open={open}
			onClose={onClose}
			title={`New cookie for ${name}`}
			description="TeraBox cookies stop working after a while, or when the browser they came from logs out."
		>
			<div className="mt-4 flex flex-col gap-4">
				<CookieHelp />

				<Row id={`tb-cookie-${name}`} label="ndus cookie">
					<input
						id={`tb-cookie-${name}`}
						className={cn(inputCls, "font-mono text-xs")}
						type="password"
						value={cookie}
						onChange={(e) => setCookie(e.target.value)}
						autoComplete="off"
						spellCheck={false}
					/>
				</Row>

				{update.isError && <ErrorLine error={update.error} />}

				<div className="flex justify-end gap-2">
					<Button variant="subtle" onClick={onClose}>
						Cancel
					</Button>
					<Button variant="primary" disabled={!cookie || update.isPending} onClick={() => update.mutate()}>
						{update.isPending && <LoaderCircle className="size-4 animate-spin" aria-hidden />}
						{update.isPending ? "Checking…" : "Save cookie"}
					</Button>
				</div>
			</div>
		</Dialog>
	);
}
