/**
 * Per-framework scaffold via the framework's OFFICIAL creator, never a
 * hand-authored skeleton. A model hand-writing package.json/config/entry files
 * reproduces its stale training priors — wrong dep versions, the Tailwind-v4
 * `bg-white` trap, the Vite-config-leaked-into-Next hybrid. The official creator
 * emits TODAY's correct baseline by construction, so the whole class of skeleton
 * bugs disappears at the source.
 *
 * Each entry carries: the creator's fully non-interactive command (run with `.`
 * as target in the EMPTY app dir — it scaffolds in place, no prompts, at current
 * versions), and the LAX base-path patch to apply AFTER, which lives in a
 * DIFFERENT config key per framework (so assets resolve under the /apps/<id>/
 * proxy). `verified` marks the creators checked non-interactive at runtime
 * (Vite, Next, React Router); the rest carry each tool's documented
 * non-interactive flags.
 * `framework` is the prompt intent (inferFrameworkFromPrompt); anything unnamed
 * falls back to Vite + React, LAX's lightest, most reliable SPA stack.
 */
import type { DetectedFramework } from "./framework-detect.js";

interface FrameworkScaffold {
	label: string;
	/** Official creator, fully non-interactive, run in the empty app dir. */
	creator: string;
	/** LAX base-path config to apply after the creator runs. Framework-specific key. */
	basePatch: (appName: string) => string;
	/** True when the creator command was checked non-interactive at runtime. */
	verified?: boolean;
}

// "remix" is a kind detected on disk (an existing Remix v2 app), never one a
// new project is created as: a Remix ask is a React Router project.
const SCAFFOLDS: Record<Exclude<DetectedFramework, "static" | "unknown" | "remix">, FrameworkScaffold> = {
	vite: {
		label: "Vite + React",
		creator: "npm create vite@latest . -- --template react-ts",
		basePatch: (n) => `In vite.config.ts set \`base: '/apps/${n}/'\` AND the HMR client port to the dev port — \`server: { port: <P>, host: '127.0.0.1', strictPort: true, hmr: { clientPort: <P>, host: 'localhost' } }\`. Without this, assets and hot-reload 404.`,
		verified: true,
	},
	nextjs: {
		label: "Next.js",
		creator: `npx create-next-app@latest . --ts --eslint --app --no-src-dir --no-tailwind --no-turbopack --import-alias "@/*" --use-npm --skip-install --yes`,
		basePatch: (n) => `In next.config.ts set \`basePath: '/apps/${n}', assetPrefix: '/apps/${n}'\` so assets resolve under the proxy. Next owns its own HMR — do NOT add a vite.config or an hmr.clientPort.`,
		verified: true,
	},
	nuxt: {
		label: "Nuxt",
		// nuxi 4 refuses a non-interactive terminal without --template, and refuses
		// the existing (empty) app dir without --force (live 2026-10-18). Its
		// boolean flags take the --no- form: `--gitInit false` still made a repo
		// inside the app, and without --no-install it ran npm itself, where npm
		// 10's resolver crashed (live 2026-10-19). The install is the build's own
		// step, as for every other creator.
		creator: "npx nuxi@latest init . --template minimal --force --packageManager npm --no-install --no-gitInit",
		basePatch: (n) => `Set \`app.baseURL: '/apps/${n}/'\` in nuxt.config. Nuxt owns its own bundler — do NOT add a standalone vite.config.`,
	},
	sveltekit: {
		label: "SvelteKit",
		creator: "npx sv create . --template minimal --types ts --no-add-ons --no-install",
		basePatch: (n) => `Set \`kit.paths.base: '/apps/${n}'\` in svelte.config.js (no trailing slash). SvelteKit owns its own bundler — do NOT add a standalone vite.config.`,
	},
	astro: {
		label: "Astro",
		creator: "npm create astro@latest . -- --template minimal --typescript strict --no-install --no-git --skip-houston --yes",
		basePatch: (n) => `Set \`base: '/apps/${n}/'\` in astro.config. Astro owns its own bundler — do NOT add a standalone vite.config.`,
	},
	// Remix merged into React Router (v7 on); create-remix is deprecated upstream.
	"react-router": {
		label: "React Router (formerly Remix)",
		creator: "npx create-react-router@latest . --no-install --no-git-init --no-agent-skills --yes",
		basePatch: (n) => `Set \`basename: '/apps/${n}/'\` in react-router.config.ts AND the matching vite \`base: '/apps/${n}/'\` in its vite.config.ts (routes and assets both live under the proxy). React Router's Vite plugin is its bundler — do NOT add a second standalone vite.config.`,
		verified: true,
	},
};

