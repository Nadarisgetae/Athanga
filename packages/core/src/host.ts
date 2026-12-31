import { ModelGateway, type CanonicalMessage } from '@athanga/gateway';
import { Redactor, newId, protocolMessageSchema } from '@athanga/shared';
import { ContextEngine } from './context/engine.js';
import { ThreadConversationSource } from './context/thread-source.js';
import type { SummarizeRequest } from './context/types.js';
import { ControlChannel, type ControlPort } from './control.js';
import { openDatabase, type OpenedDatabase } from './db/database.js';
import { runMigrations } from './db/migrations.js';
import {
  MessagesRepo,
  ProjectsLookupRepo,
  ProviderKeysRepo,
  ProvidersRepo,
  SettingsRepo,
  SummariesRepo,
  ThreadsRepo,
  UsageRepo,
} from './db/repositories.js';
import { EventBus } from './event-bus.js';
import { RotatingJsonLogger, createSilentLogger, type Logger } from './logger.js';
import {
  DockerBackend,
  EnvManager,
  GitService,
  SnapshotService,
  SnapshotsRepo,
  WorktreeManager,
  WorktreesRepo,
} from './env/index.js';
import { McpManager, McpServersRepo } from './mcp/index.js';
import { PluginInstallRepo, PluginManager, createSkillTool } from './plugins/index.js';
import {
  ApprovalsRepo,
  AuditLogRepo,
  PermissionGuard,
  PermissionRulesRepo,
  buildM12SecretPatterns,
} from './permissions/index.js';
import { CoreError, Router } from './router.js';
import type { Service } from './service.js';
import { ProjectConfigLoader, ScopeResolver, ScopeRulesRepo } from './scopes/index.js';
import { ChatService } from './services/chat.js';
import { EnvService } from './services/env.js';
import { KeyGroupsRepo, LimitReportsRepo, LimitTracker } from './keys/index.js';
import { GatewayService, loadGatewayRuntimeConfig } from './services/gateway.js';
import { KEYS_SETTINGS_FREE_ONLY, KeysService } from './services/keys.js';
import { McpService } from './services/mcp.js';
import { PluginsService } from './services/plugins.js';
import { ProjectsReadService } from './services/projects-read.js';
import { AgentRuntime, CheckpointsRepo, RunEventsRepo, RunsRepo } from './runtime/index.js';
import { RuntimeService } from './services/runtime.js';
import { PermissionsService } from './services/permissions.js';
import { ScopesService } from './services/scopes.js';
import { ToolsService } from './services/tools.js';
import { ToolRegistry, createBuiltinTools } from './tools/index.js';
import { PersistenceService } from './services/persistence.js';
import { SystemService } from './services/system.js';
import { VaultService } from './services/vault.js';
import type { Transport } from './transport.js';
import { ControlChannelCipher } from './vault/cipher.js';
import { VaultStore } from './vault/vault-store.js';

export interface CoreHostOptions {
  readonly logger?: Logger | undefined;
  readonly redactor?: Redactor | undefined;
  readonly validateOutput?: boolean | undefined;
  readonly maxEventsPerStream?: number | undefined;
  readonly maxBytesPerStream?: number | undefined;
  readonly allowLoopbackProvidersForTests?: boolean | undefined;
  readonly controlPort?: ControlPort | undefined;
  readonly onShutdownComplete?: (() => void) | undefined;
}

function formatSummarizePrompt(req: SummarizeRequest): CanonicalMessage[] {
  const lines: string[] = [
    'Summarize the conversation below concisely. Preserve:',
    '- Goals',
    '- Decisions',
    '- File names',
    '- Open questions',
  ];
  if (req.previousSummary) {
    lines.push('', 'Previous summary:', req.previousSummary);
  }
  lines.push('', 'Messages to fold into the summary:');
  for (const m of req.messagesToSummarize) {
    const text = m.parts
      .map((p) => {
        if (p.type === 'text') return p.text;
        if (p.type === 'toolCall') return `[toolCall ${p.name}]`;
        if (p.type === 'toolResult') return `[toolResult ${p.content.slice(0, 200)}]`;
        return '[image]';
      })
      .join(' ');
    lines.push(`${m.role}: ${text}`);
  }
  return [{ role: 'user', parts: [{ type: 'text', text: lines.join('\n') }] }];
}

