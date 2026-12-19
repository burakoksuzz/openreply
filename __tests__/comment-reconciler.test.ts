/**
 * Comment reconciliation — ad copies of a boosted post.
 *
 * Comments left on an ad carry the ad's own media id, so the sweep has to look
 * at those media too or a webhook Meta never delivers is lost for good.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, queueAdd, readComments } = vi.hoisted(() => ({
  mockPrisma: {
    $queryRaw: vi.fn(),
    automation: { findMany: vi.fn(), count: vi.fn() },
    dmLog: { findMany: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  queueAdd: vi.fn(),
  readComments: vi.fn(),
}));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: queueAdd }),
}));
vi.mock("@/lib/instagram/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instagram/provider")>()),
  createInstagramContext: async () => ({
    provider: "META",
    accessToken: "local-test",
  }),
  getRecentMediaComments: readComments,
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

import {
  adMediaFor,
  invalidateSweepPlan,
  loadSweepPlan,
  reconcileComments,
  resetSweepState,
} from "../lib/polling/comment-reconciler";

const POST = "18023946917554990";
const AD = "17899788633163100";

describe("adMediaFor", () => {
  beforeEach(() => {
    mockPrisma.$queryRaw.mockReset();
  });

  it("returns the ad media ids seen for the post", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([{ mediaId: AD }]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("never returns the post itself, so it is not swept twice", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      { mediaId: AD },
      { mediaId: POST },
    ]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("drops rows without a media id", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      { mediaId: null },
      { mediaId: AD },
    ]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("returns nothing when the post was never boosted", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([]);
    await expect(adMediaFor(POST)).resolves.toEqual([]);
  });

  it("swallows a query failure, leaving the post itself still swept", async () => {
    mockPrisma.$queryRaw.mockRejectedValue(new Error("connection lost"));
    await expect(adMediaFor(POST)).resolves.toEqual([]);
  });
});

describe("comment polling does not recreate unsafe sends", () => {
  beforeEach(() => {
    resetSweepState();
    queueAdd.mockReset();
    mockPrisma.automation.count.mockResolvedValue(0);
    mockPrisma.operationalEvent.create.mockResolvedValue({});
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        id: "campaign",
        name: "Campaign",
        workspaceId: "workspace",
        postId: POST,
        matchAnyWord: false,
        keywords: ["AI"],
        publicReplyEnabled: true,
        instagramAccount: {
          id: "connection",
          instagramId: "owner",
          provider: "META",
          accessToken: "test",
        },
      },
    ]);
    readComments.mockResolvedValue([
      {
        id: "old",
        text: "AI",
        from: { id: "reader" },
        timestamp: new Date().toISOString(),
      },
      {
        id: "new",
        text: "AI",
        from: { id: "another-reader" },
        timestamp: new Date().toISOString(),
      },
    ]);
  });
  it.each([
    { status: "FAILED", attempts: 1, dmDeliveryUnconfirmed: true },
    { status: "FAILED", attempts: 3, dmDeliveryUnconfirmed: false },
    {
      status: "FAILED",
      attempts: 1,
      errorMessage: "MetaApiError 1: An unknown error has occurred.",
    },
    { status: "PENDING", attempts: 1, dmDeliveryUnconfirmed: true },
  ])(
    "leaves an unsafe old comment alone while continuing new comments: %j",
    async (state) => {
      mockPrisma.dmLog.findMany.mockResolvedValue([
        { commentId: "old", publicReplySentAt: new Date(), ...state },
      ]);
      await reconcileComments();
      await reconcileComments();
      expect(queueAdd).toHaveBeenCalledTimes(2);
      for (const [, data] of queueAdd.mock.calls)
        expect(data.commentId).toBe("new");
    },
  );
});

describe("the sweep lets the database sleep between plan reloads", () => {
  const campaign = {
    id: "campaign",
    name: "Campaign",
    workspaceId: "workspace",
    postId: POST,
    matchAnyWord: false,
    keywords: ["KALKAN"],
    publicReplyEnabled: true,
    instagramAccount: {
      id: "connection",
      instagramId: "owner",
      provider: "META",
      accessToken: "test",
    },
  };

  beforeEach(() => {
    resetSweepState();
    queueAdd.mockReset();
    mockPrisma.automation.findMany.mockReset().mockResolvedValue([campaign]);
    mockPrisma.automation.count.mockReset().mockResolvedValue(0);
    mockPrisma.$queryRaw.mockReset().mockResolvedValue([]);
    mockPrisma.dmLog.findMany.mockReset().mockResolvedValue([]);
    mockPrisma.operationalEvent.create.mockReset().mockResolvedValue({});
    readComments.mockReset();
  });

  it("does not touch the database when nothing new needs an answer", async () => {
    readComments.mockResolvedValue([
      {
        id: "answered",
        text: "KALKAN",
        from: { id: "reader" },
        timestamp: new Date().toISOString(),
        replies: { data: [{ from: { id: "owner" } }] },
      },
      {
        id: "other",
        text: "harika video",
        from: { id: "reader-2" },
        timestamp: new Date().toISOString(),
      },
    ]);

    await reconcileComments();
    const afterFirst = {
      findMany: mockPrisma.automation.findMany.mock.calls.length,
      count: mockPrisma.automation.count.mock.calls.length,
      raw: mockPrisma.$queryRaw.mock.calls.length,
    };
    await reconcileComments();
    await reconcileComments();

    expect(mockPrisma.automation.findMany).toHaveBeenCalledTimes(afterFirst.findMany);
    expect(mockPrisma.automation.count).toHaveBeenCalledTimes(afterFirst.count);
    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(afterFirst.raw);
    expect(mockPrisma.dmLog.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.operationalEvent.create).not.toHaveBeenCalled();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("looks a handled comment up once, not on every sweep", async () => {
    readComments.mockResolvedValue([
      {
        id: "handled",
        text: "KALKAN",
        from: { id: "reader" },
        timestamp: new Date().toISOString(),
      },
    ]);
    mockPrisma.dmLog.findMany.mockResolvedValue([
      {
        commentId: "handled",
        status: "SENT",
        attempts: 1,
        dmDeliveryUnconfirmed: false,
        publicReplySentAt: new Date(),
        publicReplyDeliveryUnconfirmed: false,
      },
    ]);

    await reconcileComments();
    await reconcileComments();

    expect(mockPrisma.dmLog.findMany).toHaveBeenCalledTimes(1);
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("still enqueues a new matching comment from the cached plan", async () => {
    readComments.mockResolvedValue([]);
    await reconcileComments();
    readComments.mockResolvedValue([
      {
        id: "fresh",
        text: "KALKAN",
        from: { id: "reader" },
        timestamp: new Date().toISOString(),
      },
    ]);
    await reconcileComments();

    expect(mockPrisma.automation.findMany).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd.mock.calls[0][1].commentId).toBe("fresh");
  });

  it("reloads the plan once it is older than the TTL, or when invalidated", async () => {
    const now = Date.now();
    await loadSweepPlan(now);
    await loadSweepPlan(now + 60_000);
    expect(mockPrisma.automation.findMany).toHaveBeenCalledTimes(1);

    await loadSweepPlan(now + 60 * 60_000);
    expect(mockPrisma.automation.findMany).toHaveBeenCalledTimes(2);

    invalidateSweepPlan();
    await loadSweepPlan(now + 60 * 60_000 + 1);
    expect(mockPrisma.automation.findMany).toHaveBeenCalledTimes(3);
  });

  it("does not cache a failed load", async () => {
    mockPrisma.automation.findMany.mockRejectedValueOnce(new Error("quota"));
    await expect(reconcileComments()).rejects.toThrow("quota");
    readComments.mockResolvedValue([]);
    await reconcileComments();
    expect(mockPrisma.automation.findMany).toHaveBeenCalledTimes(2);
  });
});
