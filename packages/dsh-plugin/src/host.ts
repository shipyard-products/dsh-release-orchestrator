import {
  assertNoPlaintextSecrets,
  redactObject,
  redactSecrets,
  ReleaseOrchestrator,
  SharedStateStore,
  SUPPORTED_PLATFORMS,
  type AnnouncementDraft,
  type DeviceGuardResult,
  type ExecutionBackend,
  type PlatformId,
  type PreflightReport,
  type ReleaseOrchestratorApi,
  type ReleaseProjectConfig,
  type ReleaseRun,
  type ResumeRunInput,
  type ReviewPackDraft,
  type StageId,
  type StartRunInput,
  type VerifyReleaseInput,
  type VerifyReleaseReport,
} from '@ai-workspace-lab/release-orchestrator-core';

export const name = 'release-orchestrator' as const;
export const inject = ['webServer', 'tools'];
export const DEFAULT_ROUTE_PREFIX = '/plugins/release-orchestrator' as const;

export interface RouteRequest {
  params?: Record<string, string>;
  query?: Record<string, string | string[] | undefined>;
  body?: unknown;
  request?: {
    body?: unknown;
    query?: Record<string, string | string[] | undefined>;
  };
  response?: unknown;
  status?: number;
  set?: (field: string, value: string) => void;
}

export interface RouteResponseWriter {
  status?: (code: number) => RouteResponseWriter;
  json?: (payload: unknown) => unknown;
  send?: (payload: unknown) => unknown;
}

export interface RouteResult {
  status: number;
  body: unknown;
}

export type WebRouteHandler = (
  reqOrCtx: RouteRequest,
  res?: RouteResponseWriter,
) => Promise<RouteResult | void>;

export interface WebRouter {
  get: (path: string, handler: WebRouteHandler) => unknown;
  post: (path: string, handler: WebRouteHandler) => unknown;
  put: (path: string, handler: WebRouteHandler) => unknown;
}

export interface AgentToolDefinition<
  TInput = Record<string, unknown>,
  TOutput = unknown,
> {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute: (input: TInput) => Promise<TOutput>;
}

export interface ToolRegistry {
  register?: (tool: AgentToolDefinition<any, any>) => unknown;
  registerTool?: (tool: AgentToolDefinition<any, any>) => unknown;
}

export interface CordisLogger {
  info?: (message: string, meta?: unknown) => void;
  warn?: (message: string, meta?: unknown) => void;
  error?: (message: string, meta?: unknown) => void;
}

export interface CordisContext {
  router?: WebRouter;
  server?: {
    router?: WebRouter;
  };
  webServer?: WebServerService;
  tools?: ToolRegistry;
  agent?: {
    tools?: ToolRegistry;
  };
  logger?: CordisLogger;
  on?: (event: string, listener: () => void | Promise<void>) => void;
}

