import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import log from "electron-log";

import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import {
  COREPACK_ENABLE_PROJECT_SPEC_DISABLED_ENV,
  COREPACK_ENABLE_STRICT_DISABLED_ENV,
  PNPM_PACKAGE_MANAGER_STRICT_DISABLED_ENV,
  PNPM_PM_ON_FAIL_IGNORE_ENV,
  runCommand,
  type CommandExecutionOptions,
  type CommandExecutionResult,
  type CommandRunner,
} from "@/ipc/utils/socket_firewall";

const logger = log.scope("docker_app_environment");

/**
 * Where every Docker container for an app sees the app folder. pnpm records
 * absolute store and modules paths in `node_modules/.modules.yaml`, so every
 * container that touches the app's `node_modules` has to use the same mount
 * point, image, and working directory.
 */
export const DOCKER_APP_WORKDIR = "/app";
export const DOCKER_APP_DOCKERFILE = "Dockerfile.dyad";
const DOCKER_APP_DOCKERFILE_CONTENTS = `FROM node:22-alpine

# Install pnpm
RUN npm install -g pnpm
`;
const DOCKER_AVAILABILITY_TIMEOUT_MS = 30_000;
const DOCKER_IMAGE_INSPECT_TIMEOUT_MS = 30_000;
const DOCKER_CONTAINER_CLEANUP_TIMEOUT_MS = 30_000;

/**
 * Files the package manager rewrites at the app root. They are replaced with
 * new files (write-then-rename), so a root container leaves them owned by
 * root on a Linux host, where Dyad's later in-place writes then fail.
 */
const PACKAGE_MANAGER_ROOT_FILES = [
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
];

export function getDockerAppContainerName(appId: number): string {
  return `dyad-app-${appId}`;
}

export function getDockerAppImageName(appId: number): string {
  return `dyad-app-${appId}`;
}

export function getDockerAppPnpmVolumeName(appId: number): string {
  return `dyad-pnpm-${appId}`;
}

/**
 * The mounts, environment, and working directory shared by the app's preview
 * container and the one-off containers that change its dependencies.
 */
export function getDockerAppEnvironmentArgs(
  appPath: string,
  appId: number,
): string[] {
  return [
    "-v",
    `${appPath}:${DOCKER_APP_WORKDIR}`,
    "-v",
    `${getDockerAppPnpmVolumeName(appId)}:${DOCKER_APP_WORKDIR}/.pnpm-store`,
    "-e",
    `PNPM_STORE_PATH=${DOCKER_APP_WORKDIR}/.pnpm-store`,
    "-w",
    DOCKER_APP_WORKDIR,
  ];
}

/**
 * The docker CLI executable for `runCommand`. On Windows `runCommand` treats
 * an extensionless name as a `.cmd` shim, which `docker` is not.
 */
export function getDockerExecutable(
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32" ? "docker.exe" : "docker";
}

type DockerProcessResult = {
  exitCode: number | null;
  stderr: string;
  spawnError?: Error;
  timedOut: boolean;
};

function runDockerProcess(
  args: string[],
  options: { cwd?: string; timeoutMs?: number } = {},
): Promise<DockerProcessResult> {
  return new Promise((resolve) => {
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (result: DockerProcessResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("docker", args, { cwd: options.cwd, stdio: "pipe" });
    } catch (error) {
      settle({
        exitCode: null,
        stderr,
        spawnError: error instanceof Error ? error : new Error(String(error)),
        timedOut: false,
      });
      return;
    }
    child.stderr?.on("data", (data) => {
      stderr += data.toString();
    });
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        child.kill();
        settle({ exitCode: null, stderr, timedOut: true });
      }, options.timeoutMs);
    }
    child.on("error", (error) => {
      settle({ exitCode: null, stderr, spawnError: error, timedOut: false });
    });
    child.on("close", (code) => {
      settle({ exitCode: code, stderr, timedOut: false });
    });
  });
}

/**
 * Throws a `Precondition` error unless the docker CLI can reach a running
 * daemon. `docker --version` alone succeeds while Docker Desktop is stopped.
 */
export async function ensureDockerDaemonAvailable(
  unavailableMessage: string,
): Promise<void> {
  const result = await runDockerProcess(
    ["version", "--format", "{{.Server.Version}}"],
    { timeoutMs: DOCKER_AVAILABILITY_TIMEOUT_MS },
  );
  if (result.exitCode === 0) {
    return;
  }
  const reason = result.spawnError
    ? result.spawnError.message
    : result.timedOut
      ? "the Docker daemon did not respond"
      : result.stderr.trim();
  logger.warn(`Docker is not available: ${reason || "unknown reason"}`);
  throw new DyadError(unavailableMessage, DyadErrorKind.Precondition);
}

export async function dockerAppImageExists(appId: number): Promise<boolean> {
  const result = await runDockerProcess(
    ["image", "inspect", "--format", "{{.Id}}", getDockerAppImageName(appId)],
    { timeoutMs: DOCKER_IMAGE_INSPECT_TIMEOUT_MS },
  );
  return result.exitCode === 0;
}

/**
 * Builds the app's runtime image from `Dockerfile.dyad`, writing the default
 * Dockerfile first if the app does not have one.
 */
