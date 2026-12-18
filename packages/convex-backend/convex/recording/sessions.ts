import { type Infer, v } from "convex/values";

import { internal } from "../_generated/api.js";
import type { Doc, Id } from "../_generated/dataModel.js";
import type {
  MutationCtx,
  QueryCtx,
} from "../_generated/server.js";
import {
  adminMutation,
  internalAppMutation,
  authenticatedMutation,
  recordingMutation,
  recordingQuery,
} from "../functions.js";
import { writeAuditEvent } from "../lib/audit.js";
import { domainError } from "../lib/errors.js";
import {
  digestRecordingCapability,
  requireRecordingOwner,
  requireRecordingParticipant,
} from "./access.js";
import { recordingSessionEventPayload } from "./sessionEvent.js";
import {
  recordingParticipantValidator,
  recordingSessionValidator,
  requireBoundedPayload,
  requireCapabilityToken,
  requireDisplayName,
  requireEpisodeLabel,
  requirePortableId,
  requireRecordingTimestamp,
} from "./validators.js";

const MAX_SESSION_PARTICIPANTS = 12;
const MAX_SESSION_EVENTS = 2_000;
// The last events of a full session are kept for the owner's transport
// events, so a filled log can never swallow the host's Stop.
const OWNER_TRANSPORT_EVENT_RESERVE = 100;
// No one participant may fill the log for everyone else.
const MAX_EVENTS_PER_PARTICIPANT = 800;
// Every event is read back on each append and on every listing; this keeps
// a full session's events within one transaction's read limit.
const MAX_EVENT_PAYLOAD_BYTES = 4_096;
// Session-relative times (note, marker and sounder positions, run lengths).
const MAX_TIMELINE_MS = 7 * 24 * 60 * 60 * 1_000;
// Even a batch consisting entirely of 512 KiB manifests stays below the read-byte limit.
const MAX_SESSION_DELETE_ROWS = 25;
const MAX_CLEANUP_BATCH = 100;

const participantInputValidator = v.object({
  clientId: v.string(),
  accessToken: v.string(),
  displayName: v.string(),
  joinedAt: v.number(),
});

const sessionLifecycleValidator = v.object({
  id: v.string(),
  episodeId: v.union(v.id("episodes"), v.null()),
  episode: v.string(),
  status: v.union(v.literal("active"), v.literal("ended")),
  createdAt: v.string(),
  endedAt: v.union(v.string(), v.null()),
});

const sessionEventResultValidator = v.object({
  eventId: v.string(),
  actorId: v.string(),
  createdAt: v.number(),
  payload: recordingSessionEventPayload,
});

const deletionResultValidator = v.object({
  sessions: v.number(),
  invites: v.number(),
  participants: v.number(),
  rtcPresence: v.number(),
  rtcSignals: v.number(),
  events: v.number(),
  manifests: v.number(),
  favorites: v.number(),
  recordings: v.number(),
});

type RecordingContext = Pick<QueryCtx | MutationCtx, "db">;

function nullable<T>(value: T | undefined): T | null {
  return value ?? null;
}

function toIso(value: number): string {
  return new Date(value).toISOString();
}

async function sessionByPublicId(
  ctx: RecordingContext,
  publicId: string,
): Promise<Doc<"recordingSessions"> | null> {
  const sessions = await ctx.db
    .query("recordingSessions")
    .withIndex("by_publicId", (query) =>
      query.eq("publicId", publicId),
    )
    .take(2);
  if (sessions.length > 1) {
    domainError(
      "CONFLICT",
      "Multiple recording sessions share the same public ID.",
    );
  }
  return sessions.at(0) ?? null;
}

async function participantsForSession(
  ctx: RecordingContext,
  publicSessionId: string,
): Promise<Array<Doc<"recordingParticipants">>> {
  const participants = await ctx.db
    .query("recordingParticipants")
    .withIndex("by_publicSessionId", (query) =>
      query.eq("publicSessionId", publicSessionId),
    )
    .take(MAX_SESSION_PARTICIPANTS + 1);
  if (participants.length > MAX_SESSION_PARTICIPANTS) {
    domainError(
      "CONFLICT",
      "The recording session exceeds its participant limit.",
      { details: { limit: MAX_SESSION_PARTICIPANTS } },
    );
  }
  return participants;
}

function toParticipant(
  participant: Doc<"recordingParticipants">,
) {
  return {
    clientId: participant.clientId,
    displayName: participant.displayName,
    role: participant.role,
    joinedAt: toIso(participant.joinedAt),
  };
}

async function toSession(
  ctx: RecordingContext,
  session: Doc<"recordingSessions">,
) {
  const participants = await participantsForSession(
    ctx,
    session.publicId,
  );
  return {
    id: session.publicId,
    episodeId: nullable(session.episodeId),
    episode: session.episodeLabel,
    createdAt: toIso(session.createdAt),
    endedAt:
      session.endedAt === undefined
        ? null
        : toIso(session.endedAt),
    status: session.status,
    participants: participants.map(toParticipant),
  };
}

