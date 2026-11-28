import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import {
  type CrewMessage,
  type CrewRoom,
  createCrewRoom,
  createRoomRecord,
  getCrewRoom,
  messagesSince,
  postCrewMessage,
  postMessage,
  readCrewMessages,
  revealCrewSubmission,
  revealSubmission,
  sealCrewSubmission,
  sealSubmission,
  threadMessages,
  visibleMessage,
} from "../apps/server/src/engine/crew-chat.ts";

const AT = "2026-11-28T12:00:00.000Z";
const MEMBERS = ["joseph", "arthur", "atlas", "junie"];

function room(): CrewRoom {
  const { room: created, error } = createRoomRecord({
    id: "room-1",
    title: "Command",
    members: MEMBERS,
    createdBy: "joseph",
    createdAt: AT,
  });
  assert.equal(error, undefined);
  assert.ok(created);
  return created;
}

function post(
  target: CrewRoom,
  messages: readonly CrewMessage[],
  input: Partial<Parameters<typeof postMessage>[2]> & { author: string; body: string },
) {
  return postMessage(target, messages, {
    id: `m${messages.length + 1}`,
    createdAt: AT,
    ...input,
  });
}

describe("createRoomRecord", () => {
  it("creates a room and dedupes members", () => {
    const { room: created } = createRoomRecord({
      id: "r",
      title: " Ops ",
      members: ["joseph", "atlas", "atlas", " "],
      createdBy: "joseph",
      createdAt: AT,
    });
    assert.equal(created?.title, "Ops");
    assert.deepEqual(created?.members, ["joseph", "atlas"]);
    assert.equal(created?.lastSeq, 0);
  });

  it("refuses a creator who is not a member, and an empty room", () => {
    assert.match(
      createRoomRecord({
        id: "r",
        title: "Ops",
        members: ["atlas"],
        createdBy: "joseph",
        createdAt: AT,
      }).error ?? "",
      /creator must be one of its members/,
    );
    assert.match(
      createRoomRecord({ id: "r", title: "Ops", members: [], createdBy: "joseph", createdAt: AT })
        .error ?? "",
      /at least one member/,
    );
  });
});

describe("postMessage", () => {
  it("broadcasts to every member except the author, with rising seq", () => {
    const first = post(room(), [], { author: "joseph", body: "Team: review the plan." });
    assert.equal(first.error, undefined);
    assert.equal(first.message?.seq, 1);
    assert.equal(first.message?.broadcast, true);
    assert.deepEqual(first.message?.audience, ["arthur", "atlas", "junie"]);
    const second = post(first.room as CrewRoom, [first.message as CrewMessage], {
      author: "atlas",
      body: "Reviewing.",
    });
    assert.equal(second.message?.seq, 2);
    assert.equal(second.room?.lastSeq, 2);
  });

  it("refuses non-members and outsiders in an explicit audience", () => {
    assert.match(post(room(), [], { author: "mallory", body: "hi" }).error ?? "", /not a member/);
    assert.match(
      post(room(), [], { author: "joseph", body: "hi", audience: ["mallory"] }).error ?? "",
      /not a member/,
    );
  });

  it("supports a directed audience and drops the author from it", () => {
    const { message } = post(room(), [], {
      author: "joseph",
      body: "Junie — eyes on this.",
      audience: ["junie", "joseph"],
    });
    assert.equal(message?.broadcast, false);
    assert.deepEqual(message?.audience, ["junie"]);
  });

  it("threads replies under a top-level message only", () => {
    const root = post(room(), [], { author: "joseph", body: "Root" });
    const rootMessage = root.message as CrewMessage;
    const reply = post(root.room as CrewRoom, [rootMessage], {
      author: "junie",
      body: "Reply",
      threadOf: rootMessage.id,
    });
    assert.equal(reply.error, undefined);
    assert.equal(reply.message?.threadOf, rootMessage.id);
    const nested = post(reply.room as CrewRoom, [rootMessage, reply.message as CrewMessage], {
      author: "atlas",
      body: "Nested",
      threadOf: (reply.message as CrewMessage).id,
    });
    assert.match(nested.error ?? "", /not to another reply/);
    assert.match(
      post(root.room as CrewRoom, [rootMessage], {
        author: "atlas",
        body: "Orphan",
        threadOf: "missing",
      }).error ?? "",
      /not in this room/,
    );
    const thread = threadMessages([rootMessage, reply.message as CrewMessage], rootMessage.id);
    assert.deepEqual(
      thread.map((m) => m.id),
      [rootMessage.id, (reply.message as CrewMessage).id],
    );
  });

  it("threadMessages is a raw read — the pin that keeps it internal", () => {
    // threadMessages returns stored messages WITHOUT sealed redaction.
    // That is deliberate (it is the pure thread assembler), and this
    // test pins the hazard: any future route or service read built on
    // thread output must pass it through visibleMessages first, or a
    // sealed body leaks. The store/API read path (readCrewMessages)
    // already redacts; this helper must never become a read path.
    const root = post(room(), [], { author: "joseph", body: "Root" });
    const rootMessage = root.message as CrewMessage;
    const draft = post(root.room as CrewRoom, [rootMessage], {
      author: "atlas",
      body: "Blind verdict.",
      threadOf: rootMessage.id,
      submission: true,
    });
    const sealed = sealSubmission(
      [rootMessage, draft.message as CrewMessage],
      (draft.message as CrewMessage).id,
      "atlas",
      AT,
    );
    const sealedMessage = sealed.message as CrewMessage;
    const thread = threadMessages([rootMessage, sealedMessage], rootMessage.id);
    assert.equal(thread[1]?.body, "Blind verdict."); // raw: NOT redacted
    const view = visibleMessage(root.room as CrewRoom, sealedMessage, "junie");
    assert.equal(view.body, "");
    assert.equal(view.redacted, true);
  });

  it("starts a submission as a draft", () => {
    const { message } = post(room(), [], {
      author: "atlas",
      body: "My independent finding.",
      submission: true,
    });
    assert.equal(message?.submission, "draft");
  });
});

