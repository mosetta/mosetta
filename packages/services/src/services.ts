// Architectural invariants for @mosetta/services:
// - All service palette calls MUST route through the consumer host (never browser direct to
//   publisher): avoids cross-origin CORS exposure and guarantees the connection key never leaves
//   the consumer host.
// - Consumer host strips incoming credentials/internal headers and mints a short-lived delegation
//   bound to the calling human before dispatching to the publisher over private transport.
// - Tile server-action code stays 100% identical between code mode and service mode.
export * from './protocolEntry';
export * from './serviceCompositionIo';
export * from './serviceInstallationsIo';
export * from './serviceSecretsIo';
export * from './serviceTechnicalIo';
export * from './serviceManagementIo';
export * from './serviceHost';
export * from './platformServices';