async function requireSessionForParticipant(
  ctx: RecordingContext,
  participant: Doc<"recordingParticipants">,
): Promise<Doc<"recordingSessions">> {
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
  return session;
}

async function validateEpisodeId(
  ctx: RecordingContext,
  episodeId: Doc<"episodes">["_id"] | null | undefined,
): Promise<Doc<"episodes">["_id"] | undefined> {
  if (episodeId === null || episodeId === undefined) {
    return undefined;
  }
  const episode = await ctx.db.get("episodes", episodeId);
  if (episode === null) {
    domainError(
      "NOT_FOUND",
      "The selected canonical episode is unavailable.",
    );
  }
  return episode._id;
}

export const createSession = authenticatedMutation({
  args: {
    publicId: v.string(),
    inviteToken: v.string(),
    episodeId: v.optional(v.id("episodes")),
    episode: v.string(),
    createdAt: v.number(),
    participant: participantInputValidator,
  },
  returns: recordingSessionValidator,
  handler: async (ctx, args) => {
    if (!ctx.actor.isHost && !ctx.actor.isAdmin) {
      domainError(
        "FORBIDDEN",
        "Host or administrator access is required to create a recording session.",
      );
    }
    const publicId = requirePortableId(
      args.publicId,
      "Recording session ID",
    );
    const inviteToken = requireCapabilityToken(
      args.inviteToken,
      "Recording invite token",
    );
    const episodeLabel = requireEpisodeLabel(args.episode);
    const createdAt = requireRecordingTimestamp(
      args.createdAt,
      "Recording session creation time",
    );
    const clientId = requirePortableId(
      args.participant.clientId,
      "Recording client ID",
    );
    const accessToken = requireCapabilityToken(
      args.participant.accessToken,
      "Recording access token",
    );
    const displayName = requireDisplayName(
      args.participant.displayName,
    );
    const joinedAt = requireRecordingTimestamp(
      args.participant.joinedAt,
      "Recording participant join time",
    );
    const episodeId = await validateEpisodeId(
      ctx,
      args.episodeId,
    );
    if ((await sessionByPublicId(ctx, publicId)) !== null) {
      domainError(
        "CONFLICT",
        "The recording session ID is already in use.",
      );
    }
    const inviteDigest =
      digestRecordingCapability(inviteToken);
    const inviteMatches = await ctx.db
      .query("recordingSessionInvites")
      .withIndex("by_tokenDigest", (query) =>
        query.eq("tokenDigest", inviteDigest),
      )
      .take(1);
    if (inviteMatches.length > 0) {
      domainError(
        "CONFLICT",
        "The recording invite token is already in use.",
      );
    }
    const sessionId = await ctx.db.insert(
      "recordingSessions",
      {
        publicId,
        episodeLabel,
        ownerUserId: ctx.actor.user._id,
        status: "active",
        createdAt,
        ...(episodeId === undefined ? {} : { episodeId }),
      },
    );
    await ctx.db.insert("recordingSessionInvites", {
      tokenDigest: inviteDigest,
      sessionId,
      publicSessionId: publicId,
      createdAt,
    });
    await ctx.db.insert("recordingParticipants", {
      sessionId,
      publicSessionId: publicId,
      userId: ctx.actor.user._id,
      clientId,
      accessTokenDigest:
        digestRecordingCapability(accessToken),
      displayName,
      role: "owner",
      joinedAt,
    });
    await writeAuditEvent(ctx, {
      actor: ctx.actor,
      action: "recording.session.created",
      targetType: "recordingSession",
      targetId: sessionId,
      cutoverRunId: ctx.systemState.cutoverRunId,
      metadata: {
        hasCanonicalEpisode: episodeId !== undefined,
      },
    });
    const session = await ctx.db.get(
      "recordingSessions",
      sessionId,
    );
    if (session === null) {
      domainError(
        "CONFLICT",
        "The recording session was not persisted.",
      );
    }
    return await toSession(ctx, session);
  },
});

