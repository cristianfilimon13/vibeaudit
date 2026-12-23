export const DOMAIN_META: Record<string, { short: string; label: string }> = {
  SECURITY: { short: "SEC", label: "Security" },
  ARCHITECTURE: { short: "ARCH", label: "Architecture" },
  PERFORMANCE: { short: "PERF", label: "Performance" },
  TESTING: { short: "TEST", label: "Testing" },
  BUSINESS_RULES: { short: "BIZ", label: "Business Rules" },
  DEPENDENCIES: { short: "DEPS", label: "Dependencies" },
  DEVOPS: { short: "OPS", label: "DevOps" },
  CODE_QUALITY: { short: "QUAL", label: "Code Quality" },
  API_DOCUMENTATION: { short: "API", label: "API Docs" },
  ACCESSIBILITY: { short: "A11Y", label: "Accessibility" },
  ERROR_HANDLING: { short: "ERR", label: "Error Handling" },
  DATA_MANAGEMENT: { short: "DATA", label: "Data Mgmt" },
  SCALABILITY: { short: "SCAL", label: "Scalability" },
  INTEGRATIONS: { short: "INTG", label: "Integrations" },
  LOGGING: { short: "LOG", label: "Logging" },
  SYSTEM_GUIDE: { short: "SYS", label: "System Guide" },
};

export const DOMAIN_ORDER = Object.keys(DOMAIN_META);
