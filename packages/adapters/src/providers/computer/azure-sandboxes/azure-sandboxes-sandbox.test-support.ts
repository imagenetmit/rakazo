import { Readable } from "node:stream";
import type { UnreferencedMachineRecords } from "@rakazo/adapter-kit";
import { parse } from "shell-quote";
import { fakeWorkspaceArchive } from "../../../computers/sandbox/remote-desktop-sandbox.test-support.js";
import {
  desktopCommandResponder,
  simpleCommand,
} from "../../../computers/screens/linux-desktop.test-support.js";
import type { AzureSandboxesClient } from "./azure-sandboxes-sandbox.js";
import { AzureSandboxesProvider } from "./azure-sandboxes-sandbox.js";

type State = "Running" | "Stopped" | "Stopping" | "Creating";

interface EmulatedSandbox {
  state: State;
  diskImageId: string;
  labels: Record<string, string>;
  cmd: string[];
  resources: { cpu: string; memory: string };
  autoSuspend: boolean;
  ports: Map<number, string>;
  files: Map<string, { content: Uint8Array; mode: number; uid: number }>;
  respond: ReturnType<typeof desktopCommandResponder>;
}

function azureError(statusCode: number, code: string) {
  return Object.assign(new Error(code), { statusCode, code });
}

/**
 * The Sandboxes data plane in memory: disk images, sandboxes and their lifecycle, ports, files
 * that remember their owner, and exec. Its shell understands only what the adapter sends:
 * desktop runtime scripts, the workspace archive, mkdir, find, stat, chown, rm, `env`, `echo`
 * and `printenv`, each wrapped in `env -u LD_PRELOAD timeout ...`.
 */
export class AzureSandboxesEmulator {
  readonly diskImages = new Map<string, { name: string; imageUrl: string; reads: number }>();
  readonly sandboxes = new Map<string, EmulatedSandbox>();
  readonly execs: Array<{
    command: string;
    environment?: Record<string, string>;
    user?: string;
  }> = [];
  /** How many reads of a new disk image report it still building. */
  buildingReads = 0;
  /** How many reads of a new sandbox report it still creating. */
  creatingReads = 0;
  /** How many reads of a stopping sandbox report it still stopping. */
  stoppingReads = 0;
  /** Refuses each call, by operation name, this answers true for with 429. */
  rateLimits: (operation: string) => boolean = () => false;
  private sequence = 0;

  private sandbox(id: string, operation: string) {
    if (this.rateLimits(operation)) throw azureError(429, "TooManyRequests");
    const sandbox = this.sandboxes.get(id);
    if (!sandbox) throw azureError(404, "SandboxNotFound");
    return sandbox;
  }

  readonly client: AzureSandboxesClient = {
    sandboxes: {
      create: async (content) => {
        if (!this.diskImages.has(content.sourcesRef.diskImage.id))
          throw azureError(404, "DiskImageNotFound");
        const id = `sandbox-${++this.sequence}`;
        this.sandboxes.set(id, {
          state: "Creating",
          diskImageId: content.sourcesRef.diskImage.id,
          labels: content.labels,
          cmd: content.cmd,
          resources: content.resources,
          autoSuspend: content.lifecycle.autoSuspend.enabled,
          ports: new Map(),
          files: new Map(),
          respond: desktopCommandResponder(),
        });
        return { id, state: "Creating" };
      },
      get: async (id) => {
        const sandbox = this.sandbox(id, "get");
        if (sandbox.state === "Creating" && this.creatingReads-- <= 0) sandbox.state = "Running";
        if (sandbox.state === "Stopping" && this.stoppingReads-- <= 0) sandbox.state = "Stopped";
        return { id, state: sandbox.state };
      },
      stop: async (id) => {
        this.sandbox(id, "stop").state = "Stopped";
      },
      resume: async (id) => {
        const sandbox = this.sandbox(id, "resume");
        if (sandbox.state === "Stopping") throw azureError(409, "SandboxStopping");
        sandbox.state = "Running";
      },
      delete: async (id) => {
        this.sandbox(id, "delete");
        this.sandboxes.delete(id);
      },
      exec: async (id, body) => {
        const sandbox = this.sandbox(id, "exec");
        if (sandbox.state !== "Running") throw azureError(409, "SandboxNotRunning");
        this.execs.push(body);
        return this.run(sandbox, body.command, body.environment ?? {}, body.user ?? "rakazo");
      },
      readFile: async (id, path) => {
        const file = this.sandbox(id, "readFile").files.get(path);
        if (!file) throw azureError(404, "FileNotFound");
        return { readableStreamBody: Readable.from([Buffer.from(file.content)]) };
      },
      writeFile: async (id, path, content) => {
        this.sandbox(id, "writeFile").files.set(path, { content, mode: 0o644, uid: 0 });
      },
      listPorts: async (id) => ({
        ports: [...this.sandbox(id, "listPorts").ports].map(([port, url]) => ({ port, url })),
      }),
      addPort: async (id, body) => {
        const sandbox = this.sandbox(id, "addPort");
        sandbox.ports.set(body.port, `https://${id}-${body.port}.region.sandbox.test`);
      },
    },
    diskImages: {
      list: async function* (this: AzureSandboxesEmulator) {
        for (const [id, image] of this.diskImages)
          yield { id, name: image.name, status: { state: "Ready" } };
      }.bind(this),
      get: async (id) => {
        const image = this.diskImages.get(id);
        if (!image) throw azureError(404, "DiskImageNotFound");
        return { id, status: { state: image.reads++ < this.buildingReads ? "Pending" : "Ready" } };
      },
      create: async (body) => {
        const id = `image-${++this.sequence}`;
        this.diskImages.set(id, { name: body.name, imageUrl: body.source.imageUrl, reads: 0 });
        return { id, status: { state: "Pending" } };
      },
    },
  };