// The signed-in owner of a session gets a fresh capability after losing the
// browser's grant (audit R12). This replaces the owner's access token, so a
// grant held elsewhere stops working. Invite tokens are stored only as
// digests, so an active session gains an additional invite instead of
// revoking the links already shared.
export const recoverOwnerAccess = authenticatedMutation({
  args: {
    publicId: v.string(),
    accessToken: v.string(),
    inviteToken: v.string(),
  },
  returns: v.object({
    participant: recordingParticipantValidator,
    inviteIssued: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const publicId = requirePortableId(
      args.publicId,
      "Recording session ID",
    );
    const accessToken = requireCapabilityToken(
      args.accessToken,
      "Recording access token",
    );
    const inviteToken = requireCapabilityToken(
      args.inviteToken,
      "Recording invite token",
    );
    const session = await sessionByPublicId(ctx, publicId);
    if (
      session === null ||
      session.deleting === true ||
      session.ownerUserId !== ctx.actor.user._id
    ) {
      domainError(
        "FORBIDDEN",
        "Only the recording session owner can recover its access.",
      );
    }
    const owners = (
      await participantsForSession(ctx, session.publicId)
    ).filter(
      (participant) =>
        participant.role === "owner" &&
        participant.userId === ctx.actor.user._id,
    );
    const owner = owners.at(0);
    if (owners.length !== 1 || owner === undefined) {
      domainError(
        "CONFLICT",
        "The recording session owner is ambiguous.",
      );
    }
    await ctx.db.patch("recordingParticipants", owner._id, {
      accessTokenDigest: digestRecordingCapability(accessToken),
    });
    let inviteIssued = false;
    if (session.status === "active") {
      const tokenDigest = digestRecordingCapability(inviteToken);
      const inUse = await ctx.db
        .query("recordingSessionInvites")
        .withIndex("by_tokenDigest", (query) =>
          query.eq("tokenDigest", tokenDigest),
        )
        .take(1);
      if (inUse.length > 0) {
        domainError(
          "CONFLICT",
          "The recording invite token is already in use.",
        );
      }
      await ctx.db.insert("recordingSessionInvites", {
        tokenDigest,
        sessionId: session._id,
        publicSessionId: session.publicId,
        createdAt: Date.now(),
      });
      inviteIssued = true;
    }
    await writeAuditEvent(ctx, {
      actor: ctx.actor,
      action: "recording.session.owner_access_recovered",
      targetType: "recordingSession",
      targetId: session._id,
      cutoverRunId: ctx.systemState.cutoverRunId,
      metadata: { inviteIssued },
    });
    return { participant: toParticipant(owner), inviteIssued };
  },
});

export const joinSessionByInviteToken = recordingMutation({
  args: {
    inviteToken: v.string(),
    participant: participantInputValidator,
  },
  returns: v.union(recordingSessionValidator, v.null()),
  handler: async (ctx, args) => {
    const inviteToken = requireCapabilityToken(
      args.inviteToken,
      "Recording invite token",
    );
    const clientId = requirePortableId(
      args.participant.clientId,
      "Recording client ID",
    );
    const accessToken = requireCapabilityToken(
      args.participant.accessToken,
      "Recording access token",
    );
    const displayName = requireDisplayName(
      args.participant.displayName,
    );
    const joinedAt = requireRecordingTimestamp(
      args.participant.joinedAt,
      "Recording participant join time",
    );
    const invites = await ctx.db
      .query("recordingSessionInvites")
      .withIndex("by_tokenDigest", (query) =>
        query.eq(
          "tokenDigest",
          digestRecordingCapability(inviteToken),
        ),
      )
      .take(2);
    if (invites.length > 1) {
      domainError(
        "CONFLICT",
        "The recording invite token is ambiguous.",
      );
    }
    const invite = invites.at(0);
    if (invite === undefined) {
      return null;
    }
    const session = await ctx.db.get(
      "recordingSessions",
      invite.sessionId,
    );
    if (
      session?.publicId !== invite.publicSessionId ||
      session.status !== "active"
    ) {
      return null;
    }
    const participants = await participantsForSession(
      ctx,
      session.publicId,
    );
    const existing = participants.find(
      (participant) => participant.clientId === clientId,
    );
    const accessTokenDigest =
      digestRecordingCapability(accessToken);
    if (existing !== undefined) {
      if (
        existing.accessTokenDigest !== accessTokenDigest ||
        existing.displayName !== displayName
      ) {
        domainError(
          "CONFLICT",
          "The recording client ID is already in use.",
        );
      }
      return await toSession(ctx, session);
    }
    if (participants.length >= MAX_SESSION_PARTICIPANTS) {
      domainError(
        "CONFLICT",
        "The recording session has reached its participant limit.",
        { details: { limit: MAX_SESSION_PARTICIPANTS } },
      );
    }
    await ctx.db.insert("recordingParticipants", {
      sessionId: session._id,
      publicSessionId: session.publicId,
      clientId,
      accessTokenDigest,
      displayName,
      role: "participant",
      joinedAt,
    });
    return await toSession(ctx, session);
  },
});

// Lets the invite route reuse a grant the browser already holds for the
// invited session instead of joining it again as a new participant.
export const resolveInviteSession = recordingQuery({
  args: {
    inviteToken: v.string(),
  },
  returns: v.union(v.object({ id: v.string() }), v.null()),
  handler: async (ctx, args) => {
    const inviteToken = requireCapabilityToken(
      args.inviteToken,
      "Recording invite token",
    );
    const invites = await ctx.db
      .query("recordingSessionInvites")
      .withIndex("by_tokenDigest", (query) =>
        query.eq(
          "tokenDigest",
          digestRecordingCapability(inviteToken),
        ),
      )
      .take(2);
    const invite = invites.at(0);
    if (invites.length !== 1 || invite === undefined) {
      return null;
    }
    const session = await ctx.db.get(
      "recordingSessions",
      invite.sessionId,
    );
    if (
      session?.publicId !== invite.publicSessionId ||
      session.status !== "active" ||
      session.deleting === true
    ) {
      return null;
    }
    return { id: session.publicId };
  },
});

export const getSession = recordingQuery({
  args: {
    publicId: v.string(),
    clientId: v.string(),
    accessToken: v.string(),
  },
  returns: v.union(recordingSessionValidator, v.null()),
  handler: async (ctx, args) => {
    const participant = await requireRecordingParticipant(
      ctx,
      {
        publicSessionId: args.publicId,
        clientId: args.clientId,
        accessToken: args.accessToken,
      },
    );
    const session = await requireSessionForParticipant(
      ctx,
      participant,
    );
    return await toSession(ctx, session);
  },
});

export const getSessionLifecycle = recordingQuery({
  args: {
    publicId: v.string(),
    clientId: v.string(),
    accessToken: v.string(),
  },
  returns: v.union(sessionLifecycleValidator, v.null()),
  handler: async (ctx, args) => {
    const participant = await requireRecordingParticipant(
      ctx,
      {
        publicSessionId: args.publicId,
        clientId: args.clientId,
        accessToken: args.accessToken,
      },
    );
    const session = await requireSessionForParticipant(
      ctx,
      participant,
    );
    return {
      id: session.publicId,
      episodeId: nullable(session.episodeId),
      episode: session.episodeLabel,
      status: session.status,
      createdAt: toIso(session.createdAt),
      endedAt:
        session.endedAt === undefined
          ? null
          : toIso(session.endedAt),
    };
  },
});

export const getParticipantForGrant = recordingQuery({
  args: {
    publicId: v.string(),
    clientId: v.string(),
    accessToken: v.string(),
  },
  returns: v.union(recordingParticipantValidator, v.null()),
  handler: async (ctx, args) => {
    const participant = await requireRecordingParticipant(
      ctx,
      {
        publicSessionId: args.publicId,
        clientId: args.clientId,
        accessToken: args.accessToken,
      },
    );
    await requireSessionForParticipant(ctx, participant);
    return toParticipant(participant);
  },
});

export const updateParticipantDisplayName =
  recordingMutation({
    args: {
      publicId: v.string(),
      clientId: v.string(),
      accessToken: v.string(),
      displayName: v.string(),
    },
    returns: recordingParticipantValidator,
    handler: async (ctx, args) => {
      const participant =
        await requireRecordingParticipant(ctx, {
          publicSessionId: args.publicId,
          clientId: args.clientId,
          accessToken: args.accessToken,
        });
      await requireSessionForParticipant(ctx, participant);
      const displayName = requireDisplayName(
        args.displayName,
      );
      await ctx.db.patch(
        "recordingParticipants",
        participant._id,
        { displayName },
      );
      return toParticipant({
        ...participant,
        displayName,
      });
    },
  });

export const updateSessionEpisode = recordingMutation({
  args: {
    publicId: v.string(),
    clientId: v.string(),
    accessToken: v.string(),
    episodeId: v.optional(
      v.union(v.id("episodes"), v.null()),
    ),
    episode: v.string(),
  },
  returns: sessionLifecycleValidator,
  handler: async (ctx, args) => {
    const participant = await requireRecordingOwner(ctx, {
      publicSessionId: args.publicId,
      clientId: args.clientId,
      accessToken: args.accessToken,
    });
    const session = await requireSessionForParticipant(
      ctx,
      participant,
    );
    if (session.status !== "active") {
      domainError(
        "CONFLICT",
        "The recording session has ended.",
      );
    }
    const episodeLabel = requireEpisodeLabel(args.episode);
    const episodeId = await validateEpisodeId(
      ctx,
      args.episodeId,
    );
    await ctx.db.patch("recordingSessions", session._id, {
      episodeLabel,
      episodeId,
    });
    return {
      id: session.publicId,
      episodeId: nullable(episodeId),
      episode: episodeLabel,
      status: session.status,
      createdAt: toIso(session.createdAt),
      endedAt: null,
    };
  },
});

export const endSession = recordingMutation({
  args: {
    publicId: v.string(),
    clientId: v.string(),
    accessToken: v.string(),
  },
  returns: sessionLifecycleValidator,
  handler: async (ctx, args) => {
    const participant = await requireRecordingOwner(ctx, {
      publicSessionId: args.publicId,
      clientId: args.clientId,
      accessToken: args.accessToken,
    });
    const session = await requireSessionForParticipant(
      ctx,
      participant,
    );
    if (session.status === "ended") {
      return {
        id: session.publicId,
        episodeId: nullable(session.episodeId),
        episode: session.episodeLabel,
        status: "ended" as const,
        createdAt: toIso(session.createdAt),
        endedAt:
          session.endedAt === undefined
            ? null
            : toIso(session.endedAt),
      };
    }
    const endedAt = Date.now();
    await ctx.db.patch("recordingSessions", session._id, {
      status: "ended" as const,
      endedAt,
    });
    await writeAuditEvent(ctx, {
      actor: ctx.actor,
      action: "recording.session.ended",
      targetType: "recordingSession",
      targetId: session._id,
      cutoverRunId: ctx.systemState.cutoverRunId,
    });
    return {
      id: session.publicId,
      episodeId: nullable(session.episodeId),
      episode: session.episodeLabel,
      status: "ended" as const,
      createdAt: toIso(session.createdAt),
      endedAt: toIso(endedAt),
    };
  },
});

export const listParticipants = recordingQuery({
  args: {
    publicId: v.string(),
    clientId: v.string(),
    accessToken: v.string(),
  },
  returns: v.array(
    v.object({
      id: v.string(),
      name: v.string(),
    }),
  ),
  handler: async (ctx, args) => {
    const participant = await requireRecordingParticipant(
      ctx,
      {
        publicSessionId: args.publicId,
        clientId: args.clientId,
        accessToken: args.accessToken,
      },
    );
    const session = await requireSessionForParticipant(
      ctx,
      participant,
    );
    const participants = await participantsForSession(
      ctx,
      session.publicId,
    );
    return participants.map((candidate) => ({
      id: candidate.clientId,
      name: candidate.displayName,
    }));
  },
});

const TIMELINE_FIELDS = new Set([
  "timestamp_ms",
  "start_ms",
  "end_ms",
  "played_at_ms",
  "durationMs",
  "duration",
]);

/**
 * Session-relative times must be real positions on a session's timeline. An
 * unbounded value (for example a sounder "played" 270,000 years in) would
 * make the merge build an impossible mix for everyone.
 */
function requireTimelinePositions(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const [key, field] of Object.entries(value)) {
    if (TIMELINE_FIELDS.has(key) && typeof field === "number") {
      if (!Number.isFinite(field) || field < 0 || field > MAX_TIMELINE_MS) {
        domainError(
          "VALIDATION_FAILED",
          `Recording event ${key} must be a time within a session.`,
        );
      }
    } else {
      requireTimelinePositions(field);
    }
  }
}

