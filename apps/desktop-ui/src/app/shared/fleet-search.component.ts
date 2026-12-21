import { Component, input, model } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FleetIconComponent } from './fleet-icon.component';

@Component({
  selector: 'fleet-search',
  imports: [FormsModule, FleetIconComponent],
  template: `
    <fleet-icon name="search" [size]="14" />
    <input #field type="text" role="searchbox" autocomplete="off" [attr.aria-label]="label()"
      [placeholder]="label()" [ngModel]="query()" (ngModelChange)="query.set($event)"
      (keydown)="handleEscape($event)" />
    @if (query()) {
      <button type="button" aria-label="清除搜索" title="清除搜索 (Esc)" (click)="query.set(''); field.focus()">
        <fleet-icon name="close" [size]="13" />
      </button>
    } @else {
      <kbd title="按 / 搜索当前页面">/</kbd>
    }
  `,
  styles: `
    :host {
      display: inline-flex; align-items: center; gap: 7px; min-width: 0;
      width: 232px; max-width: 100%; padding: 0 8px 0 10px; height: 34px;
      background: var(--surface-inset); border: 1px solid var(--border-strong);
      border-radius: var(--radius-md); font-size: 12.5px; color: var(--text-muted);
    }
    :host(:focus-within) { border-color: var(--accent); color: var(--accent-bright); }
    input { flex: 1; min-width: 0; outline: none; color: var(--text); }
    input::placeholder { color: var(--text-muted); }
    button, kbd { display: grid; place-items: center; width: 20px; height: 20px; border-radius: 5px; }
    kbd { border: 1px solid var(--border); font: 11px var(--mono); }
    button { width: 26px; height: 26px; cursor: pointer; color: var(--text-secondary); }
    @media (pointer: coarse) {
      :host { height: 40px; }
      kbd { display: none; }
      button { width: 34px; height: 34px; }
    }
    button:hover { background: var(--surface-hover); color: var(--text); }
  `,
})
export class FleetSearchComponent {
  readonly label = input.required<string>();
  readonly query = model('');

  protected handleEscape(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || event.isComposing || !this.query()) return;
    event.preventDefault();
    this.query.set('');
  }
}
