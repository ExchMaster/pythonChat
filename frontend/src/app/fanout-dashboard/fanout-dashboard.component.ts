import { Component, Input } from '@angular/core';
import { CommonModule } from '@angular/common';
import { DashboardDataService } from '../services/dashboard-data.service';
import { AgentSectionComponent } from '../agent-section/agent-section.component';
import { AgentNode } from '../models/agent-node.interface';
import { MAGENTIC_MANAGER_CONFIG, SIMPLE_AI_CONFIG } from '../config/agent-configs';
import { AgentConfig } from '../models/agent-config.interface';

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
  mode?: 'simple' | 'magentic';
}

export interface AgentGroup {
  agent: string;
  events: DashboardEvent[];
}

@Component({
  selector: 'app-fanout-dashboard',
  standalone: true,
  imports: [CommonModule, AgentSectionComponent],
  templateUrl: './fanout-dashboard.component.html',
  styleUrl: './fanout-dashboard.component.css',
})
export class FanoutDashboardComponent {
  private _events: DashboardEvent[] = [];
  private _mode: 'simple' | 'magentic' = 'simple';

  @Input() set events(value: DashboardEvent[]) {
    this._events = value ?? [];
    this.rebuildViewModels();
  }

  get events(): DashboardEvent[] {
    return this._events;
  }

  @Input() set mode(value: 'simple' | 'magentic') {
    this._mode = value ?? 'simple';
    this.rebuildViewModels();
  }

  get mode(): 'simple' | 'magentic' {
    return this._mode;
  }

  expandedAgents: Set<string> = new Set();
  simpleAIConfig = SIMPLE_AI_CONFIG;
  magenticManagerConfig = MAGENTIC_MANAGER_CONFIG;
  hierarchicalAgents: AgentNode[] = [];
  legacyAgents: AgentGroup[] = [];

  constructor(private dashboardDataService: DashboardDataService) {}

  private rebuildViewModels(): void {
    const scopedEvents = this._events.filter(
      (event) => !event.mode || event.mode === this._mode
    );
    const castEvents = scopedEvents as Array<any>;
    const agentConfigs = this._mode === 'magentic'
      ? [MAGENTIC_MANAGER_CONFIG]
      : [SIMPLE_AI_CONFIG];
    this.hierarchicalAgents = this.dashboardDataService.buildAgentHierarchy(castEvents, agentConfigs);
    this.legacyAgents = this.buildLegacyGroups(scopedEvents);
  }

  private buildLegacyGroups(events: DashboardEvent[]): AgentGroup[] {
    // Exclude SimpleAI from legacy rendering since it's now hierarchical
    const filteredEvents = events.filter((e) => {
      const agentName = (e.agent || '').toString();
      const normalized = agentName.toLowerCase();
      if (this._mode === 'magentic') {
        return agentName !== MAGENTIC_MANAGER_CONFIG.agentName && normalized !== MAGENTIC_MANAGER_CONFIG.agentName.toLowerCase();
      }
      return agentName !== SIMPLE_AI_CONFIG.agentName && normalized !== SIMPLE_AI_CONFIG.agentName.toLowerCase();
    });
    
    const groupMap = new Map<string, DashboardEvent[]>();
    
    // Group events by agent
    for (const event of filteredEvents) {
      const agentName = event.agent || 'System';
      if (!groupMap.has(agentName)) {
        groupMap.set(agentName, []);
      }
      groupMap.get(agentName)!.push(event);
    }

    // Convert to array and sort by most recent event in each group
    const groups: AgentGroup[] = [];
    groupMap.forEach((events, agent) => {
      groups.push({ agent, events });
    });
    
    // Sort groups by the most recent event timestamp
    groups.sort((a, b) => {
      const aMax = Math.max(...a.events.map(e => e.timestamp));
      const bMax = Math.max(...b.events.map(e => e.timestamp));
      return bMax - aMax;
    });

    return groups;
  }

  trackByAgent(index: number, agent: AgentNode): string {
    return agent.name || String(index);
  }

  trackByGroup(index: number, group: AgentGroup): string {
    return group.agent || String(index);
  }

  getAgentConfig(agentName: string): AgentConfig {
    if (agentName === MAGENTIC_MANAGER_CONFIG.agentName) {
      return this.magenticManagerConfig;
    }
    return this.simpleAIConfig;
  }

  toggleAgent(agentName: string): void {
    if (this.expandedAgents.has(agentName)) {
      this.expandedAgents.delete(agentName);
    } else {
      this.expandedAgents.add(agentName);
    }
  }

  isExpanded(agentName: string): boolean {
    return this.expandedAgents.has(agentName);
  }

  formatTime(ts: number): string {
    if (!ts) return '';
    const d = new Date(ts * 1000);
    const hh = d.getHours().toString().padStart(2, '0');
    const mm = d.getMinutes().toString().padStart(2, '0');
    const ss = d.getSeconds().toString().padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }
}
