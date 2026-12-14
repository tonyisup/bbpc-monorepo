import { v } from "convex/values";

import { internal } from "../_generated/api.js";
import type { Id } from "../_generated/dataModel.js";
import { env, type ActionCtx } from "../_generated/server.js";
import { internalReadAction, internalReadQuery } from "../functions.js";
import type { FeedbackCategory } from "./model.js";
import { feedbackCategoryValidator } from "./validators.js";

// Emails the site owner when a listener sends feedback. The alert is a
// courtesy: the feedback row is already saved and the admin inbox is the
// record, so a missing key or a provider outage never fails a submission.

const RESEND_SEND_URL = "https://api.resend.com/emails";
const RESEND_TIMEOUT_MS = 10_000;
// Resend's shared test sender. It delivers only to the Resend account's own
// address, which is exactly the owner-alert case, so no domain is required.
export const DEFAULT_FEEDBACK_ALERT_FROM =
  "BBPC Feedback <onboarding@resend.dev>";
export const FEEDBACK_ALERT_MAX_ATTEMPTS = 3;
const SUBJECT_PREVIEW_LENGTH = 60;

const CATEGORY_LABELS: Record<FeedbackCategory, string> = {
  bug: "Bug",
  idea: "Idea",
  praise: "Praise",
  other: "Other",
};

export interface FeedbackAlertConfig {
  apiKey: string;
  to: string[];
  from: string;
  environment: "development" | "staging" | "production";
}

export interface FeedbackForAlert {
  category: FeedbackCategory;
  message: string;
  pagePath: string | null;
  createdAt: number;
  submitterName: string | null;
  submitterEmail: string | null;
}

export type FeedbackAlertResult =
  | "sent"
  | "unconfigured"
  | "missing"
  | "retryScheduled"
  | "failed";

const feedbackAlertResultValidator = v.union(
  v.literal("sent"),
  v.literal("unconfigured"),
  v.literal("missing"),
  v.literal("retryScheduled"),
  v.literal("failed"),
);

function isEmailAddress(value: string): boolean {
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value);
}

// Both the key and a recipient are needed; anything less turns alerts off
// rather than failing. FEEDBACK_ALERT_EMAIL_TO may list several addresses
// separated by commas.
export function feedbackAlertConfig(source: {
  RESEND_API_KEY: string | undefined;
  FEEDBACK_ALERT_EMAIL_TO: string | undefined;
  FEEDBACK_ALERT_EMAIL_FROM: string | undefined;
  BBPC_ENVIRONMENT: FeedbackAlertConfig["environment"];
}): FeedbackAlertConfig | null {
  const apiKey = source.RESEND_API_KEY?.trim() ?? "";
  const to = (source.FEEDBACK_ALERT_EMAIL_TO ?? "")
    .split(",")
    .map((address) => address.trim())
    .filter((address) => address.length > 0);
  if (apiKey.length === 0 || to.length === 0 || !to.every(isEmailAddress)) {
    return null;
  }
  const from = source.FEEDBACK_ALERT_EMAIL_FROM?.trim() ?? "";
  return {
    apiKey,
    to,
    from: from.length > 0 ? from : DEFAULT_FEEDBACK_ALERT_FROM,
    environment: source.BBPC_ENVIRONMENT,
  };
}

