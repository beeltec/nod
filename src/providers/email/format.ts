import type { Root, RootContent, Table } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

type ContentNode = RootContent;

const safeScheme = /^(?:https?:|mailto:)/i;
const controlChars = /[\u0000-\u001f\u007f]/;
const markdownParser = unified().use(remarkParse).use(remarkGfm);

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeHref(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed || controlChars.test(trimmed) || !safeScheme.test(trimmed)) return null;
  return trimmed;
}

function plainChildren(nodes: ContentNode[]): string {
  return nodes.map(renderPlainInline).join('');
}

function renderPlainInline(node: ContentNode): string {
  switch (node.type) {
    case 'text':
      return node.value;
    case 'html':
      return node.value;
    case 'inlineCode':
      return `\`${node.value}\``;
    case 'break':
      return '\n';
    case 'strong':
    case 'emphasis':
    case 'delete':
      return plainChildren(node.children);
    case 'link': {
      const label = plainChildren(node.children).trim();
      const href = safeHref(node.url);
      if (!href) return label;
      const cleanHref = href.replace(/^mailto:/i, '');
      if (!label) return href;
      if (label === href || label === cleanHref) return label;
      return `${label} (${href})`;
    }
    case 'image': {
      const alt = (node.alt ?? '').trim() || 'Image';
      const href = safeHref(node.url);
      return href ? `${alt} (${href})` : alt;
    }
    case 'footnoteReference':
      return `[${node.label ?? node.identifier}]`;
    default:
      return 'children' in node ? plainChildren(node.children as ContentNode[]) : '';
  }
}

function renderPlainTable(table: Table): string {
  const rows = table.children.map((row) =>
    row.children.map((cell) => plainChildren(cell.children).replace(/\s+/g, ' ').trim()),
  );
  if (!rows.length) return '';
  const colCount = Math.max(...rows.map((row) => row.length));
  if (colCount === 0) return '';
  const widths = Array.from({ length: colCount }, (_, col) =>
    Math.max(3, ...rows.map((row) => (row[col] ?? '').length)),
  );
  const formatRow = (row: string[]) =>
    widths
      .map((width, col) => (row[col] ?? '').padEnd(width))
      .join(' | ')
      .trimEnd();
  const [head, ...body] = rows;
  if (!head) return '';
  const separator = widths.map((width) => '-'.repeat(width)).join('-+-');
  return [formatRow(head), ...(body.length ? [separator, ...body.map(formatRow)] : [])].join('\n');
}

function renderPlainBlocks(nodes: ContentNode[], separator = '\n\n'): string {
  return nodes.map(renderPlainBlock).filter(Boolean).join(separator);
}

function renderPlainBlock(node: ContentNode): string {
  switch (node.type) {
    case 'paragraph':
      return plainChildren(node.children).trim();
    case 'heading':
      return plainChildren(node.children).trim();
    case 'thematicBreak':
      return '---';
    case 'code':
      return `\`\`\`${node.lang && /^[\w#+.-]+$/.test(node.lang) ? node.lang : ''}\n${node.value}\n\`\`\``;
    case 'blockquote':
      return renderPlainBlocks(node.children)
        .split('\n')
        .map((line) => (line ? `> ${line}` : '>'))
        .join('\n');
    case 'list':
      return node.children
        .map((item, index) => {
          const box = item.checked === true ? '[x] ' : item.checked === false ? '[ ] ' : '';
          const marker = node.ordered ? `${(node.start ?? 1) + index}. ` : '- ';
          const content = renderPlainBlocks(item.children, item.spread ? '\n\n' : '\n')
            .split('\n')
            .map((line, lineIndex) => (lineIndex > 0 && line ? `  ${line}` : line))
            .join('\n');
          return `${marker}${box}${content}`;
        })
        .join('\n');
    case 'table':
      return renderPlainTable(node);
    case 'html':
      return node.value.trim();
    case 'definition':
      return '';
    case 'footnoteDefinition':
      return `[${node.label ?? node.identifier}] ${renderPlainBlocks(node.children, '\n')}`;
    default:
      return renderPlainInline(node).trim();
  }
}

function renderHtmlChildren(nodes: ContentNode[]): string {
  return nodes.map(renderHtmlInline).join('');
}

function renderHtmlInline(node: ContentNode): string {
  switch (node.type) {
    case 'text':
      return escapeHtml(node.value);
    case 'html':
      return escapeHtml(node.value);
    case 'inlineCode':
      return `<code style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:0.9em;background:#f4f4f5;padding:2px 5px;border-radius:4px;">${escapeHtml(node.value)}</code>`;
    case 'break':
      return '<br>';
    case 'strong':
      return `<strong>${renderHtmlChildren(node.children)}</strong>`;
    case 'emphasis':
      return `<em>${renderHtmlChildren(node.children)}</em>`;
    case 'delete':
      return `<del>${renderHtmlChildren(node.children)}</del>`;
    case 'link': {
      const inner = renderHtmlChildren(node.children);
      const href = safeHref(node.url);
      if (!href) return inner;
      const label = inner || escapeHtml(href);
      return `<a href="${escapeHtml(href)}" style="color:#2563eb;text-decoration:underline;">${label}</a>`;
    }
    case 'image': {
      const alt = escapeHtml((node.alt ?? '').trim() || 'Image');
      const href = safeHref(node.url);
      if (!href) return alt;
      return `<a href="${escapeHtml(href)}" style="color:#2563eb;text-decoration:underline;">${alt}</a>`;
    }
    case 'footnoteReference':
      return `<sup>[${escapeHtml(node.label ?? node.identifier)}]</sup>`;
    default:
      return 'children' in node ? renderHtmlChildren(node.children as ContentNode[]) : '';
  }
}