/**
 * Main Core daemon coordinator (zero Electron imports).
 * Owns `coreInstanceId`, `Router`, `EventBus`, `Logger`, `ControlChannel`, and registered services.
 */
export class CoreHost {
  readonly coreInstanceId = newId();
  readonly redactor: Redactor;
  readonly bus: EventBus;
  readonly router: Router;
  readonly systemService: SystemService;
  readonly persistenceService: PersistenceService;
  readonly vaultService: VaultService;
  readonly gatewayService: GatewayService;
  readonly keysService: KeysService;
  readonly chatService: ChatService;
  readonly permissionsService: PermissionsService;
  readonly envService: EnvService;
  readonly toolsService: ToolsService;
  readonly scopesService: ScopesService;
  readonly mcpService: McpService;
  readonly pluginsService: PluginsService;
  readonly projectsReadService: ProjectsReadService;
  readonly runtimeService: RuntimeService;

  private logger: Logger;
  private database: OpenedDatabase | null = null;
  private limitTracker: LimitTracker | null = null;
  private contextEngine: ContextEngine | null = null;
  private permissionGuard: PermissionGuard | null = null;
  private envManager: EnvManager | null = null;
  private toolRegistry: ToolRegistry | null = null;
  private scopeResolver: ScopeResolver | null = null;
  private mcpManager: McpManager | null = null;
  private pluginManager: PluginManager | null = null;
  private agentRuntime: AgentRuntime | null = null;
  private threadsRepo: ThreadsRepo | null = null;
  private messagesRepo: MessagesRepo | null = null;
  private summariesRepo: SummariesRepo | null = null;
  private projectsLookupRepo: ProjectsLookupRepo | null = null;
  private readonly allowLoopbackProvidersForTests: boolean;
  private readonly ownsLogger: boolean;
  private readonly services: Service[] = [];
  private control: ControlChannel | null = null;
  private readonly onShutdownComplete: (() => void) | undefined;
  private stopping = false;

  constructor(options: CoreHostOptions = {}) {
    this.redactor = options.redactor ?? new Redactor(buildM12SecretPatterns());
    this.ownsLogger = options.logger === undefined;
    this.logger = options.logger ?? createSilentLogger();
    this.allowLoopbackProvidersForTests = options.allowLoopbackProvidersForTests ?? false;
    this.onShutdownComplete = options.onShutdownComplete;

    this.bus = new EventBus({
      maxEventsPerStream: options.maxEventsPerStream,
      maxBytesPerStream: options.maxBytesPerStream,
    });
    this.router = new Router({
      coreInstanceId: this.coreInstanceId,
      logger: this.logger,
      validateOutput: options.validateOutput,
    });

    this.systemService = new SystemService(this.coreInstanceId);
    this.registerService(this.systemService);
    this.persistenceService = new PersistenceService();
    this.registerService(this.persistenceService);
    this.vaultService = new VaultService();
    this.registerService(this.vaultService);
    this.gatewayService = new GatewayService();
    this.registerService(this.gatewayService);
    this.keysService = new KeysService();
    this.registerService(this.keysService);
    this.chatService = new ChatService();
    this.registerService(this.chatService);
    this.permissionsService = new PermissionsService();
    this.registerService(this.permissionsService);
    this.envService = new EnvService();
    this.registerService(this.envService);
    this.toolsService = new ToolsService();
    this.registerService(this.toolsService);
    this.scopesService = new ScopesService();
    this.registerService(this.scopesService);
    this.mcpService = new McpService();
    this.registerService(this.mcpService);
    this.pluginsService = new PluginsService();
    this.registerService(this.pluginsService);
    this.projectsReadService = new ProjectsReadService();
    this.registerService(this.projectsReadService);
    this.runtimeService = new RuntimeService();
    this.registerService(this.runtimeService);

    if (options.controlPort) {
      this.attachControlPort(options.controlPort);
    }
  }

  getControl(): ControlChannel | null {
    return this.control;
  }

  getContextEngine(): ContextEngine | null {
    return this.contextEngine;
  }

