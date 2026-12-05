import { type PluginStorage } from "./board.js";
import { type ModelRef, type ResolvedTeamworkMode, type TeamworkMode } from "./parser.js";
import { type BoostSessionClient } from "./pipeline.js";
export interface TeamworkPipelineOptions {
    sessionID: string;
    task: string;
    additionalContext?: string;
    mode?: TeamworkMode;
    maxQaRounds?: number;
    workers?: number;
    scopingContext?: string;
    storage?: PluginStorage;
    modelOverride?: ModelRef;
    onProgress?: (status: string) => void | Promise<void>;
    signal?: AbortSignal;
}
export interface TeamworkPipelineResult {
    runId: string;
    mode: ResolvedTeamworkMode;
    qaRoundsExecuted: number;
    childSessionIDs: string[];
    report: string;
    gateVerdict: "PASS" | "FAIL" | "N/A";
    gateSummary: string;
}
export declare function buildTeamworkClassifyPrompt(task: string): string;
export declare function buildTeamworkImplementerPrompt(task: string, contextBlocks?: string): string;
export declare function buildTeamworkReviewerPrompt(task: string, implementerReport: string, contextBlocks?: string): string;
export declare function buildTeamworkCriticPrompt(task: string, subjectReport: string, contextBlocks?: string): string;
export declare function buildTeamworkQaPrompt(task: string, implementerReport: string, reviewerReport: string, criticReport: string, round: number, contextBlocks?: string, openIssuesLedger?: readonly string[]): string;
export declare function buildTeamworkReviewTrackPrompt(task: string, role: "reviewer" | "critic", contextBlocks?: string): string;
export declare function buildTeamworkSynthesizerPrompt(task: string, reviewerReport: string, criticReport: string, contextBlocks?: string): string;
export declare function buildTeamworkColosseumWorkerPrompt(task: string, contenderIndex: number, totalContenders: number, contextBlocks?: string): string;
export declare function buildTeamworkColosseumVerifierPrompt(task: string, proposals: readonly {
    label: string;
    report: string;
}[], contextBlocks?: string): string;
export declare function buildTeamworkJudgePrompt(task: string, proposals: readonly {
    label: string;
    report: string;
}[], contextBlocks?: string, verifierReport?: string): string;
export declare function buildTeamworkDiscoveryWorkerPrompt(task: string, role: "explorer" | "empirical_challenger", contextBlocks?: string): string;
export declare function buildTeamworkKnowledgeCuratorPrompt(task: string, explorerReport: string, challengerReport: string, contextBlocks?: string): string;
export declare function buildTeamworkAuditWorkerPrompt(task: string, role: "forensic_auditor" | "victory_auditor", contextBlocks?: string): string;
export declare function runTeamworkPipeline(sessionClient: BoostSessionClient, options: TeamworkPipelineOptions): Promise<TeamworkPipelineResult>;
