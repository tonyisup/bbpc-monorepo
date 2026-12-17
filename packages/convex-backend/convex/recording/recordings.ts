import { v } from "convex/values";

import {
  RECORDING_TAKE_EXTENSIONS,
  recordingTakeBlobName,
} from "../../contracts/index.js";

import {
  adminMutation,
  adminQuery,
  recordingMutation,
  recordingQuery,
} from "../functions.js";
import { writeAuditEvent } from "../lib/audit.js";
import { domainError } from "../lib/errors.js";
import { requireRecordingOwner, requireRecordingParticipant } from "./access.js";
import {
  requireEpisodeLabel,
  requireRecordingTimestamp,
} from "./validators.js";

// Each Start/Resume adds a row per track for every participant recording, so
// the cap is per participant: one guest cannot use up everyone's uploads.
const MAX_RECORDINGS_PER_PARTICIPANT = 200;
const MAX_RECORDINGS_PER_SESSION = 1_000;
// About 18 hours of Opus at the browser default of 128 kbps.
const MAX_RECORDING_BYTES = 1024 * 1024 * 1024;
const MAX_BLOB_NAME_LENGTH = 1_024;
const MAX_CONTENT_TYPE_LENGTH = 100;

const recordingUploadValidator = v.object({
  id: v.id("recordingUploads"),
  publicSessionId: v.union(v.string(), v.null()),
  clientId: v.union(v.string(), v.null()),
  episode: v.string(),
  hostName: v.string(),
  trackType: v.union(v.literal("mic"), v.literal("sounders")),
  startedAt: v.number(),
  blobName: v.string(),
  url: v.string(),
  size: v.number(),
  contentType: v.string(),
  uploadedAt: v.number(),
});

function requireBoundedText(
  value: string,
  label: string,
  maximumLength: number,
): string {
  const normalized = value.trim().normalize("NFKC");
  if (
    normalized.length < 1 ||
    normalized.length > maximumLength
  ) {
    domainError(
      "VALIDATION_FAILED",
      `${label} must contain 1 through ${String(maximumLength)} characters.`,
    );
  }
  return normalized;
}

function requireHttpsUrl(value: string): string {
  const normalized = requireBoundedText(
    value,
    "Recording URL",
    2_048,
  );
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    domainError(
      "VALIDATION_FAILED",
      "Recording URLs must use HTTPS.",
    );
  }
  if (parsed.protocol !== "https:") {
    domainError(
      "VALIDATION_FAILED",
      "Recording URLs must use HTTPS.",
    );
  }
  return parsed.toString();
}

function requireRecordingSize(value: number): number {
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_RECORDING_BYTES
  ) {
    domainError(
      "VALIDATION_FAILED",
      `Recording uploads must contain 1 through ${String(MAX_RECORDING_BYTES)} bytes.`,
    );
  }
  return value;
}

export const saveUpload = recordingMutation({
  args: {
    publicSessionId: v.string(),
    clientId: v.string(),
    accessToken: v.string(),
    episode: v.string(),
    hostName: v.string(),
    trackType: v.union(
      v.literal("mic"),
      v.literal("sounders"),
    ),
    startedAt: v.number(),
    blobName: v.string(),
    url: v.string(),
    size: v.number(),
    contentType: v.string(),
    uploadedAt: v.number(),
  },
  returns: v.id("recordingUploads"),
  handler: async (ctx, args) => {
    const participant = await requireRecordingParticipant(
      ctx,
      args,
    );
    const session = await ctx.db.get(
      "recordingSessions",
      participant.sessionId,
    );
    if (
      session?.publicId !== participant.publicSessionId
    ) {
      domainError(
        "CONFLICT",
        "The recording participant has an invalid session relationship.",
      );
    }
    const episode = requireEpisodeLabel(args.episode);
    if (episode !== session.episodeLabel) {
      domainError(
        "CONFLICT",
        "The recording upload episode does not match the session.",
      );
    }
    const hostName = participant.displayName;
    if (requireBoundedText(args.hostName, "Host name", 80) !== hostName) {
      domainError(
        "CONFLICT",
        "The recording upload host does not match the participant.",
      );
    }
    const blobName = requireBoundedText(
      args.blobName,
      "Recording blob name",
      MAX_BLOB_NAME_LENGTH,
    );
    const startedAt = requireRecordingTimestamp(
      args.startedAt,
      "Recording start time",
    );
    // Only the exact name the upload route gives this participant's take is
    // accepted. A looser check let a crafted name (with `..` segments, which
    // storage collapses) point at another session's audio, and lets no
    // participant claim, and later block, a name another participant's upload
    // will use.
    const ownNames = RECORDING_TAKE_EXTENSIONS.map((extension) =>
      recordingTakeBlobName({
        sessionId: session.publicId,
        clientId: participant.clientId,
        startedAt,
        trackType: args.trackType,
        extension,
      }),
    );
    if (!ownNames.includes(blobName)) {
      domainError(
        "FORBIDDEN",
        "The recording blob name does not belong to this participant.",
      );
    }
    const upload = {
      publicSessionId: session.publicId,
      clientId: participant.clientId,
      episode,
      hostName,
      trackType: args.trackType,
      startedAt,
      blobName,
      url: requireHttpsUrl(args.url),
      size: requireRecordingSize(args.size),
      contentType: requireBoundedText(
        args.contentType,
        "Recording content type",
        MAX_CONTENT_TYPE_LENGTH,
      ),
      uploadedAt: requireRecordingTimestamp(
        args.uploadedAt,
        "Recording upload time",
      ),
    };
    const existing = await ctx.db
      .query("recordingUploads")
      .withIndex("by_blobName", (query) =>
        query.eq("blobName", blobName),
      )
      .take(2);
    if (existing.length > 1) {
      domainError(
        "CONFLICT",
        "The recording blob name is ambiguous.",
      );
    }
    const current = existing.at(0);
    if (current !== undefined) {
      if (current.publicSessionId !== session.publicId) {
        domainError(
          "CONFLICT",
          "The recording upload belongs to a different session.",
        );
      }
      if (
        current.clientId !== undefined &&
        current.clientId !== participant.clientId
      ) {
        domainError(
          "FORBIDDEN",
          "The recording upload belongs to another participant.",
        );
      }
      await ctx.db.patch(
        "recordingUploads",
        current._id,
        upload,
      );
      return current._id;
    }
    const capacity = await ctx.db
      .query("recordingUploads")
      .withIndex("by_publicSessionId", (query) =>
        query.eq("publicSessionId", session.publicId),
      )
      .take(MAX_RECORDINGS_PER_SESSION);
    if (capacity.length >= MAX_RECORDINGS_PER_SESSION) {
      domainError(
        "CONFLICT",
        "The recording session has reached its upload limit.",
        {
          details: {
            limit: MAX_RECORDINGS_PER_SESSION,
          },
        },
      );
    }
    const own = capacity.filter(
      (row) => row.clientId === participant.clientId,
    ).length;
    if (own >= MAX_RECORDINGS_PER_PARTICIPANT) {
      domainError(
        "CONFLICT",
        "This participant has reached its upload limit.",
        {
          details: {
            limit: MAX_RECORDINGS_PER_PARTICIPANT,
          },
        },
      );
    }
    return await ctx.db.insert("recordingUploads", upload);
  },
});

