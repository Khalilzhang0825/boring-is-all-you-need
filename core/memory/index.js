'use strict';

const {
  resolveHomeDir,
  resolveDataDir,
  resolveProjectIdentity,
  detectProjectStack,
} = require('./paths');
const { findPotentialSecrets, redactPotentialSecrets } = require('./secrets');
const {
  loadSessionStartBundle,
  saveSessionSnapshot,
  readTranscriptUsage,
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
  loadSessionStartBundle,
  saveSessionSnapshot,
  readTranscriptUsage,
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
