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
  replyTo?: number;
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
      ...(typeof entry.replyTo === "number" && entry.replyTo > 0 ? { replyTo: entry.replyTo } : {}),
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
  let replyAuthorBySeq: Map<number, string> | undefined;
  if (allNew.some((p) => typeof p.replyTo === "number")) {
    const allPosts = await readBoard(storage, boardId, 0).catch(() => [] as BoardPost[]);
    replyAuthorBySeq = new Map(allPosts.map((p) => [p.seq, normalizeRecipient(p.author)]));
  }
  const unreadForWorker = allNew.filter((p) => {
    if (normalizeRecipient(p.author) === targetId) return false;
    const normalizedTo = p.to ? normalizeRecipient(p.to) : "";
    const normalizedMentions = Array.isArray(p.mentions)
      ? p.mentions.map(normalizeRecipient)
      : [];
    const channelMentions = parseChannelMentions(p.message);
    const hasChannelTarget = channelMentions.some((ch) => subscribedChannels.has(ch));
    const isReplyToWorker =
      typeof p.replyTo === "number" && replyAuthorBySeq?.get(p.replyTo) === targetId;
    const hasExplicitTarget = Boolean(normalizedTo) || normalizedMentions.length > 0;
    if (!hasExplicitTarget) return hasChannelTarget || isReplyToWorker || !mentionsOnly;
    return (
      hasChannelTarget ||
      isReplyToWorker ||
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

export type SwarmTaskStatus = "pending" | "in_progress" | "done" | "failed" | "blocked";

export interface SwarmTask {
  id: string;
  title: string;
  assignee?: string;
  status: SwarmTaskStatus;
  summary?: string;
  updatedAt: number;
}

export interface SwarmBoardState {
  boardId: string;
  goal?: string;
  tasks: SwarmTask[];
  updatedAt: number;
}

function swarmStateKey(boardId: string): string {
  return `swarm:state:${boardId}`;
}

export async function getSwarmBoardState(
  storage: PluginStorage,
  boardId: string,
): Promise<SwarmBoardState | undefined> {
  const raw = await storage.get(swarmStateKey(boardId));
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Partial<SwarmBoardState>;
  return {
    boardId,
    ...(typeof obj.goal === "string" ? { goal: obj.goal } : {}),
    tasks: Array.isArray(obj.tasks) ? (obj.tasks as SwarmTask[]) : [],
    updatedAt: typeof obj.updatedAt === "number" ? obj.updatedAt : Date.now(),
  };
}

export async function setSwarmGoal(
  storage: PluginStorage,
  boardId: string,
  goal: string,
): Promise<SwarmBoardState> {
  return withBoardLock(swarmStateKey(boardId), async () => {
    const existing = await getSwarmBoardState(storage, boardId);
    const next: SwarmBoardState = {
      boardId,
      goal: goal.trim(),
      tasks: existing?.tasks ?? [],
      updatedAt: Date.now(),
    };
    await storage.set(swarmStateKey(boardId), next);
    return next;
  });
}

export async function upsertSwarmTask(
  storage: PluginStorage,
  boardId: string,
  input: {
    id: string;
    title?: string;
    assignee?: string;
    status?: SwarmTaskStatus;
    summary?: string;
  },
): Promise<SwarmTask> {
  const taskId = input.id.trim();
  if (!taskId) {
    throw new Error("Task id is required.");
  }
  return withBoardLock(swarmStateKey(boardId), async () => {
    const existing = await getSwarmBoardState(storage, boardId);
    const tasks = existing?.tasks ? [...existing.tasks] : [];
    const idx = tasks.findIndex((t) => t.id === taskId);
    const now = Date.now();
    if (idx >= 0) {
      const prev = tasks[idx];
      const updated: SwarmTask = {
        ...prev,
        ...(input.title !== undefined ? { title: input.title.trim() } : {}),
        ...(input.assignee !== undefined
          ? { assignee: normalizeRecipient(input.assignee) || undefined }
          : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
        updatedAt: now,
      };
      tasks[idx] = updated;
      await storage.set(swarmStateKey(boardId), {
        boardId,
        ...(existing?.goal ? { goal: existing.goal } : {}),
        tasks,
        updatedAt: now,
      } satisfies SwarmBoardState);
      return updated;
    }
    const created: SwarmTask = {
      id: taskId,
      title: (input.title ?? taskId).trim(),
      ...(input.assignee ? { assignee: normalizeRecipient(input.assignee) } : {}),
      status: input.status ?? "pending",
      ...(input.summary ? { summary: input.summary } : {}),
      updatedAt: now,
    };
    tasks.push(created);
    await storage.set(swarmStateKey(boardId), {
      boardId,
      ...(existing?.goal ? { goal: existing.goal } : {}),
      tasks,
      updatedAt: now,
    } satisfies SwarmBoardState);
    return created;
  });
}

export async function listSwarmTasks(
  storage: PluginStorage,
  boardId: string,
): Promise<SwarmTask[]> {
  const state = await getSwarmBoardState(storage, boardId);
  return state?.tasks ?? [];
}

export interface BoardStallWarning {
  kind: "unanswered_mention" | "silent_worker" | "failed_worker";
  member: string;
  detail: string;
}

export async function detectBoardStalls(
  storage: PluginStorage,
  boardId: string,
  members: ReadonlyArray<{
    name: string;
    status: string;
    lastActivityAt?: number;
    lastError?: string;
  }>,
  options?: { now?: number; silentThresholdMs?: number },
): Promise<BoardStallWarning[]> {
  if (members.length === 0) return [];
  const now = options?.now ?? Date.now();
  const silentThresholdMs = options?.silentThresholdMs ?? 120_000;
  const warnings: BoardStallWarning[] = [];
  const [posts, channels] = await Promise.all([
    readBoard(storage, boardId, 0).catch(() => [] as BoardPost[]),
    listChannels(storage, boardId).catch(() => [] as BoardChannel[]),
  ]);
  const channelSubscribers = new Map<string, Set<string>>();
  for (const ch of channels) {
    if (!ch.archived) {
      channelSubscribers.set(
        ch.name,
        new Set(ch.subscribers.map(normalizeRecipient)),
      );
    }
  }

  for (const m of members) {
    const nameNorm = normalizeRecipient(m.name);
    if (m.status === "failed") {
      warnings.push({
        kind: "failed_worker",
        member: m.name,
        detail: m.lastError
          ? `Worker @${m.name} failed (${m.lastError}); consider swarm_model or replacement.`
          : `Worker @${m.name} is in failed state.`,
      });
      continue;
    }
    if (
      m.status === "working" &&
      typeof m.lastActivityAt === "number" &&
      now - m.lastActivityAt > silentThresholdMs
    ) {
      const idleSec = Math.round((now - m.lastActivityAt) / 1000);
      warnings.push({
        kind: "silent_worker",
        member: m.name,
        detail: `Worker @${m.name} has been working with no board activity for ${idleSec}s.`,
      });
    }
    if (m.status === "waiting" && posts.length > 0) {
      let latestMentionSeq = 0;
      let latestAuthor = "";
      let latestReplySeq = 0;
      for (const p of posts) {
        const pAuthor = normalizeRecipient(p.author);
        if (pAuthor === nameNorm) {
          latestReplySeq = Math.max(latestReplySeq, p.seq);
          continue;
        }
        const toNorm = p.to ? normalizeRecipient(p.to) : "";
        const mentionsNorm = Array.isArray(p.mentions)
          ? p.mentions.map(normalizeRecipient)
          : [];
        const channelMentions = parseChannelMentions(p.message);
        const targetedByChannel = channelMentions.some((ch) =>
          channelSubscribers.get(ch)?.has(nameNorm),
        );
        const targeted =
          targetedByChannel ||
          (toNorm && toNorm !== "all" && matchesWorkerOrGroup(toNorm, nameNorm)) ||
          mentionsNorm.some((x) => x !== "all" && matchesWorkerOrGroup(x, nameNorm));
        if (targeted && p.seq > latestMentionSeq) {
          latestMentionSeq = p.seq;
          latestAuthor = p.author;
        }
      }
      if (latestMentionSeq > latestReplySeq) {
        warnings.push({
          kind: "unanswered_mention",
          member: m.name,
          detail: `Worker @${m.name} is waiting with unanswered mention #${latestMentionSeq} from @${latestAuthor}.`,
        });
      }
    }
  }
  return warnings;
}
