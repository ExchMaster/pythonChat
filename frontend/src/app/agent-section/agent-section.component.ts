import { Component, Input, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { AgentNode, SubAgentNode } from '../models/agent-node.interface';
import { AgentConfig } from '../models/agent-config.interface';
import { SubAgentSectionComponent } from '../sub-agent-section/sub-agent-section.component';

@Component({
  selector: 'app-agent-section',
  standalone: true,
  imports: [CommonModule, SubAgentSectionComponent],
  templateUrl: './agent-section.component.html',
  styleUrls: ['./agent-section.component.css'],
})
export class AgentSectionComponent implements OnInit {
  @Input() agentConfig!: AgentConfig;
  @Input() agentData!: AgentNode;

  isExpanded = false;

  ngOnInit(): void {
    // Keep collapsed by default - user can manually expand
  }

  toggleExpanded(): void {
    this.isExpanded = !this.isExpanded;
  }

  getDisplayLabel(): string {
    return this.agentConfig?.displayLabel || this.agentConfig?.agentName || 'Agent';
  }

  getTotalEventCount(): number {
    return this.agentData?.subAgents?.reduce(
      (sum, subAgent) => sum + (subAgent.queries?.length || 0),
      0
    ) || 0;
  }

  trackBySubAgent(index: number, subAgent: SubAgentNode): string {
    return subAgent?.config?.subAgentName || String(index);
  }
}
