// The job commands: log, rerun (as is, or changed first), cancel, open in the browser.

import * as vscode from 'vscode';
import type { ThubCli } from '../cli/ThubCli';
import type { JobDetails, RerunEdits } from '../cli/types';
import type { SessionManager } from '../session/SessionManager';
import { settings } from '../util/config';
import { treeItemJobId } from '../views/treeActions';
import { JobLogs } from './JobLogs';
import { isActiveJob } from './jobText';
import { RerunPanel } from './RerunPanel';

export class Jobs implements vscode.Disposable {
  private readonly logs: JobLogs;

  constructor(private readonly cli: ThubCli, private readonly mgr: SessionManager){
    this.logs = new JobLogs(cli);
    this.logs.onDidFinish(() => void mgr.refresh());
  }

  async openLog(value?: unknown): Promise<void> {
    await this.require('jobLogs', 'logs');
    const id = await this.pick(value, 'Whose log?');
    if (id){
      await this.logs.open(id);
    }
  }

  /** As it was, after a confirmation — or, with variables to enter again (or `edit`), through the form. */
  async rerun(value: unknown, { edit }: { edit: boolean }): Promise<void> {
    await this.require('jobRerun', 'rerun');
    const id = await this.pick(value, 'Rerun which job?');
    if (!id){
      return;
    }
    const job = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `thub: reading ${id}` }, () => this.cli.job(id));
    if (isActiveJob(job.state)){
      throw new Error(`${id} is ${job.state}: rerun it once it has finished`);
    }
    if (!edit && !Object.keys(job.spec.env || {}).length){
      const pick = await vscode.window.showInformationMessage(`Rerun ${id} as it was?`,
        { modal: true, detail: summary(job) }, 'Rerun', 'Edit first…');
      if (!pick){
        return;
      }
      if (pick === 'Rerun'){
        return this.submit(id, { spec: {}, env: {}, unsetEnv: [] });
      }
    }
    if (!this.mgr.resources.length){
      await this.mgr.refresh();
    }
    RerunPanel.show(job, this.mgr.resources, (edits) => this.submit(id, edits));
  }

  private async submit(id: string, edits: RerunEdits): Promise<void> {
    const { jobId } = await this.cli.rerun(id, edits);
    // It's submitted: from here on, a failure isn't the form's to report.
    void this.mgr.refresh();
    void vscode.window.setStatusBarMessage(`thub: ${jobId} queued, a rerun of ${id}`, 5000);
    void vscode.commands.executeCommand('thub.openJobLog', jobId);
  }

  async cancel(value?: unknown): Promise<void> {
    const id = await this.pick(value, 'Cancel which job?', (state) => isActiveJob(state)),
      ok = id && await vscode.window.showWarningMessage(`Cancel ${id}? If it's running, its runner stops it.`, { modal: true }, 'Cancel job');
    if (id && ok){
      await this.cli.cancelJob(id);
      await this.mgr.refresh();
    }
  }

  async openInBrowser(value?: unknown): Promise<void> {
    const id = await this.pick(value, 'Open which job?'),
      url = settings.url();
    if (!id){
      return;
    }
    if (!url){
      throw new Error('Set thub.url to open jobs in the browser');
    }
    await vscode.env.openExternal(vscode.Uri.parse(`${url.replace(/\/+$/, '')}/jobs/${id}`));
  }

  /** The job a command was run on: its row, its open log, else asked for. */
  private async pick(value: unknown, title: string, wanted: (state: string) => boolean = () => true): Promise<string | undefined> {
    const known = treeItemJobId(value) || (value === undefined ? treeItemJobId(vscode.window.activeTextEditor?.document.uri) : undefined);
    if (known){
      return known;
    }
    const other = 'Another job…',
      pick = await vscode.window.showQuickPick([
        ...this.mgr.jobs.filter((j) => wanted(j.state)).map((j) => ({ label: j.id, description: j.state.toLowerCase() })),
        { label: other, description: 'by its id' }
      ], { title: `thub: ${title}` });
    if (pick?.label !== other){
      return pick?.label;
    }
    return (await vscode.window.showInputBox({
      title: `thub: ${title}`, placeHolder: 'A-00042',
      validateInput: (v) => (treeItemJobId(v.trim().toUpperCase()) ? undefined : 'A job id, e.g. A-00042 or M-00042')
    }))?.trim().toUpperCase();
  }

  private async require(feature: 'jobLogs' | 'jobRerun', command: string): Promise<void> {
    if (!(await this.cli.getFeatures())[feature]){
      throw new Error(`This thub CLI has no \`thub ${command}\`: ${settings.cliPath().trim()
        ? 'update it, or clear thub.cliPath to use the extension-managed CLI'
        : 'reload the window to let the extension update it'}`);
    }
  }

  dispose(): void {
    this.logs.dispose();
  }
}

function summary({ spec }: JobDetails): string {
  const command = spec.command.length > 300 ? `${spec.command.slice(0, 300)}…` : spec.command;
  return `${spec.target.type.toUpperCase()}${spec.target.labels?.length ? ` · ${spec.target.labels.join(', ')}` : ''}\n${command}`;
}
