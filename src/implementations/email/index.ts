import { renderInlineTemplate } from "@antelopejs/interface-email";
import type {
  BatchEmailParams,
  BatchEmailResponse,
  EmailParams,
  EmailResponse,
  ProviderCapabilities,
  TemplateEmailParams,
} from "@antelopejs/interface-email";

import { MAX_EMAIL_BYTES, resolveAttachments } from "./attachments";
import { sendBatch } from "./batch";
import { deliverOne } from "./deliver";
import {
  type LiteralEmail,
  type TemplatedEmail,
  prepareEmail,
  prepareTemplatedEmail,
} from "./message";
import { RefusedEmail } from "./outcome";
import { MAX_RECIPIENTS } from "./recipients";
import {
  PROVIDER_NAME,
  createErrorResponse,
  createSuccessResponse,
  toResponse,
} from "./responses";
import { getRuntime } from "./runtime";

const PROVIDER_CAPABILITIES: ProviderCapabilities = {
  name: PROVIDER_NAME,
  maxRecipients: MAX_RECIPIENTS,
  maxEmailSize: MAX_EMAIL_BYTES,
  features: {
    batch: true,
    templates: true,
    providerTemplates: true,
    scheduling: false,
    openTracking: true,
    clickTracking: true,
    inlineAttachments: true,
    tags: true,
    metadata: true,
    priority: true,
  },
};

/** Prepares and sends one email. A refusal becomes the failed response that names it. */
async function sendPrepared(
  prepare: () => LiteralEmail | TemplatedEmail | null,
): Promise<EmailResponse> {
  try {
    const email = prepare();
    if (!email) {
      return createSuccessResponse();
    }
    const attachments = await resolveAttachments(
      email.attachments ?? [],
      getRuntime().config.requestTimeout,
    );
    return toResponse(await deliverOne("send", email, attachments));
  } catch (error) {
    if (error instanceof RefusedEmail) {
      return createErrorResponse(error.emailError);
    }
    throw error;
  }
}

function prepareTemplate(
  params: TemplateEmailParams,
): LiteralEmail | TemplatedEmail | null {
  const { template, variables, recipientVariables, subject, ...rest } = params;

  if (Object.keys(recipientVariables ?? {}).length > 0) {
    throw new RefusedEmail(
      "UNSUPPORTED_OPTION",
      "SendTemplate sends one email to all its recipients. Call it once per recipient, with that recipient's variables",
      { field: "recipientVariables" },
    );
  }

  if ("id" in template) {
    if (template.version !== undefined) {
      throw new RefusedEmail(
        "UNSUPPORTED_OPTION",
        "Amazon SES templates have no versions",
        { field: "template.version" },
      );
    }
    if (subject !== undefined) {
      throw new RefusedEmail(
        "UNSUPPORTED_OPTION",
        "An Amazon SES template holds its own subject, which a send cannot replace",
        { field: "subject" },
      );
    }
    return prepareTemplatedEmail({ ...rest, variables }, template.id);
  }

  if (subject === undefined) {
    throw new RefusedEmail(
      "MISSING_SUBJECT",
      "An inline template needs a subject",
      { field: "subject" },
    );
  }
  const content = renderInlineTemplate(template.content, variables ?? {});
  return prepareEmail({
    ...rest,
    subject,
    [template.type === "html" ? "html" : "text"]: content,
  });
}

export function Send(params: EmailParams): Promise<EmailResponse> {
  return sendPrepared(() => prepareEmail(params));
}

export function SendBatch(
  params: BatchEmailParams,
): Promise<BatchEmailResponse> {
  return sendBatch(params);
}

export function SendTemplate(
  params: TemplateEmailParams,
): Promise<EmailResponse> {
  return sendPrepared(() => prepareTemplate(params));
}

export function GetCapabilities(): Promise<ProviderCapabilities> {
  return Promise.resolve(PROVIDER_CAPABILITIES);
}
