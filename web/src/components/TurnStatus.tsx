import type { AskEventMeta, TurnPhase, ToolStepView } from "../api/types";

export type DisplayPhase = TurnPhase | "reconnecting" | "cancelling";

export function phaseLabel(phase: DisplayPhase): string {
  if (phase === "reconnecting") return "连接中断，正在重连…";
  if (phase === "cancelling") return "正在取消…";
  if (phase === "streaming") return "正在生成…";
  if (phase === "cancelled") return "已取消";
  if (phase === "error") return "生成失败";
  return "已完成";
}

export function turnMetaText(meta: AskEventMeta): string {
  const parts: string[] = [];
  if (meta.turnIndex) parts.push(`第 ${meta.turnIndex} 轮`);
  if (typeof meta.contextTurns === "number") parts.push(`参考 ${meta.contextTurns} 轮上下文`);
  if (meta.trimmed) parts.push("已裁剪过长历史");
  if (meta.memoryIdsUsed?.length) parts.push(`使用 ${meta.memoryIdsUsed.length} 条记忆`);
  return parts.join(" · ");
}

const TOOL_START_LABELS: Record<string, string> = {
  research_web_search: "正在搜索…",
  research_read_page: "正在打开页面…",
  memory_write: "正在记录记忆…",
  office_read_document: "正在读取文档…",
  office_create_docx: "正在生成 Word 文档…",
  office_create_xlsx: "正在生成 Excel 表格…",
  office_create_pptx: "正在生成 PowerPoint…",
  office_create_pdf: "正在生成 PDF…",
  office_merge_pdf: "正在合并 PDF…",
  office_split_pdf: "正在拆分 PDF…",
  office_fill_pdf_form: "正在填写 PDF 表单…",
  office_edit_docx: "正在修改 Word 文档…",
  office_edit_xlsx: "正在修改 Excel 表格…",
  office_edit_pptx: "正在修改 PowerPoint…",
};

const TOOL_NAME_LABELS: Record<string, string> = {
  research_web_search: "搜索网页",
  research_read_page: "打开页面",
  memory_write: "记录记忆",
  office_read_document: "读取文档",
  office_create_docx: "生成 Word 文档",
  office_create_xlsx: "生成 Excel 表格",
  office_create_pptx: "生成 PowerPoint",
  office_create_pdf: "生成 PDF",
  office_merge_pdf: "合并 PDF",
  office_split_pdf: "拆分 PDF",
  office_fill_pdf_form: "填写 PDF 表单",
  office_edit_docx: "修改 Word 文档",
  office_edit_xlsx: "修改 Excel 表格",
  office_edit_pptx: "修改 PowerPoint",
};

function toolStepLabel(step: ToolStepView): string {
  if (step.cancelled) return step.summary ?? "已取消";
  if (step.summary) return step.summary;
  if (step.phase === "started") return TOOL_START_LABELS[step.name] ?? `正在使用 ${step.name}…`;
  if (step.ok === false) return `${TOOL_NAME_LABELS[step.name] ?? step.name}失败`;
  return TOOL_NAME_LABELS[step.name] ?? step.name;
}

export function ToolSteps({ steps }: { steps: ToolStepView[] }) {
  if (steps.length === 0) return null;
  return (
    <ul className="tool-steps" aria-label="检索步骤">
      {steps.map((step) => (
        <li
          key={step.key}
          className={`tool-step tool-step-${step.phase}${step.cancelled ? " tool-step-cancelled" : ""}`}
        >
          <span className="tool-step-marker" aria-hidden="true">
            {step.phase === "started" ? "…" : step.cancelled || step.ok === false ? "!" : "✓"}
          </span>
          <span className="tool-step-label">{toolStepLabel(step)}</span>
          {typeof step.durationMs === "number" && step.durationMs > 0 ? (
            <span className="tool-step-duration">{(step.durationMs / 1_000).toFixed(1)}s</span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
