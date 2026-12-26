import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

// Resolve the invoking package's devDependency first; allow the offline checkout's copy.
const require = createRequire(import.meta.url);
const { transformSync } = require(require.resolve("esbuild", { paths: [process.cwd(), "../pi-loop"] }));

function compile(sourcefile) {
	return transformSync(readFileSync(sourcefile, "utf8"), {
		sourcefile, loader: "ts", format: "esm", target: "node22",
	}).code;
}

if (import.meta.main) {
	// Syntax check only: never evaluate extension code.
	for (const file of process.argv.slice(2)) compile(file);
} else {
	registerHooks({
		load(url, context, nextLoad) {
			if (!url.startsWith("file:") || !new URL(url).pathname.endsWith(".ts")) return nextLoad(url, context);
			return { format: "module", source: compile(fileURLToPath(url)), shortCircuit: true };
		},
	});
}