/** Every framework's official creator command, for the live scaffold test
 *  (test/scaffold-live.test.ts) that runs each one for real. */
export function scaffoldCreators(): Array<{ framework: keyof typeof SCAFFOLDS; label: string; creator: string }> {
	return (Object.keys(SCAFFOLDS) as Array<keyof typeof SCAFFOLDS>).map((framework) => ({
		framework, label: SCAFFOLDS[framework].label, creator: SCAFFOLDS[framework].creator,
	}));
}

/** Resolve the scaffold for a prompt-inferred framework; unnamed/static → Vite default. */
function scaffoldFor(framework: DetectedFramework): FrameworkScaffold {
	if (framework === "static" || framework === "unknown") return SCAFFOLDS.vite;
	if (framework === "remix") return SCAFFOLDS["react-router"];
	return SCAFFOLDS[framework] ?? SCAFFOLDS.vite;
}

/** App-relative path of the scaffold manifest the harness drops when it OWNS a
 *  build's baseline. Its presence + `ownedPaths` are what the write-guard keys
 *  the config-file lock on — one source of truth, read by both the runner
 *  (build-app-spawn) and the guard (write-guard). */
export const SCAFFOLD_MANIFEST_REL = ".lax/scaffold.json";

export interface ScaffoldManifest {
	framework: DetectedFramework;
	/** App-relative paths the harness generated and owns; the write-guard rejects
	 *  model writes/edits to these so the model can only add code under src/. */
	ownedPaths: string[];
}

export interface ScaffoldPlan {
	/** Shell commands run IN ORDER in the (empty) app dir. Fixed + trusted —
	 *  no interpolated user input, so no shell-injection surface. */
	commands: string[];
	/** Files written (OVERWRITING the creator's output) after the commands run —
	 *  the LAX-canonical vite.config + a Tailwind-v4 stylesheet entry. */
	files: { path: string; content: string }[];
	manifest: ScaffoldManifest;
}

// create-vite react-ts + a Tailwind-v4 install produce these; the harness owns
// them (writes them itself, then locks them) so the model can't downgrade the
// deps or leak a second framework's config into them.
const VITE_OWNED_PATHS = [
	"package.json",
	"package-lock.json",
	"vite.config.ts",
	"tsconfig.json",
	"tsconfig.app.json",
	"tsconfig.node.json",
];

/**
 * True when the harness runs the creator + owns the baseline for this framework,
 * rather than merely ADVISING the model to scaffold it. Scoped to the frontend-
 * spa default (Vite) — the proven clobber-and-serve failure. A named
 * metaframework (Next/Nuxt/…) keeps the advised-recipe path until its baseline
 * is owned too; extending this is adding a plan, not rearchitecting.
 */
export function harnessOwnsScaffold(framework: DetectedFramework): boolean {
	return framework === "vite" || framework === "unknown" || framework === "static";
}

/** The deterministic Vite + React + TS + Tailwind-v4 baseline the harness runs
 *  and owns, with vitest as the test runner so the structure kit's module-seal
 *  test (src/app-scaffold) has something to run it. Pure — command/file STRINGS
 *  only; execution lives in build-app-spawn.ts (the audited subprocess
 *  boundary). Dependencies are installed at their current versions, like the
 *  creator's own: the point of running the creator is today's baseline. */
