import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Resolve before offlineSdk replaces HOME. Prefer the declared devDependency.
function resolveJiti() {
	try {
		return import.meta.resolve("jiti");
	} catch (error) {
		if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
		for (const base of [
			".local/lib/node_modules/@agegr/pi-web/node_modules",
			".local/lib/node_modules/@earendil-works/pi-coding-agent/node_modules",
			".pi/agent/npm/node_modules",
		]) {
			const file = `${process.env.HOME}/${base}/jiti/lib/jiti.mjs`;
			if (existsSync(file)) return pathToFileURL(file).href;
		}
		throw error;
	}
}

export const { createJiti } = await import(resolveJiti());
const jiti = createJiti(import.meta.url);
export const loadTs = (specifier) => jiti.import(specifier);
