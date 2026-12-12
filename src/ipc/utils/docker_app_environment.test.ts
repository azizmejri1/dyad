import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { CommandExecutionError } from "@/ipc/utils/socket_firewall";
import {
  createDockerAppCommandRunner,
  ensureDockerDaemonAvailable,
  getDockerAppEnvironmentArgs,
  getDockerExecutable,
  getHostUserForDockerOwnership,
  RESTORE_OWNERSHIP_SCRIPT,
} from "./docker_app_environment";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  // Named imports of a builtin resolve through `default` in this project.
  return {
    ...actual,
    default: { ...actual, spawn: spawnMock },
    spawn: spawnMock,
  };
});

function fakeDockerProcess({
  exitCode,
  error,
}: {
  exitCode?: number;
  error?: Error;
}) {
  const child = Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(),
    kill: vi.fn(),
  });
  setImmediate(() => {
    if (error) {
      child.emit("error", error);
    } else {
      child.stderr.emit("data", Buffer.from("daemon message"));
      child.emit("close", exitCode);
    }
  });
  return child;
}

const APP_PATH = "/Users/me/dyad-apps/my-app";

describe("getDockerAppEnvironmentArgs", () => {
  it("mounts the app at /app with its pnpm volume and works there", () => {
    expect(getDockerAppEnvironmentArgs(APP_PATH, 42)).toEqual([
      "-v",
      `${APP_PATH}:/app`,
      "-v",
      "dyad-pnpm-42:/app/.pnpm-store",
      "-e",
      "PNPM_STORE_PATH=/app/.pnpm-store",
      "-w",
      "/app",
    ]);
  });
});

describe("createDockerAppCommandRunner", () => {
  const runMock = vi.fn();
  const removeContainerMock = vi.fn();

  beforeEach(() => {
    runMock.mockReset();
    removeContainerMock.mockReset();
    removeContainerMock.mockResolvedValue(undefined);
  });

  it("runs the command in a fresh container with the preview container's mounts and image", async () => {
    runMock.mockResolvedValueOnce({ stdout: "done", stderr: "" });
    const runner = createDockerAppCommandRunner({
      appPath: APP_PATH,
      appId: 42,
      hostUser: null,
      platform: "darwin",
      run: runMock,
      removeContainer: removeContainerMock,
    });

    await expect(
      runner("pnpm", ["add", "nitro"], {
        cwd: "/host/cwd",
        env: { PATH: "/host/bin" },
        timeoutMs: 1234,
      }),
    ).resolves.toEqual({ stdout: "done", stderr: "" });

    expect(runMock).toHaveBeenCalledTimes(1);
    const [command, args, options] = runMock.mock.calls[0];
    expect(command).toBe("docker");
    expect(args.slice(0, 3)).toEqual(["run", "--rm", "--name"]);
    // A one-off container, never `docker exec` into the preview container,
    // so a stopped or missing preview container makes no difference.
    expect(args[3]).toMatch(/^dyad-app-42-deps-[0-9a-f]{8}$/);
    expect(args.slice(4, 12)).toEqual(
      getDockerAppEnvironmentArgs(APP_PATH, 42),
    );
    expect(args).toContain("npm_config_pm_on_fail=ignore");
    expect(args.slice(-4)).toEqual(["dyad-app-42", "pnpm", "add", "nitro"]);
    // Host cwd and environment (PATH, store dirs) never reach the container.
    expect(options).toEqual({
      timeoutMs: 1234,
      displayCommand: "docker run dyad-app-42 pnpm add nitro",
    });
    expect(removeContainerMock).not.toHaveBeenCalled();
  });

  it("names docker.exe on Windows, where runCommand treats bare names as .cmd shims", async () => {
    runMock.mockResolvedValueOnce({ stdout: "", stderr: "" });
    const runner = createDockerAppCommandRunner({
      appPath: "C:\\Users\\me\\app",
      appId: 1,
      hostUser: null,
      platform: "win32",
      run: runMock,
      removeContainer: removeContainerMock,
    });

    await runner("pnpm", ["--version"]);

    expect(runMock.mock.calls[0][0]).toBe("docker.exe");
    expect(getDockerExecutable("linux")).toBe("docker");
  });

  it("passes package arguments as argv, never through the ownership script", async () => {
    runMock.mockResolvedValueOnce({ stdout: "", stderr: "" });
    const runner = createDockerAppCommandRunner({
      appPath: APP_PATH,
      appId: 42,
      hostUser: { uid: 1000, gid: 1001 },
      platform: "linux",
      run: runMock,
      removeContainer: removeContainerMock,
    });
    const hostileArg = "$(touch /tmp/pwned);x";

    await runner("pnpm", ["add", hostileArg]);

    const args: string[] = runMock.mock.calls[0][1];
    expect(args).toContain("DYAD_HOST_UID=1000");
    expect(args).toContain("DYAD_HOST_GID=1001");
    expect(args.slice(-8)).toEqual([
      "dyad-app-42",
      "sh",
      "-c",
      RESTORE_OWNERSHIP_SCRIPT,
      "dyad-package-manager",
      "pnpm",
      "add",
      hostileArg,
    ]);
    expect(RESTORE_OWNERSHIP_SCRIPT).not.toContain(hostileArg);
  });

  it("force-removes the container and rethrows when the command fails or times out", async () => {
    const timeout = new CommandExecutionError({
      message: "Command 'docker run dyad-app-42 pnpm add nitro' timed out",
    });
    runMock.mockRejectedValueOnce(timeout);
    const runner = createDockerAppCommandRunner({
      appPath: APP_PATH,
      appId: 42,
      hostUser: null,
      platform: "linux",
      run: runMock,
      removeContainer: removeContainerMock,
    });

    await expect(
      runner("pnpm", ["add", "nitro"], { timeoutMs: 5 }),
    ).rejects.toBe(timeout);

    const containerName = runMock.mock.calls[0][1][3];
    expect(removeContainerMock).toHaveBeenCalledWith(containerName);
  });
});

