import { SubAgentConfig } from './agent-config.interface';
import { QueryNode } from './query-node.interface';

/**
 * Represents a sub-agent with its associated queries
 * Hierarchical data structure for dashboard rendering
 */
export interface SubAgentNode {
  /** Configuration for this sub-agent */
  config: SubAgentConfig;

  /** List of queries executed by this sub-agent (newest first) */
  queries: QueryNode[];
}

/**
 * Represents a top-level agent with its sub-agents
 * Root node of the hierarchical agent structure
 */
export interface AgentNode {
  /** Name of the agent (e.g., "SimpleAI") */
  name: string;

  /** Nested sub-agents within this agent */
  subAgents: SubAgentNode[];

  /** Total event count for this agent (sum of all query counts) */
  eventCount?: number;
}
