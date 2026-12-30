// The Rerun form's fields -> the changes `thub rerun` sends. No VS Code
// dependency (unit-tested). The dashboard's form does the same
// (thub-coordinator public/js/rerun-form.js): keep them in step.

import type { JobPower, JobSpec, RerunEdits } from '../cli/types';

/** The fields as typed. */
export interface RerunForm {
  command: string;
  args: string;
  downloads: string;
  type: 'hw' | 'sw';
  client: string;
  labels: string;
  suite: string;
  timeoutMin: string;
  priority: string;
  powerStart: string;
  powerEnd: string;
  dryRun: boolean;
  env: Array<{ name: string; value: string; original: boolean }>;
}

const lines = (text: string) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
  same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Only what differs from the job. Throws, naming the field, on a mistake. */
export function rerunEdits(job: JobSpec, form: RerunForm): RerunEdits {
  const spec: RerunEdits['spec'] = {};

  if (!form.command.trim()){
    throw new Error('The command is empty');
  }
  if (form.command !== job.command){
    spec.command = form.command;
  }
  // As text: an argument with a line break of its own survives untouched.
  if (form.args !== (job.args || []).join('\n')){
    spec.args = form.args.split(/\r?\n/).filter((a) => a !== '');
  }
  const urls = lines(form.downloads);
  if (!same(urls, (job.downloads || []).map((d) => d.url))){
    spec.downloads = urls.map((url) => ({ url }));
  }
  const suite = form.suite.trim() || 'default';
  if (suite !== (job.suite || 'default')){
    spec.suite = suite;
  }

  const timeoutSec = Math.round(Number(form.timeoutMin) * 60),
    priority = Number(form.priority);
  if (!(timeoutSec >= 1)){
    throw new Error('The timeout must be a number of minutes above 0');
  }
  if (form.priority.trim() === '' || !Number.isInteger(priority) || priority < 0 || priority > 100){
    throw new Error('The priority must be a whole number from 0 to 100');
  }
  if (timeoutSec !== job.timeoutSec){
    spec.timeoutSec = timeoutSec;
  }
  if (priority !== job.priority){
    spec.priority = priority;
  }
  if (form.dryRun !== Boolean(job.dryRun)){
    spec.dryRun = form.dryRun;
  }

  const labels = form.labels.split(/[\s,;]+/).filter(Boolean),
    target: RerunEdits['spec']['target'] = {
      ...(form.type !== job.target.type ? { type: form.type } : {}),
      ...(form.client !== (job.target.client || '') ? { client: form.client || null } : {}),
      ...(!same(labels, job.target.labels || []) ? { labels } : {})
    };
  if (Object.keys(target).length){
    spec.target = target;
  }

  const old: JobPower = job.power || {};
  if (form.type === 'hw' && (form.powerStart !== (old.onStart || '') || form.powerEnd !== (old.onEnd || ''))){
    const resets = form.powerStart === 'reset' || form.powerEnd === 'reset';
    spec.power = form.powerStart || form.powerEnd ? {
      ...(form.powerStart ? { onStart: form.powerStart } : {}),
      ...(form.powerEnd ? { onEnd: form.powerEnd } : {}),
      ...(resets && old.resetDelaySec !== undefined ? { resetDelaySec: old.resetDelaySec } : {})
    } : null;
  }

  const env: Record<string, string> = {};
  for (const { name: raw, value, original } of form.env){
    const name = raw.trim();
    if (!name && !value){
      continue; // an added row left empty
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)){
      throw new Error(`"${name}" isn't a variable name: letters, digits and _, not starting with a digit`);
    }
    if (Object.hasOwn(env, name)){
      throw new Error(`${name} is there twice`);
    }
    if (original && !value){
      throw new Error(`Enter the value of ${name}, or remove it to run without it`);
    }
    env[name] = value;
  }
  return { spec, env, unsetEnv: Object.keys(job.env || {}).filter((name) => !Object.hasOwn(env, name)) };
}
