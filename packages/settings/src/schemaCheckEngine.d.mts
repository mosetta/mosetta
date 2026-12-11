import type { ISettingsIssue, TSchema } from './schemaCheck';

export declare function checkSettings(schema: TSchema, value: unknown): ISettingsIssue[];
