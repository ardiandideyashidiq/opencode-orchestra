export interface PluginStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface BoardPost {
  seq: number;
  author: string;
  to?: string;
  message: string;
  timestamp: number;
}

export interface TeamworkRunState {
  runId: string;
  mode: string;
  task: string;
  status: "running" | "completed" | "failed";
  milestones: Array<{
    name: string;
    status: "pending" | "in_progress" | "done" | "failed";
    summary?: string;
  }>;
  updatedAt: number;
}

function boardKey(boardId: string): string {
  return `swarm:board:${boardId}`;
}

function teamworkKey(runId: string): string {
  return `teamwork:run:${runId}`;
}

export async function readBoard(
  storage: PluginStorage,
  boardId: string,
  afterSeq = 0,
): Promise<BoardPost[]> {
  const raw = await storage.get(boardKey(boardId));
  if (!Array.isArray(raw)) return [];
  return (raw as BoardPost[]).filter(
    (p) => typeof p?.seq === "number" && p.seq > afterSeq,
  );
}

const boardWriteLocks = new Map<string, Promise<unknown>>();

export async function postToBoard(
  storage: PluginStorage,
  boardId: string,
  entry: Omit<BoardPost, "seq" | "timestamp">,
): Promise<BoardPost> {
  const prev = boardWriteLocks.get(boardId) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(async () => {
    const existing = await readBoard(storage, boardId, 0);
    const nextSeq =
      existing.length > 0
        ? Math.max(0, ...existing.map((p) => p.seq)) + 1
        : 1;
    const post: BoardPost = {
      seq: nextSeq,
      author: entry.author,
      ...(entry.to ? { to: entry.to } : {}),
      message: entry.message,
      timestamp: Date.now(),
    };
    await storage.set(boardKey(boardId), [...existing, post]);
    return post;
  });

  boardWriteLocks.set(boardId, run);
  try {
    return await run;
  } finally {
    if (boardWriteLocks.get(boardId) === run) {
      boardWriteLocks.delete(boardId);
    }
  }
}

export interface BoardHead {
  boardId: string;
  latestSeq: number;
  totalPosts: number;
  authors: string[];
  lastUpdatedAt?: number;
}

export async function getBoardHead(
  storage: PluginStorage,
  boardId: string,
): Promise<BoardHead> {
  const posts = await readBoard(storage, boardId, 0);
  const latestSeq =
    posts.length > 0 ? Math.max(0, ...posts.map((p) => p.seq)) : 0;
  const authors = Array.from(new Set(posts.map((p) => p.author)));
  const lastUpdatedAt =
    posts.length > 0 ? posts[posts.length - 1]?.timestamp : undefined;
  return {
    boardId,
    latestSeq,
    totalPosts: posts.length,
    authors,
    ...(lastUpdatedAt !== undefined ? { lastUpdatedAt } : {}),
  };
}

export interface PeerWaitStatus {
  boardId: string;
  workerId: string;
  latestSeq: number;
  unreadForWorker: BoardPost[];
  hasUnreadPeerActivity: boolean;
}

export async function checkPeerWait(
  storage: PluginStorage,
  boardId: string,
  workerId: string,
  afterSeq = 0,
): Promise<PeerWaitStatus> {
  const allNew = await readBoard(storage, boardId, afterSeq);
  const latestSeq =
    allNew.length > 0 ? Math.max(afterSeq, ...allNew.map((p) => p.seq)) : afterSeq;
  const unreadForWorker = allNew.filter(
    (p) =>
      p.author !== workerId &&
      (!p.to || p.to === "all" || p.to === workerId),
  );
  return {
    boardId,
    workerId,
    latestSeq,
    unreadForWorker,
    hasUnreadPeerActivity: unreadForWorker.length > 0,
  };
}

export async function saveTeamworkState(
  storage: PluginStorage,
  runId: string,
  state: TeamworkRunState,
): Promise<void> {
  await storage.set(teamworkKey(runId), state);
}