function renderHtmlBlocks(nodes: ContentNode[]): string {
  return nodes.map(renderHtmlBlock).filter(Boolean).join('\n');
}

function renderHtmlBlock(node: ContentNode): string {
  switch (node.type) {
    case 'paragraph':
      return `<p style="margin:0 0 12px 0;">${renderHtmlChildren(node.children)}</p>`;
    case 'heading': {
      const level = Math.min(6, Math.max(1, node.depth));
      const sizes: Record<number, string> = {
        1: '20px',
        2: '18px',
        3: '16px',
        4: '15px',
        5: '14px',
        6: '14px',
      };
      return `<h${level} style="margin:18px 0 8px 0;font-size:${sizes[level]};line-height:1.35;font-weight:600;">${renderHtmlChildren(node.children)}</h${level}>`;
    }
    case 'thematicBreak':
      return '<hr style="border:0;border-top:1px solid #e4e4e7;margin:18px 0;">';
    case 'code':
      return `<pre style="margin:0 0 14px 0;padding:12px 14px;border-radius:6px;background:#f4f4f5;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;line-height:1.5;"><code style="background:transparent;padding:0;">${escapeHtml(node.value)}</code></pre>`;
    case 'blockquote':
      return `<blockquote style="margin:12px 0;padding:4px 0 4px 14px;border-left:3px solid #d4d4d8;color:#52525b;">${renderHtmlBlocks(node.children)}</blockquote>`;
    case 'list': {
      const tag = node.ordered ? 'ol' : 'ul';
      const startAttr =
        node.ordered && node.start && node.start !== 1 ? ` start="${node.start}"` : '';
      const items = node.children
        .map((item) => {
          const box = item.checked === true ? '&#9745; ' : item.checked === false ? '&#9744; ' : '';
          const body =
            item.children.length === 1 && item.children[0]?.type === 'paragraph'
              ? renderHtmlChildren(item.children[0].children)
              : renderHtmlBlocks(item.children);
          return `<li style="margin:0 0 6px 0;">${box}${body}</li>`;
        })
        .join('\n');
      return `<${tag}${startAttr} style="margin:0 0 12px 0;padding-left:22px;">\n${items}\n</${tag}>`;
    }
    case 'table': {
      const [head, ...rows] = node.children;
      if (!head) return '';
      const alignOf = (index: number) => {
        const align = node.align?.[index];
        return align === 'center' || align === 'right' ? align : 'left';
      };
      const headHtml = `<tr>${head.children
        .map(
          (cell, index) =>
            `<th style="border:1px solid #e4e4e7;padding:6px 10px;text-align:${alignOf(index)};background:#f4f4f5;font-weight:600;">${renderHtmlChildren(cell.children)}</th>`,
        )
        .join('')}</tr>`;
      const bodyHtml = rows
        .map(
          (row) =>
            `<tr>${row.children
              .map(
                (cell, index) =>
                  `<td style="border:1px solid #e4e4e7;padding:6px 10px;text-align:${alignOf(index)};">${renderHtmlChildren(cell.children)}</td>`,
              )
              .join('')}</tr>`,
        )
        .join('\n');
      return `<table style="border-collapse:collapse;margin:12px 0;width:100%;"><thead>${headHtml}</thead>${bodyHtml ? `<tbody>${bodyHtml}</tbody>` : ''}</table>`;
    }
    case 'html':
      return `<p style="margin:0 0 12px 0;">${escapeHtml(node.value)}</p>`;
    case 'definition':
      return '';
    case 'footnoteDefinition':
      return `<p style="margin:0 0 8px 0;font-size:13px;">[${escapeHtml(node.label ?? node.identifier)}] ${renderHtmlBlocks(node.children)}</p>`;
    default:
      return renderHtmlInline(node);
  }
}

function wrapHtmlDocument(bodyHtml: string): string {
  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="color-scheme" content="light dark">',
    '<meta name="supported-color-schemes" content="light dark">',
    '<style>',
    ':root{color-scheme:light dark;}',
    '@media (prefers-color-scheme:dark){',
    'body{color:#f4f4f5!important;background-color:#18181b!important;}',
    'a{color:#60a5fa!important;}',
    'code,pre,th{background-color:#27272a!important;color:#f4f4f5!important;}',
    'blockquote{border-left-color:#52525b!important;color:#a1a1aa!important;}',
    'th,td{border-color:#3f3f46!important;}',
    'hr{border-top-color:#3f3f46!important;}',
    '}',
    '</style>',
    '</head>',
    '<body style="margin:0;padding:24px 16px;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55;color:#18181b;background-color:#ffffff;">',
    `<div style="max-width:640px;margin:0 auto;">${bodyHtml}</div>`,
    '</body>',
    '</html>',
  ].join('\n');
}

export function renderEmailBodies(markdown: string): { text: string; html: string } {
  const source = typeof markdown === 'string' ? markdown : '';
  const tree: Root = markdownParser.parse(source);
  const text = renderPlainBlocks(tree.children).trim();
  const bodyHtml = renderHtmlBlocks(tree.children);
  return {
    text,
    html: wrapHtmlDocument(bodyHtml),
  };
}
