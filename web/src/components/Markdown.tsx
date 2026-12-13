import { createElement, useMemo, type ReactNode } from "react";
import {
  EXTERNAL_LINK_REL,
  EXTERNAL_LINK_TARGET,
  parseMarkdown,
  type MarkdownBlock,
  type MarkdownInline,
} from "../lib/markdown";

function renderInline(nodes: MarkdownInline[]): ReactNode[] {
  return nodes.map((node, index) => {
    switch (node.type) {
      case "text":
        return node.value;
      case "strong":
        return <strong key={index}>{renderInline(node.children)}</strong>;
      case "em":
        return <em key={index}>{renderInline(node.children)}</em>;
      case "code":
        return <code key={index}>{node.value}</code>;
      case "link":
        return (
          <a
            key={index}
            href={node.href}
            target={EXTERNAL_LINK_TARGET}
            rel={EXTERNAL_LINK_REL}
            title={node.label}
          >
            {node.display}
          </a>
        );
    }
  });
}

function renderBlock(block: MarkdownBlock, index: number): ReactNode {
  switch (block.type) {
    case "paragraph":
      return <p key={index}>{renderInline(block.children)}</p>;
    case "heading":
      return createElement(`h${block.level}`, { key: index }, renderInline(block.children));
    case "list": {
      const items = block.items.map((item, itemIndex) => <li key={itemIndex}>{renderInline(item)}</li>);
      return block.ordered ? <ol key={index}>{items}</ol> : <ul key={index}>{items}</ul>;
    }
    case "blockquote":
      return <blockquote key={index}>{renderInline(block.children)}</blockquote>;
    case "code":
      return (
        <pre key={index}>
          <code>{block.code}</code>
        </pre>
      );
    case "source":
      return (
        <div key={index} className="markdown-source" aria-label="来源">
          {block.blocks.map((child, childIndex) => renderBlock(child, childIndex))}
        </div>
      );
  }
}

/**
 * Render a restricted subset of Markdown as React elements. HTML in the source
 * is always treated as text; link targets are validated by `parseMarkdown`.
 */
export function MarkdownContent({ source }: { source: string }) {
  const blocks = useMemo(() => parseMarkdown(source), [source]);
  return <div className="message-markdown">{blocks.map((block, blockIndex) => renderBlock(block, blockIndex))}</div>;
}
