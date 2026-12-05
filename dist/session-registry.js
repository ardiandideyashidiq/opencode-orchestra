import { checkPeerWait, getBoardHead } from "./board.js";
export const READ_ONLY_STRIPPED_TOOLS = [
    "write",
    "edit",
    "patch",
    "multiedit",
    "apply_patch",
    "notebook_edit",
    "bash",
    "shell",
    "sh",
    "exec",
    "terminal",
    "run_command",
];
const MAX_PARK_GUARD_WAKES = 2;
const DEFAULT_COORDINATOR_TTL_MS = 10 * 60 * 1000;
const DEFAULT_COORDINATOR_MAX_INJECTIONS = {
    boost: 4,
    swarm: 4,
    teamwork: 8,
};
const readOnlySessions = new Set();
const swarmWorkerSessions = new Map();
const coordinatorSessions = new Map();
function isCoordinatorExpired(meta, now) {
    return (now - meta.registeredAt >= meta.ttlMs ||
        meta.injections >= meta.maxInjections);
}
export function registerCoordinatorSession(sessionID, role, options) {
    coordinatorSessions.set(sessionID, {
        role,
        registeredAt: options?.now ?? Date.now(),
        injections: 0,
        maxInjections: options?.maxInjections ?? DEFAULT_COORDINATOR_MAX_INJECTIONS[role],
        ttlMs: options?.ttlMs ?? DEFAULT_COORDINATOR_TTL_MS,
    });
}
export function unregisterCoordinatorSession(sessionID) {
    coordinatorSessions.delete(sessionID);
}
export function isCoordinatorSession(sessionID, now = Date.now()) {
    const meta = coordinatorSessions.get(sessionID);
    if (!meta)
        return false;
    if (isCoordinatorExpired(meta, now)) {
        coordinatorSessions.delete(sessionID);
        return false;
    }
    return true;
}
/**
 * Clears coordinator session state on `experimental.idle`:
 * - Immediately clears `boost` and `swarm` (single-turn dispatch; if idle without
 *   calling the tool, the slash command was abandoned).
 * - Preserves `teamwork` across idle turns (scoping Q&A) until TTL/maxInjections.
 */
export function clearCoordinatorOnIdle(sessionID, now = Date.now()) {
    const meta = coordinatorSessions.get(sessionID);
    if (!meta)
        return false;
    if (meta.role === "boost" ||
        meta.role === "swarm" ||
        isCoordinatorExpired(meta, now)) {
        coordinatorSessions.delete(sessionID);
        return true;
    }
    return false;
}
export function registerReadOnlySession(sessionID) {
    readOnlySessions.add(sessionID);
}
export function unregisterReadOnlySession(sessionID) {
    readOnlySessions.delete(sessionID);
}
export function isReadOnlySession(sessionID) {
    return readOnlySessions.has(sessionID);
}
export function resetSessionRegistry() {
    readOnlySessions.clear();
    swarmWorkerSessions.clear();
    coordinatorSessions.clear();
}
export function registerSwarmWorkerSession(sessionID, boardId, workerId, initialSeenSeq = 0) {
    swarmWorkerSessions.set(sessionID, {
        boardId,
        workerId,
        lastSeenSeq: initialSeenSeq,
        parkGuardCount: 0,
    });
}
export function unregisterSwarmWorkerSession(sessionID) {
    swarmWorkerSessions.delete(sessionID);
}
export function getSwarmWorkerSession(sessionID) {
    return swarmWorkerSessions.get(sessionID);
}
export function markSwarmWorkerRead(boardId, workerId, seq) {
    for (const meta of swarmWorkerSessions.values()) {
        if (meta.boardId === boardId && meta.workerId === workerId) {
            if (seq > meta.lastSeenSeq) {
                meta.lastSeenSeq = seq;
            }
        }
    }
}
/**
 * Advances a worker's `lastSeenSeq` to `postSeq` after posting its own message,
 * only when the worker was already caught up (`lastSeenSeq === postSeq - 1`),
 * preventing self-notification noise without skipping unread peer posts.
 */