export async function buildDockerAppImage({
  appPath,
  appId,
}: {
  appPath: string;
  appId: number;
}): Promise<void> {
  const dockerfilePath = path.join(appPath, DOCKER_APP_DOCKERFILE);
  if (!fs.existsSync(dockerfilePath)) {
    try {
      await fs.promises.writeFile(
        dockerfilePath,
        DOCKER_APP_DOCKERFILE_CONTENTS,
        "utf-8",
      );
    } catch (error) {
      logger.error(`Failed to create Dockerfile for app ${appId}:`, error);
      throw new DyadError(
        `Failed to create Dockerfile: ${error}`,
        DyadErrorKind.External,
      );
    }
  }

  const result = await runDockerProcess(
    [
      "build",
      "-f",
      DOCKER_APP_DOCKERFILE,
      "-t",
      getDockerAppImageName(appId),
      ".",
    ],
    { cwd: appPath },
  );
  if (result.spawnError) {
    throw new Error(`Docker build process error: ${result.spawnError.message}`);
  }
  if (result.exitCode !== 0) {
    throw new Error(`Docker build failed: ${result.stderr}`);
  }
}

/**
 * Package-manager environment for the container. The preview container
 * passes the same pnpm policy as `--config.*` flags; these keep a
 * `packageManager` pin from refusing the image's pnpm, as on the host.
 *
 * Built per call, not at module load, so importing this module (as the
 * preview runtime does) never reads the package-manager constants.
 */
function getPackageManagerContainerEnv(): Array<[string, string]> {
  return [
    ["COREPACK_ENABLE_PROJECT_SPEC", COREPACK_ENABLE_PROJECT_SPEC_DISABLED_ENV],
    ["COREPACK_ENABLE_STRICT", COREPACK_ENABLE_STRICT_DISABLED_ENV],
    [
      "npm_config_package_manager_strict",
      PNPM_PACKAGE_MANAGER_STRICT_DISABLED_ENV,
    ],
    ["npm_config_pm_on_fail", PNPM_PM_ON_FAIL_IGNORE_ENV],
  ];
}

/**
 * Runs the command given as positional arguments, then hands the root
 * manifest files back to the host user. The command and its arguments are
 * never interpolated into the script.
 */
export const RESTORE_OWNERSHIP_SCRIPT = [
  '"$@"',
  "status=$?",
  `for file in ${PACKAGE_MANAGER_ROOT_FILES.join(" ")}; do`,
  '  if [ -e "$file" ]; then chown "$DYAD_HOST_UID:$DYAD_HOST_GID" "$file" 2>/dev/null; fi',
  "done",
  'exit "$status"',
].join("\n");

export type HostUser = { uid: number; gid: number };

/**
 * The host user whose ownership the container must preserve: only on Linux,
 * where a bind mount exposes the container's root ownership unchanged.
 * Docker Desktop (macOS, Windows) maps it to the host user already.
 */
export function getHostUserForDockerOwnership(
  platform: NodeJS.Platform = process.platform,
): HostUser | null {
  if (platform !== "linux") return null;
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined || uid === 0) return null;
  return { uid, gid };
}

async function removeDockerContainer(containerName: string): Promise<void> {
  const result = await runDockerProcess(["rm", "-f", containerName], {
    timeoutMs: DOCKER_CONTAINER_CLEANUP_TIMEOUT_MS,
  });
  if (result.exitCode !== 0 && !/no such container/i.test(result.stderr)) {
    logger.warn(
      `Failed to remove Docker container ${containerName}: ${
        result.spawnError?.message ?? result.stderr.trim()
      }`,
    );
  }
}

/**
 * A `CommandRunner` that runs each command in a fresh, short-lived container
 * of the app's runtime image, with the app's mounts and working directory.
 * Dependency changes then see the same pnpm, store location, and platform as
 * the preview container's install, whether or not that container is running.
 *
 * `options.cwd` and `options.env` are ignored: the command runs at the app
 * root inside the container, with the container's own environment.
 * `timeoutMs` is honored; on any failure the container is force-removed, as
 * stopping the docker client does not stop the container.
 */
export function createDockerAppCommandRunner({
  appPath,
  appId,
  hostUser = getHostUserForDockerOwnership(),
  platform = process.platform,
  run = runCommand,
  removeContainer = removeDockerContainer,
}: {
  appPath: string;
  appId: number;
  hostUser?: HostUser | null;
  platform?: NodeJS.Platform;
  run?: CommandRunner;
  removeContainer?: (containerName: string) => Promise<void>;
}): CommandRunner {
  return async (
    command: string,
    args: string[],
    options: CommandExecutionOptions = {},
  ): Promise<CommandExecutionResult> => {
    const containerName = `${getDockerAppContainerName(appId)}-deps-${randomUUID().slice(0, 8)}`;
    const imageName = getDockerAppImageName(appId);
    const dockerArgs = [
      "run",
      "--rm",
      "--name",
      containerName,
      ...getDockerAppEnvironmentArgs(appPath, appId),
      ...getPackageManagerContainerEnv().flatMap(([key, value]) => [
        "-e",
        `${key}=${value}`,
      ]),
      ...(hostUser
        ? [
            "-e",
            `DYAD_HOST_UID=${hostUser.uid}`,
            "-e",
            `DYAD_HOST_GID=${hostUser.gid}`,
          ]
        : []),
      imageName,
      ...(hostUser
        ? ["sh", "-c", RESTORE_OWNERSHIP_SCRIPT, "dyad-package-manager"]
        : []),
      command,
      ...args,
    ];

    try {
      return await run(getDockerExecutable(platform), dockerArgs, {
        timeoutMs: options.timeoutMs,
        displayCommand: `docker run ${imageName} ${[command, ...args].join(" ")}`,
      });
    } catch (error) {
      await removeContainer(containerName);
      throw error;
    }
  };
}