function formatUtc(timestamp: number): string {
  const iso = new Date(timestamp).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function subjectPreview(message: string): string {
  const firstLine = message.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return firstLine.length > SUBJECT_PREVIEW_LENGTH
    ? `${firstLine.slice(0, SUBJECT_PREVIEW_LENGTH - 1).trimEnd()}…`
    : firstLine;
}

// Plain text only, so a message can never inject markup into the email.
export function buildFeedbackAlertEmail(
  feedback: FeedbackForAlert,
  environment: FeedbackAlertConfig["environment"],
): { subject: string; text: string } {
  const label = CATEGORY_LABELS[feedback.category];
  const prefix = environment === "production" ? "" : `[${environment}] `;
  const subject = `${prefix}BBPC feedback (${label}): ${subjectPreview(feedback.message)}`;
  const sender =
    feedback.submitterName !== null && feedback.submitterEmail !== null
      ? `${feedback.submitterName} <${feedback.submitterEmail}>`
      : (feedback.submitterName ?? feedback.submitterEmail ?? "Unknown listener");
  const text = [
    `New ${label.toLowerCase()} feedback on BBPC.`,
    "",
    `From: ${sender}`,
    `Page: ${feedback.pagePath ?? "Not recorded"}`,
    `Sent: ${formatUtc(feedback.createdAt)}`,
    "",
    feedback.message,
    "",
    "Mark it reviewed in the admin feedback inbox.",
  ].join("\n");
  return { subject, text };
}

type SendOutcome = "sent" | "retryable" | "rejected";

export async function sendFeedbackAlertEmail(
  feedbackId: Id<"feedback">,
  feedback: FeedbackForAlert,
  config: FeedbackAlertConfig,
  fetcher: typeof fetch,
): Promise<SendOutcome> {
  const { subject, text } = buildFeedbackAlertEmail(
    feedback,
    config.environment,
  );
  const replyTo =
    feedback.submitterEmail !== null && isEmailAddress(feedback.submitterEmail)
      ? { reply_to: feedback.submitterEmail }
      : {};
  let response: Response;
  try {
    response = await fetcher(RESEND_SEND_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
        // Resend drops a repeat of the same key for 24 hours, so a retry
        // after a lost response cannot send a second copy.
        "idempotency-key": `feedback-alert/${feedbackId}`,
      },
      body: JSON.stringify({
        from: config.from,
        to: config.to,
        subject,
        text,
        ...replyTo,
      }),
      signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
    });
  } catch {
    return "retryable";
  }
  if (response.ok) {
    return "sent";
  }
  return response.status === 408 ||
    response.status === 429 ||
    response.status >= 500
    ? "retryable"
    : "rejected";
}

export function feedbackAlertRetryDelay(attempt: number): number {
  return attempt <= 1 ? 60 * 1000 : 5 * 60 * 1000;
}

export async function dispatchFeedbackAlertWith(
  ctx: Pick<ActionCtx, "runQuery" | "scheduler">,
  args: { feedbackId: Id<"feedback">; attempt: number },
  config: FeedbackAlertConfig | null,
  fetcher: typeof fetch,
): Promise<FeedbackAlertResult> {
  if (config === null) {
    return "unconfigured";
  }
  const feedback: FeedbackForAlert | null = await ctx.runQuery(
    internal.feedback.alerts.loadForAlert,
    { feedbackId: args.feedbackId },
  );
  if (feedback === null) {
    return "missing";
  }
  const outcome = await sendFeedbackAlertEmail(
    args.feedbackId,
    feedback,
    config,
    fetcher,
  );
  if (outcome === "sent") {
    return "sent";
  }
  if (outcome === "retryable" && args.attempt < FEEDBACK_ALERT_MAX_ATTEMPTS) {
    await ctx.scheduler.runAfter(
      feedbackAlertRetryDelay(args.attempt),
      internal.feedback.alerts.sendFeedbackAlert,
      { feedbackId: args.feedbackId, attempt: args.attempt + 1 },
    );
    return "retryScheduled";
  }
  // Only the outcome is logged; the message and sender stay out of logs.
  console.warn(
    `Feedback alert ${args.feedbackId} not sent (${outcome}, attempt ${String(args.attempt)}).`,
  );
  return "failed";
}

export const loadForAlert = internalReadQuery({
  args: { feedbackId: v.id("feedback") },
  returns: v.union(
    v.null(),
    v.object({
      category: feedbackCategoryValidator,
      message: v.string(),
      pagePath: v.union(v.string(), v.null()),
      createdAt: v.number(),
      submitterName: v.union(v.string(), v.null()),
      submitterEmail: v.union(v.string(), v.null()),
    }),
  ),
  handler: async (ctx, args) => {
    const feedback = await ctx.db.get("feedback", args.feedbackId);
    if (feedback === null) {
      return null;
    }
    const submitter = await ctx.db.get("users", feedback.submittedByUserId);
    return {
      category: feedback.category,
      message: feedback.message,
      pagePath: feedback.pagePath ?? null,
      createdAt: feedback.createdAt,
      submitterName: submitter?.name ?? null,
      submitterEmail: submitter?.email ?? null,
    };
  },
});

export const sendFeedbackAlert = internalReadAction({
  args: { feedbackId: v.id("feedback"), attempt: v.number() },
  returns: feedbackAlertResultValidator,
  handler: async (ctx, args) =>
    await dispatchFeedbackAlertWith(
      ctx,
      args,
      feedbackAlertConfig(env),
      fetch,
    ),
});
