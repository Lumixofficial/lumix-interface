import { optionsDeployment } from "../../../../components/runtime-config";
import { discoverTestnetOptions } from "./discovery";

const headers = { "Cache-Control": "no-store" };

export async function GET() {
  const deployment = optionsDeployment("testnet");
  if (!deployment) return Response.json({ error: "Testnet Options is not configured." }, { status: 404, headers });
  try {
    return Response.json(await discoverTestnetOptions(deployment.contractId), { headers });
  } catch (error) {
    console.error("Testnet Options discovery failed", error);
    return Response.json({ error: "Could not discover Testnet Options pairs and expiries." }, { status: 502, headers });
  }
}
