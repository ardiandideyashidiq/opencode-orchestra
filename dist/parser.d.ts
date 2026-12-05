export type BoostMode = "auto" | "coder" | "investigate";
export type ResolvedBoostMode = "coder" | "investigate";
export interface ModelRef {
    readonly id: string;
    readonly providerID: string;
    readonly variant?: string;
}
export interface ParsedBoostArgs {
    mode: BoostMode;
    rounds?: number;
    modelOverride?: ModelRef;
    task: string;
}
export interface AssistantPartLike {
    type: string;
    text?: string;
}
export interface SessionMessageLike {
    type: string;
    content?: readonly AssistantPartLike[];
    error?: {
        message?: string;
        name?: string;
    } | unknown;
}
export declare function parseModelRef(spec: string | undefined): ModelRef | undefined;
export declare function parseBoostArgs(raw: string): ParsedBoostArgs;
export declare function extractAssistantText(messages: readonly SessionMessageLike[]): {
    text: string;
    error?: string;
};
export declare function heuristicClassifyTask(task: string): ResolvedBoostMode;
export declare function parseClassifierDecision(output: string, fallbackTask: string): ResolvedBoostMode;
export declare function parseVerificationDecision(output: string): {
    passed: boolean;
    reason: string;
};
export type TeamworkMode = "auto" | "swe" | "review" | "colosseum" | "discover" | "audit";
export type ResolvedTeamworkMode = "swe" | "review" | "colosseum" | "discover" | "audit";
export interface ParsedTeamworkArgs {
    mode: TeamworkMode;
    qaRounds?: number;
    workers?: number;
    skipInterview: boolean;
    modelOverride?: ModelRef;
    task: string;
}
export declare function parseTeamworkArgs(raw: string): ParsedTeamworkArgs;
export declare function heuristicClassifyTeamwork(task: string): ResolvedTeamworkMode;
export declare function parseTeamworkClassifierDecision(output: string, fallbackTask: string): ResolvedTeamworkMode;
export type SwarmMode = "auto" | "fanout" | "pipeline";
export type ResolvedSwarmMode = "fanout" | "pipeline";
export interface ParsedSwarmArgs {
    mode: SwarmMode;
    workers?: number;
    useWorktree: boolean;
    modelOverride?: ModelRef;
    task: string;
}
export declare function parseSwarmArgs(raw: string): ParsedSwarmArgs;
export declare function heuristicClassifySwarm(task: string): ResolvedSwarmMode;
export declare function parseSwarmClassifierDecision(output: string, fallbackTask: string): ResolvedSwarmMode;
export declare function parseSwarmSlices(output: string, count: number, task: string): string[];