type EventPayload = Infer<typeof recordingSessionEventPayload>;
type AudioFields = Pick<Doc<"recordingEventAudio">,
  "level" | "outroFor" | "introSounderId" | "outroSounderId" | "outroLevel">;

function triggerFields({ level, outroFor }: AudioFields) {
  return {
    ...(level !== undefined && { level }),
    ...(outroFor !== undefined && { outroFor }),
  };
}

function cueFields({ introSounderId, outroSounderId }: AudioFields) {
  return {
    ...(introSounderId !== undefined && { introSounderId }),
    ...(outroSounderId !== undefined && { outroSounderId }),
  };
}

// Older backends return the stored payload verbatim through a closed validator.
// Write extensions atomically alongside it, never inside the legacy payload.
function splitAudio(payload: EventPayload): { base: EventPayload; audio?: AudioFields } {
  if (payload.kind === "sounder" && (payload.level !== undefined || payload.outroFor !== undefined)) {
    const base = { ...payload };
    delete base.level;
    delete base.outroFor;
    return { base, audio: triggerFields(payload) };
  }
  if (payload.kind === "segment-start") {
    const { introSounderId, outroSounderId, ...segment } = payload.segment;
    if (introSounderId !== undefined || outroSounderId !== undefined) {
      return { base: { ...payload, segment }, audio: cueFields(payload.segment) };
    }
  }
  if (payload.kind === "segment-end" && payload.outroLevel !== undefined) {
    const { outroLevel, ...base } = payload;
    return { base, audio: { outroLevel } };
  }
  return { base: payload };
}