export function advanceSwarmWorkerOnOwnPost(boardId, workerId, postSeq) {
    for (const meta of swarmWorkerSessions.values()) {
        if (meta.boardId === boardId &&
            meta.workerId === workerId &&
            meta.lastSeenSeq === postSeq - 1) {
            meta.lastSeenSeq = postSeq;
        }
    }
}
/**
 * Runtime enforcement hook for `ctx.session.hook("context", ...)`:
 * 1. Strips mutating file-edit tools from read-only worker sessions.
 * 2. Injects live Swarm board-head status into active Swarm worker sessions.
 */
export async function applyContextHook(event, storage, now = Date.now()) {
    if (readOnlySessions.has(event.sessionID)) {
        for (const toolName of READ_ONLY_STRIPPED_TOOLS) {
            if (toolName in event.tools) {
                delete event.tools[toolName];
            }
        }
    }
    const coordinatorMeta = coordinatorSessions.get(event.sessionID);
    if (coordinatorMeta) {
        if (isCoordinatorExpired(coordinatorMeta, now)) {
            coordinatorSessions.delete(event.sessionID);
        }
        else {
            coordinatorMeta.injections += 1;
            event.system.push({
                type: "text",
                text: `[Orchestrator Role Reminder (${coordinatorMeta.role})] You are the Orchestrator. Delegate implementation/investigation to the \`${coordinatorMeta.role}\` tool rather than performing edits or deep exploration directly, then synthesize and spot-check the final result.`,
            });
            if (coordinatorMeta.injections >= coordinatorMeta.maxInjections) {
                coordinatorSessions.delete(event.sessionID);
            }
        }
    }
    const swarmMeta = swarmWorkerSessions.get(event.sessionID);
    if (swarmMeta && storage) {
        try {
            const head = await getBoardHead(storage, swarmMeta.boardId);
            if (head.latestSeq > swarmMeta.lastSeenSeq) {
                event.system.push({
                    type: "text",
                    text: `[Swarm Board Update] boardId="${swarmMeta.boardId}" now has latestSeq=${head.latestSeq} (totalPosts=${head.totalPosts}, authors=${head.authors.join(", ")}). Call swarm_board_read(boardId="${swarmMeta.boardId}", afterSeq=${swarmMeta.lastSeenSeq}) if you need peer updates.`,
                });
            }
        }
        catch {
            // Non-fatal board head check
        }
    }
}
/**
 * Runtime park-guard for `ctx.session.hook("experimental.idle", ...)`:
 * Prevents a Swarm worker from going idle prematurely when unread peer
 * messages addressed to it (or "all") exist on the shared board.
 */
export async function applyIdleParkGuardHook(event, storage, dispatcher) {
    const swarmMeta = swarmWorkerSessions.get(event.sessionID);
    if (!swarmMeta || !storage || !dispatcher) {
        return false;
    }
    if (swarmMeta.parkGuardCount >= MAX_PARK_GUARD_WAKES) {
        return false;
    }
    try {
        const status = await checkPeerWait(storage, swarmMeta.boardId, swarmMeta.workerId, swarmMeta.lastSeenSeq);
        if (!status.hasUnreadPeerActivity) {
            return false;
        }
        swarmMeta.lastSeenSeq = status.latestSeq;
        swarmMeta.parkGuardCount += 1;
        const formatted = status.unreadForWorker
            .map((p) => `#${p.seq} [@${p.author}${p.to ? ` -> @${p.to}` : ""}]: ${p.message}`)
            .join("\n");
        await dispatcher.synthetic({
            sessionID: event.sessionID,
            text: `[Swarm Park-Guard] Before finalizing, review these unread peer board messages for ${swarmMeta.workerId} (boardId="${swarmMeta.boardId}"):\n${formatted}\n\nIncorporate any relevant findings or handoffs into your final report.`,
            resume: true,
        });
        return true;
    }
    catch {
        return false;
    }
}
