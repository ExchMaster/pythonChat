import { AgentConfig } from '../models/agent-config.interface';

/**
 * Configuration for SimpleAI agent
 * SimpleAI only delegates to the Web Researcher (search_web tool)
 * The search_web tool wraps a Foundry agent under the covers
 */
export const SIMPLE_AI_CONFIG: AgentConfig = {
  agentName: 'SimpleAI',
  displayLabel: 'SimpleAI',
  subAgentConfigs: [
    {
      subAgentName: 'Web Researcher',
      displayLabel: 'Web Researcher (Foundry Agent)',
      toolNames: ['search_web'],
      delegationLabel: 'Foundry Agent',
    },
  ],
};

/**
 * Configuration template for Magentic Manager agent (Phase 2)
 * Ready to enable when the Manager section is implemented
 * The Manager orchestrates multiple researcher agents, each delegating to Foundry
 */
export const MAGENTIC_MANAGER_CONFIG: AgentConfig = {
  agentName: 'MagenticManager',
  displayLabel: 'Magentic Manager',
  subAgentConfigs: [
    // Web Researcher - delegates to search_web tool (Foundry agent)
    {
      subAgentName: 'Web Researcher',
      displayLabel: 'Web Researcher (Foundry Agent)',
      toolNames: ['search_web'],
      delegationLabel: 'Foundry Agent',
    },
    // FOCI Researcher - delegates to search_foci tool (Foundry agent)
    {
      subAgentName: 'FOCI Researcher',
      displayLabel: 'FOCI Researcher (Foundry Agent)',
      toolNames: ['search_foci'],
      delegationLabel: 'Foundry Agent',
    },
    // Diagram Assistant - delegates to get_code_snippet tool (Foundry agent)
    {
      subAgentName: 'Diagram Assistant',
      displayLabel: 'Diagram Assistant (Foundry Agent)',
      toolNames: ['get_code_snippet'],
      delegationLabel: 'Foundry Agent',
    },
    // Edgar Tools - delegates to lookup_company_ownership tool (sec.gov)
    {
      subAgentName: 'Edgar Tools',
      displayLabel: 'Edgar Tools (Sec.gov)',
      toolNames: ['lookup_company_ownership'],
      delegationLabel: 'Sec.gov',
    },
  ],
};
