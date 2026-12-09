// Минимальный XML-парсер (в service worker нет DOMParser). Достаточен для DASH MPD.
// Узел: { name, attrs, children, text }. Префиксы пространств имён отбрасываются.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

const localName = (n) => {
  const i = n.indexOf(':');
  return i >= 0 ? n.slice(i + 1) : n;
};

export function parseXml(src) {
  const root = { name: '#document', attrs: {}, children: [], text: '' };
  const stack = [root];
  let i = 0;
  const len = src.length;
  const attrRe = /([^\s=/>]+)\s*(?:=\s*("([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

  while (i < len) {
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      stack[stack.length - 1].text += decodeEntities(src.slice(i));
      break;
    }
    if (lt > i) stack[stack.length - 1].text += decodeEntities(src.slice(i, lt));

    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end < 0 ? len : end + 3;
    } else if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      stack[stack.length - 1].text += src.slice(lt + 9, end < 0 ? len : end);
      i = end < 0 ? len : end + 3;
    } else if (src[lt + 1] === '?' || src[lt + 1] === '!') {
      const end = src.indexOf('>', lt);
      i = end < 0 ? len : end + 1;
    } else if (src[lt + 1] === '/') {
      const end = src.indexOf('>', lt);
      const name = localName(src.slice(lt + 2, end).trim());
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) {
          stack.length = k;
          break;
        }
      }
      i = end < 0 ? len : end + 1;
    } else {
      // открывающий тег; ищем '>' вне кавычек
      let j = lt + 1;
      let q = null;
      while (j < len) {
        const c = src[j];
        if (q) {
          if (c === q) q = null;
        } else if (c === '"' || c === "'") q = c;
        else if (c === '>') break;
        j++;
      }
      let body = src.slice(lt + 1, j);
      const selfClose = body.endsWith('/');
      if (selfClose) body = body.slice(0, -1);
      const sp = body.search(/\s/);
      const rawName = sp < 0 ? body : body.slice(0, sp);
      const node = { name: localName(rawName), attrs: {}, children: [], text: '' };
      if (sp >= 0) {
        const attrStr = body.slice(sp);
        attrRe.lastIndex = 0;
        let m;
        while ((m = attrRe.exec(attrStr))) {
          const v = m[3] ?? m[4] ?? m[5] ?? '';
          node.attrs[localName(m[1])] = decodeEntities(v);
        }
      }
      stack[stack.length - 1].children.push(node);
      if (!selfClose) stack.push(node);
      i = j + 1;
    }
  }
  return root;
}

export const child = (node, name) => node?.children.find((c) => c.name === name) || null;
export const childrenOf = (node, name) => (node ? node.children.filter((c) => c.name === name) : []);
