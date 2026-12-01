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

export async function postToBoard(
  storage: PluginStorage,
  boardId: string,
  entry: Omit<BoardPost, "seq" | "timestamp">,
): Promise<BoardPost> {
  const existing = await readBoard(storage, boardId, 0);
  const nextSeq =
    existing.length > 0 ? existing[existing.length - 1].seq + 1 : 1;
  const post: BoardPost = {
    seq: nextSeq,
    author: entry.author,
    ...(entry.to ? { to: entry.to } : {}),
    message: entry.message,
    timestamp: Date.now(),
  };
  await storage.set(boardKey(boardId), [...existing, post]);
  return post;
}

export async function saveTeamworkState(
  storage: PluginStorage,
  runId: string,
  state: TeamworkRunState,
): Promise<void> {
  await storage.set(teamworkKey(runId), state);
}
