'use strict';

const {
  resolveHomeDir,
  resolveDataDir,
  resolveProjectIdentity,
  detectProjectStack,
} = require('./paths');
const {
  findPotentialSecrets,
  redactPotentialSecrets,
  redactSecretsInValue,
  hasRedactedSecretMarker,
} = require('./secrets');
const {
  DEFAULT_SESSION_MAX_CHARS,
  loadSessionStartBundle,
  saveSessionSnapshot,
  readTranscriptUsage,
  fitFinalContextOutput,
} = require('./sessions');
const {
  recordObservation,
  evaluateSessionObservations,
  listInstincts,
  upsertInstinct,
  promoteInstinct,
  pruneInstincts,
} = require('./instincts');
const {
  vaultSave,
  vaultSearch,
  vaultRead,
  vaultHandoff,
  vaultAckHandoff,
  vaultDoctor,
} = require('./vault');

module.exports = {
  resolveHomeDir,
  resolveDataDir,
  resolveProjectIdentity,
  detectProjectStack,
  findPotentialSecrets,
  redactPotentialSecrets,
  redactSecretsInValue,
  hasRedactedSecretMarker,
  DEFAULT_SESSION_MAX_CHARS,
  loadSessionStartBundle,
  saveSessionSnapshot,
  readTranscriptUsage,
  fitFinalContextOutput,
  recordObservation,
  evaluateSessionObservations,
  listInstincts,
  upsertInstinct,
  promoteInstinct,
  pruneInstincts,
  vaultSave,
  vaultSearch,
  vaultRead,
  vaultHandoff,
  vaultAckHandoff,
  vaultDoctor,
};
