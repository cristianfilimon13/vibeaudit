import { ciGateAnalyzer } from "./ci-gates";
import { configQualityAnalyzer } from "./config-quality";
import { coverageAnalyzer } from "./coverage-artifacts";
import { dependencyAnalyzer } from "./dependencies";
import type { StaticAnalyzerDefinition } from "./types";

export const staticAnalyzerDefinitions: StaticAnalyzerDefinition[] = [
  dependencyAnalyzer,
  configQualityAnalyzer,
  coverageAnalyzer,
  ciGateAnalyzer,
];

export function getStaticAnalyzerById(
  analyzerId: string
): StaticAnalyzerDefinition | undefined {
  return staticAnalyzerDefinitions.find((analyzer) => analyzer.id === analyzerId);
}
