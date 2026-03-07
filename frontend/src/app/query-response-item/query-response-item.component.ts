import { Component, Input } from '@angular/core';
import { CommonModule } from '@angular/common';
import { QueryNode } from '../models/query-node.interface';

@Component({
  selector: 'app-query-response-item',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './query-response-item.component.html',
  styleUrls: ['./query-response-item.component.css'],
})
export class QueryResponseItemComponent {
  @Input() queryItem!: QueryNode;

  showFullOutput = false;

  toggleFullOutput(event?: MouseEvent): void {
    event?.stopPropagation();
    event?.preventDefault();
    this.showFullOutput = !this.showFullOutput;
  }

  formatTime(timestamp: number): string {
    const date = new Date(timestamp * 1000);
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    const seconds = String(date.getSeconds()).padStart(2, '0');
    return `${hours}:${minutes}:${seconds}`;
  }

  hasSummary(): boolean {
    return !!this.queryItem.summary && this.queryItem.summary.trim().length > 0;
  }

  hasFullOutput(): boolean {
    return !!this.queryItem.fullOutput && this.queryItem.fullOutput.trim().length > 0;
  }
}
