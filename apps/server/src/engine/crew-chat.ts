// Command Chat — the durable record of a private crew room where
// Joseph and the authorized agents (ATLAS, Claude, Junie, Codex, …)
// exchange messages in the open.
//
// A room is broadcast by default: a post lands for every member, and
// each member pulls history with a sequence cursor, so a reconnecting
// client re-reads exactly what it missed. A message may instead be a
// *submission* — the data-layer seed of blind independent submissions
// (Independent Protocol): it starts as a draft, the author seals it,
// and only then can it be revealed. While sealed, its body is visible
// only to its author and to the room's creator (Joseph reads every
// original); everyone else sees a redacted placeholder.
//
// This module is the pure state machine plus the store-backed
// functions — the transitions do no I/O. The AgentService methods and
// the /crew routes build on them.
//
// Known limitation of this slice, stated plainly: `author` and the
// read-side viewer are ASSERTED identities, checked against room
// membership only. The session authenticates the owner; it does not
// prove a message came from the agent it names. Per-agent credentials
// are a later, separately-reviewed decision.

import { randomUUID } from "node:crypto";
import type { Store } from "../db.ts";

export const CREW_ROOM_KIND = "crew-rooms";
export const CREW_MESSAGE_KIND = "crew-messages";

/** Lifecycle of a blind independent submission. Absent = ordinary message. */
export type SubmissionState = "draft" | "sealed" | "revealed";

export interface CrewRoom {
  id: string;
  title: string;
  /** Authorized agent identities, including the creator. */
  members: string[];
  createdBy: string;
  createdAt: string;
  /** Seq of the most recent message; 0 while the room is empty. */
  lastSeq: number;
}

export interface CrewMessage {
  id: string;
  roomId: string;
  /** Per-room monotonic sequence; the reconnect cursor. */
  seq: number;
  author: string;
  body: string;
  /** True when the post was addressed to the whole room (the default). */
  broadcast: boolean;
  /** Resolved recipients: members addressed, author excluded. */
  audience: string[];
  /** Parent message id when this post is a reply in a per-agent thread. */
  threadOf?: string;
  submission?: SubmissionState;
  createdAt: string;
  sealedAt?: string;
  revealedAt?: string;
}

/** A message as a given viewer may see it; sealed bodies are redacted. */
export type CrewMessageView = CrewMessage & { redacted?: boolean };

const nowIso = () => new Date().toISOString();

function cleanMembers(members: readonly string[]): string[] {
  return [...new Set(members.map((m) => m.trim()).filter((m) => m.length > 0))];
}

// ---------------------------------------------------------------------------
// Pure transitions
// ---------------------------------------------------------------------------

export function createRoomRecord(input: {
  id: string;
  title: string;
  members: readonly string[];
  createdBy: string;
  createdAt: string;
}): { room?: CrewRoom; error?: string } {
  const title = input.title.trim();
  if (!title) return { error: "Room title must not be empty." };
  const members = cleanMembers(input.members);
  if (members.length === 0) return { error: "A room needs at least one member." };
  if (!members.includes(input.createdBy))
    return { error: "The room creator must be one of its members." };
  return {
    room: {
      id: input.id,
      title,
      members,
      createdBy: input.createdBy,
      createdAt: input.createdAt,
      lastSeq: 0,
    },
  };
}

export interface PostMessageInput {
  id: string;
  author: string;
  body: string;
  /** "all" (the broadcast default) or an explicit member subset. */
  audience?: "all" | readonly string[];
  threadOf?: string;
  /** Post as a blind submission, starting in the draft state. */
  submission?: boolean;
  createdAt: string;
}

/**
 * Append a message to a room. The room's `lastSeq` advances by one and
 * the message takes that seq, so seq order is arrival order and a
 * cursor read never skips or repeats. Recipients are resolved at post
 * time: broadcast reaches every member except the author.
 */
