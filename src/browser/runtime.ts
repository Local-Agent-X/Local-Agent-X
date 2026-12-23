/**
 * Shared browser runtime — owns the single Chrome process + CDP connection
 * that every session draws its tabs from. One Chrome, many per-session tabs:
 * this holds the process-global half (the Browser connection and the spawned
 * Chrome process), while page + ref state lives per session in BrowserManager.
 *
 * A session's tab lives in an ephemeral context (isolation), a serialized
 * persistent identity context (continuity), or an explicitly shared live
 * context (advanced-shared).
 */
import type { Browser, BrowserContext, BrowserContextOptions, CDPSession } from "playwright";
import { chmodSync, existsSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  browserProxyConfig,
  launchAgentChrome,
  STEALTH_ARGS,
  USER_AGENTS,
  type BrowserEngine,
} from "./launcher.js";
import { closeBrowserEgressProxy, ensureBrowserEgressProxy } from "./egress-proxy.js";
import { createLogger } from "../logger.js";
import { getLaxDir } from "../lax-data-dir.js";
import type { BrowserMode } from "../types.js";
import { installContinuityCacheRestore, persistContinuityCacheState } from "./continuity-cache.js";
import { getSessionEmulation } from "./emulation.js";
import { keepSignInsOf, savedSignIns } from "./saved-sign-ins.js";
import { getBrowserNativeDownloadDir, resetBrowserNativeDownloadDir } from "./download-paths.js";

const log = createLogger("browser.runtime");

let browser: Browser | null = null;
let browserLaunchCleanup: (() => Promise<void>) | null = null;
let currentEngine: BrowserEngine = "chromium";
let sharedContext: BrowserContext | null = null;
let sharedContextCreation: Promise<BrowserContext> | null = null;
let continuityContext: BrowserContext | null = null;
let continuityOwner: string | null = null;
let continuityTransition: Promise<void> = Promise.resolve();
let proxyServer: string | null = null;
// Dedupe concurrent launches: two sessions calling getSharedBrowser() before
// Chrome is up must await the same spawn, not race two Chrome processes.
let launching: Promise<Browser> | null = null;
/** Was the LIVE shared Chrome started headless? null = none running. The first
 *  launcher fixes it for every session until teardown. */
let launchedHeadless: boolean | null = null;
let contextCreationTail: Promise<void> = Promise.resolve();
const contextDownloadSessions = new WeakMap<BrowserContext, CDPSession>();
// Contexts minted with a device-emulation profile. They are ALWAYS ephemeral
// and session-private (see acquireSessionContext), so release closes them
// whatever the session's nominal mode says — an emulated context must never be
// left open on the advanced-shared early return.
const emulatedContexts = new WeakSet<BrowserContext>();

export function createQuarantinedChromiumContext(
  browserInstance: Browser,
  options: BrowserContextOptions,
  downloadsPath = getBrowserNativeDownloadDir(),
): Promise<BrowserContext> {
  const create = contextCreationTail.then(async () => {
    const session = await browserInstance.newBrowserCDPSession();
    let context: BrowserContext | null = null;
    try {
      const before = await session.send("Target.getBrowserContexts") as { browserContextIds: string[] };
      context = await browserInstance.newContext(options);
      const after = await session.send("Target.getBrowserContexts") as { browserContextIds: string[] };
      const added = after.browserContextIds.filter((id) => !before.browserContextIds.includes(id));
      if (added.length !== 1) {
        await context.close();
        throw new Error("Could not identify the new Chrome browser context for private download configuration.");
      }
      await session.send("Browser.setDownloadBehavior", {
        behavior: "allowAndName",
        downloadPath: downloadsPath,
        browserContextId: added[0],
        eventsEnabled: true,
      });
      contextDownloadSessions.set(context, session);
      return context;
    } catch (error) {
      await context?.close().catch(() => {});
      await session.detach().catch(() => {});
      throw error;
    }
  });
  contextCreationTail = create.then(() => undefined, () => undefined);
  return create;
}

