import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { ExecuteAddDependencyError } from "@/ipc/processors/executeAddDependency";
import { ensureNitroIfVite, ensureNitroOnViteApp } from "./nitro_setup";

const { installPackagesMock } = vi.hoisted(() => ({
  installPackagesMock: vi.fn(),
}));

vi.mock("electron-log", () => ({
  default: {
    scope: () => ({
      error: vi.fn(),
    }),
  },
}));

vi.mock("@/ipc/processors/executeAddDependency", () => ({
  // Mirrors the real constructor; tests override `displaySummary`, which the
  // real class derives from the package manager's output.
  ExecuteAddDependencyError: class ExecuteAddDependencyError extends Error {
    warningMessages: string[];
    originalError: unknown;
    displaySummary: string;
    constructor({
      error,
      warningMessages,
    }: {
      error: unknown;
      warningMessages: string[];
    }) {
      const message = error instanceof Error ? error.message : String(error);
      super(message);
      this.warningMessages = warningMessages;
      this.originalError = error;
      this.displaySummary = message;
    }
  },
  installPackages: installPackagesMock,
}));

const ORIGINAL_VITE_CONFIG = `import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";

export default defineConfig({
  plugins: [react()],
});
`;

describe("nitro_setup", () => {
  let appPath: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    installPackagesMock.mockResolvedValue({ warningMessages: [] });
    appPath = await fs.mkdtemp(path.join(os.tmpdir(), "nitro-setup-"));
    await fs.writeFile(
      path.join(appPath, "vite.config.ts"),
      ORIGINAL_VITE_CONFIG,
      "utf8",
    );
  });

  afterEach(async () => {
    await fs.rm(appPath, { recursive: true, force: true });
  });

  it("adds a start script in the manifest's own style", async () => {
    // Tabs and CRLF, which is what a manifest committed from another editor
    // looks like. Rewriting it as two-space LF turns a one-line addition into
    // a whole-file diff that churns every later merge.
    const manifest =
      [
        "{",
        '\t"name": "demo",',
        '\t"scripts": {',
        '\t\t"build": "vite build"',
        "\t}",
        "}",
      ].join("\r\n") + "\r\n";
    await fs.writeFile(path.join(appPath, "package.json"), manifest, "utf8");

    await ensureNitroOnViteApp(appPath, { runtimeAppId: 7 });

    const written = await fs.readFile(
      path.join(appPath, "package.json"),
      "utf8",
    );
    expect(JSON.parse(written).scripts.start).toBe(
      "node .output/server/index.mjs",
    );
    expect(written).toContain("\r\n");
    expect(written).toContain('\t"scripts"');
    // No stray bare newlines left behind by the rewrite.
    expect(written.replace(/\r\n/g, "")).not.toContain("\n");
  });

  it("fails the conversion when the manifest cannot be read", async () => {
    // An earlier version of this test asserted the opposite and passed only
    // because it mocked installPackages away — installPackages is what reads
    // the manifest first, so a broken one stops the conversion there.
    //
    // Which is what this asserts: the mock reads the file the way the real
    // one does, so a manifest that parses gets past it and a broken one does
    // not. Rejecting unconditionally would prove nothing about the manifest.
    installPackagesMock.mockImplementation(async ({ appPath: dir }) => {
      JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8"));
      return { warningMessages: [] };
    });
    await fs.writeFile(
      path.join(appPath, "package.json"),
      "{ not json",
      "utf8",
    );

    await expect(
      ensureNitroOnViteApp(appPath, { runtimeAppId: 7 }),
    ).rejects.toThrow();

    // Left as it was found, rather than rewritten by a step that never ran.
    expect(await fs.readFile(path.join(appPath, "package.json"), "utf8")).toBe(
      "{ not json",
    );
  });

  it("installs jiti alongside nitro in the app's runtime", async () => {
    await ensureNitroOnViteApp(appPath, { runtimeAppId: 7 });

    expect(installPackagesMock).toHaveBeenCalledWith({
      packages: ["nitro", "jiti"],
      appPath,
      runtimeAppId: 7,
    });
  });

  it("installs nitro before any file that imports it is written", async () => {
    // A running Vite dev server reloads on a config change; seeing the
    // `nitro/vite` import before the package exists fails the preview.
    let stateDuringInstall: {
      viteConfig: string;
      hasNitroConfig: boolean;
      hasServerDir: boolean;
    } | null = null;
    installPackagesMock.mockImplementation(async () => {
      stateDuringInstall = {
        viteConfig: await fs.readFile(
          path.join(appPath, "vite.config.ts"),
          "utf8",
        ),
        hasNitroConfig: await exists(path.join(appPath, "nitro.config.ts")),
        hasServerDir: await exists(path.join(appPath, "server")),
      };
      return { warningMessages: [] };
    });

    const result = await ensureNitroOnViteApp(appPath, { runtimeAppId: 7 });

    expect(stateDuringInstall).toEqual({
      viteConfig: ORIGINAL_VITE_CONFIG,
      hasNitroConfig: false,
      hasServerDir: false,
    });
    const viteConfig = await fs.readFile(
      path.join(appPath, "vite.config.ts"),
      "utf8",
    );
    expect(viteConfig).toContain('import { nitro } from "nitro/vite"');
    expect(viteConfig).toMatch(/plugins: \[react\(\), nitro\(\)\]/);
    expect(await exists(path.join(appPath, "nitro.config.ts"))).toBe(true);
    expect(
      await exists(path.join(appPath, "server", "routes", "api", ".gitkeep")),
    ).toBe(true);
    expect(result.files).toContain("vite.config.ts");
  });

  it("leaves the app's configuration untouched when the install fails", async () => {
    await fs.writeFile(path.join(appPath, "AI_RULES.md"), "# Rules\n", "utf8");
    const manifest = '{\n  "name": "demo"\n}\n';
    await fs.writeFile(path.join(appPath, "package.json"), manifest, "utf8");
    const installError = new ExecuteAddDependencyError({
      error: new Error("ERR_PNPM_UNEXPECTED_STORE"),
      warningMessages: [],
    });
    installPackagesMock.mockRejectedValue(installError);

    await expect(
      ensureNitroOnViteApp(appPath, { runtimeAppId: 7 }),
    ).rejects.toBe(installError);

    expect(
      await fs.readFile(path.join(appPath, "vite.config.ts"), "utf8"),
    ).toBe(ORIGINAL_VITE_CONFIG);
    expect(await fs.readFile(path.join(appPath, "AI_RULES.md"), "utf8")).toBe(
      "# Rules\n",
    );
    expect(await fs.readFile(path.join(appPath, "package.json"), "utf8")).toBe(
      manifest,
    );
    expect(await exists(path.join(appPath, "nitro.config.ts"))).toBe(false);
    expect(await exists(path.join(appPath, "server"))).toBe(false);
  });

  it("restores the configuration when a step after the install fails", async () => {
    // Patching the Vite config is checked up front, so make the start-script
    // step fail instead: package.json is a directory, which cannot be read.
    await fs.mkdir(path.join(appPath, "package.json"));

    await expect(
      ensureNitroOnViteApp(appPath, { runtimeAppId: 7 }),
    ).rejects.toThrow();

    expect(installPackagesMock).toHaveBeenCalledTimes(1);
    expect(
      await fs.readFile(path.join(appPath, "vite.config.ts"), "utf8"),
    ).toBe(ORIGINAL_VITE_CONFIG);
    expect(await exists(path.join(appPath, "AI_RULES.md"))).toBe(false);
    expect(await exists(path.join(appPath, "nitro.config.ts"))).toBe(false);
    expect(await exists(path.join(appPath, "server"))).toBe(false);
  });

  it("rejects a Vite config it cannot patch before installing anything", async () => {
    const unpatchable = `import { defineConfig } from "vite";

export default defineConfig({});
`;
    await fs.writeFile(path.join(appPath, "vite.config.ts"), unpatchable);

    await expect(
      ensureNitroOnViteApp(appPath, { runtimeAppId: 7 }),
    ).rejects.toThrow(/plugins/);

    expect(installPackagesMock).not.toHaveBeenCalled();
    expect(await exists(path.join(appPath, "AI_RULES.md"))).toBe(false);
    expect(await exists(path.join(appPath, "nitro.config.ts"))).toBe(false);
  });
});

