import { internal } from "../_generated/api.js";
import { authenticatedMutation } from "../functions.js";
import { writeAuditEvent } from "../lib/audit.js";
import {
  assertFeedbackRateLimit,
  FEEDBACK_SUBMITTED_AUDIT_ACTION,
  validateFeedbackMessage,
  validateFeedbackPagePath,
} from "./model.js";
import {
  feedbackSubmitFields,
  feedbackSubmitResultValidator,
} from "./validators.js";

// Feedback is attributed to the signed-in person, not to a member an
// administrator is impersonating, so a test submission never speaks for them.
export const submit = authenticatedMutation({
  args: feedbackSubmitFields,
  returns: feedbackSubmitResultValidator,
  handler: async (ctx, args) => {
    const message = validateFeedbackMessage(args.message);
    const pagePath = validateFeedbackPagePath(args.pagePath);
    const submittedByUserId = ctx.actor.authenticatedUser._id;
    const now = Date.now();
    await assertFeedbackRateLimit(ctx, submittedByUserId, now);
    const id = await ctx.db.insert("feedback", {
      category: args.category,
      message,
      ...(pagePath === null ? {} : { pagePath }),
      status: "new",
      submittedByUserId,
      createdAt: now,
      updatedAt: now,
    });
    await writeAuditEvent(ctx, {
      actor: ctx.actor,
      action: FEEDBACK_SUBMITTED_AUDIT_ACTION,
      targetType: "feedback",
      targetId: id,
      cutoverRunId: ctx.systemState.cutoverRunId,
      metadata: { category: args.category },
    });
    // Scheduled in this transaction, so the owner is alerted only about
    // feedback that was actually saved.
    await ctx.scheduler.runAfter(0, internal.feedback.alerts.sendFeedbackAlert, {
      feedbackId: id,
      attempt: 1,
    });
    return { id, createdAt: now };
  },
});