describe("messagesSince (the reconnect read)", () => {
  it("returns only messages after the cursor, in seq order", () => {
    let target = room();
    const all: CrewMessage[] = [];
    for (const author of ["joseph", "atlas", "junie"]) {
      const result = post(target, all, { author, body: `from ${author}` });
      target = result.room as CrewRoom;
      all.push(result.message as CrewMessage);
    }
    assert.deepEqual(
      messagesSince(all, 0).map((m) => m.seq),
      [1, 2, 3],
    );
    assert.deepEqual(
      messagesSince(all, 2).map((m) => m.seq),
      [3],
    );
    assert.deepEqual(messagesSince(all, 3), []);
    assert.deepEqual(
      messagesSince([...all].reverse(), 0).map((m) => m.seq),
      [1, 2, 3],
    );
  });
});

describe("submission state machine", () => {
  function draft() {
    const { message } = post(room(), [], {
      author: "atlas",
      body: "Blind finding.",
      submission: true,
    });
    return message as CrewMessage;
  }

  it("seals only by the author, and only from draft", () => {
    const target = draft();
    assert.match(sealSubmission([target], target.id, "junie", AT).error ?? "", /Only the author/);
    const sealed = sealSubmission([target], target.id, "atlas", AT);
    assert.equal(sealed.message?.submission, "sealed");
    assert.equal(sealed.message?.sealedAt, AT);
    assert.match(
      sealSubmission(sealed.messages, target.id, "atlas", AT).error ?? "",
      /cannot be sealed/,
    );
  });

  it("refuses to seal or reveal an ordinary message", () => {
    const { message } = post(room(), [], { author: "atlas", body: "plain" });
    const plain = message as CrewMessage;
    assert.match(sealSubmission([plain], plain.id, "atlas", AT).error ?? "", /Only a submission/);
    assert.match(
      revealSubmission(room(), [plain], plain.id, "atlas", AT).error ?? "",
      /Only a submission/,
    );
  });

  it("reveals a sealed submission by its author or the room creator only", () => {
    const target = draft();
    const sealed = sealSubmission([target], target.id, "atlas", AT).messages;
    const fromDraft = revealSubmission(room(), [target], target.id, "atlas", AT);
    assert.match(fromDraft.error ?? "", /cannot be revealed/);
    const byCreator = revealSubmission(room(), sealed, target.id, "joseph", AT);
    assert.equal(byCreator.message?.submission, "revealed");
    assert.equal(byCreator.message?.revealedAt, AT);
    const sealedAgain = sealSubmission([target], target.id, "atlas", AT).messages;
    assert.match(
      revealSubmission(room(), sealedAgain, target.id, "junie", AT).error ?? "",
      /Only the author or the room creator/,
    );
  });
});

