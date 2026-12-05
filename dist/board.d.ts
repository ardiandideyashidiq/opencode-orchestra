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
export declare function parseMentions(message: string): string[];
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
export declare function readBoard(storage: PluginStorage, boardId: string, afterSeq?: number, channel?: string): Promise<BoardPost[]>;
export declare function postToBoard(storage: PluginStorage, boardId: string, entry: Omit<BoardPost, "seq" | "timestamp">): Promise<BoardPost>;
export interface BoardHead {
    boardId: string;
    latestSeq: number;
    totalPosts: number;
    authors: string[];
    channels: string[];
    lastUpdatedAt?: number;
}
export declare function getBoardHead(storage: PluginStorage, boardId: string): Promise<BoardHead>;
export interface PeerWaitStatus {
    boardId: string;
    workerId: string;
    latestSeq: number;
    unreadForWorker: BoardPost[];
    hasUnreadPeerActivity: boolean;
}
export declare function checkPeerWait(storage: PluginStorage, boardId: string, workerId: string, afterSeq?: number): Promise<PeerWaitStatus>;
export declare function saveTeamworkState(storage: PluginStorage, runId: string, state: TeamworkRunState): Promise<void>;
