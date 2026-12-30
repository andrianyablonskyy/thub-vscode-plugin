import * as assert from 'node:assert/strict';
import { formatJobEvent, LogBuffer, parseJobLine, plainText } from '../../src/jobs/jobText';
import { rerunEdits, type RerunForm } from '../../src/jobs/rerunEdits';
import type { JobSpec } from '../../src/cli/types';

suite('job logs', () => {
  test('events as text; anything else on stdout is ignored', () => {
    assert.match(formatJobEvent({ event: 'log', seq: 1, ts: '2026-12-30T12:00:00Z', stream: 'uart', line: 'boot' }), /^\d\d:\d\d:\d\d \[uart\] boot$/);
    assert.equal(formatJobEvent({ event: 'log', seq: 1, ts: '', stream: 'runner', line: 'x' }), '[runner] x');
    assert.equal(formatJobEvent({ event: 'state', state: 'RUNNING', resource: 'SIL-4' }), '── RUNNING on SIL-4');
    assert.equal(formatJobEvent({ event: 'end', state: 'FAILED' }), '── finished: FAILED');
    assert.deepEqual(parseJobLine('{"event":"end","state":"PASSED"}'), { event: 'end', state: 'PASSED' });
    assert.equal(parseJobLine('npm warn'), null);
    assert.equal(parseJobLine('{"event":'), null);
  });

  test('colours, links and redrawn lines come out as a terminal would leave them', () => {
    assert.equal(plainText('\x1b[1;31mFAIL\x1b[0m t1'), 'FAIL t1');
    assert.equal(plainText('\x1b]8;;https://x\x07link\x1b]8;;\x07'), 'link');
    assert.equal(plainText('10%\r50%\r100%\r'), '100%');
    assert.equal(plainText('a [b] c'), 'a [b] c');
  });

  test('a huge log loses its oldest lines, and says so', () => {
    const buffer = new LogBuffer(100);
    for (let i = 1; i <= 50; i++){
      buffer.push(`line ${i}`);
    }
    const lines = buffer.toString().trimEnd().split('\n'),
      dropped = Number(/first (\d+) lines/.exec(lines[0])?.[1]);
    assert.ok(buffer.toString().length < 250);
    assert.equal(lines.at(-1), 'line 50');
    assert.equal(lines[1], `line ${dropped + 1}`);
    assert.equal(new LogBuffer().toString(), '');
  });
});

suite('rerun', () => {
  const job: JobSpec = {
      target: { type: 'hw', labels: ['l1'], client: 'res_1' }, command: 'a\nb', args: ['one\ntwo'], suite: 'unit', downloads: [],
      timeoutSec: 1800, priority: 50, power: { onStart: 'reset', resetDelaySec: 3 }, env: { A: '***', B: '***' }
    },
    form: RerunForm = {
      command: 'a\nb', args: 'one\ntwo', downloads: '', type: 'hw', client: 'res_1', labels: 'l1', suite: 'unit', timeoutMin: '30', priority: '50',
      powerStart: 'reset', powerEnd: '', dryRun: false, env: [{ name: 'A', value: '1', original: true }]
    },
    edits = (over: Partial<RerunForm> = {}) => rerunEdits(job, { ...form, ...over });

  test('sends only what was changed; a removed variable is left out', () => {
    assert.deepEqual(edits(), { spec: {}, env: { A: '1' }, unsetEnv: ['B'] });
    assert.deepEqual(edits({ type: 'sw', client: '', labels: '', timeoutMin: '1.5', args: '-v\n-x', downloads: 'https://x/a\n' }).spec, {
      args: ['-v', '-x'], downloads: [{ url: 'https://x/a' }], timeoutSec: 90, target: { type: 'sw', client: null, labels: [] }
    });
    assert.deepEqual(edits({ powerEnd: 'off' }).spec, { power: { onStart: 'reset', onEnd: 'off', resetDelaySec: 3 } });
    assert.deepEqual(edits({ powerStart: '' }).spec, { power: null });
    assert.deepEqual(edits({ env: [...form.env, { name: 'KEY', value: 'x\ny', original: false }, { name: '', value: '', original: false }] }).env,
      { A: '1', KEY: 'x\ny' });
  });

  test('names what\'s missing or wrong', () => {
    assert.throws(() => edits({ env: [{ name: 'A', value: '', original: true }] }), /Enter the value of A/);
    assert.throws(() => edits({ env: [{ name: '1A', value: 'x', original: false }] }), /isn't a variable name/);
    assert.throws(() => edits({ env: [...form.env, ...form.env] }), /twice/);
    assert.throws(() => edits({ command: '\n' }), /command is empty/);
    assert.throws(() => edits({ timeoutMin: '0' }), /timeout/);
    assert.throws(() => edits({ priority: '1.5' }), /priority/);
  });
});