  getPermissionGuard(): PermissionGuard | null {
    return this.permissionGuard;
  }

  getEnvManager(): EnvManager | null {
    return this.envManager;
  }

  getToolRegistry(): ToolRegistry | null {
    return this.toolRegistry;
  }

  getScopeResolver(): ScopeResolver | null {
    return this.scopeResolver;
  }

  getMcpManager(): McpManager | null {
    return this.mcpManager;
  }

  getPluginManager(): PluginManager | null {
    return this.pluginManager;
  }

  getAgentRuntime(): AgentRuntime | null {
    return this.agentRuntime;
  }

  getLimitTracker(): LimitTracker | null {
    return this.limitTracker;
  }

  createThreadSource(threadId: string): ThreadConversationSource {
    if (
      !this.threadsRepo ||
      !this.messagesRepo ||
      !this.summariesRepo ||
      !this.projectsLookupRepo
    ) {
      throw new Error('Core database is not initialized');
    }
    return new ThreadConversationSource({
      threadId,
      threads: this.threadsRepo,
      messages: this.messagesRepo,
      summaries: this.summariesRepo,
      projects: this.projectsLookupRepo,
    });
  }

  registerService(service: Service): void {
    this.services.push(service);
    service.register(this.router, this.bus);
  }

  /** Attaches the private Main <-> Core control port. */
  attachControlPort(port: ControlPort): ControlChannel {
    this.control = new ControlChannel({
      port,
      handlers: {
        onPaths: ({ dataDir, logsDir }) => {
          if (this.ownsLogger) {
            this.logger = new RotatingJsonLogger({
              logsDir,
              redactor: this.redactor,
            });
          }
          const opened = openDatabase(dataDir);
          const mig = runMigrations(opened.db, opened.backupsDir);
          const threadsRepo = new ThreadsRepo(opened.db, opened.attachmentsDir);
          const messages = new MessagesRepo(opened.db);
          const summariesRepo = new SummariesRepo(opened.db);
          const projectsLookupRepo = new ProjectsLookupRepo(opened.db);
          this.projectsReadService.attach(projectsLookupRepo);
          const recovered = messages.recoverInterruptedStreaming();
          this.database = opened;
          this.threadsRepo = threadsRepo;
          this.messagesRepo = messages;
          this.summariesRepo = summariesRepo;
          this.projectsLookupRepo = projectsLookupRepo;
          this.persistenceService.attach(
            {
              settings: new SettingsRepo(opened.db),
              threads: threadsRepo,
              messages,
            },
            () => {
              this.contextEngine = null;
              this.threadsRepo = null;
              this.messagesRepo = null;
              this.summariesRepo = null;
              this.projectsLookupRepo = null;
              opened.close();
              if (this.database === opened) {
                this.database = null;
              }
            },
          );
          const control = this.control;
          const keysRepo = new ProviderKeysRepo(opened.db);
          const providersRepo = new ProvidersRepo(opened.db);
          const settingsRepo = new SettingsRepo(opened.db);
          const usageRepo = new UsageRepo(opened.db);
          const savedGatewayConfig = loadGatewayRuntimeConfig(settingsRepo);
          const vaultStore = new VaultStore({
            dataDir,
            keysRepo,
            redactor: this.redactor,
            safeStorageCipher: control ? new ControlChannelCipher(control) : null,
          });
          this.vaultService.attach(vaultStore);
          const groupsRepo = new KeyGroupsRepo(opened.db);
          const reportsRepo = new LimitReportsRepo(opened.db);
          const getFreeModelsOnly = () => settingsRepo.get(KEYS_SETTINGS_FREE_ONLY) === true;
          let gatewayRef: ModelGateway | null = null;
          const limitTracker = new LimitTracker({
            db: opened.db,
            groups: groupsRepo,
            reports: reportsRepo,
            bus: this.bus,
            listProviders: () =>
              this.gatewayService.resolveAllProviders().map((p) => ({
                id: p.id,
                name: p.name,
                baseUrl: p.baseUrl,
                source: p.source === 'builtin' ? 'builtin' : 'custom',
              })),
            listKeys: () =>
              keysRepo.list().map((k) => ({
                id: k.id,
                providerId: k.providerId,
                label: k.label,
                last4: k.last4,
                enabled: k.enabled,
                sortOrder: k.sortOrder,
                createdAt: k.createdAt,
                groupId: k.groupId,
                tier: k.tier,
                limitOverrides: k.limitOverrides,
              })),
            getCatalog: () => gatewayRef?.catalog.list() ?? [],
            getFreeModelsOnly,
          });
          limitTracker.rebuildFromDatabase();
          this.limitTracker = limitTracker;
          const gateway = new ModelGateway({
            allowLoopbackForTests: this.allowLoopbackProvidersForTests,
            ...savedGatewayConfig,
            listKeys: () =>
              keysRepo.list().map((k) => ({
                id: k.id,
                providerId: k.providerId,
                label: k.label,
                last4: k.last4,
                purposes: k.purposes,
                enabled: k.enabled,
                sortOrder: k.sortOrder,
              })),
            getSecret: (keyId) => vaultStore.getSecret(keyId),
            getProvider: (id) => this.gatewayService.resolveProvider(id),
            listProviders: () => this.gatewayService.resolveAllProviders(),
            recordUsage: (entry) => {
              usageRepo.record(entry);
            },
            getUsageSince: (sinceIso) => usageRepo.summarizeByKeySince(sinceIso),
            getFreeModelsOnly,
            limitTracker: {
              onRequestStarted: (input) => limitTracker.requestStarted(input),
              onRequestFinished: (input) => limitTracker.requestFinished(input),
              onRequestFailed: (input) => limitTracker.requestFailed(input),
              onRateLimited: (input) => limitTracker.rateLimited(input),
              onProviderHeaders: (keyId, providerId, model, headers) => {
                limitTracker.providerHeaders(keyId, providerId, model, headers);
              },
              rankCandidate: (keyId, model, estimatedTokensIn) =>
                limitTracker.rankCandidate(keyId, model, estimatedTokensIn),
              getTokenCalibrationRatio: (model) => limitTracker.getTokenCalibrationRatio(model),
              isModelFree: (providerId, modelId) => limitTracker.isModelFree(providerId, modelId),
            },
          });
          gatewayRef = gateway;
          this.gatewayService.attach({
            gateway,
            providersRepo,
            settingsRepo,
            vaultStore,
            redactor: this.redactor,
            allowLoopbackForTests: this.allowLoopbackProvidersForTests,
          });
          this.keysService.attach({
            tracker: limitTracker,
            keysRepo,
            groupsRepo,
            settingsRepo,
            vaultStore,
            resolveProvider: (id) => this.gatewayService.resolveProvider(id),
            redactor: this.redactor,
            allowLoopbackForTests: this.allowLoopbackProvidersForTests,
          });
          const contextEngine = new ContextEngine({
            summarizer: async (req) => {
              const promptMessages = formatSummarizePrompt(req);
              let out = '';
              for await (const ev of gateway.chat({
                task: 'summarize',
                signal: req.signal,
                build: (model) => ({
                  model: model.model,
                  messages: promptMessages,
                  maxOutputTokens: req.maxTokens,
                }),
              })) {
                if (ev.type === 'reset') {
                  out = '';
                } else if (ev.type === 'text') {
                  out += ev.delta;
                } else if (ev.type === 'error') {
                  throw new Error(`${ev.code}: ${ev.message}`);
                }
              }
              return out;
            },
          });
          this.contextEngine = contextEngine;
          this.chatService.attach({
            threads: threadsRepo,
            messages,
            summaries: summariesRepo,
            projects: projectsLookupRepo,
            gateway,
            contextEngine,
            attachmentsDir: opened.attachmentsDir,
            redactor: this.redactor,
          });
          const permRulesRepo = new PermissionRulesRepo(opened.db);
          const approvalsRepo = new ApprovalsRepo(opened.db);
          const auditRepo = new AuditLogRepo(opened.db);
          const guard = new PermissionGuard({
            rules: permRulesRepo,
            audit: auditRepo,
            settings: settingsRepo,
            redactor: this.redactor,
            isProjectTrusted: (projectId) =>
              projectsLookupRepo.getById(projectId)?.trust === 'trusted',
          });
          this.permissionGuard = guard;
          this.permissionsService.attach({
            guard,
            rules: permRulesRepo,
            approvals: approvalsRepo,
            audit: auditRepo,
            redactor: this.redactor,
          });
          const gitService = new GitService();
          const worktreesRepo = new WorktreesRepo(opened.db);
          const snapshotsRepo = new SnapshotsRepo(opened.db);
          const worktreeManager = new WorktreeManager(dataDir, gitService, worktreesRepo);
          const snapshotService = new SnapshotService(dataDir, gitService, snapshotsRepo);
          const dockerBackend = new DockerBackend();
          const envManager = new EnvManager({
            git: gitService,
            projects: projectsLookupRepo,
            worktrees: worktreeManager,
            snapshots: snapshotService,
            docker: dockerBackend,
            isFolderGranted: (folderPath) => {
              if (this.control?.hasFolderGrant(folderPath)) {
                return true;
              }
              const row = opened.db
                .prepare('SELECT id FROM projects WHERE LOWER(path) = LOWER(?)')
                .get(folderPath) as { id: string } | undefined;
              return Boolean(row);
            },
          });
          void envManager.runStartupLeftoverChecks().then((res) => {
            if (
              res.missingWorktreeIds.length > 0 ||
              res.orphanWorktreeDirs.length > 0 ||
              res.cleanedContainers.length > 0
            ) {
              this.logger.info('Environment startup leftover check', res);
            }
          });
          this.envManager = envManager;
          this.envService.attach(envManager);
          const toolRegistry = new ToolRegistry({
            guard,
            redactor: this.redactor,
            approvalHook: {
              requestApproval: async (info) => {
                const approval = this.permissionsService.createApproval({
                  kind: 'permission',
                  projectId: info.projectId,
                  runId: info.runId,
                  toolName: info.toolName,
                  riskTier: info.riskTier,
                  target: info.target,
                  inputSummary: info.inputSummary,
                  rulePattern: info.rulePattern,
                });
                const answered = await this.permissionsService.waitForApproval(
                  approval.id,
                  info.signal,
                );
                return answered.status === 'allow_always'
                  ? 'allow_always'
                  : answered.status === 'allow_once'
                    ? 'allow_once'
                    : 'deny';
              },
            },
          });
          for (const tool of createBuiltinTools({ git: envManager.git })) {
            toolRegistry.register(tool);
          }
          this.toolRegistry = toolRegistry;
          this.toolsService.attach(toolRegistry);

          const scopeRulesRepo = new ScopeRulesRepo(opened.db);
          const configLoader = new ProjectConfigLoader(envManager.watcher);
          const scopeResolver = new ScopeResolver({
            rules: scopeRulesRepo,
            projects: projectsLookupRepo,
            configLoader,
          });
          this.scopeResolver = scopeResolver;
          this.scopesService.attach({
            rules: scopeRulesRepo,
            projects: projectsLookupRepo,
            configLoader,
            resolver: scopeResolver,
            registry: toolRegistry,
          });
          toolRegistry.setScopeChecker((tool, ctx) => {
            const res = scopeResolver.resolve(
              {
                mode: ctx.mode ?? 'chat',
                projectId: ctx.projectId,
                agentId: ctx.agentId,
                threadId: ctx.threadId,
                agentAllowedTools: ctx.agentAllowedTools,
              },
              [
                {
                  name: tool.name,
                  source: tool.source,
                  risk: tool.risk,
                  parentServerId: tool.parentServerId,
                  parentPluginId: tool.parentPluginId,
                },
              ],
            );
            const first = res.tools[0];
            return first
              ? { allowed: first.enabled, reason: first.reason }
              : { allowed: false, reason: 'off: unknown tool' };
          });

          const mcpRepo = new McpServersRepo(opened.db);
          const mcpManager = new McpManager({
            repo: mcpRepo,
            projects: projectsLookupRepo,
            scopeResolver,
            registry: toolRegistry,
            redactor: this.redactor,
            bus: this.bus,
            allowLoopbackForTests: this.allowLoopbackProvidersForTests,
            resolveSecret: async (name) => {
              const match = keysRepo.list().find((k) => k.label === name || k.id === name);
              if (!match) {
                throw new CoreError('NOT_FOUND', `Secret "${name}" not found in vault.`);
              }
              return vaultStore.getSecret(match.id);
            },
            getOAuthToken: (serverId) => vaultStore.getOAuthToken(serverId),
          });
          mcpManager.loadExistingServers();
          this.mcpManager = mcpManager;
          this.mcpService.attach(mcpManager);

          const isFolderGranted = (folderPath: string): boolean => {
            if (this.control?.hasFolderGrant(folderPath)) {
              return true;
            }
            const row = opened.db
              .prepare('SELECT id FROM projects WHERE LOWER(path) = LOWER(?)')
              .get(folderPath) as { id: string } | undefined;
            return Boolean(row);
          };
          const pluginRepo = new PluginInstallRepo(opened.db);
          const pluginManager = new PluginManager({
            dataDir,
            repo: pluginRepo,
            projects: projectsLookupRepo,
            scopeRules: scopeRulesRepo,
            scopeResolver,
            mcpManager,
            redactor: this.redactor,
            bus: this.bus,
            isFolderGranted,
          });
          pluginManager.validateInstalledOnStartup();
          this.pluginManager = pluginManager;
          this.pluginsService.attach(pluginManager);
          toolRegistry.register(createSkillTool(() => this.pluginManager));
          contextEngine.setSkillCatalogProvider((ctx) =>
            pluginManager.buildSkillCatalogForContext(ctx),
          );

          const runsRepo = new RunsRepo(opened.db);
          const runEventsRepo = new RunEventsRepo(opened.db, this.redactor);
          const checkpointsRepo = new CheckpointsRepo(opened.db);
          const agentRuntime = new AgentRuntime({
            runs: runsRepo,
            runEvents: runEventsRepo,
            checkpoints: checkpointsRepo,
            projects: projectsLookupRepo,
            approvals: approvalsRepo,
            gateway,
            contextEngine,
            toolRegistry,
            scopeResolver,
            guard,
            envManager,
            redactor: this.redactor,
            bus: this.bus,
          });
          const recoveredRuns = agentRuntime.recoverInterruptedRuns();
          this.agentRuntime = agentRuntime;
          this.runtimeService.attach({
            runtime: agentRuntime,
            runs: runsRepo,
            runEvents: runEventsRepo,
          });
          this.logger.info('Core started', {
            coreInstanceId: this.coreInstanceId,
            dbFromVersion: mig.fromVersion,
            dbToVersion: mig.toVersion,
            recoveredStreamingMessages: recovered,
            recoveredRuns: recoveredRuns.length,
          });
          this.control?.sendReady();
        },
        getActiveRunsCount: () =>
          this.systemService.getActiveJobCount() +
          this.chatService.getActiveRunCount() +
          (this.agentRuntime?.getActiveRunCount() ?? 0),
        onShutdown: async () => {
          await this.shutdown();
        },
      },
    });
    return this.control;
  }

  /**
   * Attaches a client transport. Closing the transport drops stream subscribers ONLY —
   * running background jobs continue unless explicitly cancelled via `cancel(id)`.
   */
  attachTransport(transport: Transport): () => void {
    const offMsg = transport.onMessage((raw) => {
      const parsed = protocolMessageSchema.safeParse(raw);
      if (parsed.success && parsed.data.kind === 'cancel') {
        this.systemService.cancelJob(parsed.data.id);
      }
      void this.router.handleMessage(transport, raw);
    });

    const offClose = transport.onClose(() => {
      this.bus.detachTransport(transport);
      offMsg();
      offClose();
    });

    return () => {
      this.bus.detachTransport(transport);
      offMsg();
      offClose();
    };
  }

  /** Stops services, aborts active requests, flushes logs, and disposes control channel. */
  async shutdown(): Promise<void> {
    if (this.stopping) {
      return;
    }
    this.stopping = true;
    this.logger.info('Core shutting down');

    this.router.abortAll();
    for (const service of this.services) {
      await service.stop();
    }
    this.control?.dispose();
    await this.logger.close();
    this.onShutdownComplete?.();
  }
}