async function launch(engine: BrowserEngine, userDataDir?: string, preferHeadless = false): Promise<Browser> {
  const proxy = await ensureBrowserEgressProxy();
  proxyServer = proxy.url;
  const pw = await import("playwright");
  try {
    if (engine === "chromium") {
      // userDataDir carries the shared persistent browser identity. The
      // launcher keeps its own legacy default when this is undefined, so a
      // direct/legacy call is unchanged.
      const { browser: b, cleanup } = await launchAgentChrome(pw, proxy.url, {
        userDataDir,
        ...(preferHeadless ? { headless: true } : {}),
      });
      browserLaunchCleanup = cleanup ?? null;
      launchedHeadless = preferHeadless;
      return b;
    }
    launchedHeadless = preferHeadless || process.env.LAX_BROWSER_HEADLESS === "1";
    return pw[engine].launch({
      headless: launchedHeadless,
      args: STEALTH_ARGS,
      downloadsPath: resetBrowserNativeDownloadDir(),
      proxy: browserProxyConfig(proxy.url),
    });
  } catch (error) {
    proxyServer = null;
    await closeBrowserEgressProxy();
    throw error;
  }
}

/** The single Chrome connection, launched on first use. Switching engines
 *  closes the current browser and relaunches.
 *
 *  `userDataDir` is the CDP profile dir of the session triggering the launch.
 *  Because there is exactly ONE shared Chrome process (and a Chrome process
 *  owns a single --user-data-dir), the FIRST session to launch fixes the dir
 *  for every concurrent CDP session until the shared browser is torn down. That
 *  is the accepted CDP-fallback limitation: true per-(session,profile) browsing
 *  is the in-app backend's job (isolated WebContentsView partitions); CDP is the
 *  single-profile fallback that at least persists the driving profile's logins.
 *  An already-connected browser ignores the arg (its dir is already committed).
 *
 *  `preferHeadless` applies to the LAUNCH only, and only when this call is the
 *  one that starts Chrome: an already-connected browser is reused as it is
 *  (there is exactly one shared process). It exists for the in-app route's
 *  emulation stand-in, which SHOULD not put a second window on the user's
 *  screen — but a Chrome already started headful by another session is reused
 *  headful, and acquireSessionContext logs a warning when that happens. */
export async function getSharedBrowser(
  engine: BrowserEngine,
  userDataDir?: string,
  preferHeadless = false,
): Promise<Browser> {
  if (browser && browser.isConnected() && engine !== currentEngine) {
    await closeSharedBrowser();
  }
  currentEngine = engine;
  if (browser && browser.isConnected()) return browser;
  sharedContext = null;
  sharedContextCreation = null;
  if (!launching) {
    launching = launch(engine, userDataDir, preferHeadless)
      .then((b) => { browser = b; return b; })
      .finally(() => { launching = null; });
  }
  return launching;
}

const CONTEXT_OPTS = (engine: BrowserEngine) => {
  if (!proxyServer) throw new Error("Browser egress proxy is unavailable");
  return {
    userAgent: USER_AGENTS[engine],
    viewport: { width: 1280, height: 800 },
    locale: "en-US",
    timezoneId: "America/Chicago",
    acceptDownloads: true,
    proxy: browserProxyConfig(proxyServer),
  };
};

/**
 * The context a session's tabs should live in. Shared mode reuses one cookie
 * jar for all sessions; isolated mode mints a fresh context per call. The CDP
 * default context cannot be configured to block Service Workers after launch,
 * so it is never handed to a manager; shared mode caches an explicitly
 * configured context instead.
 */
const continuityStatePath = (): string => join(getLaxDir(), "browser-continuity-state.json");
const continuityCachePath = (): string => join(getLaxDir(), "browser-continuity-cache-state.json");

export class BrowserContinuityPersistenceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BrowserContinuityPersistenceError";
  }
}

export async function persistBrowserContextState(
  context: BrowserContext,
  statePath: string,
): Promise<void> {
  const tempPath = `${statePath}.tmp`;
  try {
    await context.storageState({ path: tempPath, indexedDB: true });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, statePath);
  } catch (error) {
    try { if (existsSync(tempPath)) unlinkSync(tempPath); } catch { /* best-effort */ }
    const detail = error instanceof Error ? error.message : String(error);
    log.error(`[browser-runtime] continuity state save failed: ${detail}`);
    throw new BrowserContinuityPersistenceError(
      `Could not save the dedicated continuity browser identity: ${detail}`,
      { cause: error },
    );
  }
}

