const { readFileSync, readdirSync } = require("node:fs");
const { parse } = require("@babel/parser");

for (const file of readdirSync(".").filter((name) => name.endsWith(".ts"))) {
	try {
		parse(readFileSync(file, "utf8"), { sourceType: "module", plugins: ["typescript"] });
	} catch (error) {
		throw new SyntaxError(`${file}: ${error.message}`);
	}
}