describe("visibleMessage (sealed redaction)", () => {
  it("hides a sealed body from other members but not the author or creator", () => {
    const target = room();
    const { message } = post(target, [], {
      author: "atlas",
      body: "Secret finding.",
      submission: true,
    });
    const sealed = sealSubmission(
      [message as CrewMessage],
      (message as CrewMessage).id,
      "atlas",
      AT,
    ).message as CrewMessage;
    assert.equal(visibleMessage(target, sealed, "atlas").body, "Secret finding.");
    assert.equal(visibleMessage(target, sealed, "joseph").body, "Secret finding.");
    const forJunie = visibleMessage(target, sealed, "junie");
    assert.equal(forJunie.body, "");
    assert.equal(forJunie.redacted, true);
    const revealed = revealSubmission(target, [sealed], sealed.id, "atlas", AT)
      .message as CrewMessage;
    assert.equal(visibleMessage(target, revealed, "junie").body, "Secret finding.");
  });

  it("reads drafts and ordinary messages normally for everyone", () => {
    const target = room();
    const { message: draftMessage } = post(target, [], {
      author: "atlas",
      body: "Working text.",
      submission: true,
    });
    assert.equal(
      visibleMessage(target, draftMessage as CrewMessage, "junie").body,
      "Working text.",
    );
    const { message: plain } = post(target, [], { author: "atlas", body: "Hello." });
    assert.equal(visibleMessage(target, plain as CrewMessage, "junie").redacted, undefined);
  });
});

