import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  computeDurableRecordMac,
  getAuditHmacKey,
} from "../app-runtime/audit-signing.js";
import { resolveCredential } from "../auth/resolve.js";
import { bindContainerSessionLineage, releaseContainerSessionLineage } from "./delegated-session-lineage.js";
import { getRuntimeConfig, workspaceRoot } from "../config.js";
import { getLaxDir } from "../lax-data-dir.js";
import { opDir } from "../ops/event-log.js";
import type { ExactDelegatedRuntimeDescriptor, Op } from "../ops/types.js";
import { getLocalRuntimeById } from "../local-runtimes/index.js";
import { verifyDelegatedRuntimeIntegrity } from "./runtime-integrity.js";
import { loadSettings } from "../settings.js";
import { getInternalAgentToken } from "../rbac.js";
import {
  DockerCliExecutionRuntime,
  type DockerContainerSpec,
  type DockerExecutionRuntime,
} from "../sandbox/docker-execution-runtime.js";
import type { ContainerLaunchProjection } from "./container-execution-backend.js";
import { sealContainerBootstrap } from "./container-bootstrap.js";
import { containerOwnershipLabels } from "./container-launch-intent.js";
import { assertCurrentContainerConnectivity, captureContainerConnectivity,
  configuredContainerNetwork,
  type ContainerConnectivityIdentity } from "./container-connectivity.js";
import {
  fileIdentity,
  hashFile,
  type ProjectionManifest,
  readManifest,
  sealManifest,
  verifyManifestFiles,
} from "./container-projection-manifest.js";
import {
  BROWSER_RELAY_TOKEN_FILE,
  createProjectionBrowserRelayToken,
  openProjectionBrowserRelay,
} from "./container-runtime-browser-relay.js";
import { importContainerAudit } from "./container-audit-import.js";
import { removeOwnedProjectionRoot, reopenReservedProjection, writeProjectionManifest,
  writeProjectionReservation } from "./container-projection-reservation.js";
import { CONTAINER_SECRETS_MOUNT, PROJECTION_ROOT_DIRNAME, PROJECTION_SECRETS_DIRNAME } from "../security/secrets/index.js";

const CONTAINER_DATA = "/var/lib/lax";
// The secrets dirs are named by security/secrets/known-secrets.ts, the one
// place the file gate and the read-taint classifier learn them from: every
// file projected under them is refused to the file tools and taints a read.
const CONTAINER_SECRETS = CONTAINER_SECRETS_MOUNT;
const WORKER_ENTRY = "/opt/lax/dist/canonical-loop/container-worker-entry.js";
const CREDENTIAL_DOMAIN = "canonical-container-credential-v1";

export function createProductionContainerRuntime(): DockerExecutionRuntime {
  let delegate: DockerExecutionRuntime | null = null;
  const runtime = (): DockerExecutionRuntime => {
    delegate ??= new DockerCliExecutionRuntime(undefined, {
      approvedMountRoots: productionMountRoots(),
      allowedNetwork: configuredContainerNetwork(),
    });
    return delegate;
  };
  return {
    probe: () => runtime().probe(),
    resolvePinnedImage: reference => runtime().resolvePinnedImage(reference),
    create: spec => runtime().create(spec),
    start: id => runtime().start(id),
    inspect: id => runtime().inspect(id),
    inspectNamed: (name, labels) => runtime().inspectNamed(name, labels),
    fenceCreateName: input => runtime().fenceCreateName(input),
    wait: id => runtime().wait(id),
    stop: id => runtime().stop(id),
  };
}

