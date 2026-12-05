export function parseMentions(message) {
    const matches = message.matchAll(/(?:^|[^a-zA-Z0-9_])@([a-zA-Z0-9_-]+)/g);
    const found = new Set();
    for (const m of matches) {
        if (m[1])
            found.add(m[1]);
    }
    return Array.from(found);
}
function boardKey(boardId) {
    return `swarm:board:${boardId}`;
}
function teamworkKey(runId) {
    return `teamwork:run:${runId}`;
}
export async function readBoard(storage, boardId, afterSeq = 0, channel) {
    const raw = await storage.get(boardKey(boardId));
    if (!Array.isArray(raw))
        return [];
    return raw.filter((p) => typeof p?.seq === "number" &&
        p.seq > afterSeq &&
        (!channel || (p.channel ?? "general") === channel));
}
const boardWriteLocks = new Map();
export async function postToBoard(storage, boardId, entry) {
    const prev = boardWriteLocks.get(boardId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(async () => {
        const existing = await readBoard(storage, boardId, 0);
        const nextSeq = existing.length > 0
            ? Math.max(0, ...existing.map((p) => p.seq)) + 1
            : 1;
        const mentions = parseMentions(entry.message);
        const post = {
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
    }
    finally {
        if (boardWriteLocks.get(boardId) === run) {
            boardWriteLocks.delete(boardId);
        }
    }
}
export async function getBoardHead(storage, boardId) {
    const posts = await readBoard(storage, boardId, 0);
    const latestSeq = posts.length > 0 ? Math.max(0, ...posts.map((p) => p.seq)) : 0;
    const authors = Array.from(new Set(posts.map((p) => p.author)));
    const channels = Array.from(new Set(posts.map((p) => p.channel ?? "general")));
    const lastUpdatedAt = posts.length > 0 ? posts[posts.length - 1]?.timestamp : undefined;
    return {
        boardId,
        latestSeq,
        totalPosts: posts.length,
        authors,
        channels,
        ...(lastUpdatedAt !== undefined ? { lastUpdatedAt } : {}),
    };
}
export async function checkPeerWait(storage, boardId, workerId, afterSeq = 0) {
    const allNew = await readBoard(storage, boardId, afterSeq);
    const latestSeq = allNew.length > 0 ? Math.max(afterSeq, ...allNew.map((p) => p.seq)) : afterSeq;
    const unreadForWorker = allNew.filter((p) => p.author !== workerId &&
        (!p.to ||
            p.to === "all" ||
            p.to === workerId ||
            (Array.isArray(p.mentions) &&
                (p.mentions.includes(workerId) || p.mentions.includes("all")))));
    return {
        boardId,
        workerId,
        latestSeq,
        unreadForWorker,
        hasUnreadPeerActivity: unreadForWorker.length > 0,
    };
}
export async function saveTeamworkState(storage, runId, state) {
    await storage.set(teamworkKey(runId), state);
}
