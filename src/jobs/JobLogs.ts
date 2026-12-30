// A job's log in an editor tab: a read-only document (thub-job:/A-00042.log)
// that follows the job — so search, folding, copy and split view are VS
// Code's own. One `thub logs --follow` child per open log, gone with its tab.

import * as vscode from 'vscode';
import type { ChildProcess } from 'node:child_process';
import type { ThubCli } from '../cli/ThubCli';
import { errorMessage } from '../cli/parse';
import { treeItemJobId } from '../views/treeActions';
import { formatJobEvent, LogBuffer, parseJobLine } from './jobText';

export const JOB_SCHEME = 'thub-job';

const FLUSH_MS = 300,
  /** This close to the end, the reader is following it. */
  END_LINES = 3;

interface OpenLog {
  uri: vscode.Uri;
  buffer: LogBuffer;
  child?: ChildProcess;
  timer?: NodeJS.Timeout;
  /** The job's end was seen: there's nothing more to come. */
  ended: boolean;
  closed: boolean;
}

export class JobLogs implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  private readonly finished = new vscode.EventEmitter<string>();
  /** A followed job reached its end. */
  readonly onDidFinish = this.finished.event;
  private readonly logs = new Map<string, OpenLog>();
  private readonly following = new Set<vscode.TextEditor>();
  private readonly subs: vscode.Disposable[];

  constructor(private readonly cli: ThubCli){
    this.subs = [
      vscode.workspace.registerTextDocumentContentProvider(JOB_SCHEME, this),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        const id = doc.uri.scheme === JOB_SCHEME && treeItemJobId(doc.uri);
        // Changing its language closes and reopens a document: then it's still there.
        if (id && !vscode.workspace.textDocuments.some((d) => !d.isClosed && d.uri.toString() === doc.uri.toString())){
          this.close(id);
        }
      }),
      vscode.workspace.onDidChangeTextDocument(({ document }) => this.scroll(document))
    ];
  }

  async open(id: string): Promise<void> {
    const uri = vscode.Uri.from({ scheme: JOB_SCHEME, path: `/${id}.log` }),
      log = this.logs.get(id);
    // Its stream broke off (the Coordinator was away, say): start over.
    if (log && !log.ended && !log.child){
      this.close(id);
      this.changed.fire(uri);
    }
    const doc = await vscode.workspace.openTextDocument(uri),
      editor = await vscode.window.showTextDocument(doc, { preview: false });
    if (log?.ended){
      this.reveal(editor); // all there already: no change to wait for
    }
    else {
      this.following.add(editor);
    }
    if (doc.languageId !== 'log'){
      await vscode.languages.setTextDocumentLanguage(doc, 'log');
    }
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const id = treeItemJobId(uri);
    if (!id){
      return '';
    }
    let log = this.logs.get(id);
    if (!log){
      log = { uri, buffer: new LogBuffer(), ended: false, closed: false };
      this.logs.set(id, log);
      void this.follow(id, log);
    }
    return log.buffer.toString() || `Loading the log of ${id}…\n`;
  }

  private async follow(id: string, log: OpenLog): Promise<void> {
    let stderr = '',
      rest = '';
    const fail = (message: string) => {
      log.child = undefined;
      log.buffer.push(`── the log stopped here: ${message}. Open it again to retry`);
      this.flush(log);
    };
    try {
      const child = await this.cli.startLogs(id);
      if (log.closed){
        child.kill();
        return;
      }
      log.child = child;
      child.stdout?.setEncoding('utf8').on('data', (data: string) => {
        const lines = (rest + data).split('\n');
        rest = lines.pop() || '';
        for (const line of lines){
          const event = parseJobLine(line);
          if (event){
            log.buffer.push(formatJobEvent(event));
            log.ended ||= event.event === 'end';
          }
        }
        this.flush(log);
      });
      child.stderr?.setEncoding('utf8').on('data', (data: string) => {
        stderr += data;
      });
      child.on('error', (err) => fail(err.message));
      child.on('close', (code) => {
        if (log.closed || !log.child){
          return;
        }
        if (!log.ended){
          return fail(errorMessage(stderr, `thub logs exited with ${code}`));
        }
        log.child = undefined;
        this.finished.fire(id);
      });
    }
    catch (err){
      fail((err as Error).message);
    }
  }

  /** Shows what has arrived, at most every FLUSH_MS: a busy log is thousands of lines a second. */
  private flush(log: OpenLog): void {
    log.timer ??= setTimeout(() => {
      log.timer = undefined;
      if (log.closed){
        return;
      }
      for (const editor of vscode.window.visibleTextEditors){
        if (editor.document.uri.toString() === log.uri.toString()){
          const last = editor.visibleRanges.at(-1)?.end.line ?? 0;
          if (last >= editor.document.lineCount - END_LINES){
            this.following.add(editor);
          }
        }
      }
      this.changed.fire(log.uri);
    }, FLUSH_MS);
  }

  /** Whoever was at the end stays there; whoever scrolled up is left alone. */
  private scroll(document: vscode.TextDocument): void {
    if (document.uri.scheme !== JOB_SCHEME){
      return;
    }
    for (const editor of this.following){
      if (editor.document === document){
        this.reveal(editor);
      }
      if (editor.document === document || editor.document.isClosed){
        this.following.delete(editor);
      }
    }
  }

  private reveal(editor: vscode.TextEditor): void {
    editor.revealRange(editor.document.lineAt(editor.document.lineCount - 1).range, vscode.TextEditorRevealType.Default);
  }

  private close(id: string): void {
    const log = this.logs.get(id);
    if (log){
      log.closed = true;
      clearTimeout(log.timer);
      log.child?.kill();
      this.logs.delete(id);
    }
  }

  dispose(): void {
    [...this.logs.keys()].forEach((id) => this.close(id));
    this.subs.forEach((s) => s.dispose());
    this.changed.dispose();
    this.finished.dispose();
  }
}