export async function createContainerRuntimeProjection(
  op: Op,
  projectionId: string,
): Promise<ContainerLaunchProjection> {
  verifyDelegatedRuntimeIntegrity(op);
  const descriptor = op.runtimeDescriptor;
  assertProjectionPaths(descriptor);
  const root = projectionRoot(projectionId);
  const state = join(root, "state");
  const secrets = join(root, PROJECTION_SECRETS_DIRNAME);
  // `root` is `<laxDir>/cr/<uuid>` — kept short (not `container-runtime`)
  // because the browser-relay unix socket lives under it, and AF_UNIX
  // paths are capped at 108 bytes on Linux; a long laxDir + long directory
  // names here pushed real installs (long usernames) past that limit.
  // On a fresh install the intermediate `cr` parent hasn't been created
  // yet, so a non-recursive mkdir throws ENOENT. Only the immediate uuid
  // dir is new — Node's recursive mode is a no-op on `cr` if it already
  // exists (won't reset its mode) and creates it with default perms if not,
  // which is what we want (the sensitive perm bits live on `state`/`secrets`
  // one level deeper, both created explicitly below with mode 0o700).
  mkdirSync(root, { mode: 0o700, recursive: true });
  try {
    writeProjectionReservation(root, projectionId, op.id, descriptor.integrity.mac);
    mkdirSync(state, { mode: 0o700 });
    mkdirSync(secrets, { mode: 0o700 });
    writeJson(join(state, "config.json"), projectedConfig());
    writeJson(join(state, "settings.json"), loadSettings());
    copyOptionalJson(join(getLaxDir(), "tool-policy.json"), join(state, "tool-policy.json"));

    const credential = await resolveCredential(descriptor.credentialProvider, {
      requiredSource: descriptor.authSource,
      configOpenAIKey: descriptor.credentialProvider === "openai"
        ? getRuntimeConfig().openaiApiKey : undefined,
    });
    if (!credential) throw new Error("container execution credential is unavailable");
    const credentialPath = join(secrets, "runtime-credential.json");
    writeJson(credentialPath, {
      credential,
      mac: computeDurableRecordMac(CREDENTIAL_DOMAIN, JSON.stringify(credential)),
    });
    const auditPath = join(secrets, "audit-key");
    const key = getAuditHmacKey();
    writeJson(auditPath, { schemaVersion: 1, key: Buffer.from(key).toString("base64") });
    const bootstrapPath = join(secrets, "bootstrap.json");
    writeJson(bootstrapPath, { schemaVersion: 1, state: "pending" });
    const browserRelayTokenPath = createProjectionBrowserRelayToken(root);
    const connectivity = captureContainerConnectivity(descriptor.target.kind === "local-runtime");
    const localRuntimePath = projectLocalRuntime(descriptor, secrets, connectivity);
    const tracked = ["state/config.json", "state/settings.json", "state/tool-policy.json",
      "secrets/runtime-credential.json", "secrets/audit-key", BROWSER_RELAY_TOKEN_FILE,
      "secrets/local-runtime.json"]
      .filter(path => existsSync(join(root, path)));
    const manifest: ProjectionManifest = { schemaVersion: 1, projectionId, opId: op.id,
      descriptorMac: descriptor.integrity.mac,
      connectivity,
      files: Object.fromEntries(tracked.map(path => [path, hashFile(join(root, path))])),
      mounts: Object.fromEntries([
        ["state", state], ["operation", opDir(op.id)], ["workspace", realpathSync(workspaceRoot())],
        ["credential", credentialPath], ["audit", auditPath], ["bootstrap", bootstrapPath],
        ["browserRelayToken", browserRelayTokenPath],
        ...(localRuntimePath ? [["localRuntime", localRuntimePath]] : []),
      ].map(([name, path]) => [name, fileIdentity(path)])),
    };
    writeProjectionManifest(root, sealManifest(manifest));
    return await materializeProjection(op, projectionId, root, localRuntimePath !== null);
  } catch (error) {
    removeOwnedProjectionRoot(root);
    throw error;
  }
}

export async function reopenContainerRuntimeProjection(
  op: Op,
  projectionId: string,
): Promise<ContainerLaunchProjection | null> {
  verifyDelegatedRuntimeIntegrity(op);
  const root = projectionRoot(projectionId);
  if (!existsSync(root)) return null;
  const reserved = reopenReservedProjection(root, projectionId, op.id,
    op.runtimeDescriptor.integrity.mac);
  if (reserved) return reserved;
  const manifest = readManifest(root);
  if (manifest.opId !== op.id || manifest.descriptorMac !== op.runtimeDescriptor.integrity.mac) {
    throw new Error("container projection identity changed");
  }
  verifyManifestFiles(root, manifest);
  return await materializeProjection(op, projectionId, root,
    "secrets/local-runtime.json" in manifest.files);
}

