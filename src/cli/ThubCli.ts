// The thub CLI (the Agent), wrapped: every call the extension makes to the
// Coordinator goes through here. No VS Code dependency, so it's unit-tested
// with a fake spawn.

import { spawn as spawnProcess, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { errorMessage, exitKind, mask, parseJsonOutput, type ExitKind } from './parse';
import type { Features, ForwardConfig, Job, JobDetails, Me, RerunEdits, Resource, RttConfig } from './types';

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export interface CliOptions {
  /** thub.cliPath, or "" for thub on PATH. */
  cliPath: () => string;
  /** thub.url (or undefined: the CLI's own config). */
  url: () => string | undefined;
  /** The access key, from secret storage. */
  key: () => Promise<string | undefined>;
  log: (line: string) => void;
  spawn?: SpawnFn;
  platform?: NodeJS.Platform;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Added to the child's environment: never logged, unlike its arguments. */
  extraEnv?: NodeJS.ProcessEnv;
}

/** Carries a rerun's changes, secrets included, to `thub rerun --edits-env`. */
const EDITS_ENV = 'THUB_RERUN_EDITS';

/** A thub command that didn't exit 0: its code, kind and message. */
export class ThubError extends Error {
  constructor(public readonly code: number | null, public readonly kind: ExitKind, message: string, public readonly stderr = ''){
    super(message);
    this.name = 'ThubError';
  }
}

export class ThubCli {
  private features?: Promise<Features>;
  private readonly spawnFn: SpawnFn;
  private readonly platform: NodeJS.Platform;

  constructor(private readonly opts: CliOptions){
    this.spawnFn = opts.spawn ?? spawnProcess;
    this.platform = opts.platform ?? process.platform;
  }

  get command(): string {
    return this.opts.cliPath().trim() || 'thub';
  }

  private launch(args: string[], options: SpawnOptions): ChildProcess {
    const command = this.command;
    if (this.platform !== 'win32'){
      return this.spawnFn(command, args, options);
    }

    const invocation = Buffer.from(JSON.stringify({ command, args }), 'utf8').toString('base64'),
      script = [
        '$request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:THUB_CLI_INVOCATION)) | ConvertFrom-Json',
        '$arguments = [string[]]$request.args',
        '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
        '$OutputEncoding = [Console]::OutputEncoding',
        '& $request.command @arguments',
        'exit $LASTEXITCODE'
      ].join('; '),
      encodedScript = Buffer.from(script, 'utf16le').toString('base64'),
      env = { ...(options.env as NodeJS.ProcessEnv), THUB_CLI_INVOCATION: invocation },
      child = this.spawnFn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodedScript], { ...options, env });
    if (child.pid){
      const kill = child.kill.bind(child);
      child.kill = (signal) => {
        const result = spawnSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
        if (result.error || result.status !== 0){
          this.opts.log(`Unable to terminate the thub process tree${result.error ? `: ${result.error.message}` : ''}`);
          return kill(signal);
        }
        return true;
      };
    }
    return child;
  }

  /** The child's environment: URL and key from VS Code, self-update off. */
  async env(): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = { ...process.env, THUB_NO_SELF_UPDATE: '1' },
      url = this.opts.url()?.trim(),
      key = await this.opts.key();
    if (url){
      env.THUB_URL = url;
    }
    if (key){
      env.THUB_KEY = key;
    }
    return env;
  }

  /** Runs `thub <args>` (an argument array — never a shell string). */
  async run(args: string[], { timeoutMs = 60_000, signal, extraEnv }: RunOptions = {}): Promise<RunResult> {
    const env = { ...await this.env(), ...extraEnv },
      key = env.THUB_KEY;
    this.opts.log(`$ thub ${args.join(' ')}`);
    return new Promise((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = this.launch(args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      }
      catch (err){
        return reject(err);
      }
      let stdout = '',
        stderr = '';
      const timer = setTimeout(() => child.kill(), timeoutMs),
        onAbort = () => child.kill();
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout?.on('data', (d) => {
        stdout += d;
      });
      child.stderr?.on('data', (d) => {
        stderr += d;
      });
      child.on('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        reject(err.code === 'ENOENT'
          ? new ThubError(null, 'unknown', `The thub Agent CLI isn't available (${this.command} not found). Clear thub.cliPath to let the extension install it, or set thub.cliPath to an installed CLI.`)
          : err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (stderr.trim()){
          this.opts.log(mask(stderr.trimEnd(), key));
        }
        resolve({ code, stdout, stderr });
      });
    });
  }

  /** Runs it and throws a ThubError unless it exits 0. */
  async ok(args: string[], opts?: RunOptions): Promise<string> {
    const r = await this.run(args, opts);
    if (r.code !== 0){
      throw new ThubError(r.code, exitKind(r.code), errorMessage(r.stderr, `thub ${args[0]} exited with ${r.code}`), r.stderr);
    }
    return r.stdout;
  }

  async json<T>(args: string[], opts?: RunOptions): Promise<T> {
    return parseJsonOutput<T>(await this.ok([...args, '--json'], opts));
  }

  /** `thub --version`, or null when there's no thub. */
  async version(): Promise<string | null> {
    try {
      const r = await this.run(['--version'], { timeoutMs: 15_000 });
      return r.code === 0 ? r.stdout.trim() : null;
    }
    catch {
      return null;
    }
  }

  /** What this thub can do, from its --help (cached until reset()). */
  getFeatures(): Promise<Features> {
    this.features ??= (async () => {
      const help = async (...cmd: string[]) => {
          try {
            const r = await this.run([...cmd, '--help'], { timeoutMs: 15_000 });
            return r.code === 0 ? r.stdout : '';
          }
          catch {
            return '';
          }
        },
        [version, reserve, connect, whoami, power, commands] = await Promise.all([
          this.version(), help('reserve'), help('connect'), help('whoami'), help('power'), help()
        ]);
      return {
        version,
        reserve: /--for/.test(reserve),
        connectNdjson: /NDJSON/i.test(connect),
        connectForward: /--forward/.test(connect),
        connectRtt: /--rtt/.test(connect),
        connectRttTarget: /channel\[,target\]/i.test(connect),
        whoamiJson: /--json/.test(whoami),
        powerByClient: /<client>/.test(power),
        // A command's own line (two spaces, name, arguments), not a wrapped description starting with the word.
        jobLogs: /^ {2}logs [[<]/m.test(commands),
        jobRerun: /^ {2}rerun [[<]/m.test(commands)
      };
    })();
    return this.features;
  }

  reset(): void {
    this.features = undefined;
  }

  resources(): Promise<Resource[]> {
    return this.json<Resource[]>(['resources']);
  }

  async whoami(): Promise<Me> {
    if ((await this.getFeatures()).whoamiJson){
      return this.json<Me>(['whoami']);
    }
    // An older thub: its text, "alice (User) <a@x>" or `CI token "name"`.
    const text = (await this.ok(['whoami'])).trim(),
      ci = /^CI token "(.*)"/.exec(text);
    if (ci){
      return { kind: 'ci', name: ci[1] };
    }
    const m = /^(\S+)\s+\(([^)]+)\)/.exec(text);
    return { kind: 'cli', user: { username: m ? m[1] : text.split(/\s/)[0], role: m ? m[2].toLowerCase() : 'user' } };
  }

  async jobs(): Promise<Job[]> {
    return this.json<Job[]>(['jobs', '--mine']);
  }

  /** One job in full. Its exit code is the job's verdict: only 4 is a failure. */
  async job(id: string): Promise<JobDetails> {
    const r = await this.run(['status', id, '--json']);
    if (r.code === null || exitKind(r.code) === 'auth' || !r.stdout.trim()){
      throw new ThubError(r.code, exitKind(r.code), errorMessage(r.stderr, `thub status exited with ${r.code}`), r.stderr);
    }
    return parseJsonOutput<JobDetails>(r.stdout);
  }

  async cancelJob(id: string): Promise<void> {
    await this.ok(['cancel', id]);
  }

  /** A new job from a finished one. The changes hold secrets: they go in the environment. */
  async rerun(id: string, edits: RerunEdits): Promise<{ jobId: string }> {
    return this.json<{ jobId: string }>(['rerun', id, '--detach', '--edits-env', EDITS_ENV], {
      extraEnv: { [EDITS_ENV]: JSON.stringify(edits) }
    });
  }

  /** The long-lived `thub logs --follow` child of an open job log: NDJSON (JobEvent). */
  async startLogs(id: string): Promise<ChildProcess> {
    const args = ['logs', id, '--follow', '--json'];
    this.opts.log(`$ thub ${args.join(' ')}`);
    return this.launch(args, { env: await this.env(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  }

  /** Reserves (or, already yours, extends from now) for `minutes`. */
  reserve(client: string, minutes: number): Promise<Resource> {
    return this.json<Resource>(['reserve', client, '--for', `${minutes}m`]);
  }

  release(client: string): Promise<Resource & { released: boolean }> {
    return this.json<Resource & { released: boolean }>(['release', client]);
  }

  /** USB power of the Client running job `jobId` (README §8.7). */
  power(action: 'on' | 'off' | 'reset', jobId: string, { port, delaySec }: { port?: number; delaySec?: number } = {}): Promise<unknown> {
    return this.json(['power', action, jobId,
      ...(port ? ['--port', String(port)] : []),
      ...(action === 'reset' && delaySec !== undefined ? ['--delay', String(delaySec)] : [])]);
  }

  /** The long-lived `thub connect` child of a session. */
  async startConnect(
    client: string,
    ports: { uart: number; gdb: number; video: number },
    target?: string,
    forwards: ForwardConfig[] = [],
    rtts: RttConfig[] = []
  ): Promise<ChildProcess> {
    const args = ['connect', client, '--json',
      '--uart-port', String(ports.uart), '--gdb-port', String(ports.gdb), '--video-port', String(ports.video),
      ...forwards.flatMap((f) => ['--forward', `${f.name}=${f.clientPort}`]),
      ...rtts.flatMap((r) => ['--rtt', `${r.index}=${r.address},${r.size},${r.channel}${r.target ? `,${r.target}` : ''}`]),
      ...(target ? ['--target', target] : [])];
    this.opts.log(`$ thub ${args.join(' ')}`);
    return this.launch(args, { env: await this.env(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  }
}
