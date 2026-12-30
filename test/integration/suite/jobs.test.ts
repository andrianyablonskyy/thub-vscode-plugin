import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

// A thub that knows one failed job, and one more once it's rerun. It keeps
// the arguments it got, and the changes of a rerun, in the folder it's in.
const FAKE = `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), args = process.argv.slice(2), cmd = args[0];
const job = (id, env) => ({ id, state: 'FAILED', spec: { target: { type: 'sw' }, command: 'make', timeoutSec: 60, priority: 50, ...(env ? { env } : {}) } });
const out = (x) => console.log(JSON.stringify(x));
if (cmd === '--version') console.log('9.9.9');
else if (args.includes('--help')) console.log({ '--help': '  logs <jobId>\\n  rerun <jobId>', reserve: '--for', connect: 'NDJSON --forward --rtt <channel[,target]>', whoami: '--json' }[cmd] || '');
else if (cmd === 'resources') out([]);
else if (cmd === 'jobs') out([job('A-00042')]);
else if (cmd === 'whoami') out({ kind: 'cli', user: { username: 'alice', role: 'user' } });
else if (cmd === 'status') { out(job(args[1], args[1] === 'A-00043' ? { TOKEN: '***' } : null)); process.exitCode = 1; }
else if (cmd === 'rerun') { fs.writeFileSync(path.join(__dirname, 'rerun.json'), JSON.stringify({ args, edits: process.env.THUB_RERUN_EDITS })); out({ jobId: 'M-00001' }); }
else if (cmd === 'logs') {
  for (let i = 1; i <= 3000; i++) out({ event: 'log', seq: i, ts: '2026-12-30T12:00:00Z', stream: 'runner', line: '\\u001b[31m' + args[1] + ' line ' + i + '\\u001b[0m' });
  out({ event: 'end', state: 'FAILED' });
  process.exitCode = 1;
}
`;

const until = async <T>(what: string, get: () => T | undefined | false): Promise<T> => {
  for (let i = 0; i < 100; i++){
    const value = get();
    if (value){
      return value;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
};

(process.platform === 'win32' ? suite.skip : suite)('jobs in VS Code', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thub-fake-')),
    config = () => vscode.workspace.getConfiguration('thub'),
    logOf = (id: string) => vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === `thub-job:/${id}.log`);
  let before: string | undefined;

  suiteSetup(async () => {
    fs.writeFileSync(path.join(dir, 'thub'), FAKE, { mode: 0o755 });
    before = config().get('cliPath');
    await config().update('cliPath', path.join(dir, 'thub'), vscode.ConfigurationTarget.Workspace);
  });
  suiteTeardown(() => config().update('cliPath', before, vscode.ConfigurationTarget.Workspace));

  test('a job\'s log opens as a read-only document, whole and at its end', async () => {
    await vscode.commands.executeCommand('thub.openJobLog', 'A-00042');
    const editor = await until('the whole log', () => {
        const e = logOf('A-00042');
        return e?.document.getText().includes('finished: FAILED') && e;
      }),
      lines = editor.document.getText().trimEnd().split('\n');
    assert.equal(lines.length, 3001);
    assert.match(lines[0], /^\d\d:\d\d:\d\d \[runner\] A-00042 line 1$/);
    assert.equal(editor.document.languageId, 'log');
    await until('the view at the end', () => (editor.visibleRanges.at(-1)?.end.line ?? 0) >= 3000);
  });

  test('a job with variables opens the form, and nothing is submitted by itself', async () => {
    await vscode.commands.executeCommand('thub.rerunJob', 'A-00043');
    await until('the form', () => vscode.window.tabGroups.all.some((g) => g.tabs.some((t) => t.label === 'thub: Rerun A-00043')));
    assert.equal(fs.existsSync(path.join(dir, 'rerun.json')), false);
  });
});
