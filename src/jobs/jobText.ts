// A job's log as text, with no VS Code dependency (unit-tested).

import type { JobEvent } from '../cli/types';

const ACTIVE = new Set(['QUEUED', 'ASSIGNED', 'PREPARING', 'RUNNING']);

export function isActiveJob(state: string): boolean {
  return ACTIVE.has(state);
}

/** One line of `thub logs --json`; not one → null. */
export function parseJobLine(line: string): JobEvent | null {
  if (!line.startsWith('{')){
    return null;
  }
  try {
    const obj = JSON.parse(line) as JobEvent;
    return typeof obj.event === 'string' ? obj : null;
  }
  catch {
    return null;
  }
}

/** What a terminal would leave on screen: no escape sequences, and of a line redrawn with \r (a progress bar) its last state. */
export function plainText(line: string): string {
  const text = line.replace(/\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g, '').replace(/\r+$/, '');
  return text.slice(text.lastIndexOf('\r') + 1);
}

export function formatJobEvent(e: JobEvent): string {
  switch (e.event){
    case 'log': {
      const at = new Date(e.ts);
      return `${Number.isNaN(at.getTime()) ? '' : `${at.toLocaleTimeString('en-GB', { hour12: false })} `}[${e.stream}] ${plainText(e.line)}`;
    }
    case 'state': return `── ${e.state}${e.resource ? ` on ${e.resource}` : ''}`;
    case 'waiting': return `── waiting: ${e.reason}`;
    case 'end': return `── finished: ${e.state}`;
  }
}

/** The log's lines, up to `maxChars` of them: past it the oldest go, and the first line says so. */
export class LogBuffer {
  private lines: string[] = [];
  private chars = 0;
  private dropped = 0;

  constructor(private readonly maxChars = 20_000_000){}

  push(line: string): void {
    this.lines.push(line);
    this.chars += line.length + 1;
    if (this.chars > this.maxChars){
      // A tenth at a time: not a shift of the whole array for every new line.
      let n = 0;
      while (this.chars > this.maxChars * 0.9 && n < this.lines.length - 1){
        this.chars -= this.lines[n++].length + 1;
      }
      this.lines.splice(0, n);
      this.dropped += n;
    }
  }

  toString(): string {
    return `${this.dropped ? `── the first ${this.dropped} lines aren't shown: open the job in the browser for all of them\n` : ''}${this.lines.join('\n')}${this.lines.length ? '\n' : ''}`;
  }
}
