import { defineConfig } from "@antelopejs/interface-core/config";

export default defineConfig({
  name: "ses-playground",
  logging: {
    channelFilter: {
      "*": "INFO",
    },
  },
  modules: {
    ses: {
      source: {
        type: "local",
        path: "..",
        installCommand: ["pnpm install", "npx tsc"],
      },
      config: {
        defaultSender: {
          email: "",
          name: "AntelopeJS",
        },
      },
    },
    playground: {
      source: {
        type: "local",
        path: ".",
        installCommand: ["pnpm install", "npx tsc"],
      },
    },
  },
  envOverrides: {
    SES_SENDER: "modules.ses.config.defaultSender.email",
  },
});
