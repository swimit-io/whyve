"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.renderRow = renderRow;
exports.parseRow = parseRow;
exports.parseNodeRow = parseNodeRow;
const common_1 = require("./common");
const model_1 = require("./model");
/** docs/record-model.md section 9. The row is the single stored projection; rawLine and fields come from the same line. */
const escapeLabel = (v) => v.replace(/[\\\[\]]/g, '\\$&');
const escapeSummary = (v) => v.replace(/[\\·]/g, '\\$&');
const escapeValue = (v) => v.replace(/[\\·;=,]/g, '\\$&');
const encodePath = (v) => v.replace(/[% ()]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
const TAIL = ['id', 'kind', 'state', 'scope', 'key', 'created', 'updated', 'keywords'];
function renderRow(row) {
    const tail = [['id', row.id], ['kind', row.kind], ['state', row.state], ['scope', row.scope], ['key', row.key], ['created', row.createdAt], ['updated', row.updatedAt], ['keywords', row.keywords.map(escapeValue).join(',')]];
    const values = tail.map(([k, v]) => `${k}=${k === 'keywords' ? v : escapeValue(v)}`);
    for (const [key, value] of Object.entries(row.projections ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
        values.push(`header.${key}=${(Array.isArray(value) ? value : [value]).map(escapeValue).join(',')}`);
    return `- [${escapeLabel(row.title)}](${encodePath(row.relativePath)}) · ${escapeSummary(row.summary)} · ${values.join('; ')}`;
}
/** Splits on unescaped separators and unescapes each part. */
function split(text, separator) {
    const parts = [];
    let current = '';
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '\\') {
            (0, common_1.check)(i + 1 < text.length, 'index_row_invalid', 'Dangling escape in an index row.', {}, common_1.EXIT.integrity);
            current += text[i] + text[++i];
            continue;
        }
        if (text.startsWith(separator, i)) {
            parts.push(current);
            current = '';
            i += separator.length - 1;
            continue;
        }
        current += text[i];
    }
    parts.push(current);
    return parts;
}
const unescape = (v) => v.replace(/\\(.)/g, '$1');
function parseRow(line) {
    return parseIndexRow(line, false);
}
function parseNodeRow(line) {
    return parseIndexRow(line, true);
}
function parseIndexRow(line, nodeList) {
    const invalid = (reason) => (0, common_1.check)(false, 'index_row_invalid', `Malformed index row: ${reason}.`, { line: line.slice(0, 200) }, common_1.EXIT.integrity);
    if (!line.startsWith('- ['))
        invalid('expected "- [title](path)"');
    let i = 3, title = '';
    for (; i < line.length && line[i] !== ']'; i++) {
        if (line[i] === '\\') {
            title += line[++i] ?? '';
            continue;
        }
        if (line[i] === '[')
            invalid('unescaped [ in title');
        title += line[i];
    }
    if (line[i] !== ']' || line[i + 1] !== '(')
        invalid('missing path');
    const close = line.indexOf(')', i + 2);
    if (close < 0)
        invalid('unterminated path');
    const unsafePath = () => nodeList
        ? (0, common_1.fail)('path_unsafe', 'Semantic index link must stay within its record area.', { line: line.slice(0, 200) }, common_1.EXIT.integrity)
        : invalid('path escapes its area');
    let relativePath;
    try {
        relativePath = decodeURIComponent(line.slice(i + 2, close));
    }
    catch {
        return nodeList ? unsafePath() : invalid('invalid percent-encoding');
    }
    let linkedKind;
    if (nodeList) {
        const prefix = /^\.\.\/([a-z]+)\//.exec(relativePath);
        if (!prefix || !(0, model_1.isKind)(prefix[1]))
            return unsafePath();
        linkedKind = prefix[1];
        relativePath = relativePath.slice(prefix[0].length);
    }
    if (!/^(?:retired\/)?[^/\\]+\.md$/.test(relativePath))
        return unsafePath();
    if (nodeList) {
        // Lexical validation keeps read-only discovery from opening record files.
        try {
            (0, common_1.filename)(relativePath.split('/').at(-1));
        }
        catch {
            return unsafePath();
        }
    }
    const rest = line.slice(close + 1);
    if (!rest.startsWith(' · '))
        invalid('missing summary separator');
    const columns = split(rest.slice(3), ' · ');
    if (columns.length !== 2)
        invalid('expected summary and fields');
    const summary = unescape(columns[0]), values = new Map(), projections = {};
    for (const part of split(columns[1], '; ')) {
        const eq = part.indexOf('=');
        if (eq <= 0)
            invalid('field missing "="');
        const key = part.slice(0, eq), raw = part.slice(eq + 1);
        // Projections are always lists: one index cell cannot tell a one-item list from a string.
        if (key.startsWith('header.')) {
            projections[key.slice(7)] = raw === '' ? [] : split(raw, ',').map(unescape);
            continue;
        }
        if (values.has(key) || !TAIL.includes(key))
            invalid(`unexpected field ${key}`);
        values.set(key, key === 'keywords' ? raw : unescape(raw));
    }
    if ([...values.keys()].join() !== TAIL.join())
        invalid('fields missing or out of order');
    const id = values.get('id'), kind = values.get('kind'), state = values.get('state');
    (0, common_1.requireId)(id);
    if (!(0, model_1.isKind)(kind) || !['current', 'history'].includes(state))
        invalid('invalid kind or state');
    if (linkedKind !== undefined && linkedKind !== kind)
        return unsafePath();
    if ((state === 'history') !== relativePath.startsWith('retired/'))
        invalid('state does not match path');
    const keywordsRaw = values.get('keywords');
    return {
        rawLine: line,
        fields: { id, relativePath, kind: kind, state: state, title, summary, scope: values.get('scope'), key: values.get('key'), createdAt: values.get('created'), updatedAt: values.get('updated'),
            keywords: keywordsRaw === '' ? [] : split(keywordsRaw, ',').map(unescape), ...(Object.keys(projections).length ? { projections } : {}) },
    };
}
