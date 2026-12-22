import { Send } from "@antelopejs/interface-email";
import { Logging } from "@antelopejs/interface-core/logging";

const { SES_SENDER, TEST_EMAIL } = process.env;

export function construct(): void {
  Logging.Info("Email playground initialized");
}

export async function start(): Promise<void> {
  if (!TEST_EMAIL || !SES_SENDER) {
    Logging.Error("Set the TEST_EMAIL and SES_SENDER environment variables");
    return;
  }

  Logging.Info(`=== Sending test email (to: ${TEST_EMAIL}) ===`);

  const result = await Send({
    to: TEST_EMAIL,
    subject: "[SES Test] Email Test",
    html: `
      <h1>Test email</h1>
      <p>This email tests the email interface on Amazon SES.</p>
      <p><a href="https://antelopejs.com">Visit AntelopeJS</a></p>
    `,
    text: "Test email. Open the HTML version to see its content.",
    tracking: { opens: true, clicks: true },
    tags: ["playground-test"],
  });

  if (result.success) {
    Logging.Info(`Email sent. Message ID: ${result.messageId}`);
  } else {
    Logging.Error("Failed to send the email:", result.error?.message);
  }
}