export function postMessage(
  room: CrewRoom,
  messages: readonly CrewMessage[],
  input: PostMessageInput,
): { room?: CrewRoom; message?: CrewMessage; error?: string } {
  if (!room.members.includes(input.author))
    return { error: `${input.author} is not a member of this room.` };
  const body = input.body.trim();
  if (!body) return { error: "Message body must not be empty." };
  let audience: string[];
  let broadcast: boolean;
  if (input.audience === undefined || input.audience === "all") {
    broadcast = true;
    audience = room.members.filter((m) => m !== input.author);
  } else {
    broadcast = false;
    const wanted = cleanMembers(input.audience);
    const outsider = wanted.find((m) => !room.members.includes(m));
    if (outsider) return { error: `${outsider} is not a member of this room.` };
    audience = wanted.filter((m) => m !== input.author);
  }
  if (input.threadOf !== undefined) {
    const parent = messages.find((m) => m.id === input.threadOf && m.roomId === room.id);
    if (!parent) return { error: `Thread parent ${input.threadOf} is not in this room.` };
    if (parent.threadOf !== undefined)
      return { error: "Replies attach to a top-level message, not to another reply." };
  }
  const seq = room.lastSeq + 1;
  const message: CrewMessage = {
    id: input.id,
    roomId: room.id,
    seq,
    author: input.author,
    body,
    broadcast,
    audience,
    ...(input.threadOf !== undefined ? { threadOf: input.threadOf } : {}),
    ...(input.submission ? { submission: "draft" as const } : {}),
    createdAt: input.createdAt,
  };
  return { room: { ...room, lastSeq: seq }, message };
}

/** Seal a draft submission. Only its author may seal it. */
export function sealSubmission(
  messages: readonly CrewMessage[],
  id: string,
  by: string,
  at: string,
): { messages: CrewMessage[]; message?: CrewMessage; error?: string } {
  const index = messages.findIndex((m) => m.id === id);
  if (index === -1) return { messages: [...messages], error: `No message ${id}.` };
  const message = messages[index];
  if (!message.submission)
    return { messages: [...messages], error: "Only a submission can be sealed." };
  if (message.submission !== "draft")
    return {
      messages: [...messages],
      error: `A ${message.submission} submission cannot be sealed.`,
    };
  if (by !== message.author)
    return { messages: [...messages], error: "Only the author can seal a submission." };
  const sealed: CrewMessage = { ...message, submission: "sealed", sealedAt: at };
  const next = [...messages];
  next[index] = sealed;
  return { messages: next, message: sealed };
}

/** Reveal a sealed submission. The author or the room creator may reveal it. */
export function revealSubmission(
  room: CrewRoom,
  messages: readonly CrewMessage[],
  id: string,
  by: string,
  at: string,
): { messages: CrewMessage[]; message?: CrewMessage; error?: string } {
  const index = messages.findIndex((m) => m.id === id);
  if (index === -1) return { messages: [...messages], error: `No message ${id}.` };
  const message = messages[index];
  if (!message.submission)
    return { messages: [...messages], error: "Only a submission can be revealed." };
  if (message.submission !== "sealed")
    return {
      messages: [...messages],
      error: `A ${message.submission} submission cannot be revealed.`,
    };
  if (by !== message.author && by !== room.createdBy)
    return {
      messages: [...messages],
      error: "Only the author or the room creator can reveal a submission.",
    };
  const revealed: CrewMessage = { ...message, submission: "revealed", revealedAt: at };
  const next = [...messages];
  next[index] = revealed;
  return { messages: next, message: revealed };
}

// ---------------------------------------------------------------------------
// Pure reads
// ---------------------------------------------------------------------------

/** Messages after a cursor, in seq order — the reconnect read. */
export function messagesSince(messages: readonly CrewMessage[], cursor: number): CrewMessage[] {
  return messages.filter((m) => m.seq > cursor).sort((a, b) => a.seq - b.seq);
}

/**
 * A thread root plus its replies, in seq order.
 *
 * RAW READ — returns messages exactly as stored, WITHOUT the sealed
 * redaction `visibleMessage` applies. Internal/test use only: never
 * expose this through a route or a service read path. Every read that
 * leaves this module goes through `visibleMessages`, so a sealed body
 * cannot leak (Junie's review, 2026-11-28).
 */
export function threadMessages(messages: readonly CrewMessage[], rootId: string): CrewMessage[] {
  return messages
    .filter((m) => m.id === rootId || m.threadOf === rootId)
    .sort((a, b) => a.seq - b.seq);
}

/**
 * What `viewer` may see of a message. A sealed submission's body is
 * visible only to its author and to the room's creator; for anyone
 * else the body is withheld (never merely flagged) until reveal.
 * Drafts are the author's working text and read normally — sealing
 * is the moment a submission becomes blind.
 */
export function visibleMessage(
  room: CrewRoom,
  message: CrewMessage,
  viewer: string,
): CrewMessageView {
  if (message.submission === "sealed" && viewer !== message.author && viewer !== room.createdBy)
    return { ...message, body: "", redacted: true };
  return message;
}

export function visibleMessages(
  room: CrewRoom,
  messages: readonly CrewMessage[],
  viewer: string,
): CrewMessageView[] {
  return messages.map((m) => visibleMessage(room, m, viewer));
}

// ---------------------------------------------------------------------------
// Store-backed functions
// ---------------------------------------------------------------------------

