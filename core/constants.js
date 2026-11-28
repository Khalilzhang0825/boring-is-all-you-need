'use strict';

const PACKAGE_NAME = 'boring-is-all-you-need';
const BRAND_NAME = 'Boring Harness';
const DATA_DIR_NAME = 'boring-harness';
const PLUGIN_NAME = 'boring-harness';
const CLI_PREFIX = '[boring-harness]';
const VERSION = '4.0.0';
const CORE_RULES_MAX_LINES = 75;

const EVOLVE_BUDGET = Object.freeze({
  maxProposalTokens: 120,
  maxActiveInstinctsPerScope: 24,
  maxSessionInstinctChars: 1200,
});

module.exports = {
  PACKAGE_NAME,
  BRAND_NAME,
  DATA_DIR_NAME,
  PLUGIN_NAME,
  CLI_PREFIX,
  VERSION,
  CORE_RULES_MAX_LINES,
  EVOLVE_BUDGET,
};
