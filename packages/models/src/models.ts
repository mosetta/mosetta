export {
  ModelConfigError,
  ModelProviderError,
  ModelsError,
  TranscriptionError,
  TranslationError,
} from './errors';
export type {
  IModelConfigErrorOptions,
  IModelProviderErrorOptions,
  ITranscriptionErrorOptions,
  ITranslationErrorOptions,
  TTranscriptionErrorCode,
  TTranslationErrorCode,
} from './errors';

export {
  ModelCatalog,
  anthropicCost,
  openaiCost,
  providerOf,
  reachable,
} from './registry/models';
export type {
  IAnthropicUsage,
  IModelKeys,
  IOpenAiUsage,
  TOpenAiCostArgs,
  TProvider,
} from './registry/models';

export {
  AudioTranscriber,
  DEFAULT_OPENAI_TRANSCRIPTION_MODEL,
  DEFAULT_TRANSCRIPTION_MODEL,
  OpenAiTranscriber,
  RECORDING_MAX,
  WorkersAiRestClient,
  WorkersAiTranscriber,
  aiOverRest,
  cloudflareWhisperTranscriber,
  openAiTranscriber,
  transcriberOfSettings,
} from './speech/transcriber';
export type {
  IAiBinding,
  ICloudflareAiRest,
  IOpenAiTranscriberOptions,
  ITranscriber,
  ITranscript,
} from './speech/transcriber';

export {
  AnthropicTranslator,
  ContentTranslator,
  DEFAULT_ANTHROPIC_TRANSLATION_MODEL,
  DEFAULT_OPENAI_TRANSLATION_MODEL,
  DEFAULT_OPENROUTER_TRANSLATION_MODEL,
  DEFAULT_TRANSLATION_MODEL,
  OpenAiCompatibleTranslator,
  TranslationCodec,
  WorkersAiTranslator,
  anthropicTranslator,
  buildTranslationPrompt,
  openAiCompatibleTranslator,
  parseTranslationAnswer,
  textOfTranslationAnswer,
  translatorOfSettings,
} from './translate/translator';
export type {
  IAnthropicTranslatorOptions,
  IContentTranslatorOptions,
  IOpenAiTranslatorOptions,
  ITranslateContext,
  ITranslateSegment,
  ITranslationPrompt,
  ITranslationRequest,
  ITranslator,
  TSettingReader,
  TTranslateArgs,
} from './translate/translator';
