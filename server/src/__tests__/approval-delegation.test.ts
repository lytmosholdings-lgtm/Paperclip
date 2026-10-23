import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agents, approvals } from "@paperclipai/db";
import { hoistModuleGraph } from "./helpers/hoist-module-graph.js";

const mockApprovalService = vi.hoisted(() => ({
  getById: vi.fn(),
  approve: vi.fn(),
  reject: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(),
}));

const mockIssueApprovalService = vi.hoisted(() => ({
  listIssuesForApproval: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());

function registerModuleMocks() {
  vi.doMock("../services/authorization.js", async (importActual) => ({
    ...await importActual<typeof import("../services/authorization.js")>(),
    canActorReadApproval: async () => true,
  }));
  vi.doMock("../services/index.js", () => ({
    accessService: () => ({ decide: async () => ({ allowed: true }) }),
    approvalService: () => mockApprovalService,
    heartbeatService: () => mockHeartbeatService,
    issueApprovalService: () => mockIssueApprovalService,
    logActivity: mockLogActivity,
    secretService: () => ({ normalizeHireApprovalPayloadForPersistence: vi.fn() }),
  }));
}

const routeModules = hoistModuleGraph(registerModuleMocks, async () => {
  const { errorHandler } = await import("../middleware/index.js");
  const { approvalRoutes } = await import("../routes/approvals.js");
  return { errorHandler, approvalRoutes };
});

type AgentRow = { id: string; role: string; companyId: string };

// Fake database: select() resolves agent rows from `agentRows`, and update() on approvals
// returns the updated approval row. Anything else is not used by these routes.
function createFakeDb(agentRows: AgentRow[]) {
  const updated: Record<string, unknown>[] = [];
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: async () => (table === agents ? agentRows : []),
      }),
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            if (table !== approvals) return [];
            updated.push(values);
            return [{ ...pendingApproval, ...values }];
          },
        }),
      }),
    }),
    updated,
  };
  return db as any;
}

async function createApp(actor: Record<string, unknown>, agentRows: AgentRow[] = []) {
  const { errorHandler, approvalRoutes } = routeModules.value;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = { source: "session", isInstanceAdmin: false, companyIds: ["company-1"], ...actor };
    next();
  });
  app.use("/api", approvalRoutes(createFakeDb(agentRows)));
  app.use(errorHandler);
  return app;
}

const pendingApproval = {
  id: "approval-1",
  companyId: "company-1",
  type: "hire_agent",
  status: "pending",
  payload: {},
  requestedByAgentId: null,
  requestedByUserId: "user-1",
  delegatedToAgentId: null as string | null,
};

const CTO_ID = "11111111-1111-4111-8111-111111111111";
const CTO2_ID = "22222222-2222-4222-8222-222222222222";
const ENG_ID = "33333333-3333-4333-8333-333333333333";
const CEO_ID = "44444444-4444-4444-8444-444444444444";

const boardActor = { type: "board", userId: "user-1" };
const delegateAgent = { type: "agent", agentId: CTO_ID, companyId: "company-1", runId: null, source: "api_key" };