export function viteScaffoldPlan(appName: string): ScaffoldPlan {
	return {
		commands: [
			"npm create vite@latest . -- --template react-ts",
			"npm install",
			"npm install tailwindcss @tailwindcss/vite",
			"npm install --save-dev vitest",
		],
		files: [
			{ path: "vite.config.ts", content: viteConfigText(appName) },
			{ path: "src/index.css", content: `@import "tailwindcss";\n` },
		],
		manifest: { framework: "vite", ownedPaths: VITE_OWNED_PATHS },
	};
}

export function viteConfigText(appName: string): string {
	return `import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// LAX reverse-proxies this app at /apps/${appName}/, so \`base\` makes asset URLs
// resolve there (without it they 404 — the "serve failure"). LAX_DEV_PORT is
// injected by app_serve_frontend; the HMR client must target the dev port
// directly because the proxy can't carry the HMR websocket. Omitting it (model
// runs vite by hand) falls back to Vite's default — assets still serve, only
// live hot-reload is lost.
const devPort = Number(process.env.LAX_DEV_PORT) || undefined

// Also injected by app_serve_frontend: the dev proxy below forwards
// /api/connectors/* to LAX stamped with the app-scoped connector capability
// (connectors-only — the same value LAX embeds in every served app page), so
// this app's API calls work even when the page is opened on the DEV origin
// itself (in-app browser, a pasted vite URL) where window.__LAX_CONNECTOR_TOKEN__
// is never injected. Without the env (vite run by hand) there's no proxy and
// the app only works behind /apps/${appName}/, as before.
// /vendor/fonts/* goes to LAX too: the design system's typefaces ship with LAX
// (design-fonts.ts) and the page links them at that root path, which this dev
// server, serving under its base, would otherwise 404.
const laxPort = Number(process.env.LAX_SERVER_PORT) || undefined
const connectorToken = process.env.LAX_CONNECTOR_TOKEN || ''

export default defineConfig({
  base: '/apps/${appName}/',
  plugins: [react(), tailwindcss()],
  server: {
    // Loopback only: LAX's proxy reaches it there, and a dev server open to the
    // network is reachable by anyone on the same Wi-Fi (CVE-2026-140097).
    host: '127.0.0.1',
    strictPort: true,
    ...(devPort ? { port: devPort, hmr: { clientPort: devPort, host: 'localhost' } } : {}),
    ...(laxPort ? {
      proxy: {
        '/api/connectors': {
          target: 'http://127.0.0.1:' + laxPort,
          changeOrigin: true,
          ...(connectorToken ? { headers: { authorization: 'Bearer ' + connectorToken } } : {}),
        },
        '/vendor/fonts': {
          target: 'http://127.0.0.1:' + laxPort,
          changeOrigin: true,
        },
        // In dev, Vite rewrites the page's /vendor/fonts link under \`base\`.
        '/apps/${appName}/vendor/fonts': {
          target: 'http://127.0.0.1:' + laxPort,
          changeOrigin: true,
          rewrite: (path) => path.slice('/apps/${appName}'.length),
        },
      },
    } : {}),
  },
})
`;
}

/**
 * The scaffold RULES lines for a build prompt: run the framework's official
 * creator (never hand-write the skeleton), then apply the LAX base-path patch,
 * and use exactly one framework. Pure — string generation only.
 */
export function frontendScaffoldRecipeLines(appName: string, framework: DetectedFramework): string[] {
	const oneFramework =
		"- Use EXACTLY ONE framework. Do NOT scaffold a second framework's config alongside it (e.g. a Next app must not carry a standalone vite.config.js). Two competing configs leave one dead and the page blank.";
	const s = scaffoldFor(framework);
	return [
		`- Scaffold ${s.label} with its OFFICIAL creator — do NOT hand-write package.json, the framework config, or entry files. The creator emits the correct CURRENT-version skeleton by construction. The app dir is EMPTY; run this non-interactive command in it: \`${s.creator}\` (target \`.\` scaffolds in place, no prompts).`,
		`- Then apply the LAX base path so assets resolve under /apps/${appName}/: ${s.basePatch(appName)}`,
		oneFramework,
	];
}