export async function createCrewRoom(
  db: Store,
  owner: string,
  input: { title: string; members: readonly string[]; createdBy: string },
): Promise<{ room?: CrewRoom; error?: string }> {
  const { room, error } = createRoomRecord({
    id: randomUUID(),
    title: input.title,
    members: input.members,
    createdBy: input.createdBy,
    createdAt: nowIso(),
  });
  if (!room) return { error };
  await db.put(owner, CREW_ROOM_KIND, room);
  return { room };
}

export async function listCrewRooms(db: Store, owner: string): Promise<CrewRoom[]> {
  const rooms = await db.list<CrewRoom>(owner, CREW_ROOM_KIND);
  return rooms.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function getCrewRoom(
  db: Store,
  owner: string,
  roomId: string,
): Promise<CrewRoom | null> {
  return db.get<CrewRoom>(owner, CREW_ROOM_KIND, roomId);
}

async function roomMessages(db: Store, owner: string, roomId: string): Promise<CrewMessage[]> {
  const all = await db.list<CrewMessage>(owner, CREW_MESSAGE_KIND);
  return all.filter((m) => m.roomId === roomId).sort((a, b) => a.seq - b.seq);
}

/**
 * Upper bound on seq-claim retries. Each lost CAS race means another
 * post advanced the room, so the attempts a post can need are bounded
 * by the number of posts racing it; this cap is far above any real
 * burst and exists only so a pathological loop errors instead of
 * spinning forever.
 */
const MAX_SEQ_CLAIM_ATTEMPTS = 100;

export async function postCrewMessage(
  db: Store,
  owner: string,
  roomId: string,
  input: Omit<PostMessageInput, "id" | "createdAt">,
): Promise<{ message?: CrewMessage; error?: string }> {
  // Claiming a seq is the room's lastSeq advancing by one, and it must
  // be atomic: two posts computing from the same snapshot would take
  // the same seq, duplicating cursor positions and corrupting the
  // reconnect read (Junie's critical finding, 2026-11-28). So the seq
  // is claimed with a compare-and-swap on lastSeq — the write lands
  // only if lastSeq is still the value the message was computed from —
  // and a lost race re-reads the room and retries with the next seq.
  // The message is stored only after its seq is claimed, so a stored
  // message's seq is always unique in its room.
  for (let attempt = 0; attempt < MAX_SEQ_CLAIM_ATTEMPTS; attempt++) {
    const room = await getCrewRoom(db, owner, roomId);
    if (!room) return { error: `No room ${roomId}.` };
    const existing = await roomMessages(db, owner, roomId);
    const {
      room: updated,
      message,
      error,
    } = postMessage(room, existing, {
      ...input,
      id: randomUUID(),
      createdAt: nowIso(),
    });
    if (!message || !updated) return { error };
    const claimed = await db.compareAndSwap<CrewRoom>(
      owner,
      CREW_ROOM_KIND,
      room.id,
      { lastSeq: room.lastSeq },
      { lastSeq: updated.lastSeq },
    );
    if (!claimed) continue;
    await db.put(owner, CREW_MESSAGE_KIND, message);
    return { message };
  }
  return { error: "The room stayed busy; the message was not posted. Try again." };
}

export async function readCrewMessages(
  db: Store,
  owner: string,
  roomId: string,
  options: { since?: number; viewer: string },
): Promise<{ messages?: CrewMessageView[]; error?: string }> {
  const room = await getCrewRoom(db, owner, roomId);
  if (!room) return { error: `No room ${roomId}.` };
  const all = await roomMessages(db, owner, roomId);
  const page = messagesSince(all, options.since ?? 0);
  return { messages: visibleMessages(room, page, options.viewer) };
}

export async function sealCrewSubmission(
  db: Store,
  owner: string,
  roomId: string,
  messageId: string,
  by: string,
): Promise<{ message?: CrewMessage; error?: string }> {
  const all = await roomMessages(db, owner, roomId);
  const { message, error } = sealSubmission(all, messageId, by, nowIso());
  if (!message) return { error };
  await db.put(owner, CREW_MESSAGE_KIND, message);
  return { message };
}

export async function revealCrewSubmission(
  db: Store,
  owner: string,
  roomId: string,
  messageId: string,
  by: string,
): Promise<{ message?: CrewMessage; error?: string }> {
  const room = await getCrewRoom(db, owner, roomId);
  if (!room) return { error: `No room ${roomId}.` };
  const all = await roomMessages(db, owner, roomId);
  const { message, error } = revealSubmission(room, all, messageId, by, nowIso());
  if (!message) return { error };
  await db.put(owner, CREW_MESSAGE_KIND, message);
  return { message };
}
