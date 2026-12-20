// @ts-check

// ServerConfigurationDto has one signed Int64 field. Keep its exact decimal
// representation in the settings form, including on Hermes where the JSON
// reviver does not supply the original token.
const threshold = 'SlowResponseThresholdMs';

/** @param {string} literal */
function validThreshold(literal) {
  if (!/^-?(?:0|[1-9]\d{0,18})$/.test(literal)) return false;
  const negative = literal.startsWith('-');
  const digits = negative ? literal.slice(1) : literal;
  return digits.length < 19 || digits <= (negative ? '9223372036854775808' : '9223372036854775807');
}

/** @param {string} path @param {Response} response */
export async function readConfiguration(path, response) {
  if (path !== 'System/Configuration') return response.json();
  const source = await response.text();
  const record = JSON.parse(source);
  if (typeof record?.[threshold] !== 'number') return record;
  if (Number.isSafeInteger(record[threshold])) {
    record[threshold] = String(record[threshold]);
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
    else if (depth === 1 && JSON.parse(token) === threshold) {
      const field = /^\s*:\s*(-?\d+)\s*(?=,|})/.exec(source.slice(tokens.lastIndex));
      if (field) literal = field[1];
    }
  }
  if (!literal || !validThreshold(literal)) throw new Error('response');
  record[threshold] = literal;
  return record;
}

/** @param {string} path @param {unknown} document */
export function writeConfiguration(path, document) {
  if (path !== 'System/Configuration' || !document || typeof document !== 'object'
    || !Object.prototype.hasOwnProperty.call(document, threshold)) return JSON.stringify(document);
  const { [threshold]: value, ...rest } = /** @type {Record<string, unknown>} */ (document);
  if (typeof value !== 'string' || !validThreshold(value)) throw new Error('invalid-setting');
  const others = JSON.stringify(rest);
  return '{"SlowResponseThresholdMs":' + value + (others === '{}' ? '}' : ',' + others.slice(1));
}
