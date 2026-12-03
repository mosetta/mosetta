// Pure Web-API (fetch) Hrana HTTP v2 (/v2/pipeline) stream client (zero node:* imports).
import { Errors } from '@mosetta/core';
import { HranaError } from './errors';
import { HranaValueCodec } from './hranaCodec';
import { HranaUrlBuilder } from './hranaProtocol';
import type {
  IHranaBatchResult,
  IHranaBatchStep,
  IHranaClientConfig,
  IHranaPipelineRequest,
  IHranaPipelineResponse,
  IHranaStmt,
  THranaStreamRequest,
  THranaStreamResponse,
  THranaStreamResult,
} from './hranaProtocol';
import type { IDatabaseQuery, IDatabaseStatement } from './types';

/** Executes single SQL statements and atomic/sequential batches over Hrana HTTP v2 `/v2/pipeline`. */
export class HranaPipelineClient {
  private readonly pipelineUrl: string;

  private readonly headers: Record<string, string>;

  private readonly foreignKeys: boolean;

  private readonly fetchImpl: typeof fetch;

  constructor(config: IHranaClientConfig) {
    this.pipelineUrl = HranaUrlBuilder.buildPipelineUrl(config);
    this.foreignKeys = config.foreignKeys ?? true;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.headers = HranaPipelineClient.buildHeaders(config);
  }

