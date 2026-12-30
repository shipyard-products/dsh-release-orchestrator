import { apply, inject, name } from './host.ts';

export {
  apply,
  inject,
  DEFAULT_ROUTE_PREFIX,
  name,
  type AgentToolDefinition,
  type CordisContext,
  type CordisLogger,
  type HostPluginConfig,
  type HostPluginHandle,
  type RouteRequest,
  type RouteResponseWriter,
  type RouteResult,
  type ToolRegistry,
  type WebRouteHandler,
  type WebRouter,
} from './host.ts';

const plugin = {
  name,
  inject,
  apply,
};

export default plugin;