async function persistContinuityContext(context: BrowserContext): Promise<void> {
  await persistBrowserContextState(context, continuityStatePath());
  try {
    await persistContinuityCacheState(context, continuityCachePath());
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new BrowserContinuityPersistenceError(
      `Could not save the dedicated continuity browser cache identity: ${detail}`,
      { cause: error },
    );
  }
}

export async function acquireSessionContext(
  engine: BrowserEngine,
  mode: BrowserMode,
  ownerId: string,
  userDataDir?: string,
): Promise<BrowserContext> {
  // Device emulation (browser tool `emulate`) FORCES an ephemeral, quarantined,
  // session-private context regardless of the session's mode. viewport /
  // userAgent / isMobile / hasTouch / deviceScaleFactor are context-CREATION
  // options in Playwright, so emulation cannot be applied to a live context —
  // and applying it to the shared or continuity context would silently re-size
  // and re-UA every OTHER session drawing from that same jar. Chromium only:
  // isMobile is unsupported on firefox/webkit, and the tool layer refuses
  // there rather than minting a context that would throw here.
  const emulation = engine === "chromium" ? getSessionEmulation(ownerId) : undefined;
  // A profile on a session whose MODE is "in-app" asks for a headless launch: a
  // second Chrome window on the desktop is the intrusion the old in-app refusal
  // prevented. Two limits, both real: this tests `mode`, NOT the resolved route
  // (on the no-desktop-bridge arm the mode is still "in-app" and there is no
  // WebContentsView at all, so "the view the user is looking at" does not hold
  // there); and preferHeadless is honoured only by the call that STARTS Chrome —
  // one shared process, so a Chrome already launched headful is reused and the
  // emulated context does get a visible window. Relaunching would kill every
  // other session's tabs, so it is logged and the emulate tool states the limit.
  const wantHeadless = Boolean(emulation) && mode === "in-app";
  const b = await getSharedBrowser(engine, userDataDir, wantHeadless);
  if (wantHeadless && launchedHeadless === false) {
    log.warn(
      "[browser-runtime] emulated context is reusing a Chrome that was already launched VISIBLE " +
      "(an earlier non-headless fallback started it) — this emulated context will appear as a window " +
      "on the user's desktop.",
    );
  }
  if (emulation) {
    const context = await createQuarantinedChromiumContext(b, { ...CONTEXT_OPTS(engine), ...emulation });
    emulatedContexts.add(context);
    return context;
  }
  // "in-app" reaching the CDP runtime means a session that WANTED the embedded
  // WebContentsView backend fell back to CDP (headless/CI/no desktop bridge —
  // see instance.resolveBrowserBackendKind). It gets a context of its own, as
  // isolated does, opened on the sign-ins the owner made by hand in the live
  // view (saved-sign-ins.ts): the desktop's in-app views share those too.
  // Mapping it here (rather than letting it fall through) keeps the 4th enum
  // value off the advanced-shared else-branch below.
  if (mode === "in-app" && engine === "chromium") {
    const signIns = savedSignIns();
    const context = await createQuarantinedChromiumContext(b, { ...CONTEXT_OPTS(engine), storageState: signIns });
    keepSignInsOf(context, signIns);
    return context;
  }
  if (mode === "isolated" || mode === "in-app") {
    return engine === "chromium"
      ? createQuarantinedChromiumContext(b, CONTEXT_OPTS(engine))
      : b.newContext(CONTEXT_OPTS(engine));
  }
  if (mode === "continuity") {
    const operation = continuityTransition.then(async () => {
      if (continuityContext && continuityOwner === ownerId) return continuityContext;
      if (continuityContext) {
        await persistContinuityContext(continuityContext);
        await continuityContext.close();
        continuityContext = null;
        continuityOwner = null;
      }
      const statePath = continuityStatePath();
      const continuityOptions = {
        ...CONTEXT_OPTS(engine),
        ...(existsSync(statePath) ? { storageState: statePath } : {}),
      };
      continuityContext = engine === "chromium"
        ? await createQuarantinedChromiumContext(b, continuityOptions)
        : await b.newContext(continuityOptions);
      await installContinuityCacheRestore(continuityContext, continuityCachePath());
      continuityOwner = ownerId;
      return continuityContext;
    });
    continuityTransition = operation.then(() => undefined, () => undefined);
    return operation;
  }
  if (sharedContext) return sharedContext;
  if (!sharedContextCreation) {
    const creation = engine === "chromium"
      ? createQuarantinedChromiumContext(b, CONTEXT_OPTS(engine))
      : b.newContext(CONTEXT_OPTS(engine));
    sharedContextCreation = creation
      .then((context) => { sharedContext = context; return context; })
      .finally(() => { sharedContextCreation = null; });
  }
  return sharedContextCreation;
}

