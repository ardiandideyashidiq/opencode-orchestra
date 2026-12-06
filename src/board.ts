export interface PluginStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface BoardPost {
  seq: number;
  author: string;
  to?: string;
  channel?: string;
  mentions?: string[];
  message: string;
  timestamp: number;
}

function normalizeRecipient(value: string): string {
  return value.trim().replace(/^@+/, "").toLowerCase();
}

export function parseMentions(message: string): string[] {
  const matches = message.matchAll(/(?:^|[^a-zA-Z0-9_/])@([a-zA-Z0-9_-]+)(?![/\w-])/g);
  const found = new Set<string>();
  for (const m of matches) {
    if (m[1]) found.add(m[1]);
  }
  return Array.from(found);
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
  channel?: string,
): Promise<BoardPost[]> {
  const raw = await storage.get(boardKey(boardId));
  if (!Array.isArray(raw)) return [];
  return (raw as BoardPost[]).filter(
    (p) =>
      typeof p?.seq === "number" &&
      p.seq > afterSeq &&
      (!channel || (p.channel ?? "general") === channel),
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
    const mentions = parseMentions(entry.message);
    const post: BoardPost = {
      seq: nextSeq,
      author: entry.author,
      ...(entry.to ? { to: entry.to } : {}),
      ...(entry.channel ? { channel: entry.channel } : {}),
      ...(mentions.length > 0 ? { mentions } : {}),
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
  channels: string[];
  lastUpdatedAt?: number;
}

export async function readBoardBySeqs(
  storage: PluginStorage,
  boardId: string,
  seqs: readonly number[],
): Promise<BoardPost[]> {
  if (seqs.length === 0) return [];
  const wanted = new Set(seqs);
  const all = await readBoard(storage, boardId, 0);
  return all.filter((p) => wanted.has(p.seq));
}

export async function getBoardHead(
  storage: PluginStorage,
  boardId: string,
): Promise<BoardHead> {
  const posts = await readBoard(storage, boardId, 0);
  const latestSeq =
    posts.length > 0 ? Math.max(0, ...posts.map((p) => p.seq)) : 0;
  const authors = Array.from(new Set(posts.map((p) => p.author)));
  const channels = Array.from(
    new Set(posts.map((p) => p.channel ?? "general")),
  );
  const lastUpdatedAt =
    posts.length > 0 ? posts[posts.length - 1]?.timestamp : undefined;
  return {
    boardId,
    latestSeq,
    totalPosts: posts.length,
    authors,
    channels,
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
  channel?: string,
): Promise<PeerWaitStatus> {
  const allNew = await readBoard(storage, boardId, afterSeq, channel);
  const latestSeq =
    allNew.length > 0 ? Math.max(afterSeq, ...allNew.map((p) => p.seq)) : afterSeq;
  const targetId = normalizeRecipient(workerId);
  const unreadForWorker = allNew.filter((p) => {
    if (normalizeRecipient(p.author) === targetId) return false;
    const normalizedTo = p.to ? normalizeRecipient(p.to) : "";
    const normalizedMentions = Array.isArray(p.mentions)
      ? p.mentions.map(normalizeRecipient)
      : [];
    const hasExplicitTarget = Boolean(normalizedTo) || normalizedMentions.length > 0;
    if (!hasExplicitTarget) return true;
    return (
      normalizedTo === "all" ||
      normalizedTo === targetId ||
      normalizedMentions.includes(targetId) ||
      normalizedMentions.includes("all")
    );
  });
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