describe("RESTORE_OWNERSHIP_SCRIPT", () => {
  it.skipIf(process.platform === "win32")(
    "runs the positional command and keeps its exit status",
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "dyad-docker-own-"));
      try {
        await writeFile(path.join(dir, "package.json"), "{}");
        const result = spawnSync(
          "sh",
          [
            "-c",
            RESTORE_OWNERSHIP_SCRIPT,
            "dyad-package-manager",
            "sh",
            "-c",
            'printf "%s" "$1" > ran.txt; exit 3',
            "inner",
            "argument with $(spaces) and ;",
          ],
          {
            cwd: dir,
            env: {
              ...process.env,
              DYAD_HOST_UID: String(process.getuid?.() ?? 0),
              DYAD_HOST_GID: String(process.getgid?.() ?? 0),
            },
          },
        );

        expect(result.status).toBe(3);
        expect(await readFile(path.join(dir, "ran.txt"), "utf8")).toBe(
          "argument with $(spaces) and ;",
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("getHostUserForDockerOwnership", () => {
  it("only restores ownership for bind mounts on Linux", () => {
    expect(getHostUserForDockerOwnership("darwin")).toBeNull();
    expect(getHostUserForDockerOwnership("win32")).toBeNull();
  });
});

describe("ensureDockerDaemonAvailable", () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it("resolves when the daemon answers", async () => {
    spawnMock.mockImplementationOnce(() => fakeDockerProcess({ exitCode: 0 }));

    await expect(ensureDockerDaemonAvailable("unavailable")).resolves.toBe(
      undefined,
    );
    expect(spawnMock).toHaveBeenCalledWith(
      "docker",
      ["version", "--format", "{{.Server.Version}}"],
      expect.anything(),
    );
  });

  it("throws a precondition error when the daemon is stopped", async () => {
    spawnMock.mockImplementationOnce(() => fakeDockerProcess({ exitCode: 1 }));

    const error = await ensureDockerDaemonAvailable("Docker is stopped").catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(DyadError);
    expect(error).toMatchObject({
      message: "Docker is stopped",
      kind: DyadErrorKind.Precondition,
    });
  });

  it("throws a precondition error when the docker CLI is missing", async () => {
    spawnMock.mockImplementationOnce(() =>
      fakeDockerProcess({ error: new Error("spawn docker ENOENT") }),
    );

    await expect(
      ensureDockerDaemonAvailable("Docker is missing"),
    ).rejects.toMatchObject({
      message: "Docker is missing",
      kind: DyadErrorKind.Precondition,
    });
  });
});
