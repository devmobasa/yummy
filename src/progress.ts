import type { ActionEvent, CompletedEvent, TakopiEvent } from "./model.js";

type ActionState = {
  title: string;
  kind: string;
  phase: "started" | "updated" | "completed";
  ok?: boolean;
};

export class ProgressRenderer {
  private startTime = Date.now();
  private engine: string = "";
  private actions = new Map<string, ActionState>();
  private order: string[] = [];
  private lastText = "";
  private completed?: CompletedEvent;
  private resumeLine?: string;

  noteEvent(event: TakopiEvent): boolean {
    if (event.type === "started") {
      this.engine = event.engine;
    }

    if (event.type === "action") {
      this.updateAction(event);
    }

    if (event.type === "completed") {
      this.completed = event;
    }

    const text = this.renderProgress();
    const changed = text !== this.lastText;
    if (changed) this.lastText = text;
    return changed;
  }

  private updateAction(event: ActionEvent): void {
    const id = event.action.id;
    const prev = this.actions.get(id);
    const next: ActionState = {
      title: event.action.title,
      kind: event.action.kind,
      phase: event.phase,
      ok: event.ok ?? prev?.ok,
    };
    if (!prev) {
      this.order.push(id);
    }
    this.actions.set(id, next);
  }

  renderProgress(): string {
    if (this.completed) {
      return this.renderFinal();
    }

    const elapsed = this.formatElapsed();
    const header = `**yummy** (${this.engine || "..."}) running • ${elapsed}`;
    const actionLines = this.renderActionLines();
    return [header, ...actionLines].join("\n").trim();
  }

  setResumeLine(line?: string): void {
    this.resumeLine = line;
  }

  renderFinal(): string {
    const completed = this.completed;
    if (!completed) return this.renderProgress();

    const answer = completed.answer?.trim() || "(no response)";
    const resumeLine = this.resumeLine || "";

    const parts: string[] = [answer];

    if (!completed.ok) {
      const error = completed.error ? completed.error : "(error)";
      parts.push(`_Error: ${error}_`);
    }

    if (resumeLine) {
      parts.push(resumeLine);
    }

    return parts.join("\n\n").trim();
  }

  private renderActionLines(): string[] {
    const lines: string[] = [];
    const max = 6;
    const ids = this.order.slice(-max);
    for (const id of ids) {
      const action = this.actions.get(id);
      if (!action) continue;
      const status = this.formatStatus(action);
      lines.push(`- ${status} ${action.kind}: ${action.title}`);
    }
    if (lines.length === 0) {
      lines.push("- waiting...");
    }
    return lines;
  }

  private formatStatus(action: ActionState): string {
    if (action.phase !== "completed") return "[..]";
    if (action.ok === false) return "[ERR]";
    return "[OK]";
  }

  private formatElapsed(): string {
    const seconds = Math.floor((Date.now() - this.startTime) / 1000);
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    if (mins > 0) return `${mins}m ${secs}s`;
    return `${secs}s`;
  }
}
