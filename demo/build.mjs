// Usage: npm run demo   (writes demo/dist)
// The demo site: the dashboard's own pages, made by the real code from made-up data and saved as files.
// There is no server behind it, so nothing in it does anything or stores anything.
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const out = at("./dist");
const bundle = at("./.build/site.mjs");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await build({
	entryPoints: [at("./site.ts")],
	bundle: true,
	platform: "node",
	format: "esm",
	outfile: bundle,
	logLevel: "warning",
	// The same stand-ins for Workers-only modules as in the tests, and the tests' database.
	alias: { "cloudflare:sockets": at("../test/helpers/sockets.ts"), "cloudflare:email": at("../test/helpers/email.ts") },
	define: { __dirname: JSON.stringify(at("../test/helpers")) },
});
const { writeSite } = await import(pathToFileURL(bundle).href);
const { pages, languages } = await writeSite(out);
for (const file of ["apple-touch-icon.png", "icon-192.png"]) cpSync(at(`../public/${file}`), `${out}/${file}`);
for (const file of ["demo.js", "start.js"]) cpSync(at(`./${file}`), `${out}/${file}`);
rmSync(at("./.build"), { recursive: true, force: true });
console.log(`${pages} pages in ${languages} languages: demo/dist`);