async function materializeProjection(
  op: Op,
  projectionId: string,
  root: string,
  hasLocalRuntime: boolean,
): Promise<ContainerLaunchProjection> {
  const state = join(root, "state");
  const secrets = join(root, PROJECTION_SECRETS_DIRNAME);
  const credentialPath = join(secrets, "runtime-credential.json");
  const auditPath = join(secrets, "audit-key");
  const bootstrapPath = join(secrets, "bootstrap.json");
  const localRuntimePath = hasLocalRuntime ? join(secrets, "local-runtime.json") : null;
  const workspace = realpathSync(workspaceRoot());
  const operation = opDir(op.id);
  const projectionManifest = readManifest(root);
  // The relay's lineage owner is the exact execution session (the key the
  // container's registry records); view authorization is separately bound to
  // the submitting chat's browser session (delegated-session-lineage.ts).
  const { executionSessionId, browserSessionId } = bindContainerSessionLineage(op);
  const browserRelay = await openProjectionBrowserRelay(root,
    projectionManifest.mounts.browserRelayToken, executionSessionId, browserSessionId);
  return {
    durableId: projectionId,
    buildSpec({ image, placement }): DockerContainerSpec {
      verifyDelegatedRuntimeIntegrity(op);
      const manifest = readManifest(root);
      if (manifest.opId !== op.id || manifest.descriptorMac !== op.runtimeDescriptor.integrity.mac) {
        throw new Error("container projection identity changed");
      }
      verifyManifestFiles(root, manifest);
      assertCurrentContainerConnectivity(projectionManifest.connectivity);
      const network = projectionManifest.connectivity.network;
      return {
        name: `lax-op-${op.id.slice(0, 48)}-${randomBytes(4).toString("hex")}`,
        image,
        command: ["node", WORKER_ENTRY],
        environment: {
          LAX_DATA_DIR: CONTAINER_DATA,
          LAX_CONTAINER_BOOTSTRAP: `${CONTAINER_SECRETS}/bootstrap.json`,
          LAX_SCOPED_RUNTIME_CREDENTIAL_FILE: `${CONTAINER_SECRETS}/runtime-credential.json`,
          LAX_AUDIT_KEY_FILE: `${CONTAINER_SECRETS}/audit-key`,
          ...browserRelay.environment,
          ...(projectionManifest.connectivity.hostGateway
            ? { LAX_CONTAINER_HOST_GATEWAY: projectionManifest.connectivity.hostGateway }
            : {}),
          ...(localRuntimePath
            ? { LAX_PROJECTED_LOCAL_RUNTIME_FILE: `${CONTAINER_SECRETS}/local-runtime.json` }
            : {}),
        },
        mounts: [
          { source: state, target: CONTAINER_DATA, readOnly: false, identity: manifest.mounts.state },
          { source: operation, target: `${CONTAINER_DATA}/operations/${op.id}`, readOnly: false,
            identity: manifest.mounts.operation },
          { source: workspace, target: workspace, readOnly: false, identity: manifest.mounts.workspace },
          { source: credentialPath, target: `${CONTAINER_SECRETS}/runtime-credential.json`, readOnly: true,
            identity: manifest.mounts.credential },
          { source: auditPath, target: `${CONTAINER_SECRETS}/audit-key`, readOnly: true,
            identity: manifest.mounts.audit },
          { source: bootstrapPath, target: `${CONTAINER_SECRETS}/bootstrap.json`, readOnly: true,
            identity: manifest.mounts.bootstrap },
          ...(localRuntimePath ? [{
            source: localRuntimePath,
            target: `${CONTAINER_SECRETS}/local-runtime.json`,
            readOnly: true,
            identity: manifest.mounts.localRuntime,
          }] : []),
        ],
        network: network ? { name: network.name } : "none",
        user: containerUser(),
        memoryLimit: process.env.LAX_CONTAINER_EXECUTION_MEMORY ?? "4g",
        pidsLimit: 256,
        labels: containerOwnershipLabels({
          opId: op.id, backendId: placement.backendId, targetId: placement.targetId, placementRevision: placement.revision,
        }),
      };
    },
    writeBootstrap({ token, placement, container }): void {
      writeJson(bootstrapPath, sealContainerBootstrap({
        schemaVersion: 1,
        opId: op.id,
        backendId: placement.backendId,
        targetId: placement.targetId,
        placementRevision: placement.revision,
        token,
        containerId: container.containerId,
        containerCreatedAt: container.createdAt,
        imageDigest: container.imageId,
        ...(getInternalAgentToken() ? { internalAgentToken: getInternalAgentToken() as string } : {}),
      }));
    },
    async cleanup(): Promise<void> {
      await browserRelay.close();
      releaseContainerSessionLineage(op);
      readManifest(root);
      importContainerAudit(state, op.id);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function productionMountRoots(): string[] {
  mkdirSync(containerStateRoot(), { recursive: true, mode: 0o700 });
  mkdirSync(join(getLaxDir(), "operations"), { recursive: true, mode: 0o700 });
  return [containerStateRoot(), join(getLaxDir(), "operations"), workspaceRoot()];
}

function containerStateRoot(): string {
  return join(getLaxDir(), PROJECTION_ROOT_DIRNAME);
}

function projectionRoot(projectionId: string): string {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(projectionId)) {
    throw new Error("invalid container projection identity");
  }
  return join(containerStateRoot(), projectionId);
}

function containerUser(): { uid: number; gid: number } {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid) || (uid as number) < 1 || (gid as number) < 1) {
    throw new Error("container execution requires a non-root host identity");
  }
  return { uid: uid as number, gid: gid as number };
}

