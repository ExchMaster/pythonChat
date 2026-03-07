import { Component, Input, OnInit, OnChanges, SimpleChanges } from '@angular/core';
import { CommonModule } from '@angular/common';
import { SubAgentConfig } from '../models/agent-config.interface';
import { QueryNode } from '../models/query-node.interface';
import { QueryResponseItemComponent } from '../query-response-item/query-response-item.component';

@Component({
  selector: 'app-sub-agent-section',
  standalone: true,
  imports: [CommonModule, QueryResponseItemComponent],
  templateUrl: './sub-agent-section.component.html',
  styleUrls: ['./sub-agent-section.component.css'],
})
export class SubAgentSectionComponent implements OnInit, OnChanges {
  @Input() subAgentConfig!: SubAgentConfig;
  @Input() queries: QueryNode[] = [];

  isExpanded = false;
  sortedQueries: QueryNode[] = [];

  ngOnInit(): void {
    // Keep collapsed by default - user can manually expand
    this.sortedQueries = this.getSortedQueries(this.queries);
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['queries']) {
      this.sortedQueries = this.getSortedQueries(this.queries);
      // Keep collapsed even when new queries arrive - user controls expansion
    }
  }

  toggleExpanded(): void {
    this.isExpanded = !this.isExpanded;
  }

  getDisplayLabel(): string {
    return this.subAgentConfig?.displayLabel || this.subAgentConfig?.subAgentName || 'Sub-Agent';
  }

  private getSortedQueries(queries: QueryNode[]): QueryNode[] {
    // Return queries sorted by timestamp (newest first)
    return [...(queries || [])].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  }

  trackByQuery(index: number, item: QueryNode): string {
    return `${item.query || 'query'}-${item.timestamp || index}`;
  }
}
