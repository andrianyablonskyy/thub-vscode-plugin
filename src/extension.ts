// thub for VS Code: wires the pieces together on activation — nothing else.

import * as vscode from 'vscode';
import * as fs from 'node:fs';
import { ThubCli, ThubError } from './cli/ThubCli';
import { AgentRuntime } from './cli/AgentRuntime';
import { SessionManager } from './session/SessionManager';
import { supportsResourceFeature } from './session/resourceFeatures';
import { BoardsTree } from './views/BoardsTree';
import { treeItemAddress, treeItemBoardId, treeItemClient, treeItemForwardName, treeItemIndex, treeItemName } from './views/treeActions';
import { PortsView } from './views/PortsView';
import { StatusBar } from './views/StatusBar';
import { SerialTerminals } from './serial/SerialTerminal';
import { DEFAULT_LAUNCH, DebugTracker, ThubDebugProvider } from './debug/ThubDebugProvider';
import { Flasher, ThubTaskProvider } from './flash/Flasher';
import { FlashAfterBuild } from './flash/FlashAfterBuild';
import { FlashSettingsPanel } from './flash/FlashSettingsPanel';
import { VideoPanel } from './video/VideoPanel';
import { Power } from './power/Power';
import { addForward, editForward, removeForward } from './forward/Forwards';
import { ForwardStore } from './forward/ForwardStore';
import { ServicePanel } from './forward/ServicePanel';
import { RttStore } from './rtt/RttStore';
import { configureRtt, openRtt, removeRtt } from './rtt/Rtt';
import { RttTerminals } from './rtt/RttTerminal';
import { Jobs } from './jobs/Jobs';
import { reserveFlow } from './reserve/reserveFlow';
import { Log } from './util/log';
import { mainFolder, settings } from './util/config';
import { formatLeft, msUntil } from './cli/parse';

const KEY_SECRET = 'thub.key';

