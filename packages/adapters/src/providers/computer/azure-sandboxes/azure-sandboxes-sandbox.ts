import { createHash } from "node:crypto";
import path from "node:path";
import type { UnreferencedMachine, UnreferencedMachineRecords } from "@rakazo/adapter-kit";
import { SandboxRateLimitError, SandboxSizeUnavailableError } from "@rakazo/adapter-kit";
import type { ComputerSize } from "@rakazo/contracts";
import { pollUntil } from "@rakazo/core";
import type {
  CommandResult,
  CommandStartOpts,
  RemoteDesktop,
  RemoteDesktopSdk,
} from "../../../computers/sandbox/remote-desktop-sandbox.js";
import {
  listRemoteEntries,
  RemoteDesktopSandboxProvider,
  remoteEntryInfo,
} from "../../../computers/sandbox/remote-desktop-sandbox.js";
import {
  deleteUnreferencedMachine,
  recordUnreferencedMachine,
} from "../../../computers/sandbox/sandbox-cleanup.js";
import {
  isSandboxNotFoundError,
  sandboxNotFoundError,
} from "../../../computers/sandbox/sandbox-errors.js";
import { shellQuote } from "../../../computers/screens/computer-support.js";
import { PREPARE_LINUX_DESKTOP } from "../../../computers/screens/linux-desktop.js";

// Pin a release tag or digest with AZURE_SANDBOXES_COMPUTER_IMAGE in production.
const DEFAULT_COMPUTER_IMAGE = "ghcr.io/elie222/rakazo/computer:edge";
/** The shared Linux runtime serves every bot's screen through one gateway on this port. */
const SCREEN_PORT = 6100;
/** The computer image's user. The files API writes as root, so written files are handed back. */
const IMAGE_UID = 1000;
/** The shared runtime keeps its workspace under this home; the image's own home is elsewhere. */
const REMOTE_HOME = "/home/user";
const SIZES: Record<ComputerSize, { cpu: string; memory: string }> = {
  standard: { cpu: "4000m", memory: "8192Mi" },
  large: { cpu: "8000m", memory: "16384Mi" },
  xlarge: { cpu: "16000m", memory: "32768Mi" },
};
/** The desktop setup's own lock, which a root run would leave unwritable for the image user. */
const PREPARE_LOCK = "/tmp/rakazo-desktop-prepare.lock";
/** Installing missing desktop packages downloads them, so it gets longer than a command. */
const PREPARE_TIMEOUT_SECONDS = 600;
const START_TIMEOUT_MS = 5 * 60_000;
const DISK_IMAGE_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
/** `timeout` sends KILL this long after TERM to a command that ignores it. */
const KILL_AFTER_SECONDS = 5;
/** Azure returns at most this much of a command's stdout and drops the rest without saying so. */
const MAX_COMMAND_STDOUT_BYTES = 1024 * 1024;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

type SandboxState = "Running" | "Stopped" | "Idle" | "Creating" | "Stopping" | "StopFailed";
type DiskImageStatus = { state?: string; errorMessage?: string };

interface AzureCallOptions {
  abortSignal?: AbortSignal;
}

/** The part of the Azure Container Apps Sandboxes data-plane client this provider uses. */
export interface AzureSandboxesClient {
  sandboxes: {
    create(content: {
      labels: Record<string, string>;
      cmd: string[];
      sourcesRef: { diskImage: { id: string } };
      resources: { cpu: string; memory: string };
      lifecycle: { autoSuspend: { enabled: boolean } };
    }): Promise<{ id: string; state?: SandboxState }>;
    get(id: string, options?: AzureCallOptions): Promise<{ id: string; state?: SandboxState }>;
    stop(id: string): Promise<unknown>;
    resume(id: string): Promise<unknown>;
    delete(id: string, options?: AzureCallOptions): Promise<void>;
    exec(
      id: string,
      body: {
        command: string;
        environment?: Record<string, string>;
        workingDirectory?: string;
        user?: string;
      },
      options?: AzureCallOptions,
    ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
    readFile(
      id: string,
      path: string,
      options?: AzureCallOptions,
    ): Promise<{ readableStreamBody?: NodeJS.ReadableStream }>;
    writeFile(
      id: string,
      path: string,
      content: Uint8Array,
      options?: AzureCallOptions,
    ): Promise<unknown>;
    listPorts(id: string): Promise<{ ports: Array<{ port: number; url: string }> }>;
    addPort(
      id: string,
      body: { port: number; auth: { anonymous: boolean }; protocol: "Http" },
    ): Promise<unknown>;
  };
  diskImages: {
    list(): AsyncIterable<{ id: string; name?: string; status: DiskImageStatus }>;
    get(id: string): Promise<{ id: string; status: DiskImageStatus }>;
    create(body: {
      name: string;
      labels: Record<string, string>;
      source: { kind: "registry"; imageUrl: string };
    }): Promise<{ id: string; status: DiskImageStatus }>;
  };
}

export interface AzureSandboxesOptions {
  client: AzureSandboxesClient;
  computerImage?: string;
  unreferencedMachines?: UnreferencedMachineRecords;
}

/**
 * Azure Container Apps Sandboxes runs each computer from a disk image of the published computer
 * image; the shared Linux runtime owns each bot's desktop, served through one public port.
 */
export class AzureSandboxesProvider extends RemoteDesktopSandboxProvider {
  private readonly client: AzureSandboxesClient;

