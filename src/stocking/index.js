// 备货模式模块门面：配置读写、校验、计算能力都从这里对外暴露。
export {
  AUTO_OVERRIDE_MODE_ID,
  CATEGORIES,
  COEFFICIENT_KEYS,
  CUSTOMER_EXCLUSIVE,
  CUSTOMER_FLOW,
  HEAT_METRIC_FIELDS,
  LEGACY_METRIC_LABELS,
  MODE_KEYS,
  MODE_METRICS,
  MODE_TYPES,
  MODE_TYPE_LABELS,
  modeTypeOf,
  SALES_WINDOW_DEFAULTS,
  SALES_WINDOW_MAX_MONTHS,
  createDefaultSalesWeights,
} from './constants.js'

export {
  BUILTIN_MANUAL_MODES,
  BUILTIN_STRATEGIES,
  CONFIG_VERSION,
  DEFAULT_EXCLUSIVE_CUSTOMER_LIMIT,
  DEFAULT_PROFILE_ID,
  DEFAULT_PROFILE_NAME,
  EXCLUSIVE_CUSTOMER_LIMIT_MAX,
  MANUAL_BEHAVIORS,
  MANUAL_BEHAVIOR_LABELS,
  MANUAL_BEHAVIOR_NAMES,
  createAutoModeTemplate,
  createDefaultAutoModes,
  createDefaultConfig,
  createDefaultManualMode,
  createDefaultProfileFile,
} from './defaults.js'

export {
  PROFILE_FILE_VERSION,
  findManualMode,
  getActiveProfile,
  getAutoModes,
  getAutoStrategy,
  getManualModes,
  getManualStrategy,
  getSalesWeights,
  normalizeConfig,
  normalizeProfile,
  normalizeProfileFile,
  validateConfig,
} from './validate.js'

export {
  createEvaluator,
  evaluateItem,
  resolveBaseMonthIndex,
  summarizeEvaluation,
  weightedMonthlySales,
} from './engine.js'

export {
  BULK_SCORING_DEFAULTS,
  BULK_SCORING_DIMENSIONS,
  SCORING_DIMENSIONS,
  SCORING_TIERS,
  SCORING_TIER_LABELS,
  SCORING_TIER_TONES,
  computeGrowthRate,
  createDefaultScoring,
  describeBulkRule,
  describeScoringBand,
  describeScoringRanges,
  evaluateBulkScoring,
  evaluateScoring,
  matchScoringTier,
  normalizeBulkScoring,
  normalizeScoring,
  resolveBulkTier,
  resolveGrowthMonths,
  validateBulkScoring,
  validateScoring,
} from './scoring.js'

export {
  REPLENISH_RISK_LEVELS,
  REPLENISH_RISK_RULE_TEXT,
  REPLENISH_RISK_THRESHOLDS,
  REPLENISH_TIER_DEVIATION,
  evaluateReplenishRisk,
} from './replenishRisk.js'

export {
  SPU_GRADE_TIERS,
  SPU_GRADE_TONES,
  createDefaultSpuGrades,
  describeSpuGradeThresholds,
  normalizeSpuGrades,
  resolveSpuGrade,
  validateSpuGrades,
} from './spuGrades.js'

export {
  LOW_PLANNED_DEFAULT_KG,
  createDefaultDisplayFilters,
  normalizeDisplayFilters,
  resolveLowPlannedThreshold,
  validateDisplayFilters,
} from './displayFilters.js'

export {
  CONFIG_FILE_NAME,
  CONFIG_STORAGE_KEY,
  activateProfile,
  exportConfigFile,
  getConfig,
  getProfiles,
  importConfigFile,
  loadConfig,
  loadProfiles,
  resetConfig,
  saveConfig,
  saveProfiles,
  setConfigRuntime,
  setProfilesRuntime,
} from './persistence.js'

export {
  MANUAL_FILE_NAME,
  MANUAL_STORAGE_KEY,
  exportManualFile,
  findDanglingSkuIds,
  loadManualSkus,
  normalizeManualSkus,
  saveManualSkus,
  setManualRuntime,
} from './manual.js'

export {
  HIDDEN_STORAGE_KEY,
  countHiddenSkus,
  loadHiddenSkus,
  normalizeHiddenProduct,
  normalizeHiddenSkus,
  saveHiddenSkus,
  setHiddenRuntime,
} from './hidden.js'
