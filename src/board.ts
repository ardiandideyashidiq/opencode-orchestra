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

export interface BoostRunState {
  runId: string;
  mode: string;
  routing: "solo" | "delegate";
  task: string;
  status: "running" | "completed" | "failed";
  worktreeDirectory?: string;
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

function boostKey(runId: string): string {
  return `boost:run:${runId}`;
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

export const MAX_BOARD_POSTS = 1000;
export const MAX_BOARD_MESSAGE_CHARS = 8000;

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
  return withBoardLock(channelsKey(boardId), async () => {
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
  });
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
  return withBoardLock(channelsKey(boardId), async () => {
    const existing = await listChannels(storage, boardId);
    const target = existing.find((c) => c.name === normalized);
    if (!target) return undefined;
    const subs = new Set(target.subscribers.map(normalizeRecipient));
    if (subscribe) subs.add(memberNorm);
    else subs.delete(memberNorm);
    target.subscribers = Array.from(subs);
    await storage.set(channelsKey(boardId), existing);
    return target;
  });
}

export async function archiveChannel(
  storage: PluginStorage,
  boardId: string,
  name: string,
): Promise<boolean> {
  const normalized = name.trim().replace(/^#+/, "").toLowerCase();
  return withBoardLock(channelsKey(boardId), async () => {
    const existing = await listChannels(storage, boardId);
    const target = existing.find((c) => c.name === normalized);
    if (!target) return false;
    target.archived = true;
    await storage.set(channelsKey(boardId), existing);
    return true;
  });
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

/** Serializes read-modify-write sections per lock key (in-process). */
export async function withBoardLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = boardWriteLocks.get(lockKey) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  boardWriteLocks.set(lockKey, run);
  try {
    return await run;
  } finally {
    if (boardWriteLocks.get(lockKey) === run) {
      boardWriteLocks.delete(lockKey);
    }
  }
}

export async function postToBoard(
  storage: PluginStorage,
  boardId: string,
  entry: Omit<BoardPost, "seq" | "timestamp">,
): Promise<BoardPost> {
  return withBoardLock(boardKey(boardId), async () => {
    if (entry.channel) {
      const chName = entry.channel.trim().replace(/^#+/, "").toLowerCase();
      const channels = await listChannels(storage, boardId);
      const ch = channels.find((c) => c.name === chName);
      if (ch?.archived) {
        throw new Error(`Channel "#${chName}" is archived and no longer accepts new posts.`);
      }
    }
    const existing = await readBoard(storage, boardId, 0);
    if (existing.length >= MAX_BOARD_POSTS) {
      throw new Error(`Board "${boardId}" is full (${MAX_BOARD_POSTS} posts). Archive or clear it before posting more.`);
    }
    const cappedMessage =
      entry.message.length > MAX_BOARD_MESSAGE_CHARS
        ? `${entry.message.slice(0, MAX_BOARD_MESSAGE_CHARS)}\n...(message truncated at ${MAX_BOARD_MESSAGE_CHARS} chars)`
        : entry.message;
    const nextSeq =
      existing.length > 0
        ? Math.max(0, ...existing.map((p) => p.seq)) + 1
        : 1;
    const mentions = parseMentions(cappedMessage);
    const post: BoardPost = {
      seq: nextSeq,
      author: entry.author,
      ...(entry.to ? { to: entry.to } : {}),
      ...(entry.channel ? { channel: entry.channel } : {}),
      ...(mentions.length > 0 ? { mentions } : {}),
      message: cappedMessage,
      timestamp: Date.now(),
    };
    await storage.set(boardKey(boardId), [...existing, post]);
    return post;
  });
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

export function matchesWorkerOrGroup(mention: string, targetId: string): boolean {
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
  // `@#channel` mentions wake subscribed workers (mirrors notifyMentions routing).
  let subscribedChannels = new Set<string>();
  try {
    const channels = await listChannels(storage, boardId);
    subscribedChannels = new Set(
      channels
        .filter((c) => !c.archived && c.subscribers.some((s) => normalizeRecipient(s) === targetId))
        .map((c) => c.name),
    );
  } catch {
    subscribedChannels = new Set<string>();
  }
  const unreadForWorker = allNew.filter((p) => {
    if (normalizeRecipient(p.author) === targetId) return false;
    const normalizedTo = p.to ? normalizeRecipient(p.to) : "";
    const normalizedMentions = Array.isArray(p.mentions)
      ? p.mentions.map(normalizeRecipient)
      : [];
    const channelMentions = parseChannelMentions(p.message);
    const hasChannelTarget = channelMentions.some((ch) => subscribedChannels.has(ch));
    const hasExplicitTarget = Boolean(normalizedTo) || normalizedMentions.length > 0;
    if (!hasExplicitTarget) return hasChannelTarget || !mentionsOnly;
    return (
      hasChannelTarget ||
      Boolean(normalizedTo && matchesWorkerOrGroup(normalizedTo, targetId)) ||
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

export async function saveBoostState(
  storage: PluginStorage,
  runId: string,
  state: BoostRunState,
): Promise<void> {
  await storage.set(boostKey(runId), state);
}