  private run(
    sandbox: EmulatedSandbox,
    command: string,
    env: Record<string, string>,
    user: string,
  ): { exitCode: number; stdout: string; stderr: string } {
    const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
    const wrapped = /^(?:exec )?env -u LD_PRELOAD (?:timeout -k \d+ \d+ )?(bash -c )?(.*)$/s.exec(
      command,
    );
    if (!wrapped) return { exitCode: 127, stdout: "", stderr: "unwrapped command\n" };
    // `bash -c 'script'` arrives as one quoted token after the wrapper.
    const quoted = wrapped[1] ? parse(wrapped[2]!, (name) => env[name] ?? "") : [];
    const script = quoted.length === 1 && typeof quoted[0] === "string" ? quoted[0] : wrapped[2]!;
    const desktop = sandbox.respond(script) ?? fakeWorkspaceArchive(script, sandbox.files);
    if (desktop) return { ...desktop, stdout: String(desktop.stdout) };
    const tokens = parse(script, (name) => env[name] ?? "");
    const argv = tokens.filter((token): token is string => typeof token === "string");
    if (argv[0] === "install" || argv[0] === "mkdir") return ok();
    if (argv[0] === "chown") {
      if (user !== "root") return { exitCode: 1, stdout: "", stderr: "chown: not permitted\n" };
      for (const path of argv.slice(argv.indexOf("--") + 1)) {
        const file = sandbox.files.get(path);
        if (file) file.uid = 1000;
      }
      return ok();
    }
    if (argv[0] === "chmod") {
      for (const path of argv.slice(argv.indexOf("--") + 1)) {
        const file = sandbox.files.get(path);
        if (!file) continue;
        // Only the owner may change a file's mode, so a file still root's stays as it was.
        if (user !== "root" && file.uid !== 1000)
          return { exitCode: 1, stdout: "", stderr: "chmod: not permitted\n" };
        file.mode = Number.parseInt(argv[1]!, 8);
      }
      return ok();
    }
    if (argv[0] === "rm") {
      for (const path of argv.slice(2)) sandbox.files.delete(path);
      return ok();
    }
    if (argv[0] === "stat") {
      const file = sandbox.files.get(argv.at(-1)!);
      if (!file) return { exitCode: 1, stdout: "", stderr: "stat: No such file or directory\n" };
      return ok(`${file.content.byteLength} ${file.mode.toString(8)}\n`);
    }
    if (argv[0] === "find") return ok(listing(sandbox, argv[1]!));
    if (argv.length !== tokens.length || argv[0] === "bash") return ok();
    const { exitCode = 0, stdout = "" } = simpleCommand(argv, env);
    return { exitCode, stdout, stderr: "" };
  }
}

/** `find -printf '%y %s %m %f\0'` over the emulated files, directories implied by their paths. */
function listing(sandbox: EmulatedSandbox, directory: string): string {
  const entries = new Map<string, string>();
  for (const [path, file] of sandbox.files) {
    if (!path.startsWith(`${directory}/`)) continue;
    const [name, ...rest] = path.slice(directory.length + 1).split("/");
    entries.set(
      name!,
      rest.length
        ? `d 4096 755 ${name}`
        : `f ${file.content.byteLength} ${file.mode.toString(8)} ${name}`,
    );
  }
  return [...entries.values()].map((entry) => `${entry}\0`).join("");
}

/** The real adapter over the in-memory data plane. */
export function emulatedAzureSandboxes(
  emulator = new AzureSandboxesEmulator(),
  machines?: UnreferencedMachineRecords,
) {
  return {
    emulator,
    provider: new AzureSandboxesProvider({
      client: emulator.client,
      computerImage: "registry.test/rakazo/computer:test",
      unreferencedMachines: machines,
    }),
  };
}
