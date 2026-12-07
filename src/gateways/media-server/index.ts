// Builds the real media server gateway from config. Use cases receive it through use-cases/index.ts.
import { config } from "../../config";
import { HttpMediaServerClient } from "./http-media-server.client";

export const mediaServer = new HttpMediaServerClient(config.mediaServer);
