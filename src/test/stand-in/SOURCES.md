# What the stand-in is built from

The stand-in is an HTTP server that answers the part of the Amazon SES API v2 this module uses, the way the AWS documentation says SES answers. A green run shows that the module agrees with this reading of the documentation, and nothing more. No run against a real account has been done yet: [Testing](../../../docs/4.testing.md) says how to do one.

Each behaviour is listed with what it rests on:

- **api**: a page of the SES API v2 reference, `docs.aws.amazon.com/ses/latest/APIReference-V2/<page>.html`;
- **guide**: a page of the SES developer guide, `docs.aws.amazon.com/ses/latest/dg/<page>.html`;
- **smithy**: the AWS restJson1 protocol, `smithy.io/2.0/aws/protocols/aws-restjson1-protocol.html`;
- **assumed**: nothing documents it. The first run against a real account checks it.

All pages were read on 2026-12-22.

## Requests and errors

| Behaviour                                                                                           | Basis                                                                                       |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `POST /v2/email/outbound-emails`, `POST /v2/email/outbound-bulk-emails`, `GET /v2/email/account`    | api `API_SendEmail`, `API_SendBulkEmail`, `API_GetAccount`                                  |
| The members of each request, their types, and which are required                                    | api `API_SendEmail`, `API_SendBulkEmail`, `API_Template`, `API_Attachment`, `API_Content`   |
| A member the stand-in does not know is refused with `BadRequestException`                           | assumed, and stricter than SES may be: it rejects an SES member the stand-in does not model |
| An error answers its HTTP status, its type in `x-amzn-ErrorType`, and `{"message"}`                 | smithy                                                                                      |
| An access key SES does not know: 403 `UnrecognizedClientException`                                  | api `CommonErrors`; the wording is assumed. The stand-in does not check the signature       |
| A key that may not call `GetAccount`: 403 `AccessDeniedException`                                   | api `CommonErrors`; the wording is assumed                                                  |
| `GetAccount` answers `SendQuota.MaxSendRate`, in emails per second                                  | api `API_GetAccount`, `API_SendQuota`                                                       |
| 500 `InternalFailure`, which the tests inject                                                       | api `CommonErrors`                                                                          |
| A dropped connection, no answer, half an answer, an answer that is not JSON, which the tests inject | assumed: failures of the network or a proxy, which no API documents                         |

## What SES refuses

| Behaviour                                                                                                | Basis                                                                       |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| An address outside ASCII, whose display name is not a MIME encoded word                                  | api `API_Destination`, guide `send-email-raw`                               |
| An address without a domain: 400 `BadRequestException`, for the whole call, a bulk one too               | assumed; a real bulk call may fail only the entry, with `INVALID_PARAMETER` |
| A template the account does not have: 404 `NotFoundException`, and `TEMPLATE_NOT_FOUND` for a bulk entry | api `API_SendEmail`, `API_BulkEmailEntryResult`                             |

## Templates and bulk calls

| Behaviour                                                                                          | Basis                                                                             |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| A bulk call takes a template only, stored or inline, and inline ones have simple substitution only | api `API_BulkEmailContent`, `API_Template`                                        |
| Sender, reply-to, configuration set, tracking and attachments hold for a whole bulk call           | api `API_SendBulkEmail`, `API_BulkEmailEntry`, `API_Template`                     |
| Each entry has its own destination, tags, headers and template data                                | api `API_BulkEmailEntry`                                                          |
| An entry whose data is `{}` gets the default data                                                  | guide `send-personalized-email-api`                                               |
| Substitution escapes no HTML                                                                       | guide `send-personalized-email-advanced`                                          |
| Substitution runs once: a value that holds a tag is not expanded                                   | assumed. The module sends text that holds `{{` alone, so it does not rely on this |
| One result per entry, in the order of the entries, with `Status`, `Error` and `MessageId`          | api `API_SendBulkEmail`, `API_BulkEmailEntryResult`; the order is assumed         |
| A status other than `SUCCESS` for one entry leaves the others sent                                 | api `API_SendBulkEmail` ("retry any messages with a failure status")              |

## Attachments and tracking

| Behaviour                                                                               | Basis                                                                     |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `RawContent` travels as base64, and `ContentTransferEncoding` defaults to `SEVEN_BIT`   | api `API_Attachment`, guide `header-fields` (attachment object structure) |
| `ContentId` with the disposition `INLINE` shows an image in the HTML                    | api `API_Attachment`, guide `header-fields`                               |
| `ConfigurationOverrides.Tracking` turns open and click tracking on or off for a request | api `API_ConfigurationOverrides`, `API_TrackingConfigurationOverrides`    |

## Sending rate

| Behaviour                                                                                                 | Basis                                                     |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| The rate counts recipients, not emails                                                                    | guide `quotas` ("based on the number of recipients")      |
| Over the rate: 429 `TooManyRequestsException`, `Maximum sending rate exceeded`, and the email is not sent | api `API_SendEmail`, guide `manage-sending-quotas-errors` |
| Over the rate in a bulk call: `ACCOUNT_THROTTLED` for the entry                                           | api `API_BulkEmailEntryResult`                            |
| `Daily message quota exceeded`, which the tests inject                                                    | guide `manage-sending-quotas-errors`                      |
