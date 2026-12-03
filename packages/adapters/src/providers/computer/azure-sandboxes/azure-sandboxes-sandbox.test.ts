import { describe, expect, it } from "vitest";
import {
  AzureSandboxesEmulator,
  emulatedAzureSandboxes,
} from "./azure-sandboxes-sandbox.test-support.js";

const ctx = {
  operationId: "test",
  traceId: "test",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  signal: new AbortController().signal,
};
const request = { botId: "bot", homePath: "/unused" };

async function started(emulator = new AzureSandboxesEmulator()) {
  const { provider } = emulatedAzureSandboxes(emulator);
  const computer = await provider.provision(request, ctx);
  await provider.prepare(computer, ctx);
  return { emulator, provider, computer, sandbox: emulator.sandboxes.get(computer.providerRef!)! };
}

describe("Azure Container Apps Sandboxes computer backend", () => {
  it("builds one disk image per computer image and waits for it before starting computers", async () => {
    const emulator = new AzureSandboxesEmulator();
    emulator.buildingReads = 2;
    const first = await started(emulator);
    await first.provider.provision({ ...request, botId: "other" }, ctx);
    expect([...emulator.diskImages.values()]).toEqual([
      expect.objectContaining({ imageUrl: "registry.test/rakazo/computer:test", reads: 3 }),
    ]);
    expect(emulator.sandboxes.size).toBe(2);
    expect(first.sandbox).toMatchObject({
      cmd: ["sleep", "infinity"],
      autoSuspend: false,
      resources: { cpu: "4000m", memory: "8192Mi" },
      labels: { rakazo: "computer", "rakazo-bot": "bot" },
    });
  });

  it("starts the large size with 8 vCPUs", async () => {
    const emulator = new AzureSandboxesEmulator();
    const { provider } = emulatedAzureSandboxes(emulator);
    const computer = await provider.provision({ ...request, size: "large" }, ctx);
    expect(emulator.sandboxes.get(computer.providerRef!)!.resources).toEqual({
      cpu: "8000m",
      memory: "16384Mi",
    });
  });

  it("keeps starting a new computer through a throttled status read", async () => {
    const emulator = new AzureSandboxesEmulator();
    emulator.creatingReads = 1;
    let throttled = 0;
    emulator.rateLimits = (operation) => operation === "get" && throttled++ === 0;
    const { emulator: used } = await started(emulator);
    expect([...used.sandboxes.values()][0]!.state).toBe("Running");
  });

  it("opens the screen port once, without Azure sign-in", async () => {
    const { emulator, provider, computer, sandbox } = await started();
    await provider.stop(computer, ctx);
    await provider.provision(
      { ...request, providerKind: "azure-sandboxes", providerRef: computer.providerRef },
      ctx,
    );
    expect([...sandbox.ports.keys()]).toEqual([6100]);
    expect(emulator.sandboxes.size).toBe(1);
  });

  it("keeps a command's environment out of its command line", async () => {
    const { emulator, provider, computer } = await started();
    const events = [];
    for await (const event of provider.execute(
      computer,
      { argv: ["printenv", "FAKE_SECRET"], env: { FAKE_SECRET: "fake-value" } },
      ctx,
    ))
      events.push(event);
    expect(events).toEqual([
      { type: "stdout", data: "fake-value\n" },
      { type: "exit", code: 0 },
    ]);
    const exec = emulator.execs.at(-1)!;
    expect(exec.command).not.toContain("fake-value");
    expect(exec.environment).toMatchObject({ FAKE_SECRET: "fake-value" });
  });

  it("writes a large file in one transfer and hands it to the image user", async () => {
    const { provider, computer, sandbox } = await started();
    const content = new Uint8Array(3_000_000).map((_, index) => index % 251);
    await provider.writeFile(computer, { path: "big.bin", content }, ctx);
    const [path, file] = [...sandbox.files].find(([name]) => name.endsWith("/big.bin"))!;
    expect(path).toBe("/home/user/rakazo-home/big.bin");
    expect(file.uid).toBe(1000);
    expect(Buffer.from(await provider.readFile(computer, "big.bin", ctx)).equals(content)).toBe(
      true,
    );
  });

  it("resumes a stopped computer with its files", async () => {
    const { provider, computer, sandbox } = await started();
    await provider.writeFile(computer, { path: "note.txt", content: Buffer.from("kept") }, ctx);
    await provider.stop(computer, ctx);
    expect(sandbox.state).toBe("Stopped");
    const resumed = await provider.provision(
      { ...request, providerKind: "azure-sandboxes", providerRef: computer.providerRef },
      ctx,
    );
    expect(resumed.providerRef).toBe(computer.providerRef);
    expect(sandbox.state).toBe("Running");
    expect(Buffer.from(await provider.readFile(resumed, "note.txt", ctx)).toString()).toBe("kept");
  });

  it("waits for a stopping computer to stop before resuming it", async () => {
    const { emulator, provider, computer, sandbox } = await started();
    sandbox.state = "Stopping";
    emulator.stoppingReads = 1;
    await provider.provision(
      { ...request, providerKind: "azure-sandboxes", providerRef: computer.providerRef },
      ctx,
    );
    expect(sandbox.state).toBe("Running");
    expect(emulator.sandboxes.size).toBe(1);
  });

  it("replaces a computer Azure no longer has", async () => {
    const { emulator, provider, computer } = await started();
    emulator.sandboxes.delete(computer.providerRef!);
    const replaced = await provider.provision(
      { ...request, providerKind: "azure-sandboxes", providerRef: computer.providerRef },
      ctx,
    );
    expect(replaced.providerRef).not.toBe(computer.providerRef);
    expect(emulator.sandboxes.has(replaced.providerRef!)).toBe(true);
  });
});
