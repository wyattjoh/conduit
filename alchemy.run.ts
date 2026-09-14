import alchemy from "alchemy";
import {
  DEFAULT_CLOUDFLARE_RELAY_DEPLOYMENT,
  defineCloudflareRelay,
} from "./infra/cloudflare.ts";

const app = await alchemy("conduit-relay");

/** Alchemy-managed Cloudflare relay resources for inspection and deployment tooling. */
export const relay = await defineCloudflareRelay(
  DEFAULT_CLOUDFLARE_RELAY_DEPLOYMENT,
);

await app.finalize();
