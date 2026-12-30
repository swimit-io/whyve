"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.belowVersion = exports.SEMANTIC_MERGE_MINIMUM = exports.SEMANTIC_INDEX_MINIMUM = exports.ACTIVE_ROOT_SCHEMA = exports.INDEX_DIR = void 0;
exports.indexKey = indexKey;
exports.indexKeys = indexKeys;
exports.indexLine = indexLine;
exports.repositoryVault = repositoryVault;
exports.minimumIndexVersion = minimumIndexVersion;
exports.indexFileStat = indexFileStat;
exports.indexEntries = indexEntries;
exports.nodePaths = nodePaths;
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const common_1 = require("./common");
const filesystem_1 = require("./filesystem");
exports.INDEX_DIR = 'context/index';
exports.ACTIVE_ROOT_SCHEMA = 'context-root-index/v3';
exports.SEMANTIC_INDEX_MINIMUM = '0.4.0';
/** Records keep their old keys after a merge, which earlier writers reject as unknown. */
exports.SEMANTIC_MERGE_MINIMUM = '0.6.0';
function indexKey(value) {
    (0, common_1.check)(typeof value === 'string' && value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && value !== 'catalog', 'index_key_invalid', 'Expected a non-reserved lowercase ASCII index key of at most 64 characters.');
    (0, common_1.filename)(value + '.md');
    return value;
}
function indexKeys(value, stored = false) {
    (0, common_1.check)(Array.isArray(value) && value.length <= 16, 'index_keys_invalid', 'A record takes up to 16 index keys.');
    const keys = value.map(indexKey).sort();
    (0, common_1.check)(new Set(keys).size === keys.length && (!stored || keys.every((key, i) => key === value[i])), 'index_keys_invalid', 'Index keys must be unique and stored in ASCII order.');
    return keys;
}
function indexLine(value, field, max = Infinity) {
    (0, common_1.check)(typeof value === 'string' && /[^\p{White_Space}]/u.test(value) && !/[\r\n\u0000\u0085\u2028\u2029]/u.test(value) && (0, common_1.codepoints)(value) <= max, 'index_node_invalid', `${field} must be a non-empty single line.`, { field });
    return value;
}
const SEMVER = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
function semver(value) {
    const match = SEMVER.exec(value);
    (0, common_1.check)(match && !match[4]?.split('.').some(part => /^0[0-9]+$/.test(part)), 'index_version_invalid', 'Invalid minimum Whyve version.', { value }, common_1.EXIT.integrity);
    return match.slice(1, 4).concat(match[4]?.split('.') ?? []);
}
function compareSemver(a, b) {
    const left = semver(a), right = semver(b);
    for (let i = 0; i < 3; i++) {
        if (BigInt(left[i]) !== BigInt(right[i]))
            return BigInt(left[i]) < BigInt(right[i]) ? -1 : 1;
    }
    if (left.length === 3 || right.length === 3)
        return Number(left.length === 3) - Number(right.length === 3);
    for (let i = 3; i < Math.min(left.length, right.length); i++) {
        const x = left[i], y = right[i];
        if (x === y)
            continue;
        const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
        if (nx && ny)
            return BigInt(x) < BigInt(y) ? -1 : 1;
        if (nx !== ny)
            return nx ? -1 : 1;
        return x < y ? -1 : 1;
    }
    return left.length - right.length;
}
const belowVersion = (current, required) => current === undefined || compareSemver(current, required) < 0;
exports.belowVersion = belowVersion;
/** A vault inside a Git work tree is treated as shared with other clients. */
function repositoryVault(vault) {
    for (let directory = vault;; directory = path.dirname(directory)) {
        if (fs.existsSync(path.join(directory, '.git')))
            return true;
        if (path.dirname(directory) === directory)
            return false;
    }
}
function minimumIndexVersion(header, schema) {
    const markers = header.split('\n').filter(line => /^min_whyve_version\s*:/.test(line));
    if (!markers.length && schema !== exports.ACTIVE_ROOT_SCHEMA)
        return undefined;
    const minimum = markers.length === 1 ? /^min_whyve_version: "([^"]+)"$/.exec(markers[0])?.[1] : undefined;
    (0, common_1.check)(minimum, 'index_version_invalid', 'Restore the valid root index with its minimum Whyve version.', {}, common_1.EXIT.integrity);
    (0, common_1.check)(compareSemver(common_1.VERSION, minimum) >= 0, 'upgrade_required', `Whyve ${minimum} or newer is required (current: ${common_1.VERSION}).`, { current: common_1.VERSION, required: minimum }, common_1.EXIT.conflict);
    (0, common_1.check)(schema === exports.ACTIVE_ROOT_SCHEMA && compareSemver(minimum, exports.SEMANTIC_INDEX_MINIMUM) >= 0, 'index_version_invalid', 'Restore the valid semantic index root marker.', {}, common_1.EXIT.integrity);
    return minimum;
}
function indexFileStat(root, relative) {
    try {
        const stat = fs.lstatSync((0, filesystem_1.contained)(root, relative));
        (0, common_1.check)(stat.isFile() && stat.nlink === 1, 'path_unsafe', 'Semantic index paths must be regular files.', { path: relative }, common_1.EXIT.integrity);
        return stat;
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return null;
        throw error;
    }
}
function indexEntries(root) {
    const directory = (0, filesystem_1.contained)(root, exports.INDEX_DIR);
    try {
        return fs.readdirSync(directory, { withFileTypes: true });
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return [];
        throw error;
    }
}
function nodePaths(root) {
    return indexEntries(root).filter(file => file.name.endsWith('.md') && !file.name.endsWith('.index.md')).map(file => {
        (0, common_1.check)(file.isFile(), 'path_unsafe', 'Index nodes must be regular files.', { path: file.name }, common_1.EXIT.integrity);
        return `${exports.INDEX_DIR}/${indexKey(file.name.slice(0, -3))}.md`;
    }).sort();
}
