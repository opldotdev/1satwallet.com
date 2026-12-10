import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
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

/**
 * Repo paths a Markdown text names, each as candidates (any one may exist):
 * `@imports` and relative links resolve from the file's folder; a backticked
 * path resolves from the repo root, and a bare file name from the file's
 * folder or the root.
 */
export function namedPaths(
	text: string,
	dir: string,
	isTopLevel: (name: string) => boolean = (name) => topLevel.has(name),
): Array<{ name: string; candidates: string[] }> {
	const found: Array<{ name: string; candidates: string[] }> = [];
	for (const [, target] of text.matchAll(/^@(\S+)\s*$/gm)) {
		found.push({ name: target, candidates: [join(dir, target)] });
	}
	for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
		if (/^[a-z][a-z0-9+.-]*:|^\/\/|^#/i.test(target)) continue;
		const path = target.split("#")[0];
		found.push({ name: target, candidates: [join(dir, path)] });
	}
	for (const [, token] of text.matchAll(/`([^`\s]+)`/g)) {
		if (/^\/|^[a-z]+:|…|[<>*{}]/.test(token)) continue;
		if (token.includes("/")) {
			const first = token.split("/")[0];
			if (isTopLevel(first) || FILE_EXTENSION.test(token)) {
				found.push({ name: token, candidates: [token] });
			}
		} else if (FILE_EXTENSION.test(token)) {
			found.push({ name: token, candidates: [join(dir, token), token] });
		}
	}
	return found;
}

/** True when `text` tells the reader to run an npm or npx command. */
export function usesNpm(text: string): boolean {
	return /(^|[\s`$(|&;])(npm\s+[a-z]|npx\s+[@a-z.])/im.test(text);
}

/** Package specs a text names: `name@1.2.3`, prerelease tags included. */
export function packageSpecs(
	text: string,
): Array<{ name: string; version: string }> {
	return [
		...text.matchAll(
			/(?<![\w./@-])(@[\w-]+\/[\w.-]+|[a-z][\w.-]*)@(\d+\.\d+\.\d+(?:-[\w.]+)?)/g,
		),
	].map(([, name, version]) => ({ name, version }));
}

describe("repo rule helpers", () => {
	it("find paths in links, imports, backticks and bare file names", () => {
		const names = namedPaths(
			"@AGENTS.md\n[a](../lib/x.ts) [b](https://x.dev) [c](//x.org/p) `lob/y.ts` `p color plan` `z.ts` `/wallet`",
			"docs",
			(name) => name === "lib",
		).map((p) => p.name);
		assert.deepEqual(names, ["AGENTS.md", "../lib/x.ts", "lob/y.ts", "z.ts"]);
	});

	it("spot npm commands but not prose", () => {
		for (const text of [
			"npm ci",
			"`npm test`",
			"npm\tinstall",
			"run npx convex dev",
		]) {
			assert.equal(usesNpm(text), true, text);
		}
		assert.equal(usesNpm("Use Bun in place of npm."), false);
	});

	it("read whole package specs", () => {
		assert.deepEqual(packageSpecs("`next@16.4.5` and @bsv/sdk@4.2.1-beta.1"), [
			{ name: "next", version: "16.4.5" },
			{ name: "@bsv/sdk", version: "4.2.1-beta.1" },
		]);
	});
});

describe("instruction files", () => {
	it("name only paths that exist", () => {
		const missing = instructionFiles.flatMap((file) =>
			namedPaths(read(file), dirname(file))
				.filter(({ candidates }) =>
					candidates.every((c) => !existsSync(join(root, c))),
				)
				.map(({ name }) => `${file} -> ${name}`),
		);
		assert.deepEqual(missing, []);
	});

	it("use bun, not npm or npx", () => {
		assert.deepEqual(
			instructionFiles.filter((file) => usesNpm(read(file))),
			[],
		);
	});

	it("pin package versions only as package.json does", () => {
		const pkg = JSON.parse(read("package.json"));
		const deps: Record<string, string> = {
			...pkg.dependencies,
			...pkg.devDependencies,
		};
		const wrong: string[] = [];
		for (const file of instructionFiles) {
			for (const { name, version } of packageSpecs(read(file))) {
				const declared = deps[name];
				if (declared === undefined && !name.startsWith("@")) continue;
				if (declared?.replace(/^[\^~]/, "") !== version) {
					wrong.push(`${file}: ${name}@${version} (package.json ${declared})`);
				}
			}
		}
		assert.deepEqual(wrong, []);
	});

	it("carry the Next.js block the installed next writes", () => {
		const require = createRequire(join(root, "package.json"));
		const { hasCurrentAgentRules } =
			require("next/dist/server/lib/generate-agent-files.js") as {
				hasCurrentAgentRules: (dir: string) => boolean;
			};
		assert.equal(hasCurrentAgentRules(root), true);
	});

	it("import AGENTS.md from CLAUDE.md", () => {
		assert.equal(read("CLAUDE.md").trim(), "@AGENTS.md");
	});
});

/** `NEXT_PUBLIC_` names a workflow's env mappings set (comments ignored). */
export function workflowPublicEnv(yaml: string): string[] {
	return yaml
		.split("\n")
		.map((line) => line.replace(/\s#.*$/, ""))
		.flatMap((line) => {
			const m = line.match(/^\s*["']?(NEXT_PUBLIC_[A-Z0-9_]+)["']?\s*:/);
			return m ? [m[1]] : [];
		});
}

describe("CI environment", () => {
	it("parses env keys, quoted or not, and skips comments", () => {
		assert.deepEqual(
			workflowPublicEnv(
				'env:\n  NEXT_PUBLIC_A: x\n  "NEXT_PUBLIC_B": y\n  # NEXT_PUBLIC_C: z\n',
			),
			["NEXT_PUBLIC_A", "NEXT_PUBLIC_B"],
		);
	});

	it("sets only NEXT_PUBLIC_ variables the app reads", () => {
		const names = new Set(
			readdirSync(join(root, ".github/workflows")).flatMap((f) =>
				workflowPublicEnv(read(`.github/workflows/${f}`)),
			),
		);
		const sourceFiles = (dir: string): string[] =>
			readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => {
				const path = `${dir}/${e.name}`;
				if (e.isDirectory()) {
					return e.name === "_generated" ? [] : sourceFiles(path);
				}
				return /\.(ts|tsx|mts|mjs|js|sh)$/.test(e.name) ? [path] : [];
			});
		const source = [
			..."app components convex e2e hooks lib providers scripts"
				.split(" ")
				.flatMap(sourceFiles),
			"next.config.ts",
			"proxy.ts",
		]
			.map(read)
			.join("\n");
		const unread = [...names].filter(
			(name) =>
				!new RegExp(`process\\.env\\.${name}\\b|\\$\\{?${name}\\b`).test(
					source,
				),
		);
		assert.deepEqual(unread, []);
	});
});
