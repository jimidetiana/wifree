import { createElement } from 'react';

function renderInline(line, keyPrefix) {
  const nodes = [];
  let cursor = 0;
  let plainStart = 0;
  let seq = 0;

  const flushPlain = (end) => {
    if (end > plainStart) nodes.push(line.slice(plainStart, end));
  };

  while (cursor < line.length) {
    const ch = line[cursor];
    if (ch === '`') {
      const close = line.indexOf('`', cursor + 1);
      if (close > cursor + 1) {
        flushPlain(cursor);
        nodes.push(createElement('code', { className: 'md-code', key: `${keyPrefix}-c${seq++}` }, line.slice(cursor + 1, close)));
        cursor = close + 1;
        plainStart = cursor;
        continue;
      }
      cursor += 1;
      continue;
    }
    if (ch === '*' && line[cursor + 1] === '*') {
      const close = line.indexOf('**', cursor + 2);
      if (close > cursor + 2) {
        flushPlain(cursor);
        nodes.push(createElement('strong', { key: `${keyPrefix}-b${seq++}` }, line.slice(cursor + 2, close)));
        cursor = close + 2;
        plainStart = cursor;
        continue;
      }
      cursor += 2;
      continue;
    }
    cursor += 1;
  }

  flushPlain(line.length);
  return nodes;
}

// 轻量 Markdown 渲染：支持 **粗体**、`行内代码`、# 标题行与 - / * 无序列表行。
// 仅产出 React 节点数组，不使用 dangerouslySetInnerHTML；按行保留 \n，不破坏 pre-wrap 排版。
export function renderMarkdown(text) {
  if (text == null || text === '') return '';
  const source = String(text);
  const lines = source.split('\n');
  const output = [];

  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) output.push('\n');
    const line = lines[i];
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    if (heading) {
      output.push(createElement('strong', { className: 'md-heading', key: `l${i}` }, ...renderInline(heading[2], `l${i}`)));
      continue;
    }
    const listItem = /^(\s*)[-*]\s+(.+)$/.exec(line);
    if (listItem) {
      output.push(createElement('span', { className: 'md-list-item', key: `l${i}` }, `${listItem[1]}• `, ...renderInline(listItem[2], `l${i}`)));
      continue;
    }
    output.push(...renderInline(line, `l${i}`));
  }

  return output;
}
