const DANGEROUS_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'option',
  'link',
  'meta',
  'base',
  'svg',
  'math',
  'foreignobject',
]);

const URL_PROPERTIES = new Set(['href', 'src', 'action', 'formAction', 'xlinkHref', 'poster']);

function isSafeUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('#') || trimmed.startsWith('/')) return !trimmed.startsWith('//');
  const normalized = trimmed.replace(/[\u0000-\u001F\s]+/g, '').toLowerCase();
  if (
    normalized.startsWith('javascript:') ||
    normalized.startsWith('vbscript:') ||
    normalized.startsWith('data:')
  ) {
    return false;
  }
  return /^(https?:|mailto:|tel:)/i.test(normalized);
}

function sanitizeNodeList(children) {
  if (!Array.isArray(children)) return [];
  const clean = [];
  for (const node of children) {
    if (!node || typeof node !== 'object') continue;
    // Drop raw HTML blocks completely so attacker-supplied <img onerror=...> or <script> cannot render
    if (node.type === 'raw') {
      continue;
    }
    if (node.type === 'element') {
      const tagName = String(node.tagName || '').toLowerCase();
      if (DANGEROUS_TAGS.has(tagName)) {
        continue;
      }
      if (node.properties && typeof node.properties === 'object') {
        const safeProps = {};
        for (const [key, val] of Object.entries(node.properties)) {
          const lowerKey = key.toLowerCase();
          if (lowerKey.startsWith('on') || lowerKey === 'srcdoc' || lowerKey === 'style') {
            continue;
          }
          if (URL_PROPERTIES.has(key) || URL_PROPERTIES.has(lowerKey)) {
            if (!isSafeUrl(String(val ?? ''))) continue;
          }
          safeProps[key] = val;
        }
        node.properties = safeProps;
      }
    }
    if (Array.isArray(node.children)) {
      node.children = sanitizeNodeList(node.children);
    }
    clean.push(node);
  }
  return clean;
}

/**
 * Lightweight zero-dependency rehype plugin that strips raw HTML nodes,
 * dangerous elements, inline event handlers, and javascript:/data: URLs
 * from rendered Markdown previews.
 */
export function stripUnsafeHtmlPlugin() {
  return (tree) => {
    if (tree && Array.isArray(tree.children)) {
      tree.children = sanitizeNodeList(tree.children);
    }
  };
}
