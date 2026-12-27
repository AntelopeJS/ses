import assert from "node:assert";

import type { SesConfig } from "../implementations/email/config";
import { openRuntime } from "../implementations/email/runtime";
import { construct } from "../index";
import { Send } from "@antelopejs/interface-email";
import { ACCESS_KEY_ID } from "./stand-in/account";
import { assertDelivered, recipient, useStandIn } from "./support/ses";

describe("Configuration", () => {
  const ses = useStandIn();

  const refused: [string, SesConfig, RegExp][] = [
    [
      "a key without its secret",
      { credentials: { accessKeyId: "AKIA", secretAccessKey: "" } },
      /credentials\.secretAccessKey/,
    ],
    ["a rate of zero", { maxSendRate: 0 }, /maxSendRate/],
    ["a negative timeout", { requestTimeout: -1 }, /requestTimeout/],
    [
      "a timeout over what a timer holds",
      { requestTimeout: 2 ** 31 },
      /requestTimeout/,
    ],
    ["a broken whitelist", { emailWhitelist: ["("] }, /regular expression/],
  ];
  for (const [name, config, problem] of refused) {
    it(`refuses ${name} when the module is constructed`, async () => {
      await assert.rejects(construct(config), problem);
    });
  }

  it("downloads an attachment with a timeout that is not a whole number", async () => {
    ses.configure({ requestTimeout: 1500.5 });
    const response = await Send({
      to: recipient("timeout"),
      subject: "Hello",
      text: "Body",
      attachments: [{ filename: "a.txt", url: "data:text/plain,a" }],
    });

    assertDelivered(ses, response, {});
  });

  it("takes credentials and Region from the AWS chain when it holds none", async () => {
    const chain = {
      AWS_ACCESS_KEY_ID: ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: "secret",
      AWS_REGION: "eu-west-3",
    };
    const before = { ...process.env };
    Object.assign(process.env, chain);
    try {
      openRuntime({ endpoint: ses.standIn.endpoint });
      const response = await Send({
        from: "sender@example.com",
        to: recipient("chain"),
        subject: "Hello",
        text: "Body",
        providerOptions: { configurationSetName: "news" },
      });

      assertDelivered(ses, response, { configurationSet: "news" });
      assert.equal(ses.standIn.regions.at(-1), "eu-west-3");
    } finally {
      process.env = before;
    }
  });
});