function withAudio(payload: EventPayload, audio?: AudioFields): EventPayload {
  if (!audio) return payload;
  if (payload.kind === "sounder") {
    return { ...payload, ...triggerFields(audio) };
  }
  if (payload.kind === "segment-start") {
    return { ...payload, segment: { ...payload.segment, ...cueFields(audio) } };
  }
  if (payload.kind === "segment-end" && audio.outroLevel !== undefined) {
    return { ...payload, outroLevel: audio.outroLevel };
  }
  return payload;
}

export const appendSessionEvent = recordingMutation({
  args: {
    publicId: v.string(),
    clientId: v.string(),
    accessToken: v.string(),
    eventId: v.string(),
    createdAt: v.number(),
    payload: recordingSessionEventPayload,
  },
  returns: v.id("recordingSessionEvents"),
  handler: async (ctx, args) => {
    const participant = await requireRecordingParticipant(
      ctx,
      {
        publicSessionId: args.publicId,
        clientId: args.clientId,
        accessToken: args.accessToken,
      },
    );
    const session = await requireSessionForParticipant(
      ctx,
      participant,
    );
    const eventId = requirePortableId(
      args.eventId,
      "Recording event ID",
      160,
    );
    const createdAt = requireRecordingTimestamp(
      args.createdAt,
      "Recording event time",
    );
    requireBoundedPayload(
      args.payload,
      "Recording event payload",
      MAX_EVENT_PAYLOAD_BYTES,
    );
    const payload = args.payload;
    requireTimelinePositions(payload);
    const level = payload.kind === "sounder" ? payload.level
      : payload.kind === "segment-end" ? payload.outroLevel : undefined;
    if (level !== undefined && (!Number.isFinite(level) || level < 0 || level > 1)) {
      domainError("VALIDATION_FAILED", "Sounder level must be between zero and one.");
    }
    const isTerminalRecordingEvent =
      payload.kind === "recording-left" ||
      payload.kind === "recording-stopped";
    const isOwnerEvent =
      payload.kind === "recording-started" ||
      payload.kind === "recording-stopped" ||
      payload.kind === "episode-update";
    if (isOwnerEvent && participant.role !== "owner") {
      domainError(
        "FORBIDDEN",
        "Only the recording session owner can publish this event.",
      );
    }
    if (
      (payload.kind === "recording-started" &&
        payload.participant?.clientId !== undefined &&
        payload.participant.clientId !==
          participant.clientId) ||
      (payload.kind === "recording-stopped" &&
        payload.participant?.clientId !== undefined &&
        payload.participant.clientId !==
          participant.clientId) ||
      (payload.kind === "recording-joined" &&
        payload.participant.clientId !==
          participant.clientId) ||
      (payload.kind === "recording-left" &&
        payload.participant.clientId !==
          participant.clientId) ||
      (payload.kind === "audio-joined" &&
        payload.participant.clientId !==
          participant.clientId) ||
      (payload.kind === "audio-left" &&
        payload.participant.clientId !==
          participant.clientId)
    ) {
      domainError(
        "FORBIDDEN",
        "The recording event participant does not match the caller.",
      );
    }
    // Any participant may observe that its connection to another participant
    // dropped. The stored actorId records the observer; the subject must still
    // belong to this session.
    if (
      (payload.kind === "audio-disconnect-started" ||
        payload.kind === "audio-disconnect-ended") &&
      payload.disconnect.clientId !== participant.clientId
    ) {
      const subjects = await ctx.db
        .query("recordingParticipants")
        .withIndex(
          "by_publicSessionId_and_clientId",
          (query) =>
            query
              .eq("publicSessionId", session.publicId)
              .eq("clientId", payload.disconnect.clientId),
        )
        .take(1);
      if (subjects.length === 0) {
        domainError(
          "FORBIDDEN",
          "The disconnected participant is not in this recording session.",
        );
      }
    }
    if (
      (payload.kind === "recording-joined" ||
        payload.kind === "audio-joined") &&
      payload.participant.role !== participant.role
    ) {
      domainError(
        "FORBIDDEN",
        "The recording event role does not match the caller.",
      );
    }
    if (
      session.status !== "active" &&
      !isTerminalRecordingEvent
    ) {
      domainError(
        "CONFLICT",
        "The recording session has ended.",
      );
    }
    const existing = await ctx.db
      .query("recordingSessionEvents")
      .withIndex("by_eventId", (query) =>
        query.eq("eventId", eventId),
      )
      .take(2);
    if (existing.length > 1) {
      domainError(
        "CONFLICT",
        "The recording event ID is ambiguous.",
      );
    }
    const duplicate = existing.at(0);
    if (duplicate !== undefined) {
      if (
        duplicate.publicSessionId !== session.publicId ||
        duplicate.actorId !== participant.clientId
      ) {
        domainError(
          "CONFLICT",
          "The recording event ID is already in use.",
        );
      }
      return duplicate._id;
    }
    const capacity = await ctx.db
      .query("recordingSessionEvents")
      .withIndex("by_publicSessionId", (query) =>
        query.eq("publicSessionId", session.publicId),
      )
      .take(MAX_SESSION_EVENTS);
    // Bind the cue to the authenticated winner, even on a delayed retry.
    const segmentId = payload.kind === "segment-end" ? payload.id
      : payload.kind === "sounder" ? payload.outroFor : undefined;
    if (segmentId !== undefined) {
      const winner = capacity.find((event) => {
        const prior = event.payload as EventPayload;
        return prior.kind === "segment-end" && prior.id === segmentId;
      });
      if (payload.kind === "segment-end" && winner) {
        domainError("CONFLICT", "This segment has already ended.");
      }
      if (payload.kind === "sounder" && winner?.actorId !== participant.clientId) {
        domainError("FORBIDDEN", "Only the participant who ended the segment can publish its outro.");
      }
    }
    const isOwnerTransportEvent =
      payload.kind === "recording-started" ||
      payload.kind === "recording-stopped";
    const sessionLimit = isOwnerTransportEvent
      ? MAX_SESSION_EVENTS
      : MAX_SESSION_EVENTS - OWNER_TRANSPORT_EVENT_RESERVE;
    if (capacity.length >= sessionLimit) {
      domainError(
        "CONFLICT",
        "The recording session has reached its event limit.",
        { details: { limit: sessionLimit } },
      );
    }
    if (
      !isOwnerTransportEvent &&
      capacity.filter((event) => event.actorId === participant.clientId)
        .length >= MAX_EVENTS_PER_PARTICIPANT
    ) {
      domainError(
        "CONFLICT",
        "This participant has reached its event limit.",
        { details: { limit: MAX_EVENTS_PER_PARTICIPANT } },
      );
    }
    const { base, audio } = splitAudio(payload);
    const event = await ctx.db.insert(
      "recordingSessionEvents",
      {
        publicSessionId: session.publicId,
        eventId,
        actorId: participant.clientId,
        createdAt,
        payload: base,
      },
    );
    if (audio) {
      await ctx.db.insert("recordingEventAudio", {
        publicSessionId: session.publicId, event, ...audio,
      });
    }
    return event;
  },
});

