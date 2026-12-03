import { DEFAULT_COMPUTER_SCREEN } from "@rakazo/core";
import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";

export const azureSandboxesComputer: ComputerProviderDefinition = {
  capabilities: {
    terminal: true,
    inPlaceUpdate: true,
    nativeShell: false,
    runsOnUserMachine: false,
    screen: DEFAULT_COMPUTER_SCREEN,
    serverHomeMount: "never",
    serverOwnsStoredTeamHome: true,
    storedHomeIsBackup: false,
  },
  env: {
    azureSandboxesSubscriptionId: { name: "AZURE_SANDBOXES_SUBSCRIPTION_ID", required: true },
    azureSandboxesResourceGroup: { name: "AZURE_SANDBOXES_RESOURCE_GROUP", required: true },
    azureSandboxesGroup: { name: "AZURE_SANDBOXES_GROUP", required: true },
    azureSandboxesRegion: { name: "AZURE_SANDBOXES_REGION", required: true },
    azureSandboxesComputerImage: { name: "AZURE_SANDBOXES_COMPUTER_IMAGE" },
  },
  async create(opts) {
    const [{ AzureSandboxesProvider }, { DefaultAzureCredential }, sdk] = await Promise.all([
      import("./azure-sandboxes-sandbox.js"),
      import("@azure/identity"),
      import("@azure/containerapps-sandbox"),
    ]);
    // The standard Azure credential chain: a managed identity on Azure, or the AZURE_CLIENT_*
    // variables or a signed-in CLI elsewhere. No key is stored with Rakazo.
    const client = new sdk.SandboxGroupClient(
      new DefaultAzureCredential(),
      sdk.endpointForRegion(opts.azureSandboxesRegion!),
      opts.azureSandboxesSubscriptionId!,
      opts.azureSandboxesResourceGroup!,
      opts.azureSandboxesGroup!,
    );
    return new AzureSandboxesProvider({
      client,
      computerImage: opts.azureSandboxesComputerImage,
      unreferencedMachines: opts.unreferencedMachines,
    });
  },
};