describe("approval delegation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApprovalService.getById.mockReset();
    mockApprovalService.approve.mockReset();
    mockApprovalService.reject.mockReset();
    mockIssueApprovalService.listIssuesForApproval.mockReset();
    mockIssueApprovalService.listIssuesForApproval.mockResolvedValue([]);
    mockHeartbeatService.wakeup.mockReset();
    mockLogActivity.mockReset();
  });

  describe("POST /approvals/:id/delegate", () => {
    it("lets the board delegate to a CTO, CEO or CPO", async () => {
      const agentRows = [{ id: CTO_ID, role: "cto", companyId: "company-1" }];
      mockApprovalService.getById.mockResolvedValue({ ...pendingApproval });
      const app = await createApp(boardActor, agentRows);

      const res = await request(app).post("/api/approvals/approval-1/delegate").send({ agentId: CTO_ID });

      expect(res.status).toBe(200);
      expect(res.body.delegatedToAgentId).toBe(CTO_ID);
      expect(mockLogActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "approval.delegated", actorType: "user" }),
      );
    });

    it("refuses a delegate who is not a leader and points to a recommendation instead", async () => {
      const agentRows = [{ id: ENG_ID, role: "engineer", companyId: "company-1" }];
      mockApprovalService.getById.mockResolvedValue({ ...pendingApproval });
      const app = await createApp(boardActor, agentRows);

      const res = await request(app).post("/api/approvals/approval-1/delegate").send({ agentId: ENG_ID });

      expect(res.status).toBe(422);
      expect(res.body.error).toMatch(/recommendation/);
    });

    it("refuses an agent from another company", async () => {
      const agentRows = [{ id: CTO2_ID, role: "cto", companyId: "company-2" }];
      mockApprovalService.getById.mockResolvedValue({ ...pendingApproval });
      const app = await createApp(boardActor, agentRows);

      const res = await request(app).post("/api/approvals/approval-1/delegate").send({ agentId: CTO2_ID });

      expect(res.status).toBe(422);
    });

    it("refuses to delegate an approval that is no longer pending", async () => {
      mockApprovalService.getById.mockResolvedValue({ ...pendingApproval, status: "approved" });
      const app = await createApp(boardActor, [{ id: CTO_ID, role: "cto", companyId: "company-1" }]);

      const res = await request(app).post("/api/approvals/approval-1/delegate").send({ agentId: CTO_ID });

      expect(res.status).toBe(409);
    });

    it("refuses an agent actor, since only the board delegates", async () => {
      mockApprovalService.getById.mockResolvedValue({ ...pendingApproval });
      const app = await createApp({ type: "agent", agentId: CEO_ID, companyId: "company-1", source: "api_key" });

      const res = await request(app).post("/api/approvals/approval-1/delegate").send({ agentId: CTO_ID });

      expect(res.status).toBe(403);
    });
  });

  describe("approve and reject", () => {
    it("lets the board approve as before, recorded under the user", async () => {
      mockApprovalService.getById.mockResolvedValue({ ...pendingApproval });
      mockApprovalService.approve.mockResolvedValue({ approval: { ...pendingApproval, status: "approved" }, applied: false });
      const app = await createApp(boardActor);

      const res = await request(app).post("/api/approvals/approval-1/approve").send({});

      expect(res.status).toBe(200);
      expect(mockApprovalService.approve).toHaveBeenCalledWith("approval-1", "user-1", undefined);
    });

    it("lets the delegated CTO approve, recorded under the agent", async () => {
      mockApprovalService.getById.mockResolvedValue({ ...pendingApproval, delegatedToAgentId: CTO_ID });
      mockApprovalService.approve.mockResolvedValue({ approval: { ...pendingApproval, status: "approved" }, applied: false });
      const app = await createApp(delegateAgent, [{ id: CTO_ID, role: "cto", companyId: "company-1" }]);

      const res = await request(app).post("/api/approvals/approval-1/approve").send({});

      expect(res.status).toBe(200);
      expect(mockApprovalService.approve).toHaveBeenCalledWith("approval-1", `agent:${CTO_ID}`, undefined);
    });

    it("refuses a different agent even when that agent is a leader", async () => {
      mockApprovalService.getById.mockResolvedValue({ ...pendingApproval, delegatedToAgentId: CEO_ID });
      const app = await createApp(delegateAgent, [{ id: CTO_ID, role: "cto", companyId: "company-1" }]);

      const res = await request(app).post("/api/approvals/approval-1/approve").send({});

      expect(res.status).toBe(403);
      expect(mockApprovalService.approve).not.toHaveBeenCalled();
    });

    it("refuses an approval delegated to an agent who is not a leader", async () => {
      mockApprovalService.getById.mockResolvedValue({ ...pendingApproval, delegatedToAgentId: ENG_ID });
      const app = await createApp(
        { ...delegateAgent, agentId: ENG_ID },
        [{ id: ENG_ID, role: "engineer", companyId: "company-1" }],
      );

      const res = await request(app).post("/api/approvals/approval-1/reject").send({});

      expect(res.status).toBe(403);
      expect(mockApprovalService.reject).not.toHaveBeenCalled();
    });

    it("refuses an agent with no delegation at all", async () => {
      mockApprovalService.getById.mockResolvedValue({ ...pendingApproval, delegatedToAgentId: null });
      const app = await createApp(delegateAgent, [{ id: CTO_ID, role: "cto", companyId: "company-1" }]);

      const res = await request(app).post("/api/approvals/approval-1/approve").send({});

      expect(res.status).toBe(403);
    });
  });
});
