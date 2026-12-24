import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMarkdown } from '../personal-agent/client/modules/workspace/markdown.js';

function flatten(nodes) {
  if (typeof nodes === 'string') return [{ type: 'text', text: nodes }];
  if (!Array.isArray(nodes)) {
    return [{ type: nodes.type, className: nodes.props?.className, children: flatten(nodes.props?.children ?? '') }];
  }
  return nodes.flatMap((node) => {
    if (typeof node === 'string') return [{ type: 'text', text: node }];
    if (node && typeof node === 'object') {
      return [{ type: node.type, className: node.props?.className, children: flatten(node.props?.children ?? '') }];
    }
    return [];
  });
}

test('renders bold, inline code, headings, and list items while preserving newlines', () => {
  const input = '你好 **世界** 和 `npm test`\n\n## 小结\n- 第一项：**重点**\n* 第二项：`code`';
  const result = flatten(renderMarkdown(input));

  assert.deepEqual(result, [
    { type: 'text', text: '你好 ' },
    { type: 'strong', className: undefined, children: [{ type: 'text', text: '世界' }] },
    { type: 'text', text: ' 和 ' },
    { type: 'code', className: 'md-code', children: [{ type: 'text', text: 'npm test' }] },
    { type: 'text', text: '\n' },
    { type: 'text', text: '\n' },
    { type: 'strong', className: 'md-heading', children: [{ type: 'text', text: '小结' }] },
    { type: 'text', text: '\n' },
    {
      type: 'span',
      className: 'md-list-item',
      children: [
        { type: 'text', text: '• ' },
        { type: 'text', text: '第一项：' },
        { type: 'strong', className: undefined, children: [{ type: 'text', text: '重点' }] },
      ],
    },
    { type: 'text', text: '\n' },
    {
      type: 'span',
      className: 'md-list-item',
      children: [
        { type: 'text', text: '• ' },
        { type: 'text', text: '第二项：' },
        { type: 'code', className: 'md-code', children: [{ type: 'text', text: 'code' }] },
      ],
    },
  ]);
});

test('keeps unclosed bold/code markers and literal HTML text verbatim', () => {
  const result = flatten(renderMarkdown('未闭合 **粗体 和 `代码 <script>alert(1)</script>'));
  assert.deepEqual(result, [
    { type: 'text', text: '未闭合 **粗体 和 `代码 <script>alert(1)</script>' },
  ]);

  const codeWithStars = flatten(renderMarkdown('`**not bold**` and ****'));
  assert.deepEqual(codeWithStars, [
    { type: 'code', className: 'md-code', children: [{ type: 'text', text: '**not bold**' }] },
    { type: 'text', text: ' and ****' },
  ]);

  assert.equal(renderMarkdown(''), '');
  assert.equal(renderMarkdown(null), '');
});
