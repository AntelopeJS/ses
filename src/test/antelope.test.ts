import { defineConfig } from "@antelopejs/interface-core/config";

export default defineConfig({
  name: "ses-test",
  cacheFolder: ".antelope/cache",
  logging: {
    channelFilter: {
      "*": "ERROR",
    },
  },
  modules: {
    local: {
      source: { type: "local", path: "." },
      config: { region: "eu-west-1" },
    },
  },
  test: {
    folder: "dist/test",
  },
});
