// @ts-check

// JSON object member order has no meaning. In contrast, ordering of entries
// in rules, providers and similar arrays is part of the stored setting.
/** @param {unknown} a @param {unknown} b @returns {boolean} */
export function sameSetting(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((value, i) => sameSetting(value, b[i]));
  if (Array.isArray(b)) return false;
  const entries = Object.entries(a);
  return entries.length === Object.keys(b).length && entries.every(([key, value]) =>
    Object.hasOwn(b, key) && sameSetting(value, /** @type {Record<string, unknown>} */ (b)[key]));
}

/** @param {Record<string, unknown>} expected @param {Record<string, unknown>} actual @param {Iterable<string>} keys */
export function verifySettings(expected, actual, keys) {
  for (const key of keys) {
    if (Object.hasOwn(expected, key) !== Object.hasOwn(actual, key) || !sameSetting(expected[key], actual[key])) {
      // Neither the error nor the public revision may contain a private value.
      throw Error('configuration-unverified');
    }
  }
}

/** @param {Response} response */
export function strongETag(response) {
  const tag = response.headers.get('etag');
  if (!tag || !/^"[\x21\x23-\x7e\x80-\xff]*"$/.test(tag)) throw new Error('response');
  return tag;
}

// ServerConfigurationDto has one signed Int64 field. Keep its exact decimal
// representation in the settings form, including on Hermes where the JSON
// reviver does not supply the original token.
const threshold = 'SlowResponseThresholdMs';

/** @param {string} literal */
export function validInt64(literal) {
  if (!/^-?(?:0|[1-9]\d{0,18})$/.test(literal)) return false;
  const negative = literal.startsWith('-');
  const digits = negative ? literal.slice(1) : literal;
  return digits.length < 19 || digits <= (negative ? '9223372036854775808' : '9223372036854775807');
}

const tickFields = new Set(['IntervalTicks', 'TimeOfDayTicks', 'MaxRuntimeTicks']);

// Keep the signed integer tokens of direct trigger properties as decimal
// text. Hermes does not expose the original token to a JSON reviver.
/** @param {string} source */
function readTask(source) {
  const tokens = /"(?:\\.|[^"\\])*"|[{}\[\]]/g;
  const array = /\s*:\s*\[/y;
  const integer = /\s*:\s*(-?(?:0|[1-9]\d*))(?=\s*[,}])/y;
  let depth = 0, triggers = false, offset = 0;
  const parts = [];
  for (let match; (match = tokens.exec(source));) {
    const token = match[0];
    if (token === '{' || token === '[') depth++;
    else if (token === '}' || token === ']') {
      if (--depth < 2) triggers = false;
    } else if (depth === 1 && JSON.parse(token) === 'Triggers') {
      array.lastIndex = tokens.lastIndex;
      triggers = array.test(source);
    } else if (triggers && depth === 3 && tickFields.has(JSON.parse(token))) {
      integer.lastIndex = tokens.lastIndex;
      const literal = integer.exec(source)?.[1];
      if (literal === undefined) continue;
      if (!validInt64(literal)) throw new Error('response');
      parts.push(source.slice(offset, integer.lastIndex - literal.length), '"', literal, '"');
      offset = integer.lastIndex;
    }
  }
  const task = JSON.parse(parts.join('') + source.slice(offset));
  if (Array.isArray(task?.Triggers)) {
    for (const row of task.Triggers) {
      if (!row || typeof row.Type !== 'string') throw new Error('response');
      for (const name of tickFields) {
        const value = row[name];
        if (value != null && (typeof value !== 'string' || !validInt64(value))) throw new Error('response');
      }
    }
  }
  return task;
}

/** @param {readonly Record<string, unknown>[]} rows */
export function writeTaskTriggers(rows) {
  return '[' + rows.map(row => '{' + Object.entries(row).map(([key, value]) => {
    const field = JSON.stringify(key) + ':';
    if (!tickFields.has(key) || value == null) return field + JSON.stringify(value);
    if (typeof value !== 'string' || !validInt64(value)) throw new Error('invalid-setting');
    return field + value;
  }).join(',') + '}').join(',') + ']';
}

/** @param {string} path @param {Response} response */
export async function readConfiguration(path, response) {
  if (/^ScheduledTasks\/[^/]+$/.test(path)) return readTask(await response.text());
  if (path !== 'System/Configuration') return response.json();
  return readInt64Field(await response.text(), threshold);
}

/** @param {string} source @param {string} name */
export function readInt64Field(source, name) {
  const record = JSON.parse(source);
  if (typeof record?.[name] !== 'number') return record;
  if (Number.isSafeInteger(record[name])) {
    record[name] = String(record[name]);
    return record;
  }
  // The input is valid JSON. Consume entire strings so quoted examples and
  // nested settings cannot be mistaken for a top-level property.
  const tokens = /"(?:\\.|[^"\\])*"|[{}\[\]]/g;
  let depth = 0, literal;
  for (let match; (match = tokens.exec(source));) {
    const token = match[0];
    if (token === '{' || token === '[') depth++;
    else if (token === '}' || token === ']') depth--;
    else if (depth === 1 && JSON.parse(token) === name) {
      const field = /^\s*:\s*(-?\d+)\s*(?=,|})/.exec(source.slice(tokens.lastIndex));
      if (field) literal = field[1];
    }
  }
  if (!literal || !validInt64(literal)) throw new Error('response');
  record[name] = literal;
  return record;
}

/** @param {string} path @param {unknown} document */
export function writeConfiguration(path, document) {
  if (path !== 'System/Configuration' || !document || typeof document !== 'object'
    || !Object.prototype.hasOwnProperty.call(document, threshold)) return JSON.stringify(document);
  return writeInt64Field(/** @type {Record<string, unknown>} */ (document), threshold);
}

/** @param {Record<string, unknown>} document @param {string} name */
export function writeInt64Field(document, name) {
  const { [name]: value, ...rest } = document;
  if (typeof value !== 'string' || !validInt64(value)) throw new Error('invalid-setting');
  const others = JSON.stringify(rest);
  return '{' + JSON.stringify(name) + ':' + value + (others === '{}' ? '}' : ',' + others.slice(1));
}
