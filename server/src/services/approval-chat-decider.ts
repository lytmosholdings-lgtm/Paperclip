import { and, eq, ne } from "drizzle-orm";
import {
  agents,
  chatDeliveries,
  chatIdentityLinks,
  chatMessageLinks,
  companyMemberships,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import { forbidden, unprocessable } from "../errors.js";

// Lets the Communications Officer decide an approval on a board member's behalf, but only when
// the decision is written in Teams by a linked board member, on a task assigned to the officer,
// and names the approval. The officer's key alone can never decide.
export async function resolveTeamsBoardDecider(
  db: Db,
  input: { approval: { id: string; companyId: string }; sourceCommentId: string; actorAgentId: string },
) {
  const [comment] = await db
    .select({ id: issueComments.id, body: issueComments.body, companyId: issueComments.companyId, issueId: issueComments.issueId })
    .from(issueComments)
    .where(eq(issueComments.id, input.sourceCommentId));
  if (!comment || comment.companyId !== input.approval.companyId) {
    throw forbidden("Source comment is not in this approval's company");
  }

  const [issue] = await db
    .select({ assigneeAgentId: issues.assigneeAgentId })
    .from(issues)
    .where(eq(issues.id, comment.issueId));
  if (!issue || issue.assigneeAgentId !== input.actorAgentId) {
    throw forbidden("The decision must come from a task assigned to you");
  }

  const [link] = await db
    .select({ paperclipUserId: chatIdentityLinks.paperclipUserId })
    .from(chatMessageLinks)
    .innerJoin(chatDeliveries, eq(chatDeliveries.id, chatMessageLinks.deliveryId))
    .innerJoin(
      chatIdentityLinks,
      and(
        eq(chatIdentityLinks.companyId, chatMessageLinks.companyId),
        eq(chatIdentityLinks.endpointId, chatMessageLinks.endpointId),
        eq(chatIdentityLinks.principalId, chatDeliveries.principalId),
        eq(chatIdentityLinks.status, "linked"),
      ),
    )
    .innerJoin(
      companyMemberships,
      and(
        eq(companyMemberships.companyId, chatMessageLinks.companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, chatIdentityLinks.paperclipUserId),
        eq(companyMemberships.status, "active"),
        ne(companyMemberships.membershipRole, "viewer"),
      ),
    )
    .where(
      and(
        eq(chatMessageLinks.commentId, comment.id),
        eq(chatMessageLinks.direction, "inbound"),
        eq(chatMessageLinks.companyId, input.approval.companyId),
      ),
    )
    .limit(1);
  if (!link?.paperclipUserId) {
    throw forbidden("The comment was not written by a linked board member in Teams");
  }

  // Require the message to name the approval, so a decision can't attach to the wrong card.
  const ref = input.approval.id.slice(0, 8);
  if (!comment.body.toLowerCase().includes(ref)) {
    throw unprocessable(`The Teams message must name the approval (reference ${ref})`);
  }

  return { decidedBy: link.paperclipUserId, via: "teams" as const };
}