  constructor(options: AzureSandboxesOptions) {
    super({
      id: "azure-sandboxes",
      label: "Azure Container Apps Sandboxes",
      // Requests authenticate with the deployment's Azure credential, never a stored key.
      apiKey: "",
      template: options.computerImage?.trim() || DEFAULT_COMPUTER_IMAGE,
      sdk: azureSandboxesSdk(options.client, options.unreferencedMachines),
      // A command past its deadline comes back as exit 124 from `timeout`, never as an error.
      isTimeoutError: () => false,
    });
    this.client = options.client;
  }

  /** Deleting by id never resumes a stopped sandbox; a missing one is already gone. */
  async deleteMachine(machine: UnreferencedMachine, signal: AbortSignal): Promise<void> {
    await destroy(this.client, machine.machineId, signal);
  }
}

/** `template` is the computer image the sandbox's disk image is built from. */
export function azureSandboxesSdk(
  client: AzureSandboxesClient,
  machines?: UnreferencedMachineRecords,
): RemoteDesktopSdk {
  const diskImages = new Map<string, Promise<string>>();
  const diskImage = (imageUrl: string) => {
    let pending = diskImages.get(imageUrl);
    if (!pending) {
      pending = ensureDiskImage(client, imageUrl);
      // A failed build is tried again by the next computer rather than remembered.
      pending.catch(() => diskImages.delete(imageUrl));
      diskImages.set(imageUrl, pending);
    }
    return pending;
  };
  return {
    create: async (imageUrl, options, size) => {
      const resources = SIZES[size ?? "standard"];
      if (!resources) throw new SandboxSizeUnavailableError("not_offered");
      const sandbox = await azure(async () =>
        client.sandboxes.create({
          labels: { rakazo: "computer", "rakazo-bot": options.metadata.botId },
          // The shared runtime starts its own desktops; the image's Docker desktop would idle.
          cmd: ["sleep", "infinity"],
          sourcesRef: { diskImage: { id: await diskImage(imageUrl) } },
          resources,
          // Rakazo's own idle timer stops computers; Azure's would also stop one Rakazo keeps
          // awake, since a watched screen is not activity Azure sees.
          lifecycle: { autoSuspend: { enabled: false } },
        }),
      );
      const created = {
        provider: "azure-sandboxes",
        machineId: sandbox.id,
        homeKey: options.metadata.botId,
      };
      await recordUnreferencedMachine(machines, created);
      try {
        await untilState(client, sandbox.id, ["Running"]);
        await asRoot(
          client,
          sandbox.id,
          `install -d -o ${IMAGE_UID} -g ${IMAGE_UID} ${REMOTE_HOME}`,
        );
        // The image user has no sudo, so the desktop setup's installs happen once here, as root;
        // later runs as the image user find nothing missing. Its lock must not stay root's.
        await asRoot(
          client,
          sandbox.id,
          `bash -c ${shellQuote(`trap 'rm -f ${PREPARE_LOCK}' EXIT\n${PREPARE_LINUX_DESKTOP}`)}`,
          PREPARE_TIMEOUT_SECONDS,
        );
        return desktop(client, sandbox.id, await screenHost(client, sandbox.id));
      } catch (error) {
        // Nothing has the new computer's reference yet, so nothing else would delete it.
        await deleteUnreferencedMachine(machines, created, (signal) =>
          destroy(client, sandbox.id, signal),
        );
        throw error;
      }
    },
    connect: async (id) => {
      let { state } = await read(client, id);
      // A sandbox still stopping can only be resumed once it has stopped.
      if (state === "Stopping") state = await untilState(client, id, ["Stopped", "StopFailed"]);
      if (state === "Stopped" || state === "StopFailed") {
        await azure(() => client.sandboxes.resume(id));
      }
      await untilState(client, id, ["Running"]);
      return desktop(client, id, await screenHost(client, id));
    },
    connectRunning: async (id) => {
      const { state } = await read(client, id);
      if (state !== "Running") throw notRunning(state);
      return desktop(client, id, await screenHost(client, id));
    },
    isRunning: async (id, { signal }) => (await read(client, id, signal)).state === "Running",
    pause: async (id) => {
      try {
        const { state } = await read(client, id);
        if (state === "Stopped" || state === "Stopping") return;
        await azure(() => client.sandboxes.stop(id));
      } catch (error) {
        if (!isSandboxNotFoundError(error)) throw error;
      }
    },
    kill: (id) => destroy(client, id),
  };
}

/**
 * The disk image a computer image becomes. Its name carries a digest of the image reference, so
 * every server shares one and a new reference gets its own.
 */
async function ensureDiskImage(client: AzureSandboxesClient, imageUrl: string): Promise<string> {
  const name = `rakazo-computer-${createHash("sha256").update(imageUrl).digest("hex").slice(0, 16)}`;
  let image: { id: string; status: DiskImageStatus } | undefined;
  for await (const existing of client.diskImages.list()) {
    if (existing.name === name && !isFailed(existing.status)) image = existing;
  }
  image ??= await azure(() =>
    client.diskImages.create({
      name,
      labels: { rakazo: "computer" },
      source: { kind: "registry", imageUrl },
    }),
  );
  const id = image.id;
  await pollUntil(
    async () => {
      const { status } = await azure(() => client.diskImages.get(id));
      if (isFailed(status)) {
        throw new Error(
          `Azure could not build a disk image from ${imageUrl}: ${status.errorMessage || status.state}`,
        );
      }
      return status.state === "Ready";
    },
    {
      intervalMs: (looks) => Math.min(10_000, 1_000 * looks),
      timeoutMs: DISK_IMAGE_TIMEOUT_MS,
      waitingFor: "the Azure disk image to build",
    },
  );
  return id;
}

function isFailed(status: DiskImageStatus) {
  return /fail|error/i.test(status.state ?? "");
}

async function untilState(
  client: AzureSandboxesClient,
  id: string,
  wanted: SandboxState[],
): Promise<SandboxState> {
  let reached: SandboxState | undefined;
  await pollUntil(
    async () => {
      try {
        const { state } = await read(client, id);
        if (state === "StopFailed" && !wanted.includes(state)) throw notRunning(state);
        reached = state;
        return !!state && wanted.includes(state);
      } catch (error) {
        // A throttled read says nothing about the computer; the next look asks again.
        if (error instanceof SandboxRateLimitError) return false;
        throw error;
      }
    },
    {
      intervalMs: (looks) => Math.min(5_000, 500 * looks),
      timeoutMs: START_TIMEOUT_MS,
      waitingFor: `the Azure sandbox to be ${wanted.join(" or ")}`,
    },
  );
  return reached!;
}

/** The public host of the screen gateway's port, opened on first use and kept across stops. */
async function screenHost(client: AzureSandboxesClient, id: string): Promise<string> {
  const find = async () =>
    (await azure(() => client.sandboxes.listPorts(id))).ports.find(
      (entry) => entry.port === SCREEN_PORT,
    );
  let port = await find();
  if (!port) {
    // Screens need no Azure sign-in: the gateway checks each screen's own capability token.
    await azure(() =>
      client.sandboxes.addPort(id, {
        port: SCREEN_PORT,
        auth: { anonymous: true },
        protocol: "Http",
      }),
    );
    port = await find();
  }
  if (!port?.url) throw new Error("Azure did not publish the computer's screen port");
  return new URL(port.url).host;
}

function notRunning(state: string | undefined) {
  const error = new Error(`Azure sandbox is ${state ?? "in an unknown state"}`);
  error.name = "SandboxNotRunningError";
  return error;
}

export function desktop(client: AzureSandboxesClient, id: string, host: string): RemoteDesktop {
  const run = (command: string, options: CommandStartOpts = {}) =>
    runCommand(client, id, command, options);
  return {
    sandboxId: id,
    getHost: (port) => {
      if (port !== SCREEN_PORT) throw new Error(`Azure sandboxes publish only port ${SCREEN_PORT}`);
      return host;
    },
    // Azure has no lifetime deadline to move; this only proves the computer still runs.
    setTimeout: async () => {
      let state: SandboxState | undefined;
      try {
        state = (await read(client, id)).state;
      } catch (error) {
        // box() drops this handle on any throw. A rate limit says nothing about the computer.
        if (error instanceof SandboxRateLimitError) return;
        throw error;
      }
      if (state !== "Running") throw notRunning(state);
    },
    commands: { run },
    files: {
      makeDir: async (directory) => {
        const result = await run(`mkdir -p -- ${shellQuote(directory)}`);
        if (result.exitCode !== 0) {
          throw new Error(result.stderr.trim() || `cannot create ${directory}`);
        }
        return true;
      },
      list: (directory, { signal }) =>
        listRemoteEntries((command) => run(command, { signal }), directory),
      getInfo: (file, { signal }) => remoteEntryInfo((command) => run(command, { signal }), file),
      read: async (file, { signal }) => {
        const response = await azure(() =>
          client.sandboxes.readFile(id, file, { abortSignal: signal }),
        );
        if (!response.readableStreamBody) throw new Error(`Azure returned no content for ${file}`);
        const chunks: Buffer[] = [];
        for await (const chunk of response.readableStreamBody) chunks.push(Buffer.from(chunk));
        return new Uint8Array(Buffer.concat(chunks));
      },
      write: (files, { signal }) => writeFiles(client, id, files, signal),
    },
  };
}

/**
 * Runs `command` in bash as the image user under `timeout`, since Azure's exec has no deadline
 * of its own. The image preloads a name-lookup shim that only its own entrypoint sets up, so
 * commands run without it, as that entrypoint does.
 */
async function runCommand(
  client: AzureSandboxesClient,
  id: string,
  command: string,
  { cwd, envs, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS, signal }: CommandStartOpts,
): Promise<CommandResult> {
  for (const name of Object.keys(envs ?? {})) {
    if (!ENV_NAME.test(name)) throw new Error(`Invalid environment variable name: ${name}`);
  }
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1_000));
  let result: { exitCode: number; stdout: string; stderr: string };
  try {
    result = await azure(() =>
      client.sandboxes.exec(
        id,
        {
          command: `exec env -u LD_PRELOAD timeout -k ${KILL_AFTER_SECONDS} ${seconds} bash -c ${shellQuote(command)}`,
          ...(envs && Object.keys(envs).length && { environment: envs }),
          ...(cwd && { workingDirectory: cwd }),
        },
        { abortSignal: signal },
      ),
    );
  } catch (error) {
    if (!signal?.aborted) throw error;
    // The command itself still runs until its own `timeout` ends it.
    return { stdout: "", stderr: "command aborted\n", exitCode: 130, error: "command aborted\n" };
  }
  const truncated = Buffer.byteLength(result.stdout) >= MAX_COMMAND_STDOUT_BYTES;
  const stderr = truncated
    ? `${result.stderr}output past ${MAX_COMMAND_STDOUT_BYTES} bytes was dropped by Azure\n`
    : result.stderr;
  if (result.exitCode !== 124) return { ...result, stderr };
  const message = `command timed out after ${seconds * 1_000} ms\n`;
  return { ...result, stderr: `${stderr}${message}`, error: message };
}