describe("store-backed crew chat", () => {
  let db: Store;
  let directory: string;
  const OWNER = "local-user";

  before(async () => {
    directory = await mkdtemp(join(tmpdir(), "openmuse-crew-chat-"));
    db = await createStore({ dataDir: join(directory, "db") });
  });
  after(async () => {
    await db?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("persists rooms and messages, and resumes from a cursor", async () => {
    const { room: created, error } = await createCrewRoom(db, OWNER, {
      title: "Command",
      members: MEMBERS,
      createdBy: "joseph",
    });
    assert.equal(error, undefined);
    const roomId = (created as CrewRoom).id;
    const first = await postCrewMessage(db, OWNER, roomId, {
      author: "joseph",
      body: "First",
    });
    const second = await postCrewMessage(db, OWNER, roomId, {
      author: "atlas",
      body: "Second",
      threadOf: (first.message as CrewMessage).id,
    });
    assert.equal(first.message?.seq, 1);
    assert.equal(second.message?.seq, 2);

    const all = await readCrewMessages(db, OWNER, roomId, { viewer: "junie" });
    assert.deepEqual(
      all.messages?.map((m) => m.body),
      ["First", "Second"],
    );
    // Reconnect: a client that last saw seq 1 gets exactly the rest.
    const resumed = await readCrewMessages(db, OWNER, roomId, {
      since: 1,
      viewer: "junie",
    });
    assert.deepEqual(
      resumed.messages?.map((m) => m.body),
      ["Second"],
    );

    // A second room's messages never leak into the first.
    const { room: other } = await createCrewRoom(db, OWNER, {
      title: "Side",
      members: ["joseph", "junie"],
      createdBy: "joseph",
    });
    await postCrewMessage(db, OWNER, (other as CrewRoom).id, {
      author: "junie",
      body: "Elsewhere",
    });
    const again = await readCrewMessages(db, OWNER, roomId, { viewer: "junie" });
    assert.equal(again.messages?.length, 2);
  });

  it("assigns unique, gapless seqs under concurrent posts", async () => {
    const { room: created } = await createCrewRoom(db, OWNER, {
      title: "Race",
      members: MEMBERS,
      createdBy: "joseph",
    });
    const roomId = (created as CrewRoom).id;
    const COUNT = 25;
    const results = await Promise.all(
      Array.from({ length: COUNT }, (_, i) =>
        postCrewMessage(db, OWNER, roomId, {
          author: MEMBERS[i % MEMBERS.length],
          body: `Concurrent ${i}`,
        }),
      ),
    );
    for (const result of results) assert.equal(result.error, undefined);
    const expected = Array.from({ length: COUNT }, (_, i) => i + 1);
    const seqs = results.map((r) => (r.message as CrewMessage).seq).sort((a, b) => a - b);
    assert.deepEqual(seqs, expected);
    // Every post stored its own record — no id collisions either.
    assert.equal(new Set(results.map((r) => (r.message as CrewMessage).id)).size, COUNT);
    const roomAfter = await getCrewRoom(db, OWNER, roomId);
    assert.equal(roomAfter?.lastSeq, COUNT);
    // And the reconnect read returns the whole burst in seq order.
    const read = await readCrewMessages(db, OWNER, roomId, { viewer: "joseph" });
    assert.deepEqual(
      read.messages?.map((m) => m.seq),
      expected,
    );
  });

  it("seals and reveals through the store, redacting reads in between", async () => {
    const { room: created } = await createCrewRoom(db, OWNER, {
      title: "Reviews",
      members: MEMBERS,
      createdBy: "joseph",
    });
    const roomId = (created as CrewRoom).id;
    const posted = await postCrewMessage(db, OWNER, roomId, {
      author: "atlas",
      body: "Blind verdict.",
      submission: true,
    });
    const messageId = (posted.message as CrewMessage).id;
    assert.match(
      (await sealCrewSubmission(db, OWNER, roomId, messageId, "junie")).error ?? "",
      /Only the author/,
    );
    const sealed = await sealCrewSubmission(db, OWNER, roomId, messageId, "atlas");
    assert.equal(sealed.message?.submission, "sealed");
    const blind = await readCrewMessages(db, OWNER, roomId, { viewer: "junie" });
    assert.equal(blind.messages?.[0]?.body, "");
    assert.equal(blind.messages?.[0]?.redacted, true);
    const revealed = await revealCrewSubmission(db, OWNER, roomId, messageId, "joseph");
    assert.equal(revealed.message?.submission, "revealed");
    const open = await readCrewMessages(db, OWNER, roomId, { viewer: "junie" });
    assert.equal(open.messages?.[0]?.body, "Blind verdict.");
  });

  it("reports unknown rooms instead of throwing", async () => {
    assert.match(
      (await postCrewMessage(db, OWNER, "nope", { author: "joseph", body: "x" })).error ?? "",
      /No room/,
    );
    assert.match(
      (await readCrewMessages(db, OWNER, "nope", { viewer: "joseph" })).error ?? "",
      /No room/,
    );
  });
});

describe("crew chat API", () => {
  let db: Store;
  let server: Awaited<ReturnType<typeof createApp>>;
  let directory: string;
  let token: string;

  before(async () => {
    directory = await mkdtemp(join(tmpdir(), "openmuse-crew-api-"));
    db = await createStore({ dataDir: join(directory, "db") });
    const config: Config = {
      mode: "sample",
      port: 8787,
      host: "127.0.0.1",
      publicUrl: "http://localhost:8787",
      dataDir: directory,
      agentBackend: "model",
      googleRedirectUri: "http://localhost:8787/api/google/callback",
      allowedOrigins: ["http://localhost:8081"],
    };
    server = await createApp(db, config);
    const session = await server.app.request("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(session.status, 200);
    token = ((await session.json()) as { token: string }).token;
    assert.ok(token);
  });
  after(async () => {
    await server?.agent?.stop();
    await db?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  const call = (path: string, body?: unknown, authed = true) =>
    server.app.request(`/api/agent${path}`, {
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      headers: {
        "Content-Type": "application/json",
        ...(authed ? { Authorization: `Bearer ${token}` } : {}),
      },
    });

  test("requires the owner session", async () => {
    assert.equal((await call("/crew/rooms", undefined, false)).status, 401);
  });

  test("runs a room end to end: post, cursor read, seal, redact, reveal", async () => {
    const roomResponse = await call("/crew/rooms", {
      title: "Command",
      members: MEMBERS,
      createdBy: "joseph",
    });
    assert.equal(roomResponse.status, 201);
    const created = (await roomResponse.json()) as CrewRoom;

    const postResponse = await call(`/crew/rooms/${created.id}/messages`, {
      author: "atlas",
      body: "Blind verdict.",
      submission: true,
    });
    assert.equal(postResponse.status, 201);
    const posted = (await postResponse.json()) as CrewMessage;
    assert.equal(posted.seq, 1);
    assert.deepEqual(posted.audience, ["joseph", "arthur", "junie"]);

    const sealResponse = await call(`/crew/rooms/${created.id}/messages/${posted.id}/seal`, {
      by: "atlas",
    });
    assert.equal(sealResponse.status, 200);

    const blindResponse = await call(`/crew/rooms/${created.id}/messages?as=junie`);
    const blind = (await blindResponse.json()) as { body: string; redacted?: boolean }[];
    assert.equal(blind[0]?.body, "");
    assert.equal(blind[0]?.redacted, true);

    const revealResponse = await call(`/crew/rooms/${created.id}/messages/${posted.id}/reveal`, {
      by: "joseph",
    });
    assert.equal(revealResponse.status, 200);
    const openResponse = await call(`/crew/rooms/${created.id}/messages?since=0&as=junie`);
    const open = (await openResponse.json()) as { body: string }[];
    assert.equal(open[0]?.body, "Blind verdict.");
    const caughtUp = await call(`/crew/rooms/${created.id}/messages?since=1&as=junie`);
    assert.deepEqual(await caughtUp.json(), []);
  });

  test("rejects a post from a non-member with a client error", async () => {
    const roomResponse = await call("/crew/rooms", {
      title: "Small",
      members: ["joseph", "junie"],
      createdBy: "joseph",
    });
    const created = (await roomResponse.json()) as CrewRoom;
    const response = await call(`/crew/rooms/${created.id}/messages`, {
      author: "mallory",
      body: "intrusion",
    });
    assert.equal(response.status, 400);
  });
});
