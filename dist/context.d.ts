import type { BoostSessionClient } from "./pipeline.js";
/**
 * Extracts a concise summary of prior conversation turns from a parent session
 * so delegated workers remain aware of earlier context when a slash command
 * (e.g. /boost, /teamwork, /swarm) is invoked mid-conversation.
 */
export declare function extractConversationContext(sessionClient: Pick<BoostSessionClient, "context">, sessionID: string, options?: {
    maxTurns?: number;
    maxChars?: number;
}): Promise<string | undefined>;
/**
 * Combines explicit Orchestrator-supplied additionalContext with an optional
 * parent-session fallback without duplicating content.
 */
export declare function mergeAdditionalContext(explicit?: string, parentFallback?: string): string | undefined;
/**
 * Heuristic check for whether a worker report still flags material unresolved
 * issues (e.g. Fatal Functional Bug, Shallow Verification, Critical/Blocking
 * findings, or failed verification verdicts) that warrant an extra improvement
 * round when budget remains.
 */
export declare function hasReportUnresolvedGaps(report: string): boolean;