export const listSessionEvents = recordingQuery({
  args: {
    publicId: v.string(),
    clientId: v.string(),
    accessToken: v.string(),
  },
  returns: v.array(sessionEventResultValidator),
  handler: async (ctx, args) => {
    const participant = await requireRecordingParticipant(
      ctx,
      {
        publicSessionId: args.publicId,
        clientId: args.clientId,
        accessToken: args.accessToken,
      },
    );
    const session = await requireSessionForParticipant(
      ctx,
      participant,
    );
    const events = await ctx.db
      .query("recordingSessionEvents")
      .withIndex("by_publicSessionId", (query) =>
        query.eq("publicSessionId", session.publicId),
      )
      .take(MAX_SESSION_EVENTS + 1);
    if (events.length > MAX_SESSION_EVENTS) {
      domainError(
        "CONFLICT",
        "The recording session exceeds its event limit.",
        { details: { limit: MAX_SESSION_EVENTS } },
      );
    }
    const extensions = await ctx.db
      .query("recordingEventAudio")
      .withIndex("by_publicSessionId", q => q.eq("publicSessionId", session.publicId))
      .take(MAX_SESSION_EVENTS);
    const audio = new Map(extensions.map(row => [row.event, row]));
    return events
      .sort(
        (left, right) =>
          left.createdAt - right.createdAt ||
          left.eventId.localeCompare(right.eventId),
      )
      .map((event) => {
        return {
          eventId: event.eventId,
          actorId: event.actorId,
          createdAt: event.createdAt,
          payload: withAudio(event.payload as EventPayload, audio.get(event._id)),
        };
      });
  },
});