interface WebServerRequest {
  method?: string;
  url?: string;
  [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array>;
}

interface WebServerResponse {
  statusCode: number;
  setHeader: (name: string, value: string) => void;
  end: (body?: string) => void;
}

interface WebServerService {
  register: (route: {
    kind: 'prefix';
    path: string;
    auth: 'required';
    handler: (req: WebServerRequest, res: WebServerResponse) => void | Promise<void>;
  }) => () => void;
}

export interface HostPluginConfig {
  defaultBackend?: ExecutionBackend;
  excludeHarmonyOs?: boolean;
  homeDir?: string;
  stateDir?: string;
  basePath?: string;
  orchestrator?: ReleaseOrchestratorApi;
}

export interface HostPluginHandle {
  name: typeof name;
  orchestrator: ReleaseOrchestratorApi;
  routes: string[];
  tools: string[];
}

class BadRequestError extends Error {
  readonly statusCode = 400;
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestError(`${label} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}

function requireNonEmptyString(
  obj: Record<string, unknown>,
  field: string,
): string {
  const val = obj[field];
  if (typeof val !== 'string' || val.trim() === '') {
    throw new BadRequestError(`Field "${field}" must be a non-empty string.`);
  }
  return val.trim();
}

function requireFiniteNumber(
  obj: Record<string, unknown>,
  field: string,
): number {
  const val = obj[field];
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new BadRequestError(`Field "${field}" must be a finite number.`);
  }
  return val;
}

function optionalPlatforms(
  obj: Record<string, unknown>,
): PlatformId[] | undefined {
  if (obj.platforms === undefined) {
    return undefined;
  }
  if (!Array.isArray(obj.platforms)) {
    throw new BadRequestError('Field "platforms" must be an array of platform IDs.');
  }
  return obj.platforms as PlatformId[];
}

function extractBody(req: RouteRequest): unknown {
  if (req.request && 'body' in req.request && req.request.body !== undefined) {
    return req.request.body;
  }
  return req.body;
}

function errorToHttpStatus(err: unknown): number {
  if (err && typeof err === 'object') {
    const maybeStatus = (err as { statusCode?: unknown; status?: unknown }).statusCode
      ?? (err as { status?: unknown }).status;
    if (typeof maybeStatus === 'number' && maybeStatus >= 400 && maybeStatus < 600) {
      return maybeStatus;
    }
  }
  const message = err instanceof Error ? err.message.toLowerCase() : '';
  if (
    message.includes('not found') ||
    message.includes('unknown project') ||
    message.includes('unknown run')
  ) {
    return 404;
  }
  if (
    message.includes('cannot resume') ||
    message.includes('cannot cancel') ||
    message.includes('already')
  ) {
    return 409;
  }
  if (
    message.includes('secret') ||
    message.includes('forbidden') ||
    message.includes('unsupported') ||
    message.includes('invalid') ||
    message.includes('required') ||
    message.includes('must be') ||
    message.includes('mismatch') ||
    message.includes('harmony')
  ) {
    return 400;
  }
  return 500;
}

function toSafeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSecrets(raw);
}

interface NormalizedRequest {
  params: Record<string, string>;
  query: Record<string, string | string[] | undefined>;
  body: unknown;
}

function adaptRouteHandler(
  fn: (req: NormalizedRequest) => Promise<RouteResult>,
): WebRouteHandler {
  return async (reqOrCtx: RouteRequest, res?: RouteResponseWriter) => {
    let result: RouteResult;
    try {
      const normalized: NormalizedRequest = {
        params: reqOrCtx?.params ?? {},
        query: reqOrCtx?.query ?? reqOrCtx?.request?.query ?? {},
        body: reqOrCtx ? extractBody(reqOrCtx) : undefined,
      };
      result = await fn(normalized);
    } catch (err) {
      result = {
        status: errorToHttpStatus(err),
        body: { error: toSafeErrorMessage(err) },
      };
    }

    const sanitizedBody = redactObject(result.body);
    const finalResult: RouteResult = {
      status: result.status,
      body: sanitizedBody,
    };

    if (res && (typeof res.status === 'function' || typeof res.json === 'function')) {
      if (typeof res.status === 'function') {
        res.status(finalResult.status);
      }
      if (typeof res.json === 'function') {
        res.json(finalResult.body);
      } else if (typeof res.send === 'function') {
        res.send(finalResult.body);
      }
      return finalResult;
    }

    const looksLikeKoaCtx =
      reqOrCtx &&
      typeof reqOrCtx === 'object' &&
      ('request' in reqOrCtx ||
        'response' in reqOrCtx ||
        typeof reqOrCtx.set === 'function');

    if (looksLikeKoaCtx) {
      reqOrCtx.status = finalResult.status;
      reqOrCtx.body = finalResult.body;
    }

    return finalResult;
  };
}

function registerTool(
  registry: ToolRegistry,
  tool: AgentToolDefinition<any, any>,
): void {
  if (typeof registry.register === 'function') {
    const definition = {
      ...tool,
      parameters: tool.inputSchema,
      output: {
        schema: {},
        render: (_args: unknown, value: unknown) => [
          { type: 'text', text: JSON.stringify(redactObject(value), null, 2) ?? '' },
        ],
      },
    };
    registry.register(definition);
    return;
  }
  if (typeof registry.registerTool === 'function') {
    registry.registerTool(tool);
    return;
  }
  throw new Error('ToolRegistry must implement register() or registerTool().');
}

function createOrchestrator(config?: HostPluginConfig): ReleaseOrchestratorApi {
  if (config?.orchestrator) {
    return config.orchestrator;
  }
  const homeDir = config?.homeDir ?? config?.stateDir;
  return homeDir
    ? new ReleaseOrchestrator({ store: new SharedStateStore({ homeDir }) })
    : new ReleaseOrchestrator();
}

interface RegisteredWebRoute {
  method: 'GET' | 'POST' | 'PUT';
  path: string;
  handler: WebRouteHandler;
}

function matchWebRoute(pattern: string, pathname: string): Record<string, string> | undefined {
  const expected = pattern.split('/').filter(Boolean);
  const actual = pathname.split('/').filter(Boolean);
  if (expected.length !== actual.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < expected.length; i += 1) {
    const part = expected[i];
    const value = actual[i];
    if (part.startsWith(':')) {
      try {
        params[part.slice(1)] = decodeURIComponent(value);
      } catch {
        return undefined;
      }
    } else if (part !== value) {
      return undefined;
    }
  }
  return params;
}

async function readJsonBody(req: WebServerRequest): Promise<unknown> {
  if (typeof req[Symbol.asyncIterator] !== 'function') return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > 1_048_576) throw new BadRequestError('Request body exceeds 1 MiB.');
    chunks.push(chunk);
  }
  if (size === 0) return undefined;
  const text = new TextDecoder().decode(Buffer.concat(chunks));
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BadRequestError('Request body must be valid JSON.');
  }
}

function registerWebServerRoutes(
  webServer: WebServerService,
  basePath: string,
  orchestrator: ReleaseOrchestratorApi,
): string[] {
  const routes: RegisteredWebRoute[] = [];
  const routeCollector: WebRouter = {
    get: (path, handler) => { routes.push({ method: 'GET', path, handler }); },
    post: (path, handler) => { routes.push({ method: 'POST', path, handler }); },
    put: (path, handler) => { routes.push({ method: 'PUT', path, handler }); },
  };
  const registered = registerHostRoutes(routeCollector, basePath, orchestrator);

  webServer.register({
    kind: 'prefix',
    path: basePath,
    auth: 'required',
    handler: async (req, res) => {
      const requestUrl = new URL(req.url ?? '/', 'http://dsh.local');
      const method = (req.method ?? 'GET').toUpperCase();
      const match = routes
        .filter((route) => route.method === method)
        .map((route) => ({ route, params: matchWebRoute(route.path, requestUrl.pathname) }))
        .find((entry) => entry.params !== undefined);
      if (!match?.params) {
        const knownPath = routes.some((route) => matchWebRoute(route.path, requestUrl.pathname));
        res.statusCode = knownPath ? 405 : 404;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: knownPath ? 'Method not allowed.' : 'Route not found.' }));
        return;
      }

      const query: Record<string, string | string[] | undefined> = {};
      for (const [key, value] of requestUrl.searchParams) {
        const previous = query[key];
        query[key] = previous === undefined
          ? value
          : Array.isArray(previous) ? [...previous, value] : [previous, value];
      }

      let result: RouteResult | void;
      try {
        result = await match.route.handler({
          params: match.params,
          query,
          body: method === 'GET' ? undefined : await readJsonBody(req),
        });
      } catch (error) {
        result = {
          status: errorToHttpStatus(error),
          body: { error: toSafeErrorMessage(error) },
        };
      }
      const finalResult = result ?? { status: 204, body: undefined };
      res.statusCode = finalResult.status;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(finalResult.body === undefined ? '' : JSON.stringify(redactObject(finalResult.body)));
    },
  });

  return registered;
}

function registerHostRoutes(
  router: WebRouter,
  basePath: string,
  orchestrator: ReleaseOrchestratorApi,
): string[] {
  const registered: string[] = [];

  const addGet = (
    suffix: string,
    handler: (req: NormalizedRequest) => Promise<RouteResult>,
  ): void => {
    const path = `${basePath}${suffix}`;
    router.get(path, adaptRouteHandler(handler));
    registered.push(`GET ${path}`);
  };

  const addPost = (
    suffix: string,
    handler: (req: NormalizedRequest) => Promise<RouteResult>,
  ): void => {
    const path = `${basePath}${suffix}`;
    router.post(path, adaptRouteHandler(handler));
    registered.push(`POST ${path}`);
  };

  const addPut = (
    suffix: string,
    handler: (req: NormalizedRequest) => Promise<RouteResult>,
  ): void => {
    const path = `${basePath}${suffix}`;
    router.put(path, adaptRouteHandler(handler));
    registered.push(`PUT ${path}`);
  };

  addGet('/state', async () => {
    const [credentials, projects, recentRuns] = await Promise.all([
      orchestrator.getCredentialReadiness(),
      orchestrator.listProjects(),
      orchestrator.listRuns(),
    ]);
    return {
      status: 200,
      body: {
        plugin: name,
        credentials,
        projectsCount: projects.length,
        recentRuns,
      },
    };
  });

  addGet('/projects', async () => {
    const projects = await orchestrator.listProjects();
    return {
      status: 200,
      body: { projects },
    };
  });

  addPut('/projects/:id', async (req) => {
    const projectId = req.params.id?.trim();
    if (!projectId) {
      throw new BadRequestError('Route parameter "id" is required.');
    }

    const bodyObj = asObject(req.body, 'Project payload');
    assertNoPlaintextSecrets(bodyObj);

    if (bodyObj.id !== undefined && bodyObj.id !== projectId) {
      throw new BadRequestError(
        `Project ID mismatch: route id "${projectId}" does not match payload id "${String(bodyObj.id)}".`,
      );
    }

    const projectPayload = {
      ...bodyObj,
      id: projectId,
    } as unknown as ReleaseProjectConfig;

    assertNoPlaintextSecrets(projectPayload);
    const saved = await orchestrator.saveProject(projectPayload);
    return {
      status: 200,
      body: { project: saved },
    };
  });

  addPost('/runs/preflight', async (req) => {
    const bodyObj = asObject(req.body, 'Preflight payload');
    assertNoPlaintextSecrets(bodyObj);

    const report = await orchestrator.preflight({
      projectId: requireNonEmptyString(bodyObj, 'projectId'),
      tag: requireNonEmptyString(bodyObj, 'tag'),
      version: requireNonEmptyString(bodyObj, 'version'),
      buildNumber: requireFiniteNumber(bodyObj, 'buildNumber'),
      platforms: optionalPlatforms(bodyObj),
    });

    return {
      status: 200,
      body: report,
    };
  });

  addPost('/runs', async (req) => {
    const bodyObj = asObject(req.body, 'Start run payload');
    assertNoPlaintextSecrets(bodyObj);

    const input: StartRunInput = {
      projectId: requireNonEmptyString(bodyObj, 'projectId'),
      tag: requireNonEmptyString(bodyObj, 'tag'),
      version: requireNonEmptyString(bodyObj, 'version'),
      buildNumber: requireFiniteNumber(bodyObj, 'buildNumber'),
      platforms: optionalPlatforms(bodyObj),
      dryRun: typeof bodyObj.dryRun === 'boolean' ? bodyObj.dryRun : undefined,
      requestedByHost:
        typeof bodyObj.requestedByHost === 'string'
          ? (bodyObj.requestedByHost as StartRunInput['requestedByHost'])
          : 'dsh',
      simulateFailStage:
        typeof bodyObj.simulateFailStage === 'string'
          ? (bodyObj.simulateFailStage as StageId)
          : undefined,
      simulateFailPlatform:
        typeof bodyObj.simulateFailPlatform === 'string'
          ? (bodyObj.simulateFailPlatform as PlatformId)
          : undefined,
    };

    const run = await orchestrator.startRun(input);
    return {
      status: 202,
      body: run,
    };
  });

  addGet('/runs/:runId', async (req) => {
    const runId = req.params.runId?.trim();
    if (!runId) {
      throw new BadRequestError('Route parameter "runId" is required.');
    }
    const run = await orchestrator.getRun(runId);
    if (!run) {
      return {
        status: 404,
        body: { error: `Run "${runId}" not found.` },
      };
    }
    return {
      status: 200,
      body: run,
    };
  });

  addPost('/runs/:runId/resume', async (req) => {
    const runId = req.params.runId?.trim();
    if (!runId) {
      throw new BadRequestError('Route parameter "runId" is required.');
    }
    const bodyObj = req.body === undefined ? {} : asObject(req.body, 'Resume payload');
    assertNoPlaintextSecrets(bodyObj);

    const input: ResumeRunInput = {
      stage:
        typeof bodyObj.stage === 'string' ? (bodyObj.stage as StageId) : undefined,
      platform:
        typeof bodyObj.platform === 'string'
          ? (bodyObj.platform as PlatformId)
          : undefined,
      dryRun: typeof bodyObj.dryRun === 'boolean' ? bodyObj.dryRun : undefined,
    };

    const run = await orchestrator.resumeRun(runId, input);
    return {
      status: 202,
      body: run,
    };
  });

  addPost('/runs/:runId/cancel', async (req) => {
    const runId = req.params.runId?.trim();
    if (!runId) {
      throw new BadRequestError('Route parameter "runId" is required.');
    }
    const run = await orchestrator.cancelRun(runId);
    return {
      status: 200,
      body: run,
    };
  });

  addPost('/verify', async (req) => {
    const bodyObj = asObject(req.body, 'Verify payload');
    assertNoPlaintextSecrets(bodyObj);

    const input: VerifyReleaseInput = {
      projectId: requireNonEmptyString(bodyObj, 'projectId'),
      tag: requireNonEmptyString(bodyObj, 'tag'),
      dryRun: typeof bodyObj.dryRun === 'boolean' ? bodyObj.dryRun : undefined,
    };

    const report = await orchestrator.verifyRelease(input);
    return {
      status: 200,
      body: report,
    };
  });

  addGet('/runs/:runId/announce', async (req) => {
    const runId = req.params.runId?.trim();
    if (!runId) {
      throw new BadRequestError('Route parameter "runId" is required.');
    }
    const draft = await orchestrator.generateAnnouncement(runId);
    return {
      status: 200,
      body: draft,
    };
  });

  addGet('/runs/:runId/review-pack', async (req) => {
    const runId = req.params.runId?.trim();
    if (!runId) {
      throw new BadRequestError('Route parameter "runId" is required.');
    }
    const pack = await orchestrator.generateReviewPack(runId);
    return {
      status: 200,
      body: pack,
    };
  });

  addPost('/device-guard', async (req) => {
    const bodyObj = asObject(req.body, 'Device guard payload');
    assertNoPlaintextSecrets(bodyObj);
    const guard = await orchestrator.checkDeviceInstallGuard({
      projectId: requireNonEmptyString(bodyObj, 'projectId'),
      platform: requireNonEmptyString(bodyObj, 'platform') as PlatformId,
      sshTargetOverride:
        typeof bodyObj.sshTargetOverride === 'string'
          ? bodyObj.sshTargetOverride
          : undefined,
      dryRun: typeof bodyObj.dryRun === 'boolean' ? bodyObj.dryRun : undefined,
    });
    return {
      status: 200,
      body: guard,
    };
  });

  addGet('/acp/status', async () => {
    const status = await orchestrator.getAcpStatus();
    return {
      status: 200,
      body: status,
    };
  });

  addGet('/ledger', async (req) => {
    const projectId =
      typeof req.query?.projectId === 'string' && req.query.projectId.trim()
        ? req.query.projectId.trim()
        : undefined;
    const entries = await orchestrator.listLedgerEntries(projectId);
    return {
      status: 200,
      body: { entries },
    };
  });

  return registered;
}

function registerAgentTools(
  registry: ToolRegistry,
  orchestrator: ReleaseOrchestratorApi,
): string[] {
  const platformEnum = [...SUPPORTED_PLATFORMS];

  const tools: Array<AgentToolDefinition<any, any>> = [
    {
      name: 'release_preflight',
      description:
        'Run 5-platform release preflight checks (macOS, Windows, Linux, iOS, Android; HarmonyOS excluded).',
      inputSchema: {
        type: 'object',
        required: ['projectId', 'tag', 'version', 'buildNumber'],
        properties: {
          projectId: { type: 'string' },
          tag: { type: 'string' },
          version: { type: 'string' },
          buildNumber: { type: 'number' },
          platforms: { type: 'array', items: { type: 'string', enum: platformEnum } },
        },
      },
      execute: async (input: {
        projectId: string;
        tag: string;
        version: string;
        buildNumber: number;
        platforms?: PlatformId[];
      }): Promise<PreflightReport> => {
        assertNoPlaintextSecrets(input);
        const report = await orchestrator.preflight(input);
        return redactObject(report);
      },
    },
    {
      name: 'release_run',
      description:
        'Start an asynchronous 7-stage multi-platform release run (supports dryRun and explicit failure simulation).',
      inputSchema: {
        type: 'object',
        required: ['projectId', 'tag', 'version', 'buildNumber'],
        properties: {
          projectId: { type: 'string' },
          tag: { type: 'string' },
          version: { type: 'string' },
          buildNumber: { type: 'number' },
          platforms: { type: 'array', items: { type: 'string', enum: platformEnum } },
          dryRun: { type: 'boolean' },
          simulateFailStage: { type: 'string' },
          simulateFailPlatform: { type: 'string', enum: platformEnum },
        },
      },
      execute: async (input: StartRunInput): Promise<ReleaseRun> => {
        assertNoPlaintextSecrets(input);
        const run = await orchestrator.startRun({
          ...input,
          requestedByHost: input.requestedByHost ?? 'dsh',
        });
        return redactObject(run);
      },
    },
    {
      name: 'release_status',
      description:
        'Inspect a release run by runId or list recent release runs for a project.',
      inputSchema: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          projectId: { type: 'string' },
        },
      },
      execute: async (input: { runId?: string; projectId?: string }) => {
        assertNoPlaintextSecrets(input ?? {});
        if (input?.runId) {
          const run = await orchestrator.getRun(input.runId);
          if (!run) {
            throw new Error(`Run "${input.runId}" not found.`);
          }
          return redactObject(run);
        }
        const runs = await orchestrator.listRuns(input?.projectId);
        return redactObject({ runs });
      },
    },
    {
      name: 'release_resume',
      description:
        'Resume a failed or canceled release run from the failed stage or platform.',
      inputSchema: {
        type: 'object',
        required: ['runId'],
        properties: {
          runId: { type: 'string' },
          stage: { type: 'string' },
          platform: { type: 'string', enum: platformEnum },
          dryRun: { type: 'boolean' },
        },
      },
      execute: async (
        input: { runId: string } & ResumeRunInput,
      ): Promise<ReleaseRun> => {
        assertNoPlaintextSecrets(input);
        const run = await orchestrator.resumeRun(input.runId, {
          stage: input.stage,
          platform: input.platform,
          dryRun: input.dryRun,
        });
        return redactObject(run);
      },
    },
    {
      name: 'release_cancel',
      description: 'Cancel an active release run by runId.',
      inputSchema: {
        type: 'object',
        required: ['runId'],
        properties: {
          runId: { type: 'string' },
        },
      },
      execute: async (input: { runId: string }): Promise<ReleaseRun> => {
        assertNoPlaintextSecrets(input);
        const run = await orchestrator.cancelRun(input.runId);
        return redactObject(run);
      },
    },
    {
      name: 'release_verify',
      description:
        'Verify published artifacts, checksums, download matrix, and GitOps state for a release tag.',
      inputSchema: {
        type: 'object',
        required: ['projectId', 'tag'],
        properties: {
          projectId: { type: 'string' },
          tag: { type: 'string' },
          dryRun: { type: 'boolean' },
        },
      },
      execute: async (
        input: VerifyReleaseInput,
      ): Promise<VerifyReleaseReport> => {
        assertNoPlaintextSecrets(input);
        const report = await orchestrator.verifyRelease(input);
        return redactObject(report);
      },
    },
    {
      name: 'release_announce',
      description:
        'Generate bilingual (zh/en) release announcement drafts from a release run.',
      inputSchema: {
        type: 'object',
        required: ['runId'],
        properties: {
          runId: { type: 'string' },
        },
      },
      execute: async (input: { runId: string }): Promise<AnnouncementDraft> => {
        assertNoPlaintextSecrets(input);
        const draft = await orchestrator.generateAnnouncement(input.runId);
        return redactObject(draft);
      },
    },
    {
      name: 'release_review_pack',
      description:
        'Generate redacted 3-store review submission pack & human-gate checklist for a release run.',
      inputSchema: {
        type: 'object',
        required: ['runId'],
        properties: {
          runId: { type: 'string' },
        },
      },
      execute: async (input: { runId: string }): Promise<ReviewPackDraft> => {
        assertNoPlaintextSecrets(input);
        const pack = await orchestrator.generateReviewPack(input.runId);
        return redactObject(pack);
      },
    },
    {
      name: 'release_device_guard',
      description:
        'Check remote device active processes and VPN tunnel status before installing a desktop client update.',
      inputSchema: {
        type: 'object',
        required: ['projectId', 'platform'],
        properties: {
          projectId: { type: 'string' },
          platform: { type: 'string', enum: platformEnum },
          sshTargetOverride: { type: 'string' },
          dryRun: { type: 'boolean' },
        },
      },
      execute: async (input: {
        projectId: string;
        platform: PlatformId;
        sshTargetOverride?: string;
        dryRun?: boolean;
      }): Promise<DeviceGuardResult> => {
        assertNoPlaintextSecrets(input);
        const guard = await orchestrator.checkDeviceInstallGuard(input);
        return redactObject(guard);
      },
    },
    {
      name: 'release_acp_status',
      description: 'Inspect ACP code-agent engine readiness and curated model map.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      execute: async () => {
        const status = await orchestrator.getAcpStatus();
        return redactObject(status);
      },
    },
  ];

  for (const tool of tools) {
    registerTool(registry, tool);
  }

  return tools.map((tool) => tool.name);
}

/**
 * Cordis-compatible DSH Host plugin entry.
 * Registers `/plugins/release-orchestrator/*` HTTP routes and DSH Agent Tools
 * backed by a single shared `ReleaseOrchestrator` instance.
 */
export function apply(
  ctx: CordisContext,
  config?: HostPluginConfig,
): HostPluginHandle {
  const orchestrator = createOrchestrator(config);
  const basePath = (config?.basePath ?? DEFAULT_ROUTE_PREFIX).replace(/\/+$/, '');

  const router = ctx.webServer ? undefined : ctx.router ?? ctx.server?.router;
  const toolRegistry = ctx.tools ?? ctx.agent?.tools;

  const routes = ctx.webServer
    ? registerWebServerRoutes(ctx.webServer, basePath, orchestrator)
    : router
      ? registerHostRoutes(router, basePath, orchestrator)
      : [];
  const tools = toolRegistry
    ? registerAgentTools(toolRegistry, orchestrator)
    : [];

  if (!ctx.webServer && !router) {
    ctx.logger?.warn?.('[release-orchestrator] No Cordis webServer attached; HTTP routes skipped.');
  }
  if (!toolRegistry) {
    ctx.logger?.warn?.(
      '[release-orchestrator] No DSH ToolRegistry attached; agent tools skipped.',
    );
  }

  return {
    name,
    orchestrator,
    routes,
    tools,
  };
}
