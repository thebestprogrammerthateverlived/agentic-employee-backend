import { ConfigService } from "@nestjs/config";

import { EnvConfig } from "../common/config/env.config";
import { SupportAgentService } from "../agent/support-agent/support-agent.service";
import { SupportAgentGraphService } from "../agent/support-agent/support-agent-graph.service";
import { ControlRouterService } from "./control-router.service";

describe("Control number human support routing", () => {
  let router: ControlRouterService;
  let state: Map<string, string>;
  let messages: Array<{ to: string; body: string }>;
  let emails: Array<{ to: string; subject: string; text: string }>;
  let stockRequests: string[];
  let supportRequests: string[];
  let resumeReplies: string[];
  let hasResumeRequest: boolean;
  let business: any;
  let emailFailure: boolean;
  let fetchMock: jest.SpyInstance;

  const ownerPhone = "2348000000001";
  const seedSupportOffer = () => state.set("support:state:business-1", JSON.stringify({
    recentTurns: [{ role: "assistant", content: "Reply NO to talk to a human.", at: "2026-01-01T00:00:00Z" }],
    awaitingHumanConfirm: true,
  }));
  const route = (content: string) => router.route({
    surface: "control",
    ownerPhone,
    messageId: "test-message",
    whatsappMessageId: "test-message",
    messageType: "text",
    content,
  });

  beforeEach(() => {
    state = new Map();
    messages = [];
    emails = [];
    stockRequests = [];
    supportRequests = [];
    resumeReplies = [];
    hasResumeRequest = false;
    emailFailure = false;
    business = {
      id: "business-1", ownerWhatsappVerified: true, businessName: "Test Store",
      ownerName: "Test Owner", ownerEmail: "owner@example.test", ownerPhone,
    };
    const prisma: any = {
      business: {
        findUnique: async () => business,
        findUniqueOrThrow: async () => business,
      },
      conversation: { findFirst: async () => hasResumeRequest ? { id: "paused-1" } : null },
    };
    const redis: any = {
      get: async (key: string) => state.get(key) ?? null,
      set: async (key: string, value: string) => { state.set(key, value); return "OK"; },
      exists: async (key: string) => state.has(key) ? 1 : 0,
      incr: async (key: string) => {
        const next = Number(state.get(key) ?? 0) + 1;
        state.set(key, String(next));
        return next;
      },
      expire: async () => 1,
    };
    const config = new ConfigService<EnvConfig, true>({ FRONTEND_URL: "https://app.example.test" });
    const graph = new SupportAgentGraphService(
      config, prisma, redis,
      { sendMail: async (payload: any) => {
        if (emailFailure) throw new Error("Synthetic mail failure");
        emails.push(payload);
      } } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any,
      { send: async () => [] } as any,
    );
    jest.spyOn(graph, "run").mockImplementation(async (input) => {
      supportRequests.push(input.message);
      return { reply: "Support troubleshooting reply", topic: "SUPPORT", toolCallsMade: 0, escalated: false };
    });
    const support = new SupportAgentService(prisma, redis, graph);
    const sender: any = {
      getControlContext: () => ({ phoneNumberId: "control-test", token: "synthetic" }),
      sendMessageRateLimited: async (_phoneNumberId: string, to: string, payload: any) => {
        messages.push({ to, body: payload.body });
        return { messageId: "outbound-test" };
      },
    };
    router = new ControlRouterService(
      prisma, redis, config, sender,
      { handleControlMessage: async (_businessId: string, _phone: string, content: string) => {
        stockRequests.push(content);
        return "Stock review handled";
      } } as any,
      support,
      { processOwnerResumeReply: async (_businessId: string, _phone: string, content: string) => {
        resumeReplies.push(content);
        return { matched: true, decision: { decision: "KEEP_PAUSED" } };
      } } as any,
    );
    fetchMock = jest.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("Unexpected network request in offline policy test");
    });
  });

  afterEach(() => {
    expect(fetchMock).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it("delivers a human escalation when NO answers the support offer", async () => {
    seedSupportOffer();
    await route("NO");
    expect(emails).toHaveLength(1);
    expect(emails[0].text).toContain("Business: Test Store (id: business-1)");
    expect(messages[0]).toMatchObject({ to: ownerPhone, body: expect.stringContaining("support team will reach out") });
    expect(stockRequests).toEqual([]);
    expect(supportRequests).toEqual([]);
    expect(JSON.parse(state.get("support:state:business-1")!).awaitingHumanConfirm).toBe(false);
  });

  it.each(["human", "/human", "I want a human", "Please let me talk to a real person"])(
    "delivers an explicit human request before keyword routing: %s", async (request) => {
      await route(request);
      expect(emails).toHaveLength(1);
      expect(stockRequests).toEqual([]);
      expect(supportRequests).toEqual([]);
    },
  );

  it("honors an explicit human request without changing a pending stock review", async () => {
    state.set("agent:stock:state:business-1", "pending review");
    await route("I want a human");
    expect(emails).toHaveLength(1);
    expect(stockRequests).toEqual([]);
    expect(state.get("agent:stock:state:business-1")).toBe("pending review");
  });

  it("keeps stock-review NO as a stock confirmation even after a support offer", async () => {
    seedSupportOffer();
    state.set("agent:stock:state:business-1", "pending review");
    await route("NO");
    expect(stockRequests).toEqual(["NO"]);
    expect(emails).toEqual([]);
  });

  it("keeps resume-prompt NO as a resume decision even after a support offer", async () => {
    seedSupportOffer();
    hasResumeRequest = true;
    await route("NO");
    expect(resumeReplies).toEqual(["NO"]);
    expect(emails).toEqual([]);
    expect(messages[0].body).toContain("agent will stay paused");
  });

  it("does not turn an unrelated NO into a human escalation", async () => {
    await route("NO");
    expect(emails).toEqual([]);
    expect(stockRequests).toEqual(["NO"]);
  });

  it("continues legitimate AI-agent troubleshooting after an offered human handoff", async () => {
    seedSupportOffer();
    await route("My AI agent is not working");
    expect(emails).toEqual([]);
    expect(supportRequests).toEqual(["My AI agent is not working"]);
    expect(messages[0].body).toBe("Support troubleshooting reply");
  });

  it("returns a direct contact when escalation delivery fails", async () => {
    emailFailure = true;
    await route("human");
    expect(messages[0].body).toContain("Please email customercare@agentic-employee.org directly");
    expect(emails).toEqual([]);
  });

  it("keeps the daily escalation cap and provides a direct contact", async () => {
    state.set(`support:escalation:business-1:${new Date().toISOString().slice(0, 10)}:count`, "3");
    await route("human");
    expect(messages[0].body).toContain("daily limit");
    expect(messages[0].body).toContain("customercare@agentic-employee.org");
    expect(emails).toEqual([]);
  });

  it.each(["unverified", "stranger"])("keeps %s senders outside owner support", async (kind) => {
    business = kind === "stranger" ? null : { ...business, ownerWhatsappVerified: false };
    await route("human");
    expect(emails).toEqual([]);
    expect(stockRequests).toEqual([]);
    expect(supportRequests).toEqual([]);
    expect(messages[0].body).toContain(kind === "stranger" ? "not signed up" : "verification is not complete");
  });
});
