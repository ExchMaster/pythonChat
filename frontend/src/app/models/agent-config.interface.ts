/**
 * Configuration object for a top-level agent (e.g., SimpleAI, Magentic Manager)
 * Defines the agent's identity and its sub-agents
 */
export interface SubAgentConfig {
  /** Name of the sub-agent (e.g., "Web Researcher", "FOCI Researcher") */
  subAgentName: string;

  /** Display label shown in UI (e.g., "Web Researcher (Foundry Agent)") */
  displayLabel: string;

  /** Tool names that trigger this sub-agent (e.g., ["search_web"]) */
  toolNames: string[];

  /** Optional extra context label (e.g., "Foundry Agent") shown separately */
  delegationLabel?: string;
}

/**
 * Configuration object for a top-level agent
 * Encapsulates agent identity and orchestration of sub-agents
 */
export interface AgentConfig {
  /** Name of the agent (e.g., "SimpleAI", "Magentic Manager") */
  agentName: string;

  /** Display label for UI (optional, defaults to agentName) */
  displayLabel?: string;

  /** Sub-agent configurations in order (describes delegation structure) */
  subAgentConfigs: SubAgentConfig[];
}
