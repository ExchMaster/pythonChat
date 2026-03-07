import { Injectable } from '@angular/core';
import { AgentConfig, SubAgentConfig } from '../models/agent-config.interface';
import { AgentNode, SubAgentNode } from '../models/agent-node.interface';
import { QueryNode } from '../models/query-node.interface';

export interface DashboardEvent {
  type: string;
  title: string;
  detail?: string;
  timestamp: number;
  agent?: string;
  tool?: string;
  query?: string;
  summary?: string;
  fullOutput?: string;
}

@Injectable({
  providedIn: 'root',
})
export class DashboardDataService {
  /**
   * Transform flat event stream into hierarchical agent structure
   * @param events Flat array of DashboardEvent from backend
   * @param agentConfigs Configuration objects for agents (defines which tools map to which sub-agents)
   * @returns Hierarchical AgentNode array ready for component rendering
   */
  buildAgentHierarchy(events: DashboardEvent[], agentConfigs: AgentConfig[]): AgentNode[] {
    return agentConfigs.map((config) => this.buildAgentNode(events, config));
  }

  /**
   * Build a single agent node from events and config
   */
  private buildAgentNode(events: DashboardEvent[], agentConfig: AgentConfig): AgentNode {
    // Build sub-agent nodes for each configured sub-agent
    // Pass all events so tool matching can find tools regardless of agent field on the event
    const subAgents: SubAgentNode[] = agentConfig.subAgentConfigs.map((subAgentConfig) =>
      this.buildSubAgentNode(events, subAgentConfig)
    );

    // Calculate total event count
    const eventCount = subAgents.reduce((sum, sa) => sum + sa.queries.length, 0);

    return {
      name: agentConfig.agentName,
      subAgents,
      eventCount,
    };
  }

  /**
   * Build a sub-agent node by matching events to configured tools
   */
  private buildSubAgentNode(
    agentEvents: DashboardEvent[],
    subAgentConfig: SubAgentConfig
  ): SubAgentNode {
    // Filter events for this sub-agent by tool names
    const subAgentEvents = agentEvents.filter(
      (e) =>
        e.tool && subAgentConfig.toolNames.includes(e.tool)
    );

    // Merge tool_invoked and tool_completed events into QueryNode items
    const queryMap = new Map<string, QueryNode>();

    subAgentEvents.forEach((event) => {
      const queryKey = event.query || event.title || '';

      if (!queryMap.has(queryKey)) {
        queryMap.set(queryKey, {
          query: event.query || '',
          toolName: event.tool || '',
          timestamp: event.timestamp,
        });
      }

      const queryNode = queryMap.get(queryKey)!;

      // Add summary and full output from tool_completed and agent_output events
      if (event.type === 'tool_completed') {
        queryNode.summary = event.summary || event.detail;
        queryNode.fullOutput = event.fullOutput || event.detail;
      }
    });

    // Convert map to array and sort by timestamp (newest first)
    const queries = Array.from(queryMap.values()).sort((a, b) => b.timestamp - a.timestamp);

    return {
      config: subAgentConfig,
      queries,
    };
  }
}
