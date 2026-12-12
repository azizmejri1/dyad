import type { RuntimeMode2 } from "@/lib/schemas";
import {
  createDockerAppCommandRunner,
  dockerAppImageExists,
  buildDockerAppImage,
  ensureDockerDaemonAvailable,
} from "@/ipc/utils/docker_app_environment";
import {
  ensureSocketFirewallInstalled,
  getPackageManagerCommandEnv,
  getPnpmMinimumReleaseAgeSupport,
  runCommand,
  type CommandExecutionResult,
  type CommandRunner,
} from "@/ipc/utils/socket_firewall";

export const DOCKER_SOCKET_FIREWALL_WARNING_MESSAGE =
  "the npm firewall can not run inside the Docker runtime, so dependencies were installed in the app's container without it. Warning: can not check if npm packages are safe";

export const DOCKER_UNAVAILABLE_FOR_DEPENDENCIES_MESSAGE =
  "This app uses the Docker runtime, so its dependencies are installed inside Docker, but Docker is not available. Start Docker Desktop and try again, or switch the runtime to Host in Settings.";

type PnpmSupport = Awaited<ReturnType<typeof getPnpmMinimumReleaseAgeSupport>>;

/**
 * Where dependency changes for an app run. It must match where the app's
 * runtime installs `node_modules`: pnpm records its store location there,
 * and a different environment (host vs. container) uses a different store,
 * pnpm, and platform for native packages.
 */
export interface PackageManagerExecution {
  runtime: "host" | "docker";
  /** The OS the package manager runs on, for building its command line. */
  platform: NodeJS.Platform;
  /** Runs a package-manager command at the app root. */
  run(
    command: string,
    args: string[],
    options: { timeoutMs: number },
  ): Promise<CommandExecutionResult>;
  getPnpmSupport(): Promise<PnpmSupport>;
  checkSocketFirewall(): Promise<{
    available: boolean;
    warningMessage?: string;
  }>;
}

export function createHostPackageManagerExecution(
  appPath: string,
): PackageManagerExecution {
  return {
    runtime: "host",
    platform: process.platform,
    run: (command, args, { timeoutMs }) =>
      runCommand(command, args, {
        cwd: appPath,
        env: getPackageManagerCommandEnv(),
        timeoutMs,
      }),
    getPnpmSupport: () => getPnpmMinimumReleaseAgeSupport(),
    checkSocketFirewall: () => ensureSocketFirewallInstalled(),
  };
}

/**
 * Runs dependency commands in one-off containers of the app's runtime image
 * (see `createDockerAppCommandRunner`). This works the same whether the
 * preview container is running, stopped, or was never started: a missing
 * image is built as the runtime would. When Docker itself is unavailable this
 * throws a `Precondition` error; it never falls back to the host, whose
 * install would corrupt the container's `node_modules`.
 *
 * Socket Firewall is not run in the container: its published Linux binary
 * needs glibc, and the default runtime image is Alpine (musl). The install
 * still applies the pnpm policy (minimum release age and build-script
 * allowlist from pnpm-workspace.yaml, strict-dep-builds and pm-on-fail flags);
 * callers surface the firewall warning, as on a host without the firewall.
 */
export async function createDockerPackageManagerExecution({
  appPath,
  runtimeAppId,
  createRunner = createDockerAppCommandRunner,
}: {
  appPath: string;
  runtimeAppId: number;
  createRunner?: typeof createDockerAppCommandRunner;
}): Promise<PackageManagerExecution> {
  await ensureDockerDaemonAvailable(
    DOCKER_UNAVAILABLE_FOR_DEPENDENCIES_MESSAGE,
  );
  if (!(await dockerAppImageExists(runtimeAppId))) {
    await buildDockerAppImage({ appPath, appId: runtimeAppId });
  }

  const runner: CommandRunner = createRunner({
    appPath,
    appId: runtimeAppId,
  });
  return {
    runtime: "docker",
    platform: "linux",
    run: (command, args, { timeoutMs }) => runner(command, args, { timeoutMs }),
    getPnpmSupport: () => getPnpmMinimumReleaseAgeSupport(runner),
    checkSocketFirewall: async () => ({
      available: false,
      warningMessage: DOCKER_SOCKET_FIREWALL_WARNING_MESSAGE,
    }),
  };
}

export async function resolvePackageManagerExecution({
  appPath,
  runtimeAppId,
  runtimeMode,
}: {
  appPath: string;
  runtimeAppId: number;
  runtimeMode: RuntimeMode2 | undefined;
}): Promise<PackageManagerExecution> {
  if (runtimeMode === "docker") {
    return createDockerPackageManagerExecution({ appPath, runtimeAppId });
  }
  // Host and cloud: the cloud sandbox reinstalls from the synced manifest
  // and lockfile, so dependency changes are made on the host as before.
  return createHostPackageManagerExecution(appPath);
}