export const listBySession = recordingQuery({
  args: {
    publicSessionId: v.string(),
    clientId: v.string(),
    accessToken: v.string(),
  },
  returns: v.array(recordingUploadValidator),
  handler: async (ctx, args) => {
    const participant = await requireRecordingOwner(
      ctx,
      args,
    );
    const uploads = await ctx.db
      .query("recordingUploads")
      .withIndex("by_publicSessionId", (query) =>
        query.eq(
          "publicSessionId",
          participant.publicSessionId,
        ),
      )
      .take(MAX_RECORDINGS_PER_SESSION + 1);
    if (uploads.length > MAX_RECORDINGS_PER_SESSION) {
      domainError(
        "CONFLICT",
        "The recording session exceeds its upload limit.",
        {
          details: {
            limit: MAX_RECORDINGS_PER_SESSION,
          },
        },
      );
    }
    return uploads
      .sort(
        (left, right) =>
          left.startedAt - right.startedAt ||
          left.hostName.localeCompare(right.hostName),
      )
      .map((upload) => ({
        id: upload._id,
        publicSessionId:
          upload.publicSessionId ?? null,
        clientId: upload.clientId ?? null,
        episode: upload.episode,
        hostName: upload.hostName,
        trackType: upload.trackType,
        startedAt: upload.startedAt,
        blobName: upload.blobName,
        url: upload.url,
        size: upload.size,
        contentType: upload.contentType,
        uploadedAt: upload.uploadedAt,
      }));
  },
});

const MAX_BLOB_DELETION_BATCH = 100;

function requireBatchSize(count: number): void {
  if (
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > MAX_BLOB_DELETION_BATCH
  ) {
    domainError(
      "VALIDATION_FAILED",
      `Recording blob deletion batches must contain 1 through ${String(MAX_BLOB_DELETION_BATCH)} items.`,
    );
  }
}

/** Oldest recording blobs whose session data was deleted, awaiting removal. */
export const listPendingBlobDeletions = adminQuery({
  args: { limit: v.number() },
  returns: v.array(
    v.object({
      id: v.id("recordingBlobDeletions"),
      blobName: v.string(),
    }),
  ),
  handler: async (ctx, args) => {
    requireBatchSize(args.limit);
    const pending = await ctx.db
      .query("recordingBlobDeletions")
      .withIndex("by_requestedAt")
      .take(args.limit);
    return pending.map((row) => ({ id: row._id, blobName: row.blobName }));
  },
});

/** Removes queue entries whose blobs the recording app has deleted. */
export const acknowledgeBlobDeletions = adminMutation({
  args: { ids: v.array(v.id("recordingBlobDeletions")) },
  returns: v.number(),
  handler: async (ctx, args) => {
    requireBatchSize(args.ids.length);
    let removed = 0;
    for (const id of args.ids) {
      if ((await ctx.db.get("recordingBlobDeletions", id)) === null) continue;
      await ctx.db.delete("recordingBlobDeletions", id);
      removed += 1;
    }
    await writeAuditEvent(ctx, {
      actor: ctx.actor,
      action: "recording.blobs.deleted",
      targetType: "recordingBlobBatch",
      targetId: `count:${String(removed)}`,
      cutoverRunId: ctx.systemState.cutoverRunId,
    });
    return removed;
  },
});
