import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), "utf8");

const markdownUnder = (dir: string): string[] =>
	readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
		const path = `${dir}/${entry.name}`;
		if (entry.isDirectory()) return markdownUnder(path);
		return entry.name.endsWith(".md") ? [path] : [];
	});

/** Every file an agent is pointed at for instructions or reference. */
const instructionFiles = [
	"AGENTS.md",
	"CLAUDE.md",
	"README.md",
	"convex/README.md",
	"tests/conformance/README.md",
	...markdownUnder("docs"),
];

const topLevel = new Set(readdirSync(root));
const FILE_EXTENSION = /\.(ts|tsx|mts|mjs|js|json|md|yml|yaml|sh|css)$/;

/** Repo paths a file names: `@imports`, relative links and backticked paths. */
function namedPaths(path: string): string[] {
	const text = read(path);
	const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
	const found: string[] = [];
	for (const [, target] of text.matchAll(/^@(\S+)\s*$/gm)) {
		found.push(join(dir, target));
	}
	for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
		if (/^[a-z]+:|^#/.test(target)) continue;
		found.push(join(dir, target.split("#")[0]));
	}
	for (const [, token] of text.matchAll(/`([^`\s]+)`/g)) {
		if (token.startsWith("/") || token.includes("…")) continue;
		const first = token.split("/")[0];
		const pathLike =
			(token.includes("/") && topLevel.has(first)) ||
			(!token.includes("/") &&
				FILE_EXTENSION.test(token) &&
				topLevel.has(token));
		if (pathLike) found.push(token);
	}
	return found;
}

describe("instruction files", () => {
	it("name only paths that exist", () => {
		const missing = instructionFiles.flatMap((file) =>
			namedPaths(file)
				.filter((target) => !existsSync(join(root, target)))
				.map((target) => `${file} -> ${target}`),
		);
		assert.deepEqual(missing, []);
	});

	it("use bun, not npm or npx", () => {
		const offenders = instructionFiles.filter((file) =>
			/\bnpm (run|install|i)\b|\bnpx\b/.test(read(file)),
		);
		assert.deepEqual(offenders, []);
	});

	it("pin package versions only as package.json does", () => {
		const pkg = JSON.parse(read("package.json"));
		const deps: Record<string, string> = {
			...pkg.dependencies,
			...pkg.devDependencies,
		};
		const wrong: string[] = [];
		for (const file of instructionFiles) {
			for (const [, name, version] of read(file).matchAll(
				/(@[\w-]+\/[\w.-]+)@(\d+\.\d+\.\d+)/g,
			)) {
				const pinned = deps[name]?.replace(/^[\^~]/, "");
				if (pinned !== version) {
					wrong.push(`${file}: ${name}@${version} (package.json ${pinned})`);
				}
			}
		}
		assert.deepEqual(wrong, []);
	});

	it("keep the Next.js block exactly as the installed next writes it", () => {
		const generator = read(
			"node_modules/next/dist/server/lib/generate-agent-files.js",
		);
		const template = generator.match(
			/function buildAgentRulesBlock\(\) \{\s*return `\$\{AGENT_RULES_START_MARKER\}([\s\S]*?)\$\{AGENT_RULES_END_MARKER\}`;/,
		)?.[1];
		assert.ok(template, "generator layout changed; update this test");
		const expected = `<!-- BEGIN:nextjs-agent-rules -->${template.replace(/\\`/g, "`")}<!-- END:nextjs-agent-rules -->`;
		assert.ok(
			read("AGENTS.md").startsWith(expected),
			"AGENTS.md must open with the block `next dev` writes",
		);
		assert.equal(read("CLAUDE.md").trim(), "@AGENTS.md");
	});
});

describe("CI environment", () => {
	it("sets only NEXT_PUBLIC_ variables the app reads", () => {
		const workflows = readdirSync(join(root, ".github/workflows")).map((f) =>
			read(`.github/workflows/${f}`),
		);
		const names = new Set(
			workflows.flatMap((text) =>
				[...text.matchAll(/\b(NEXT_PUBLIC_[A-Z0-9_]+):/g)].map((m) => m[1]),
			),
		);
		const sourceDirs = [
			"app",
			"components",
			"convex",
			"e2e",
			"hooks",
			"lib",
			"providers",
			"scripts",
		];
		const sourceFiles = (dir: string): string[] =>
			readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => {
				const path = `${dir}/${e.name}`;
				if (e.isDirectory())
					return e.name === "_generated" ? [] : sourceFiles(path);
				return /\.(ts|tsx|mts|mjs|js|sh)$/.test(e.name) ? [path] : [];
			});
		const source = [
			...sourceDirs.flatMap(sourceFiles),
			"next.config.ts",
			"proxy.ts",
		]
			.map(read)
			.join("\n");
		const unread = [...names].filter((name) => !source.includes(name));
		assert.deepEqual(unread, []);
	});
});
