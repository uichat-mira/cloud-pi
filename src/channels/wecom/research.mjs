import { RUN_STATUS, TOOL } from "../../research/contracts.mjs";
import { publicReportText } from "../../research/report.mjs";
import { createImResearchRunner } from "../research.mjs";

/**
 * Use the same AGT-027 port as the scheduler, without its account context.
 * AGT-028 only puts accountId in trusted metadata when supplied by its caller.
 * Project dependencies explicitly, never spread scheduler options or IM input.
 */
export function createWecomResearch({ researchDeps, rootDir, log }) {
  const tools = (researchDeps.toolLayer?.tools ?? []).filter(
    ({ name }) => name === TOOL.SEARCH || name === TOOL.READ_PAGE,
  );
  // A missing port or public tool must not fall back to the ambient process.
  if (!researchDeps.runtimePort?.runAgent || ![TOOL.SEARCH, TOOL.READ_PAGE].every(name => tools.some(t => t.name === name))) {
    return async () => ({ status: "failed", error: { code: "runtime_unavailable" } });
  }
  const runner = createImResearchRunner({
    channel: "wecom",
    rootDir,
    log,
    env: {},
    researchDeps: { runtimePort: researchDeps.runtimePort, toolLayer: { tools } },
  });
  return async ({ topic, signal }) => {
    const { status, runId, report, error } = await runner.runResearch({ topic, signal });
    const partial = status === RUN_STATUS.COMPLETED_WITH_ERRORS;
    if (status !== RUN_STATUS.COMPLETED && !partial) return { status, runId, error };

    // Keep operational IDs and the artifact footer in the store, not in chat.
    const text = publicReportText(report, runId);
    if (!text) return { status: "failed", runId, error: { code: "report_unavailable" } };
    return { status: "succeeded", runId, text: partial ? "部分资料未能核实。\n\n" + text : text };
  };
}
