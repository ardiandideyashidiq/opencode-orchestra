import { type PluginStorage } from "./board.js";
export declare const READ_ONLY_STRIPPED_TOOLS: readonly ["write", "edit", "patch", "multiedit", "apply_patch", "notebook_edit", "bash", "shell", "sh", "exec", "terminal", "run_command"];
export interface SwarmWorkerMeta {
    boardId: string;
    workerId: string;
    lastSeenSeq: number;
    parkGuardCount: number;
}
export type CoordinatorRole = "boost" | "teamwork" | "swarm";
export interface CoordinatorSessionMeta {
    role: CoordinatorRole;
    registeredAt: number;
    injections: number;
    maxInjections: number;
    ttlMs: number;
}
export interface RegisterCoordinatorOptions {
    maxInjections?: number;
    ttlMs?: number;
    now?: number;
}
export declare function registerCoordinatorSession(sessionID: string, role: CoordinatorRole, options?: RegisterCoordinatorOptions): void;
export declare function unregisterCoordinatorSession(sessionID: string): void;
export declare function isCoordinatorSession(sessionID: string, now?: number): boolean;
/**
 * Clears coordinator session state on `experimental.idle`:
 * - Immediately clears `boost` and `swarm` (single-turn dispatch; if idle without
 *   calling the tool, the slash command was abandoned).
 * - Preserves `teamwork` across idle turns (scoping Q&A) until TTL/maxInjections.
 */
export declare function clearCoordinatorOnIdle(sessionID: string, now?: number): boolean;
export declare function registerReadOnlySession(sessionID: string): void;
export declare function unregisterReadOnlySession(sessionID: string): void;
export declare function isReadOnlySession(sessionID: string): boolean;
export declare function resetSessionRegistry(): void;
export declare function registerSwarmWorkerSession(sessionID: string, boardId: string, workerId: string, initialSeenSeq?: number): void;
export declare function unregisterSwarmWorkerSession(sessionID: string): void;
export declare function getSwarmWorkerSession(sessionID: string): SwarmWorkerMeta | undefined;
export declare function markSwarmWorkerRead(boardId: string, workerId: string, seq: number): void;
/**
 * Advances a worker's `lastSeenSeq` to `postSeq` after posting its own message,
 * only when the worker was already caught up (`lastSeenSeq === postSeq - 1`),
 * preventing self-notification noise without skipping unread peer posts.
 */
export declare function advanceSwarmWorkerOnOwnPost(boardId: string, workerId: string, postSeq: number): void;
export interface ContextHookEventLike {
    readonly sessionID: string;
    system: Array<{
        type: string;
        text?: string;
    }>;
    tools: Record<string, unknown>;
}
/**
 * Runtime enforcement hook for `ctx.session.hook("context", ...)`:
 * 1. Strips mutating file-edit tools from read-only worker sessions.
 * 2. Injects live Swarm board-head status into active Swarm worker sessions.
 */
export declare function applyContextHook(event: ContextHookEventLike, storage?: PluginStorage, now?: number): Promise<void>;
export interface IdleHookEventLike {
    readonly sessionID: string;
}
export interface SyntheticDispatcher {
    synthetic(input: {
        sessionID: string;
        text: string;
        resume?: boolean;
    }): Promise<unknown>;
}
/**
 * Runtime park-guard for `ctx.session.hook("experimental.idle", ...)`:
 * Prevents a Swarm worker from going idle prematurely when unread peer
 * messages addressed to it (or "all") exist on the shared board.
 */
export declare function applyIdleParkGuardHook(event: IdleHookEventLike, storage: PluginStorage | undefined, dispatcher: SyntheticDispatcher | undefined): Promise<boolean>;
