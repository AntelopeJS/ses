import type { Attachment as SesAttachment } from "@aws-sdk/client-sesv2";
import type {
  Attachment,
  BatchEmailMessageResponse,
  BatchEmailParams,
  BatchEmailResponse,
  EmailParams,
  EmailResponse,
} from "@antelopejs/interface-email";

import { resolveAttachments } from "./attachments";
import { groupForBulk, splitByRecipients, splitBySize } from "./bulk";
import { deliverBulk } from "./deliver";
import { type LiteralEmail, prepareEmail } from "./message";
import { RefusedEmail } from "./outcome";
import { MAX_RECIPIENTS, getFirstRecipient } from "./recipients";
import {
  createErrorResponse,
  createSuccessResponse,
  toResponse,
} from "./responses";
import { getRuntime } from "./runtime";

const BATCH_CONCURRENCY = 16;

interface Chunk {
  emails: LiteralEmail[];
  attachments: () => Promise<SesAttachment[]>;
}

function loadOnce(
  attachments: Attachment[] | undefined,
): () => Promise<SesAttachment[]> {
  let loading: Promise<SesAttachment[]> | undefined;
  return () =>
    (loading ??= resolveAttachments(
      attachments ?? [],
      getRuntime().config.requestTimeout,
    ));
}

function planChunks(emails: LiteralEmail[], rate: number): Chunk[] {
  const limit = Math.min(MAX_RECIPIENTS, Math.max(1, Math.floor(rate)));
  return groupForBulk(emails).flatMap((group) => {
    const attachments = loadOnce(group.attachments);
    return splitByRecipients(group.emails, limit).map((part) => ({
      emails: part,
      attachments,
    }));
  });
}

async function sendChunk(chunk: Chunk): Promise<EmailResponse[]> {
  let attachments: SesAttachment[];
  try {
    attachments = await chunk.attachments();
  } catch (error) {
    if (error instanceof RefusedEmail) {
      const { emailError } = error;
      return chunk.emails.map(() => createErrorResponse(emailError));
    }
    throw error;
  }
  const responses: EmailResponse[] = [];
  for (const part of splitBySize(chunk.emails, attachments)) {
    const outcomes = await deliverBulk(part, attachments);
    responses.push(...outcomes.map(toResponse));
  }
  return responses;
}

function prepare(params: EmailParams): LiteralEmail | EmailResponse {
  try {
    return prepareEmail(params) ?? createSuccessResponse();
  } catch (error) {
    if (error instanceof RefusedEmail) {
      return createErrorResponse(error.emailError);
    }
    throw error;
  }
}

function isResponse(
  prepared: LiteralEmail | EmailResponse,
): prepared is EmailResponse {
  return "success" in prepared;
}

async function sendAll(messages: EmailParams[]): Promise<EmailResponse[]> {
  const prepared = messages.map(prepare);
  const emails = prepared.filter(
    (item): item is LiteralEmail => !isResponse(item),
  );
  if (emails.length === 0) {
    return prepared.filter(isResponse);
  }
  const rate = await getRuntime().rate.current();
  if (rate.kind === "failed") {
    return prepared.map((item) => (isResponse(item) ? item : toResponse(rate)));
  }
  const answers = new Map<LiteralEmail, EmailResponse>();
  const pending = planChunks(emails, rate.value).reverse();

  const work = async (): Promise<void> => {
    let chunk = pending.pop();
    while (chunk) {
      const responses = await sendChunk(chunk);
      for (const [index, email] of chunk.emails.entries()) {
        const response = responses[index];
        if (response) {
          answers.set(email, response);
        }
      }
      chunk = pending.pop();
    }
  };
  await Promise.all(Array.from({ length: BATCH_CONCURRENCY }, work));

  return prepared.map((item) => {
    if (isResponse(item)) {
      return item;
    }
    const answer = answers.get(item);
    if (!answer) {
      throw new Error("A batch message was left without an answer");
    }
    return answer;
  });
}

async function sendUntilFailure(
  messages: EmailParams[],
): Promise<EmailResponse[]> {
  const responses: EmailResponse[] = [];
  for (const message of messages) {
    const [response] = await sendAll([message]);
    if (response) {
      responses.push(response);
    }
    if (!response?.success) {
      break;
    }
  }
  return responses;
}

export async function sendBatch(
  params: BatchEmailParams,
): Promise<BatchEmailResponse> {
  const { messages, defaults, continueOnError = true } = params;
  const merged = messages.map((message) => ({ ...defaults, ...message }));
  const results = continueOnError
    ? await sendAll(merged)
    : await sendUntilFailure(merged);

  const responses = results.map(
    (response, index): BatchEmailMessageResponse => ({
      ...response,
      batchId: messages[index]?.batchId,
      index,
      recipient: getFirstRecipient(merged[index]?.to ?? []),
    }),
  );
  const successful = responses.filter(({ success }) => success).length;
  return {
    success: successful === messages.length,
    total: messages.length,
    successful,
    failed: responses.length - successful,
    responses,
  };
}
