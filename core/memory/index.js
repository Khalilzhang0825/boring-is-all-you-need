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
  redactAndTruncate,
} = require('./secrets');
const {
  PRIVATE_MARKER_FILE,
  getPrivateWorkspacesConfigPath,
  loadPrivateWorkspacesConfig,
  isPrivateWorkspace,
  addPrivateWorkspace,
  removePrivateWorkspace,
  listPrivateWorkspaces,
} = require('./private-workspace');
const {
  getUserMemoryDir,
  getUserEntriesDir,
  getProjectMemoryDir,
  getProjectEntriesDir,
  getProjectDigestsDir,
  rememberMemory,
  forgetMemory,
  listMemoryEntries,
  readMemoryEntry,
  updateMemoryEntry,
  initTwoTierStorage,
} = require('./user-memory');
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
  redactAndTruncate,
  PRIVATE_MARKER_FILE,
  getPrivateWorkspacesConfigPath,
  loadPrivateWorkspacesConfig,
  isPrivateWorkspace,
  addPrivateWorkspace,
  removePrivateWorkspace,
  listPrivateWorkspaces,
  getUserMemoryDir,
  getUserEntriesDir,
  getProjectMemoryDir,
  getProjectEntriesDir,
  getProjectDigestsDir,
  rememberMemory,
  forgetMemory,
  listMemoryEntries,
  readMemoryEntry,
  updateMemoryEntry,
  initTwoTierStorage,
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
