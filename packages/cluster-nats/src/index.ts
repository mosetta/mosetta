// Architectural invariants for @mosetta/cluster-nats:
// - Zero external dependencies, zero `node:*` imports, and zero `cloudflare:*` imports — built
//   strictly on Web Standard `WebSocket` so it runs unchanged on workerd, edge-runtime, and Node 22.
// - `NatsRateLimiter` preserves a 0 ms hot path (synchronous local sliding window + async peer hit
//   broadcast) and degrades gracefully to local in-memory rate limiting whenever NATS disconnects.
export {
  ClusterNatsError,
  NatsConnectionError,
  NatsProtocolError,
  NatsTimeoutError,
  NatsValidationError,
} from './errors';
export type { INatsErrorOptions } from './errors';

export { NatsWireEncoder, NatsWireParser } from './natsProtocol';
export type {
  INatsConnectPayload,
  INatsMessage,
  INatsServerInfo,
  TNatsServerFrame,
} from './natsProtocol';

export { NatsWsClient } from './natsWsClient';
export type {
  INatsPublishOptions,
  INatsSubscribeOptions,
  INatsSubscription,
  INatsWebSocketLike,
  INatsWsClientOptions,
  TNatsMessageHandler,
} from './natsWsClient';

export { NatsClusterBus } from './natsClusterBus';
export type {
  IClusterBus,
  IClusterBusEnvelope,
  IClusterBusOptions,
  IClusterSubscribeOptions,
} from './natsClusterBus';

export { NatsRateLimiter } from './natsRateLimiter';
export type { INatsRateLimiterOptions } from './natsRateLimiter';

export { NatsJetStreamKv } from './natsJetStreamKv';
export type { INatsKvBucketOptions, INatsKvEntry } from './natsJetStreamKv';