// Uploads first, so a session's audio is queued for deletion in the first
// transaction that reaches it rather than after all of its events.
const sessionChildTables = [
  ["recordingUploads", "recordings"],
  ["recordingParticipants", "participants"],
  ["recordingSessionInvites", "invites"],
  // Include audio metadata in the deletion budget without counting the event twice.
  ["recordingEventAudio", null],
  ["recordingSessionEvents", "events"],
  ["recordingSessionManifests", "manifests"],
  ["recordingSessionFavorites", "favorites"],
  ["recordingRtcPresence", "rtcPresence"],
] as const;
const emptyDeletionResult = () => ({
  sessions: 0,
  invites: 0,
  participants: 0,
  rtcPresence: 0,
  rtcSignals: 0,
  events: 0,
  manifests: 0,
  favorites: 0,
  recordings: 0,
});
type DeletionResult = ReturnType<typeof emptyDeletionResult>;
interface CleanupGate {
  cutoverRunId: string;
  clientApiVersion: string;
}

async function deleteRecordingSessionsBatch(
  ctx: MutationCtx,
  sessionIds: Array<Id<"recordingSessions">>,
  gate: CleanupGate,
): Promise<DeletionResult> {
  const deleted = emptyDeletionResult();
  let budget = MAX_SESSION_DELETE_ROWS;
  for (const [index, sessionId] of sessionIds.entries()) {
    const session = await ctx.db.get("recordingSessions", sessionId);
    if (session === null) continue;
    // Revoke access before the first batch so in-flight clients cannot refill child tables.
    if (!session.deleting) {
      await ctx.db.patch("recordingSessions", session._id, {
        deleting: true,
        status: "ended",
        endedAt: session.endedAt ?? Date.now(),
      });
    }
    for (const [table, key] of sessionChildTables) {
      if (budget === 0) break;
      const rows = await ctx.db
        .query(table)
        .withIndex("by_publicSessionId", (q) =>
          q.eq("publicSessionId", session.publicId),
        )
        .take(budget);
      for (const row of rows) {
        // Queue the audio itself for deletion with its metadata row.
        if ("blobName" in row) {
          await ctx.db.insert("recordingBlobDeletions", {
            blobName: row.blobName,
            publicSessionId: session.publicId,
            requestedAt: Date.now(),
          });
        }
        await ctx.db.delete(table, row._id);
      }
      if (key !== null) deleted[key] += rows.length;
      budget -= rows.length;
    }
    if (budget > 0) {
      const rows = await ctx.db
        .query("recordingRtcSignals")
        .withIndex("by_createdAt", (q) =>
          q.eq("publicSessionId", session.publicId),
        )
        .take(budget);
      for (const row of rows)
        await ctx.db.delete("recordingRtcSignals", row._id);
      deleted.rtcSignals += rows.length;
      budget -= rows.length;
    }
    if (budget === 0) {
      await ctx.scheduler.runAfter(
        0,
        internal.recording.sessions.continueSessionDeletion,
        {
          sessionIds: sessionIds.slice(index),
          ...gate,
        },
      );
      return deleted;
    }
    await ctx.db.delete("recordingSessions", session._id);
    deleted.sessions++;
    budget--;
    if (budget === 0 && index + 1 < sessionIds.length) {
      await ctx.scheduler.runAfter(
        0,
        internal.recording.sessions.continueSessionDeletion,
        {
          sessionIds: sessionIds.slice(index + 1),
          ...gate,
        },
      );
      return deleted;
    }
  }
  return deleted;
}

