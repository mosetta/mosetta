import type { IMcpTool } from '../protocol/mcp';
import type { McpSiteCaller } from './mcpSiteCaller';
import { MCP_TOOL_SCHEMAS, McpToolArgs } from './mcpToolSchemas';
import type { TToolArgs } from './mcpToolSchemas';

const { SITE } = MCP_TOOL_SCHEMAS;
const PALETTE_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const BATCH_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

/**
 * MCP toolset for mass tile palette upgrades (traffic-light planning, draft/publish batch apply,
 * upgrade batch history, and safe batch rollback).
 */
export class McpUpgradeToolset {
  constructor(private readonly site: McpSiteCaller) {}

  tools(): IMcpTool[] {
    return [
      this.planUpgradeTool(),
      this.applyUpgradeTool(),
      this.listUpgradeBatchesTool(),
      this.rollbackUpgradeTool(),
    ];
  }

  private planUpgradeTool(): IMcpTool {
    return {
      name: 'plan_upgrade',
      title: 'Plan mass palette upgrade',
      description: 'Read-only project-wide upgrade plan for a tile palette. Classifies affected pages and prefabs by traffic light: green (clean compatibility), yellow (auto-migrated via settings migrations or field-loss review), red (blocked: removed block, locked page, or schema validation failure).',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        palette: { type: 'string', description: 'Tile palette package name, e.g. @mosetta/ui-kit-react' },
        toVersion: { type: 'string', description: 'Target X.Y.Z version (defaults to latest published version in catalog)' },
        kinds: { type: 'array', items: { type: 'string', enum: ['pages', 'prefabs'] }, description: 'Optional subset of entity kinds to inspect' },
      }, ['site', 'palette']),
      annotations: { readOnlyHint: true, idempotentHint: true },
      call: (args) => this.planUpgrade(args),
    };
  }

  private applyUpgradeTool(): IMcpTool {
    return {
      name: 'apply_upgrade',
      title: 'Apply mass palette upgrade',
      description: 'Applies a tile palette upgrade across pages and prefabs and records an Upgrade Batch for rollback. Creates safe drafts by default; pass publish=true only when explicitly approved.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        palette: { type: 'string', description: 'Tile palette package name' },
        toVersion: { type: 'string', description: 'Target X.Y.Z version (defaults to latest)' },
        entities: {
          type: 'array',
          description: 'Optional explicit list of { kind, name } entities to upgrade',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['pages', 'prefabs'] },
              name: { type: 'string' },
            },
            required: ['kind', 'name'],
          },
        },
        includeYellow: { type: 'boolean', description: 'Include yellow field-loss entities when entities list is omitted (default false)' },
        publish: { type: 'boolean', description: 'Publish upgraded entities immediately instead of leaving drafts (default false)' },
      }, ['site', 'palette']),
      annotations: { destructiveHint: false, idempotentHint: false },
      call: (args) => this.applyUpgrade(args),
    };
  }

  private listUpgradeBatchesTool(): IMcpTool {
    return {
      name: 'list_upgrade_batches',
      title: 'List upgrade batches',
      description: 'Lists recent mass palette Upgrade Batches recorded in the site, including batch IDs, modes (draft/publish), and rollback status.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        palette: { type: 'string', description: 'Optional palette filter' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum batches to return (default 20)' },
      }, ['site']),
      annotations: { readOnlyHint: true, idempotentHint: true },
      call: (args) => this.listUpgradeBatches(args),
    };
  }

  private rollbackUpgradeTool(): IMcpTool {
    return {
      name: 'rollback_upgrade',
      title: 'Rollback upgrade batch',
      description: 'Computes a dry-run rollback plan (default dryRun=true) or executes rollback of a recorded Upgrade Batch. Entities modified since the upgrade are protected unless force=true. Tile database migrations are not rolled back automatically.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        batchId: { type: 'string', description: 'Upgrade Batch ID from apply_upgrade or list_upgrade_batches' },
        dryRun: { type: 'boolean', description: 'Preview rollback without writing (default true)' },
        force: { type: 'boolean', description: 'Also rollback entities modified since the upgrade (default false)' },
      }, ['site', 'batchId']),
      annotations: { destructiveHint: true, idempotentHint: false },
      call: (args) => this.rollbackUpgrade(args),
    };
  }

  private planUpgrade(args: TToolArgs): Promise<Record<string, unknown>> {
    const site = McpToolArgs.site(args);
    const palette = McpToolArgs.stringArg(args, 'palette', { pattern: PALETTE_RE, expected: 'a tile palette package name' });
    const toVersion = typeof args.toVersion === 'string' && args.toVersion ? args.toVersion : undefined;
    const kinds = Array.isArray(args.kinds) ? args.kinds : undefined;
    return this.site.content(site, 'planPaletteUpgrade', {
      palette,
      ...(toVersion ? { toVersion } : {}),
      ...(kinds ? { kinds } : {}),
    });
  }

  private applyUpgrade(args: TToolArgs): Promise<Record<string, unknown>> {
    const site = McpToolArgs.site(args);
    const palette = McpToolArgs.stringArg(args, 'palette', { pattern: PALETTE_RE, expected: 'a tile palette package name' });
    const toVersion = typeof args.toVersion === 'string' && args.toVersion ? args.toVersion : undefined;
    const entities = Array.isArray(args.entities) ? args.entities : undefined;
    const includeYellow = args.includeYellow === true;
    const publish = args.publish === true;
    return this.site.content(site, 'applyPaletteUpgrade', {
      palette,
      ...(toVersion ? { toVersion } : {}),
      ...(entities ? { entities } : {}),
      ...(includeYellow ? { includeYellow: true } : {}),
      ...(publish ? { publish: true } : {}),
    });
  }

  private listUpgradeBatches(args: TToolArgs): Promise<Record<string, unknown>> {
    const site = McpToolArgs.site(args);
    const palette = typeof args.palette === 'string' && args.palette ? args.palette : undefined;
    const limit = typeof args.limit === 'number' ? args.limit : undefined;
    return this.site.content(site, 'listUpgradeBatches', {
      ...(palette ? { palette } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
  }

  private rollbackUpgrade(args: TToolArgs): Promise<Record<string, unknown>> {
    const site = McpToolArgs.site(args);
    const batchId = McpToolArgs.stringArg(args, 'batchId', { pattern: BATCH_ID_RE, expected: 'an upgrade batch id' });
    const dryRun = args.dryRun !== false;
    const force = args.force === true;
    return this.site.content(site, 'rollbackUpgradeBatch', {
      batchId,
      dryRun,
      ...(force ? { force: true } : {}),
    });
  }
}