  private static buildHeaders(config: IHranaClientConfig): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...config.headers,
    };
    if (config.authToken) {
      headers.authorization = `Bearer ${config.authToken}`;
    }
    if (config.namespace && (config.namespaceMode ?? 'header') === 'header') {
      headers[config.namespaceHeader ?? 'x-namespace'] = config.namespace;
    }
    return headers;
  }

  private static toHranaStmt(sql: string, params: readonly unknown[]): IHranaStmt {
    return {
      sql,
      args: params.length > 0 ? params.map((param) => HranaValueCodec.encode(param)) : undefined,
      want_rows: true,
    };
  }

  private static buildBatchSteps(
    statements: readonly IDatabaseStatement[],
    transactional: boolean,
  ): IHranaBatchStep[] {
    if (!transactional) {
      return statements.map((stmt, index) => ({
        ...(index > 0 ? { condition: { type: 'ok' as const, step: index - 1 } } : {}),
        stmt: HranaPipelineClient.toHranaStmt(stmt.sql, stmt.params),
      }));
    }

    const steps: IHranaBatchStep[] = [
      // Step 0: acquire write transaction lock atomically
      { stmt: { sql: 'BEGIN IMMEDIATE', want_rows: false } },
    ];
    for (let i = 0; i < statements.length; i += 1) {
      const stmt = statements[i];
      steps.push({
        condition: { type: 'ok', step: i },
        stmt: HranaPipelineClient.toHranaStmt(stmt.sql, stmt.params),
      });
    }
    const commitStepIndex = statements.length + 1;
    steps.push({
      condition: { type: 'ok', step: statements.length },
      stmt: { sql: 'COMMIT', want_rows: false },
    });
    // Roll back only if BEGIN IMMEDIATE succeeded and COMMIT did not succeed
    steps.push({
      condition: {
        type: 'and',
        conds: [
          { type: 'ok', step: 0 },
          { type: 'not', cond: { type: 'ok', step: commitStepIndex } },
        ],
      },
      stmt: { sql: 'ROLLBACK', want_rows: false },
    });
    return steps;
  }

  private static isArrayValue(value: unknown): boolean {
    return Array.isArray(value);
  }

  private static extractBatchResults(
    result: IHranaBatchResult,
    statementCount: number,
    transactional: boolean,
  ): IDatabaseQuery[] {
    if (
      !result
      || !HranaPipelineClient.isArrayValue(result.step_results)
      || !HranaPipelineClient.isArrayValue(result.step_errors)
    ) {
      throw new HranaError('Malformed Hrana batch response: missing step_results or step_errors');
    }
    const errorLimit = transactional ? statementCount + 2 : statementCount;
    for (let i = 0; i < errorLimit; i += 1) {
      const err = result.step_errors[i];
      if (err) {
        throw Object.assign(new HranaError(err.message, { code: err.code }), { statementIndex: i - (transactional ? 1 : 0) });
      }
    }

    const offset = transactional ? 1 : 0;
    const queries: IDatabaseQuery[] = [];
    for (let i = 0; i < statementCount; i += 1) {
      const stmtResult = result.step_results[offset + i];
      if (!stmtResult) {
        throw new HranaError(`Missing Hrana batch step result at index ${offset + i}`);
      }
      queries.push(HranaValueCodec.toDatabaseQuery(stmtResult));
    }
    return queries;
  }

  async executeOne(sql: string, params: readonly unknown[]): Promise<IDatabaseQuery> {
    const response = await this.runStreamRequest(
      { type: 'execute', stmt: HranaPipelineClient.toHranaStmt(sql, params) },
      'execute',
    );
    if (response.type !== 'execute') {
      throw new HranaError(`Expected Hrana execute response, got ${response.type}`);
    }
    return HranaValueCodec.toDatabaseQuery(response.result);
  }

  async executeSequence(sql: string): Promise<void> {
    await this.runStreamRequest({ type: 'sequence', sql }, 'sequence');
  }

  async executeBatch(
    statements: readonly IDatabaseStatement[],
    transactional: boolean,
  ): Promise<IDatabaseQuery[]> {
    if (statements.length === 0) return [];
    const steps = HranaPipelineClient.buildBatchSteps(statements, transactional);
    const response = await this.runStreamRequest({ type: 'batch', batch: { steps } }, 'batch');
    if (response.type !== 'batch') {
      throw new HranaError(`Expected Hrana batch response, got ${response.type}`);
    }
    return HranaPipelineClient.extractBatchResults(response.result, statements.length, transactional);
  }

  private async runStreamRequest(
    request: THranaStreamRequest,
    label: string,
  ): Promise<THranaStreamResponse> {
    const requests: THranaStreamRequest[] = [];
    if (this.foreignKeys) {
      requests.push({ type: 'execute', stmt: { sql: 'PRAGMA foreign_keys = ON', want_rows: false } });
    }
    const targetIndex = requests.length;
    requests.push(request);
    requests.push({ type: 'close' });

    const payload = await this.sendPipeline(requests);
    if (this.foreignKeys) {
      this.assertStreamOk(payload.results[0], 'PRAGMA foreign_keys');
    }
    return this.assertStreamOk(payload.results[targetIndex], label);
  }

  private async sendPipeline(requests: readonly THranaStreamRequest[]): Promise<IHranaPipelineResponse> {
    const body: IHranaPipelineRequest = { baton: null, requests };
    let response: Response;
    try {
      response = await this.fetchImpl(this.pipelineUrl, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(body),
      });
    } catch (error) {
      const parentError = Errors.toError(error);
      throw new HranaError(`Hrana HTTP transport error: ${parentError.message}`, {
        retryable: true,
        parentError,
      });
    }

    if (!response.ok) {
      const detail = (await response.text()).trim();
      throw new HranaError(
        `Hrana HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
        { status: response.status },
      );
    }

    let payload: IHranaPipelineResponse;
    try {
      payload = (await response.json()) as IHranaPipelineResponse;
    } catch (error) {
      throw new HranaError('Malformed Hrana pipeline response: invalid JSON payload', {
        parentError: Errors.toError(error),
      });
    }

    if (!payload || !Array.isArray(payload.results)) {
      throw new HranaError('Malformed Hrana pipeline response: missing results array');
    }
    return payload;
  }

  private assertStreamOk(result: THranaStreamResult | undefined, label: string): THranaStreamResponse {
    if (!result) {
      throw new HranaError(`Missing Hrana stream result for ${label}`);
    }
    if (result.type === 'error') {
      throw new HranaError(result.error.message, { code: result.error.code });
    }
    return result.response;
  }
}