function assertProjectionPaths(descriptor: ExactDelegatedRuntimeDescriptor): void {
  const workspace = resolve(workspaceRoot());
  if (process.platform === "win32" || !isAbsolute(workspace) || !workspace.startsWith("/")) {
    throw new Error("container execution requires a POSIX host workspace path");
  }
  const surface = descriptor.surface;
  if (!surface) return;
  const paths = [surface.security.workspace, surface.security.sessionWorkRoot,
    ...surface.security.allowedPaths.map(entry => entry.path)].filter((path): path is string => !!path);
  for (const path of paths) {
    const rel = relative(workspace, resolve(path));
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error("container execution authority escapes the projected workspace");
    }
  }
}

// The container's config.json. It gets a FRESH auth token (never the host's)
// and the host workspace path, PLUS the host's category kill-switches and the
// local-only / supervised-browser toggles. Projecting those is load-bearing:
// inside the container getRuntimeConfig() reads this file, and the pre-dispatch
// gates (killSwitchBlock, localOnlyToolDecision, supervisedEvaluateBlock) key
// off exactly these fields. Omitting them made getRuntimeConfig() fall back to
// schema defaults (every category ON, localOnly OFF, supervised OFF), so a host
// that had disabled Shell still ran bash inside the sandbox. These same five
// values are folded into the sealed policy fingerprint (runtimePolicyFingerprint),
// so a projected-vs-expected divergence fails the runtime surface CLOSED.
export function projectedConfig(): Record<string, unknown> {
  const cfg = getRuntimeConfig();
  return {
    authToken: randomBytes(32).toString("hex"),
    workspace: workspaceRoot(),
    enableShell: cfg.enableShell,
    enableHttp: cfg.enableHttp,
    enableBrowser: cfg.enableBrowser,
    localOnlyMode: cfg.localOnlyMode,
    supervisedBrowser: cfg.supervisedBrowser,
  };
}

function copyOptionalJson(source: string, destination: string): void {
  if (!existsSync(source)) return;
  const stat = lstatSync(source);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) {
    throw new Error("container projection source is not a bounded regular file");
  }
  if (source.endsWith("settings.json")) {
    const value = JSON.parse(readFileSync(source, "utf8")) as Record<string, unknown>;
    writeJson(destination, typeof value.customBaseUrl === "string"
      ? { customBaseUrl: value.customBaseUrl }
      : {});
  } else {
    copyFileSync(source, destination);
    chmodSync(destination, 0o600);
  }
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
}

function projectLocalRuntime(
  descriptor: ExactDelegatedRuntimeDescriptor,
  secrets: string,
  connectivity: ContainerConnectivityIdentity,
): string | null {
  if (descriptor.target.kind !== "local-runtime") return null;
  if (!connectivity.hostGateway || !connectivity.network) {
    throw new Error("local container execution requires an explicit host gateway and network");
  }
  const runtime = getLocalRuntimeById(descriptor.target.runtimeId);
  if (!runtime || !runtime.models.some(model => model.id === descriptor.model)) {
    throw new Error("recorded local runtime is unavailable for container projection");
  }
  const path = join(secrets, "local-runtime.json");
  writeJson(path, runtime);
  return path;
}