export function activate(context: vscode.ExtensionContext): void {
  const log = new Log(),
    forwardStore = new ForwardStore(context.globalState),
    rttStore = new RttStore(context.globalState),
    agentRuntime = new AgentRuntime({
      globalStoragePath: context.globalStorageUri.fsPath,
      cliPath: settings.cliPath
    }),
    cli = new ThubCli({
      cliPath: () => agentRuntime.cliPath,
      url: settings.url,
      key: async () => {
        const key = await context.secrets.get(KEY_SECRET);
        log.setSecret(key);
        return key;
      },
      log: log.line
    }),
    mgr = new SessionManager(cli, log.line, forwardStore, rttStore),
    power = new Power(cli, mgr),
    serial = new SerialTerminals(),
    rttTerminals = new RttTerminals(),
    jobs = new Jobs(cli, mgr),
    debugTracker = new DebugTracker(mgr, () => {
      statusBar.update();
      ports.refresh();
    }),
    flasher = new Flasher(mgr, context.workspaceState, log, (reservationId) => debugTracker.debugSession(reservationId)),
    fab = new FlashAfterBuild(mgr, flasher, power, serial, context.workspaceState, log.line),
    tree = new BoardsTree(mgr),
    treeView = vscode.window.createTreeView('thub.boards', { treeDataProvider: tree, showCollapseAll: false }),
    ports = new PortsView(mgr, debugTracker, () => cli.getFeatures(), log.line),
    statusBar = new StatusBar(mgr, debugTracker);

  context.subscriptions.push(
    log, mgr, jobs, debugTracker, fab, treeView, ports, statusBar,
    treeView.onDidChangeVisibility((e) => mgr.setVisible(e.visible)),
    vscode.window.registerWebviewViewProvider('thub.ports', ports),
    vscode.tasks.registerTaskProvider('thub', new ThubTaskProvider(flasher)),
    vscode.debug.registerDebugConfigurationProvider('thub', new ThubDebugProvider(mgr)),
    vscode.debug.registerDebugConfigurationProvider('thub', { provideDebugConfigurations: () => [DEFAULT_LAUNCH] },
      vscode.DebugConfigurationProviderTriggerKind.Dynamic),
    mgr.onDidStartSession((session) => {
      session.onDidReconnect(() => void debugTracker.offerReattach(session));
    })
  );

  // Every command reports its failure; an auth/usage failure (exit 4) offers Sign in.
  const command = (id: string, fn: (...args: never[]) => unknown) => context.subscriptions.push(
    vscode.commands.registerCommand(id, async (...args: never[]) => {
      try {
        if (id !== 'thub.showLog' && id !== 'thub.signIn'){
          await agentReady;
          if (agentError){
            throw agentError;
          }
        }
        return await fn(...args);
      }
      catch (err){
        const message = (err as Error).message;
        log.line(`${id}: ${message}`);
        if (err instanceof ThubError && err.kind === 'auth' && /key|sign in|401|THUB_KEY|access/i.test(message)){
          const pick = await vscode.window.showErrorMessage(`thub: ${message}`, 'Sign in to thub');
          if (pick){
            await vscode.commands.executeCommand('thub.signIn');
          }
        }
        else if (!/^Canceled/.test(message)){
          void vscode.window.showErrorMessage(`thub: ${message}`);
        }
        return undefined;
      }
    })
  );
  const selectedClient = (value?: unknown, explicit?: unknown): string | undefined => {
    const name = typeof explicit === 'string' ? explicit : treeItemClient(value) || treeItemName(value);
    if (name && mgr.findMine(name)){
      mgr.selectResource(name);
      return name;
    }
    return undefined;
  };
  const requireResourceFeature = (client: string | undefined, feature: 'uart' | 'rtt' | 'video', label: string): void => {
    const resource = mgr.findMine(client);
    if (resource && !supportsResourceFeature(resource, feature)){
      throw new Error(`${label} is not available for SIL resources`);
    }
  };

  command('thub.signIn', async () => {
    const url = await vscode.window.showInputBox({
      title: 'thub: Sign in (1/2)', prompt: 'Your TestHub Coordinator', value: settings.url() || 'https://',
      validateInput: (v) => (/^https?:\/\/[^/\s]+/.test(v.trim()) ? undefined : 'An http(s):// address, e.g. https://thub.example.com')
    });
    if (!url){
      return;
    }
    const key = await vscode.window.showInputBox({
      title: 'thub: Sign in (2/2)', prompt: 'Your access key (from your dashboard profile, or an admin) — kept in VS Code\'s secret storage',
      password: true, placeHolder: 'thk_…', ignoreFocusOut: true
    });
    if (!key){
      return;
    }
    await vscode.workspace.getConfiguration('thub').update('url', url.trim().replace(/\/+$/, ''), vscode.ConfigurationTarget.Global);
    await context.secrets.store(KEY_SECRET, key.trim());
    mgr.forgetIdentity();
    await mgr.refresh();
    if (!mgr.signedIn){
      throw new Error(mgr.lastError || 'Sign-in failed');
    }
    const who = mgr.me?.user ? `${mgr.me.user.username} (${mgr.me.user.role})` : mgr.me?.name || 'your key';
    void vscode.window.showInformationMessage(`thub: signed in to ${url} as ${who}`);
  });
  command('thub.signOut', async () => {
    mgr.activeSessions.forEach((session) => session.end('Signed out'));
    await context.secrets.delete(KEY_SECRET);
    mgr.forgetIdentity();
    mgr.setSignedIn(false);
    await mgr.refresh();
  });
  command('thub.refresh', () => mgr.refresh());
  command('thub.showLog', () => log.show());
  command('thub.reserve', (value?: unknown) => {
    const name = mgr.resources.find((resource) => resource.id === treeItemBoardId(value))?.name || treeItemName(value);
    return reserveFlow(mgr, name);
  });
  command('thub.extend', async (value?: unknown) => {
    const client = selectedClient(value);
    await mgr.extend(60, client);
    const mine = mgr.findMine(client);
    if (mine?.reservation){
      void vscode.window.showInformationMessage(`thub: ${mine.name} is yours for ${formatLeft(msUntil(mine.reservation.until))} more`);
    }
  });
  command('thub.release', async (value?: unknown) => {
    const client = selectedClient(value),
      name = client || mgr.mine?.name || mgr.session?.client;
    if (!name){
      return;
    }
    const ok = await vscode.window.showWarningMessage(`Release ${name}? Its terminals, camera and debug session close.`, { modal: true }, 'Release');
    if (ok){
      await mgr.release(name);
    }
  });
  command('thub.connect', async (value?: unknown) => {
    const session = await mgr.connect(selectedClient(value));
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `thub: connecting to ${session.client}` },
      () => session.whenUp());
  });
  command('thub.flash', async (value?: unknown) => {
    const cfg = settings.flashAfterBuild(mainFolder());
    // A GDB record carries its ST-Link index, so no probe picker is shown.
    await flasher.flash({ verify: cfg.verify, then: 'run', target: cfg.target || undefined, client: selectedClient(value), probe: treeItemIndex(value) });
  });
  command('thub.buildAndFlash', () => fab.buildAndFlash());
  command('thub.configureFlashAfterBuild', () => FlashSettingsPanel.show(fab, mgr));
  command('thub.toggleFlashAfterBuild', () => fab.toggle());
  command('thub.debug', async (value?: unknown) => {
    const folder = mainFolder(),
      client = selectedClient(value);
    // Same as Flash: a missing ELF asks for the file instead of failing in the debugger.
    let executable = await flasher.resolveImage(undefined, folder);
    if (!fs.existsSync(executable)){
      const picked = await flasher.pickImage(executable, client ?? 'the reserved board');
      if (!picked){
        return;
      }
      executable = picked;
    }
    // A GDB record carries its ST-Link index; debug that probe.
    const probe = treeItemIndex(value);
    await vscode.debug.startDebugging(folder, {
      ...DEFAULT_LAUNCH, executable, thubClient: client, ...(probe !== undefined ? { probe } : {})
    });
  });
  command('thub.reattachDebugger', () => debugTracker.reattach());
  command('thub.openSerial', async (value?: unknown, client?: string) => {
    const target = selectedClient(value, client);
    requireResourceFeature(target, 'uart', 'UART');
    const session = await mgr.ensureUp('The serial port', undefined, target),
      uarts = session.ready?.ports.filter((p) => p.kind === 'uart') || [];
    if (!uarts.length){
      throw new Error(`${session.client} has no UARTs`);
    }
    let n = treeItemIndex(value);
    if (n === undefined){
      n = uarts.length === 1 ? uarts[0].index : (await vscode.window.showQuickPick(
        uarts.map((u) => ({ label: `UART ${u.index}`, description: `${u.label} · ${u.baudRate || 115200} 8N1 · 127.0.0.1:${u.port}`, index: u.index })),
        { title: `thub: ${session.client} — which UART?` }))?.index;
    }
    if (n !== undefined){
      serial.show(session, n);
    }
  });
  const requireRttFeature = async () => {
    if (!(await cli.getFeatures()).connectRtt){
      throw new Error('The configured thub CLI does not support `connect --rtt`; clear thub.cliPath to use the extension-managed CLI, or update the configured CLI.');
    }
  };
  command('thub.addRtt', async (value?: unknown) => {
    await requireRttFeature();
    const target = selectedClient(value);
    requireResourceFeature(target, 'rtt', 'RTT');
    await configureRtt(mgr, rttTerminals, undefined, target);
  });
  command('thub.configureRtt', async (value?: unknown, client?: string) => {
    await requireRttFeature();
    const target = selectedClient(value, client);
    requireResourceFeature(target, 'rtt', 'RTT');
    await configureRtt(mgr, rttTerminals, treeItemIndex(value), target);
  });
  command('thub.openRtt', async (value?: unknown, client?: string) => {
    const index = treeItemIndex(value);
    if (index === undefined){
      throw new Error('Select an ST-Link RTT reader to open');
    }
    await requireRttFeature();
    const target = selectedClient(value, client);
    requireResourceFeature(target, 'rtt', 'RTT');
    await openRtt(mgr, rttTerminals, index, target);
  });
  command('thub.removeRtt', async (value?: unknown, client?: string) => {
    const index = treeItemIndex(value);
    if (index === undefined){
      throw new Error('Select an ST-Link RTT reader to remove');
    }
    const target = selectedClient(value, client);
    requireResourceFeature(target, 'rtt', 'RTT');
    await removeRtt(mgr, rttTerminals, index, target);
  });
  command('thub.openVideo', async (value?: unknown) => {
    const target = selectedClient(value);
    requireResourceFeature(target, 'video', 'Camera');
    const session = await mgr.ensureUp('The camera', undefined, target);
    if (!session.videoUrl){
      throw new Error(`${session.client} has no camera (runners with one carry the label video-stream)`);
    }
    VideoPanel.show(session, power);
  });
  command('thub.powerCycle', () => power.run('reset', { delaySec: 2, client: debugTracker.active?.configuration.thubClient }));
  command('thub.powerOn', () => power.run('on'));
  command('thub.powerOff', () => power.run('off'));
  const requireForwardFeature = async () => {
    if (!(await cli.getFeatures()).connectForward){
      throw new Error('The configured thub CLI does not support `connect --forward`; clear thub.cliPath to use the extension-managed CLI, or update the configured CLI.');
    }
  };
  command('thub.addForward', async (value?: unknown) => {
    await requireForwardFeature();
    await addForward(mgr, selectedClient(value));
  });
  const selectedForwardName = (value: unknown): string | undefined => {
    if (typeof value === 'string'){
      return value;
    }
    if (value && typeof value === 'object' && 'service' in value){
      const service = value.service;
      if (service && typeof service === 'object' && 'name' in service && typeof service.name === 'string'){
        return service.name;
      }
    }
    if (value && typeof value === 'object' && 'label' in value && typeof value.label === 'string'){
      return value.label;
    }
    return undefined;
  };
  command('thub.updateForward', async (value?: unknown, client?: string) => {
    await requireForwardFeature();
    const name = treeItemForwardName(value) || selectedForwardName(value),
      targetClient = selectedClient(value, client);
    if (typeof name !== 'string'){
      throw new Error('Select a forwarded service to update');
    }
    await editForward(mgr, name, targetClient);
  });
  command('thub.removeForward', async (value?: unknown, client?: string) => {
    const name = treeItemForwardName(value) || selectedForwardName(value),
      targetClient = selectedClient(value, client);
    if (typeof name !== 'string'){
      throw new Error('Select a forwarded service to remove');
    }
    await removeForward(mgr, name, targetClient);
  });
  command('thub.forwardPort', async (value?: unknown) => {
    await requireForwardFeature();
    await addForward(mgr, selectedClient(value));
  });
  command('thub.openForward', async (value?: unknown, client?: string) => {
    const name = treeItemForwardName(value) || selectedForwardName(value),
      targetClient = selectedClient(value, client);
    if (typeof name !== 'string'){
      throw new Error('Select a forwarded service to open');
    }
    const session = await mgr.ensureUp('The forwarded service', undefined, targetClient),
      service = session.ready?.forwards?.find((f) => f.name === name);
    if (!service){
      throw new Error(`${name} is not available on ${session.client}`);
    }
    await ServicePanel.show(session, service);
  });
  command('thub.copyForward', async (value?: unknown, client?: string) => {
    const name = treeItemForwardName(value) || selectedForwardName(value),
      targetClient = selectedClient(value, client),
      service = mgr.getSession(targetClient || '')?.ready?.forwards?.find((f) => f.name === name);
    if (!service){
      throw new Error('Select an available forwarded service to copy');
    }
    const uri = await vscode.env.asExternalUri(vscode.Uri.parse(`http://127.0.0.1:${service.port}/`));
    await vscode.env.clipboard.writeText(uri.toString());
    void vscode.window.setStatusBarMessage(`thub: copied ${name}`, 3000);
  });
  command('thub.openJobLog', (value?: unknown) => jobs.openLog(value));
  command('thub.rerunJob', (value?: unknown) => jobs.rerun(value, { edit: false }));
  command('thub.editAndRerunJob', (value?: unknown) => jobs.rerun(value, { edit: true }));
  command('thub.cancelJob', (value?: unknown) => jobs.cancel(value));
  command('thub.openJobInBrowser', (value?: unknown) => jobs.openInBrowser(value));
  command('thub.copyEndpoint', async (node?: unknown) => {
    const address = treeItemAddress(node);
    if (!address){
      throw new Error('Select an endpoint to copy');
    }
    await vscode.env.clipboard.writeText(address);
    void vscode.window.setStatusBarMessage(`thub: copied ${address}`, 3000);
  });

  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('thub.url') || e.affectsConfiguration('thub.cliPath')){
      cli.reset();
      mgr.forgetIdentity();
      void start();
    }
  }));

  let agentError: Error | undefined,
    agentReady: Promise<void> = Promise.resolve();
  void start();

  function start(): Promise<void> {
    agentError = undefined;
    agentReady = startup(cli, mgr, log, agentRuntime).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      agentError = err instanceof Error ? err : new Error(message);
      log.line(`Agent CLI initialization failed: ${message}`);
      void vscode.commands.executeCommand('setContext', 'thub.signedIn', false);
      void vscode.window.showErrorMessage(`thub: ${message}`);
    });
    return agentReady;
  }
}

/** The thub CLI is there and new enough; then the first refresh. */
async function startup(cli: ThubCli, mgr: SessionManager, log: Log, agentRuntime: AgentRuntime): Promise<void> {
  const version = await agentRuntime.ensure(cli);
  log.line(`thub CLI ${version} (${cli.command})`);
  await mgr.refresh();
}

export function deactivate(): void {
  // Disposables (the session's thub connect included) go with the context.
}