export const continueSessionDeletion = internalAppMutation({
  args: { sessionIds: v.array(v.id("recordingSessions")) },
  returns: deletionResultValidator,
  handler: async (ctx, args) => {
    const deleted = await deleteRecordingSessionsBatch(ctx, args.sessionIds, {
      cutoverRunId: ctx.systemState.cutoverRunId,
      clientApiVersion: ctx.systemState.apiVersion,
    });
    await writeAuditEvent(ctx, {
      actor: ctx.actor,
      action: "recording.sessions.deletionContinued",
      targetType: "recordingSessionBatch",
      targetId: `count:${String(deleted.sessions)}`,
      cutoverRunId: ctx.systemState.cutoverRunId,
      metadata: deleted,
    });
    return deleted;
  },
});

export const cleanupEndedSessions = adminMutation({
  args: {
    olderThan: v.number(),
    limit: v.optional(v.number()),
    confirmation: v.literal("delete-ended-sessions"),
  },
  returns: deletionResultValidator,
  handler: async (ctx, args) => {
    const olderThan = requireRecordingTimestamp(
      args.olderThan,
      "Recording retention cutoff",
    );
    const limit = args.limit ?? 10;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_CLEANUP_BATCH
    ) {
      domainError(
        "VALIDATION_FAILED",
        `Recording cleanup batches must contain 1 through ${String(MAX_CLEANUP_BATCH)} sessions.`,
      );
    }
    const sessions = await ctx.db
      .query("recordingSessions")
      .withIndex("by_status_and_endedAt", (query) =>
        query.eq("status", "ended").lt("endedAt", olderThan),
      )
      .take(limit);
    const deleted = await deleteRecordingSessionsBatch(
      ctx,
      sessions.map((session) => session._id),
      {
        cutoverRunId: ctx.systemState.cutoverRunId,
        clientApiVersion: ctx.systemState.apiVersion,
      },
    );
    if (Object.values(deleted).some((count) => count > 0)) {
      await writeAuditEvent(ctx, {
        actor: ctx.actor,
        action: "recording.sessions.retentionDeleted",
        targetType: "recordingSessionBatch",
        targetId: `count:${String(deleted.sessions)}`,
        cutoverRunId: ctx.systemState.cutoverRunId,
        metadata: deleted,
      });
    }
    return deleted;
  },
});

export const deleteSessionData = adminMutation({
  args: {
    publicId: v.string(),
    confirmation: v.literal("delete-session-data"),
  },
  returns: v.union(deletionResultValidator, v.null()),
  handler: async (ctx, args) => {
    const publicId = requirePortableId(args.publicId, "Recording session ID");
    const session = await sessionByPublicId(ctx, publicId);
    if (session === null) {
      return null;
    }
    const deleted = await deleteRecordingSessionsBatch(ctx, [session._id], {
      cutoverRunId: ctx.systemState.cutoverRunId,
      clientApiVersion: ctx.systemState.apiVersion,
    });
    await writeAuditEvent(ctx, {
      actor: ctx.actor,
      action: "recording.session.deleted",
      targetType: "recordingSession",
      targetId: session._id,
      cutoverRunId: ctx.systemState.cutoverRunId,
      metadata: deleted,
    });
    return deleted;
  },
});
