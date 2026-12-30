// "thub: Rerun A-00042" — a finished job's parameters, to change before a new
// job is made from it. Values of its variables aren't kept by the
// Coordinator, so they're typed again: they go to `thub rerun` in its
// environment, and are neither stored nor logged here.

import * as vscode from 'vscode';
import type { JobDetails, RerunEdits, Resource } from '../cli/types';
import { escapeHtml as esc, page } from '../util/webview';
import { rerunEdits, type RerunForm } from './rerunEdits';

const option = (value: string, label: string, selected: boolean) =>
    `<option value="${esc(value)}"${selected ? ' selected' : ''}>${esc(label)}</option>`,
  /** Attribute-less text of a textarea: its first line break would be eaten. */
  area = (text: string) => `\n${esc(text)}`;

export class RerunPanel {
  private static readonly open = new Map<string, RerunPanel>();

  /** `submit` makes the new job; when it throws, the form stays as it was, with the message. */
  static show(job: JobDetails, runners: Resource[], submit: (edits: RerunEdits) => Promise<void>): void {
    const existing = RerunPanel.open.get(job.id);
    if (existing){
      existing.panel.reveal();
      return;
    }
    // Kept while hidden: what's typed into it exists nowhere else.
    const panel = vscode.window.createWebviewPanel('thub.rerun', `thub: Rerun ${job.id}`, vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: true
    });
    RerunPanel.open.set(job.id, new RerunPanel(panel, job, runners, submit));
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly job: JobDetails,
    runners: Resource[],
    private readonly submit: (edits: RerunEdits) => Promise<void>
  ){
    panel.webview.html = this.html(runners);
    const sub = panel.webview.onDidReceiveMessage((m: { type: string; form: RerunForm }) => {
      if (m.type === 'rerun'){
        void this.rerun(m.form);
      }
    });
    panel.onDidDispose(() => {
      RerunPanel.open.delete(job.id);
      sub.dispose();
    });
  }

  private async rerun(form: RerunForm): Promise<void> {
    try {
      await this.submit(rerunEdits(this.job.spec, form));
      this.panel.dispose();
    }
    catch (err){
      await this.panel.webview.postMessage({ type: 'error', message: (err as Error).message });
    }
  }

  private html(runners: Resource[]): string {
    const { id, state, spec } = this.job,
      { target } = spec,
      names = Object.keys(spec.env || {}),
      power = spec.power || {},
      removed = Boolean(target.client) && !runners.some((r) => r.id === target.client),
      row = (name: string) => `
<div class="env" data-env${name ? ' data-original' : ''}>
  <input type="text" class="mono" data-name value="${esc(name)}"${name ? ' readonly' : ''} placeholder="NAME" aria-label="Variable name" spellcheck="false">
  <textarea class="mono secret" data-value rows="1" placeholder="${name ? 'Enter the value again' : 'Value'}" aria-label="${name ? `Value of ${esc(name)}` : 'Variable value'}" spellcheck="false"></textarea>
  <button type="button" data-show aria-pressed="false">Show</button>
  <button type="button" data-remove aria-label="Remove ${esc(name || 'this variable')}">Remove</button>
</div>`,
      powerSelect = (field: string, label: string, value?: string) => `
<label class="hw">${label}<select id="${field}">${option('', 'Leave it', !value)}${['on', 'off', 'reset'].map((a) => option(a, a, a === value)).join('')}</select></label>`,
      body = `
<main>
  <h1>Rerun ${esc(id)}</h1>
  <p class="muted lead">A new job with these parameters. ${esc(id)} (${esc(state)}) and its log stay as they are.</p>
  <section class="card"><h2>Environment</h2>
    <p class="muted">${names.length ? 'Values aren\'t kept once a job ends. Enter each one again, or remove the variable to run without it.' : 'The job had no variables of its own.'}</p>
    <div id="env">${names.map(row).join('')}</div>
    <template id="envRow">${row('')}</template>
    <button type="button" id="addEnv">Add a variable</button>
  </section>
  <section class="card"><h2>Command</h2>
    <textarea id="command" class="mono" rows="${Math.min(24, Math.max(3, spec.command.split('\n').length + 1))}" maxlength="4096" spellcheck="false" aria-label="Command">${area(spec.command)}</textarea>
    <div class="grid two">
      <label>Arguments, one per line<textarea id="args" class="mono" rows="2" spellcheck="false">${area((spec.args || []).join('\n'))}</textarea></label>
      <label>Files to download first, one URL per line<textarea id="downloads" class="mono" rows="2" spellcheck="false">${area((spec.downloads || []).map((d) => d.url).join('\n'))}</textarea></label>
    </div>
  </section>
  <section class="card"><h2>Where it runs</h2>
    ${removed ? '<p class="err">The runner this job was pinned to isn\'t there any more. Choose another one, or any.</p>' : ''}
    <div class="grid">
      <label>Type<select id="type">${(['hw', 'sw'] as const).map((t) => option(t, t.toUpperCase(), t === target.type)).join('')}</select></label>
      <label>Runner<select id="client">${option('', 'Any that matches', !target.client)}${runners.map((r) =>
        option(r.id, `${r.name} (${r.type.toUpperCase()})`, r.id === target.client)).join('')}</select></label>
      <label>Required labels, separated by spaces<input type="text" id="labels" value="${esc((target.labels || []).join(' '))}" spellcheck="false"></label>
    </div>
  </section>
  <section class="card"><h2>Settings</h2>
    <div class="grid">
      <label>Test suite<input type="text" id="suite" value="${esc(spec.suite || 'default')}" spellcheck="false"></label>
      <label>Timeout, minutes<input type="number" id="timeoutMin" min="0.1" step="any" value="${spec.timeoutSec / 60}"></label>
      <label>Priority, 0–100<input type="number" id="priority" min="0" max="100" step="1" value="${spec.priority}"></label>
      ${powerSelect('powerStart', 'USB power at the start', power.onStart)}
      ${powerSelect('powerEnd', 'USB power at the end', power.onEnd)}
    </div>
    <p><label class="check"><input type="checkbox" id="dryRun"${spec.dryRun ? ' checked' : ''}> Dry run: schedule it, but only log what the runner would do</label></p>
  </section>
  <p class="err" id="error" role="alert" hidden></p>
  <button class="primary big" id="rerun">Rerun</button>
</main>`,
      css = `
main { max-width: 960px; } .lead { margin: 6px 0 16px; } .err { color: var(--error); white-space: pre-wrap; } [hidden] { display: none !important; }
textarea { display: block; width: 100%; resize: vertical; color: var(--vscode-input-foreground); background: var(--vscode-input-background);
  border: 1px solid var(--vscode-input-border, var(--border)); border-radius: 6px; padding: 6px 10px; line-height: 1.45; }
label > input:not([type=checkbox]), label > select, label > textarea { margin-top: 4px; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px 16px; } .grid.two { margin-top: 12px; }
.env { display: grid; grid-template-columns: minmax(140px, 260px) minmax(0, 1fr) auto auto; gap: 8px; margin-bottom: 8px; align-items: start; }
@media (max-width: 600px) { .env { grid-template-columns: 1fr 1fr; } }
.secret { -webkit-text-security: disc; }
.big { padding: 10px 28px; font-size: 1.05em; }
`,
      script = `
const $ = (id) => document.getElementById(id), rows = $('env'), error = $('error'), go = $('rerun');
const say = (text) => { error.textContent = text; error.hidden = !text; if (text) error.scrollIntoView({ block: 'nearest' }); };
$('addEnv').onclick = () => { rows.append($('envRow').content.cloneNode(true)); rows.lastElementChild.querySelector('[data-name]').focus(); };
rows.addEventListener('click', (e) => {
  const row = e.target.closest('[data-env]'), show = e.target.closest('[data-show]');
  if (e.target.closest('[data-remove]')) row.remove();
  else if (show) {
    const on = show.getAttribute('aria-pressed') !== 'true';
    show.setAttribute('aria-pressed', String(on)); show.textContent = on ? 'Hide' : 'Show';
    row.querySelector('[data-value]').classList.toggle('secret', !on);
  }
});
const hw = () => document.querySelectorAll('.hw').forEach((el) => { el.hidden = $('type').value !== 'hw'; });
$('type').onchange = hw; hw();
go.onclick = () => {
  say(''); go.disabled = true;
  const form = { dryRun: $('dryRun').checked, env: [...rows.querySelectorAll('[data-env]')].map((row) => ({
    name: row.querySelector('[data-name]').value, value: row.querySelector('[data-value]').value, original: row.hasAttribute('data-original') })) };
  for (const id of ['command', 'args', 'downloads', 'type', 'client', 'labels', 'suite', 'timeoutMin', 'priority', 'powerStart', 'powerEnd']) form[id] = $(id).value;
  vscode.postMessage({ type: 'rerun', form });
};
window.addEventListener('message', ({ data }) => { if (data.type === 'error') { say(data.message); go.disabled = false; } });
`;
    return page(this.panel.webview, { title: `Rerun ${id}`, body, script, extraCss: css });
  }
}
