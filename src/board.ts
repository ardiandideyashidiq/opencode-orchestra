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

export interface BoardChannel {
  name: string;
  topic?: string;
  creator: string;
  subscribers: string[];
  archived: boolean;
  createdAt: number;
}

export function parseChannelMentions(message: string): string[] {
  const matches = message.matchAll(/(?:^|[^a-zA-Z0-9_/])@#([a-zA-Z0-9_-]+)(?![/\w-])/g);
  const found = new Set<string>();
  for (const m of matches) {
    if (m[1] && m[1].toLowerCase() !== "main") found.add(m[1].toLowerCase());
  }
  return Array.from(found);
}

function channelsKey(boardId: string): string {
  return `swarm:channels:${boardId}`;
}

export async function listChannels(
  storage: PluginStorage,
  boardId: string,
): Promise<BoardChannel[]> {
  const raw = await storage.get(channelsKey(boardId));
  return Array.isArray(raw) ? (raw as BoardChannel[]) : [];
}

export async function createChannel(
  storage: PluginStorage,
  boardId: string,
  name: string,
  creator: string,
  topic?: string,
  subscribers: string[] = [],
): Promise<BoardChannel> {
  const normalized = name.trim().replace(/^#+/, "").toLowerCase();
  if (!normalized || normalized === "main") {
    throw new Error(`Invalid channel name "${name}".`);
  }
  const existing = await listChannels(storage, boardId);
  const found = existing.find((c) => c.name === normalized);
  if (found) return found;
  const channel: BoardChannel = {
    name: normalized,
    ...(topic ? { topic } : {}),
    creator: normalizeRecipient(creator),
    subscribers: Array.from(new Set([normalizeRecipient(creator), ...subscribers.map(normalizeRecipient)])),
    archived: false,
    createdAt: Date.now(),
  };
  await storage.set(channelsKey(boardId), [...existing, channel]);
  return channel;
}

export async function updateChannelSubscription(
  storage: PluginStorage,
  boardId: string,
  name: string,
  member: string,
  subscribe: boolean,
): Promise<BoardChannel | undefined> {
  const normalized = name.trim().replace(/^#+/, "").toLowerCase();
  const memberNorm = normalizeRecipient(member);
  const existing = await listChannels(storage, boardId);
  const target = existing.find((c) => c.name === normalized);
  if (!target) return undefined;
  const subs = new Set(target.subscribers.map(normalizeRecipient));
  if (subscribe) subs.add(memberNorm);
  else subs.delete(memberNorm);
  target.subscribers = Array.from(subs);
  await storage.set(channelsKey(boardId), existing);
  return target;
}

export async function archiveChannel(
  storage: PluginStorage,
  boardId: string,
  name: string,
): Promise<boolean> {
  const normalized = name.trim().replace(/^#+/, "").toLowerCase();
  const existing = await listChannels(storage, boardId);
  const target = existing.find((c) => c.name === normalized);
  if (!target) return false;
  target.archived = true;
  await storage.set(channelsKey(boardId), existing);
  return true;
}

export async function readBoard(
  storage: PluginStorage,
  boardId: string,
  afterSeq = 0,
  channel?: string,
  limit?: number,
): Promise<BoardPost[]> {
  const raw = await storage.get(boardKey(boardId));
  if (!Array.isArray(raw)) return [];
  const filtered = (raw as BoardPost[]).filter(
    (p) =>
      typeof p?.seq === "number" &&
      p.seq > afterSeq &&
      (!channel || channel === "*" || (p.channel ?? "main") === channel),
  );
  return typeof limit === "number" && limit > 0 ? filtered.slice(0, limit) : filtered;
}

const boardWriteLocks = new Map<string, Promise<unknown>>();

export async function postToBoard(
  storage: PluginStorage,
  boardId: string,
  entry: Omit<BoardPost, "seq" | "timestamp">,
): Promise<BoardPost> {
  const prev = boardWriteLocks.get(boardId) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(async () => {
    if (entry.channel) {
      const chName = entry.channel.trim().replace(/^#+/, "").toLowerCase();
      const channels = await listChannels(storage, boardId);
      const ch = channels.find((c) => c.name === chName);
      if (ch?.archived) {
        throw new Error(`Channel "#${chName}" is archived and no longer accepts new posts.`);
      }
    }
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
    new Set(posts.map((p) => p.channel ?? "main")),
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

function matchesWorkerOrGroup(mention: string, targetId: string): boolean {
  if (mention === "all" || mention === targetId) return true;
  // Numbered group @prefix routing: @worker matches worker-1, worker-2, ...
  if (targetId.startsWith(`${mention}-`) && /^\d+$/.test(targetId.slice(mention.length + 1))) {
    return true;
  }
  return false;
}

export async function checkPeerWait(
  storage: PluginStorage,
  boardId: string,
  workerId: string,
  afterSeq = 0,
  channel?: string,
  mentionsOnly = false,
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
    if (!hasExplicitTarget) return !mentionsOnly;
    return (
      (normalizedTo && matchesWorkerOrGroup(normalizedTo, targetId)) ||
      normalizedMentions.some((m) => matchesWorkerOrGroup(m, targetId))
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