describe("ensureNitroIfVite", () => {
  let appPath: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    appPath = await fs.mkdtemp(path.join(os.tmpdir(), "nitro-if-vite-"));
    await fs.writeFile(
      path.join(appPath, "vite.config.ts"),
      ORIGINAL_VITE_CONFIG,
    );
    await fs.writeFile(
      path.join(appPath, "package.json"),
      JSON.stringify({ dependencies: { vite: "^6.0.0" } }),
    );
  });

  afterEach(async () => {
    await fs.rm(appPath, { recursive: true, force: true });
  });

  it("reports the package manager's diagnosis, not the exit status", async () => {
    const installError = new ExecuteAddDependencyError({
      error: new Error("Command 'pnpm add nitro jiti' exited with code 1"),
      warningMessages: [],
    });
    installError.displaySummary =
      "[ERR_PNPM_UNEXPECTED_STORE] Unexpected store location";
    installPackagesMock.mockRejectedValue(installError);

    const error = await ensureNitroIfVite(appPath, { runtimeAppId: 7 }).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(DyadError);
    expect((error as DyadError).message).toBe(
      "Failed to set up Nitro server layer: [ERR_PNPM_UNEXPECTED_STORE] Unexpected store location",
    );
    expect((error as DyadError).kind).toBe(DyadErrorKind.External);
  });

  it("keeps a missing-Docker failure classified as a precondition", async () => {
    const dockerError = new DyadError(
      "Docker is not available",
      DyadErrorKind.Precondition,
    );
    installPackagesMock.mockRejectedValue(
      new ExecuteAddDependencyError({
        error: dockerError,
        warningMessages: [],
      }),
    );

    const error = await ensureNitroIfVite(appPath, { runtimeAppId: 7 }).catch(
      (caught: unknown) => caught,
    );

    expect((error as DyadError).kind).toBe(DyadErrorKind.Precondition);
    expect(
      await fs.readFile(path.join(appPath, "vite.config.ts"), "utf8"),
    ).toBe(ORIGINAL_VITE_CONFIG);
  });
});

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}
