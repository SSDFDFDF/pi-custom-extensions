/**
 * Test helper: node in this environment is not built with TypeScript support
 * (`ERR_NO_TYPESCRIPT`), so load the extension's `.ts` sources through the jiti
 * copy that ships with pi.
 */
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

const CANDIDATES = [
	`${process.env.HOME ?? ""}/.local/lib/node_modules/@agegr/pi-web/node_modules/jiti/lib/jiti.mjs`,
	`${process.env.HOME ?? ""}/.local/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs`,
	`${process.env.HOME ?? ""}/.pi/agent/npm/node_modules/jiti/lib/jiti.mjs`,
];

async function createJiti() {
	for (const candidate of CANDIDATES) {
		if (!existsSync(candidate)) continue;
		const module = await import(pathToFileURL(candidate).href);
		return (module.createJiti ?? module.default?.createJiti)(import.meta.url);
	}
	const fallback = await import("jiti").catch(() => undefined);
	if (fallback) return (fallback.createJiti ?? fallback.default?.createJiti)(import.meta.url);
	throw new Error("jiti not found: install it with `npm i -D jiti` or run inside a pi install");
}

let jiti;

export async function loadTs(specifier) {
	jiti ??= await createJiti();
	return await jiti.import(specifier);
}