async function asRoot(
  client: AzureSandboxesClient,
  id: string,
  command: string,
  seconds = DEFAULT_COMMAND_TIMEOUT_MS / 1_000,
): Promise<void> {
  const result = await azure(() =>
    client.sandboxes.exec(id, {
      command: `env -u LD_PRELOAD timeout -k ${KILL_AFTER_SECONDS} ${seconds} ${command}`,
      user: "root",
    }),
  );
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || `Azure sandbox setup failed: ${command}`);
  }
}

/**
 * Writes through the files API, which carries any size, then gives the files and any folders it
 * created to the image user: the API writes as root.
 */
async function writeFiles(
  client: AzureSandboxesClient,
  id: string,
  files: Array<{ path: string; data: ArrayBuffer }>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!files.length) return;
  const folders = [...new Set(files.map((file) => path.posix.dirname(file.path)))];
  const made = await runCommand(client, id, `mkdir -p -- ${folders.map(shellQuote).join(" ")}`, {
    signal,
  });
  if (made.exitCode !== 0) throw new Error(made.stderr.trim() || "cannot create upload folders");
  for (const file of files) {
    signal?.throwIfAborted();
    await azure(() =>
      client.sandboxes.writeFile(id, file.path, new Uint8Array(file.data), { abortSignal: signal }),
    );
  }
  await asRoot(
    client,
    id,
    `chown -h ${IMAGE_UID}:${IMAGE_UID} -- ${files.map((file) => shellQuote(file.path)).join(" ")}`,
  );
}

async function read(client: AzureSandboxesClient, id: string, signal?: AbortSignal) {
  return azure(() => client.sandboxes.get(id, { abortSignal: signal }));
}

async function destroy(
  client: AzureSandboxesClient,
  id: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await azure(() => client.sandboxes.delete(id, { abortSignal: signal }));
    return true;
  } catch (error) {
    if (isSandboxNotFoundError(error)) return false;
    throw error;
  }
}

/** Gives Azure's refusals the errors the shared runtime acts on. */
async function azure<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const status = (error as { statusCode?: number }).statusCode;
    const code = (error as { code?: string }).code;
    if (status === 404 && code === "SandboxNotFound") {
      throw sandboxNotFoundError("Azure sandbox not found", { cause: error });
    }
    if (status === 429) throw new SandboxRateLimitError({ cause: error });
    throw error;
  }
}
