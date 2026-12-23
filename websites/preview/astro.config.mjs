import { config } from "../shared/config.mjs";

export default {
  ...config("preview"),
  server: { host: "127.0.0.1", port: 4188 },
};
