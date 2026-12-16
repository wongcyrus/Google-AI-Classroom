import { describe, it, expect } from 'vitest';
import { stripUnsafeHtmlPlugin } from './markdownSanitizer';

describe('stripUnsafeHtmlPlugin', () => {
  it('strips raw HTML nodes, script/iframe tags, inline event handlers, and javascript: links', () => {
    const tree = {
      type: 'root',
      children: [
        { type: 'raw', value: '<img src=x onerror=alert(1)>' },
        { type: 'element', tagName: 'script', properties: {}, children: [{ type: 'text', value: 'alert(1)' }] },
        { type: 'element', tagName: 'iframe', properties: { src: 'https://evil.test' }, children: [] },
        {
          type: 'element',
          tagName: 'a',
          properties: { href: 'javascript:alert(1)', onclick: 'evil()', title: 'Safe Title' },
          children: [{ type: 'text', value: 'Click' }],
        },
        {
          type: 'element',
          tagName: 'p',
          properties: { className: ['md-p'] },
          children: [{ type: 'text', value: 'Normal text' }],
        },
      ],
    };

    stripUnsafeHtmlPlugin()(tree);

    expect(tree.children).toHaveLength(2);
    expect(tree.children[0].tagName).toBe('a');
    expect(tree.children[0].properties.href).toBeUndefined();
    expect(tree.children[0].properties.onclick).toBeUndefined();
    expect(tree.children[0].properties.title).toBe('Safe Title');
    expect(tree.children[1].tagName).toBe('p');
  });
});
