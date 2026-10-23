import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  chatDeliveries,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  chatMessageLinks,
  companies,
  companyMemberships,
  createDb,
  issueComments,
  issues,
  approvals,
  chatConversations,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { resolveTeamsBoardDecider } from "../services/approval-chat-decider.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("resolveTeamsBoardDecider", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-approval-chat-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(chatMessageLinks);
    await db.delete(chatDeliveries);
    await db.delete(chatIdentityLinks);
    await db.delete(chatConversations);
    await db.delete(chatExternalPrincipals);
    await db.delete(chatEndpoints);
    await db.delete(toolConnections);
    await db.delete(toolApplications);
    await db.delete(issueComments);
    await db.delete(approvals);
    await db.delete(issues);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  // Builds a company with a Teams-linked board member writing an inbound comment on a task
  // assigned to the officer, plus an approval whose reference is in that comment.
  async function seed(overrides: {
    membershipRole?: string;
    identityStatus?: string;
    assignOfficer?: boolean;
    commentBody?: string;
    inbound?: boolean;
  } = {}) {
    const company = await db.insert(companies).values({
      name: `Chat decider ${randomUUID()}`,
      issuePrefix: `CD${randomUUID().slice(0, 6).toUpperCase()}`,
    }).returning().then((rows) => rows[0]!);
    const officer = await db.insert(agents).values({
      companyId: company.id,
      name: "Paul Jones",
      role: "general",
      adapterType: "claude_local",
      adapterConfig: {},
    }).returning().then((rows) => rows[0]!);
    const other = await db.insert(agents).values({
      companyId: company.id,
      name: "Someone else",
      role: "engineer",
      adapterType: "claude_local",
      adapterConfig: {},
    }).returning().then((rows) => rows[0]!);
    const userId = `user-${randomUUID()}`;
    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: overrides.membershipRole ?? "owner",
    });
    const application = await db.insert(toolApplications).values({
      companyId: company.id,
      name: "Microsoft Teams",
      type: "chat",
    }).returning().then((rows) => rows[0]!);
    const connection = await db.insert(toolConnections).values({
      companyId: company.id,
      applicationId: application.id,
      name: "Teams",
      uid: `teams-${randomUUID()}`,
      transport: "chat_sdk",
      connectionPurpose: "channel",
    }).returning().then((rows) => rows[0]!);
    const endpoint = await db.insert(chatEndpoints).values({
      companyId: company.id,
      connectionId: connection.id,
      provider: "microsoft-teams",
      publicId: `pub-${randomUUID()}`,
      assignedAgentId: officer.id,
    }).returning().then((rows) => rows[0]!);
    const principal = await db.insert(chatExternalPrincipals).values({
      companyId: company.id,
      provider: "microsoft-teams",
      providerAccountId: "tenant",
      externalId: `aad-${randomUUID()}`,
      kind: "user",
      displayName: "Board member",
    }).returning().then((rows) => rows[0]!);
    await db.insert(chatIdentityLinks).values({
      companyId: company.id,
      endpointId: endpoint.id,
      principalId: principal.id,
      paperclipUserId: userId,
      status: overrides.identityStatus ?? "linked",
    });
    const task = await db.insert(issues).values({
      companyId: company.id,
      title: "Teams officer",
      status: "todo",
      priority: "medium",
      assigneeAgentId: overrides.assignOfficer === false ? other.id : officer.id,
      issueNumber: 1,
      identifier: `CD-${randomUUID().slice(0, 4)}`,
    }).returning().then((rows) => rows[0]!);
    const approval = await db.insert(approvals).values({
      companyId: company.id,
      type: "hire_agent",
      status: "pending",
      payload: {},
      requestedByUserId: userId,
    }).returning().then((rows) => rows[0]!);
    const comment = await db.insert(issueComments).values({
      companyId: company.id,
      issueId: task.id,
      authorUserId: userId,
      body: overrides.commentBody ?? `approved ${approval.id.slice(0, 8)}`,
    }).returning().then((rows) => rows[0]!);
    const conversation = await db.insert(chatConversations).values({
      companyId: company.id,
      endpointId: endpoint.id,
      issueId: task.id,
      externalConversationId: `conv-${randomUUID()}`,
      externalLabel: "Paperclip HQ",
    }).returning().then((rows) => rows[0]!);
    if (overrides.inbound !== false) {
      const delivery = await db.insert(chatDeliveries).values({
        companyId: company.id,
        endpointId: endpoint.id,
        conversationId: conversation.id,
        principalId: principal.id,
        providerEventId: `evt-${randomUUID()}`,
        deduplicationKey: `dup-${randomUUID()}`,
        eventKind: "message",
        normalizedEvent: {},
      }).returning().then((rows) => rows[0]!);
      await db.insert(chatMessageLinks).values({
        companyId: company.id,
        endpointId: endpoint.id,
        conversationId: conversation.id,
        deliveryId: delivery.id,
        commentId: comment.id,
        providerMessageId: `msg-${randomUUID()}`,
        direction: "inbound",
      });
    }
    return { company, officer, approval, comment };
  }

  it("returns the linked board member for a Teams message that names the approval", async () => {
    const { company, officer, approval, comment } = await seed();

    const decided = await resolveTeamsBoardDecider(db, {
      approval: { id: approval.id, companyId: company.id },
      sourceCommentId: comment.id,
      actorAgentId: officer.id,
    });

    expect(decided.via).toBe("teams");
    expect(decided.decidedBy).toMatch(/^user-/);
  });

  it("refuses a comment that is not linked to a Teams board member", async () => {
    const { company, officer, approval, comment } = await seed({ identityStatus: "revoked" });

    await expect(resolveTeamsBoardDecider(db, {
      approval: { id: approval.id, companyId: company.id },
      sourceCommentId: comment.id,
      actorAgentId: officer.id,
    })).rejects.toMatchObject({ status: 403 });
  });

  it("refuses a linked member who is only a viewer", async () => {
    const { company, officer, approval, comment } = await seed({ membershipRole: "viewer" });

    await expect(resolveTeamsBoardDecider(db, {
      approval: { id: approval.id, companyId: company.id },
      sourceCommentId: comment.id,
      actorAgentId: officer.id,
    })).rejects.toMatchObject({ status: 403 });
  });

  it("refuses a comment that did not arrive from Teams", async () => {
    const { company, officer, approval, comment } = await seed({ inbound: false });

    await expect(resolveTeamsBoardDecider(db, {
      approval: { id: approval.id, companyId: company.id },
      sourceCommentId: comment.id,
      actorAgentId: officer.id,
    })).rejects.toMatchObject({ status: 403 });
  });

  it("refuses a comment on a task not assigned to the acting agent", async () => {
    const { company, officer, approval, comment } = await seed({ assignOfficer: false });

    await expect(resolveTeamsBoardDecider(db, {
      approval: { id: approval.id, companyId: company.id },
      sourceCommentId: comment.id,
      actorAgentId: officer.id,
    })).rejects.toMatchObject({ status: 403 });
  });

  it("refuses a message that does not name the approval", async () => {
    const { company, officer, approval, comment } = await seed({ commentBody: "approved" });

    await expect(resolveTeamsBoardDecider(db, {
      approval: { id: approval.id, companyId: company.id },
      sourceCommentId: comment.id,
      actorAgentId: officer.id,
    })).rejects.toMatchObject({ status: 422 });
  });
});
