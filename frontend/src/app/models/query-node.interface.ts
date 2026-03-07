/**
 * Represents a single query/response pair in the dashboard
 * Merges tool_invoked + tool_completed events
 */
export interface QueryNode {
  /** The original query string sent to the tool */
  query: string;

  /** Summary of the response (from tool_completed event) */
  summary?: string;

  /** Full output text (from tool_completed event or agent_output) */
  fullOutput?: string;

  /** Unix timestamp when the query was invoked */
  timestamp: number;

  /** Tool name that was invoked (e.g., "search_web") */
  toolName?: string;
}