export async function releaseSessionContext(
  context: BrowserContext,
  mode: BrowserMode,
): Promise<void> {
  // Emulated contexts are per-session and ephemeral by construction — close
  // them before the mode-based branches, which would otherwise hand an
  // advanced-shared session's emulated context back to the shared-jar branch.
  if (emulatedContexts.has(context)) {
    await context.close();
    return;
  }
  if (mode === "advanced-shared") return;
  if (mode === "continuity") {
    const operation = continuityTransition.then(async () => {
      // A newer owner may already have persisted and closed this context.
      // The stale manager must not try to serialize the closed predecessor.
      if (continuityContext !== context) return;
      await persistContinuityContext(context);
      await context.close();
      continuityContext = null;
      continuityOwner = null;
    });
    continuityTransition = operation.then(() => undefined, () => undefined);
    await operation;
    return;
  }
  // isolated and the "in-app" CDP fallback both own an ephemeral per-session
  // context, so the release is a plain close (symmetric with acquire's
  // isolated/in-app branch above).
  await context.close();
}

export function getRuntimeEngine(): BrowserEngine { return currentEngine; }

export function sharedBrowserActive(): boolean {
  return browser !== null && browser.isConnected();
}

export async function closeSharedBrowser(): Promise<void> {
  sharedContext = null;
  sharedContextCreation = null;
  if (continuityContext) await persistContinuityContext(continuityContext);
  continuityContext = null;
  continuityOwner = null;
  if (browser) {
    try { await browser.close(); } catch { /* already gone */ }
    browser = null;
  }
  if (browserLaunchCleanup) {
    await browserLaunchCleanup();
    browserLaunchCleanup = null;
  }
  proxyServer = null;
  launchedHeadless = null;
  await closeBrowserEgressProxy();
  log.info("[browser-runtime] shared Chrome closed");
}

/**
 * Wedge recovery (no graceful await). A hung CDP op — e.g. an `observe()` that
 * never returns — leaves `browser.isConnected()` true, so the connection is
 * reused forever and only a process restart clears it. We can't `await
 * browser.close()` here: on a wedged connection that close can itself hang.
 * Instead SIGKILL the agent Chrome process and drop the handles immediately;
 * the next `getSharedBrowser()` relaunches, and any in-flight op on the dead
 * connection rejects promptly ("Target closed"). Only touches the agent's
 * dedicated Chrome — never the user's.
 */
export function forceKillSharedBrowser(): void {
  const b = browser;
  const cleanup = browserLaunchCleanup;
  browserLaunchCleanup = null;
  browser = null;
  launchedHeadless = null;
  sharedContext = null;
  sharedContextCreation = null;
  continuityContext = null;
  continuityOwner = null;
  proxyServer = null;
  if (cleanup) void cleanup().catch(() => { /* best-effort wedge recovery */ });
  if (b) { void b.close().catch(() => { /* connection already dead */ }); }
  void closeBrowserEgressProxy().catch((error) => {
    log.warn(`[browser-runtime] browser proxy close failed: ${(error as Error).message}`);
  });
  log.info("[browser-runtime] shared Chrome force-killed (wedge recovery)");
}
