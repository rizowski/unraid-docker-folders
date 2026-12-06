// Subset deep-diff for scenario expectations.
//
// Objects in `expected` name only the keys that matter; arrays and scalars
// must match exactly. Three string tokens stand in for a value:
//   "$before"  equals the same path in the snapshot taken before the action
//   "$absent"  the key must not exist (or be null)
//   "$any"     the key must exist, any value

export function deepEqual(a, b) {
  return JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  }
  return v;
}

function at(obj, path) {
  return path.reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}

/**
 * @returns {string[]} one message per difference, empty when they match
 */
export function diff(expected, actual, before, path = []) {
  const where = path.join('.') || '(root)';
  if (expected === '$absent') {
    return actual === undefined || actual === null ? [] : [`${where}: expected absent, got ${show(actual)}`];
  }
  if (expected === '$any') {
    return actual === undefined ? [`${where}: expected a value, got none`] : [];
  }
  if (expected === '$before') {
    const was = at(before, path);
    return deepEqual(was, actual) ? [] : [`${where}: expected the value from before (${show(was)}), got ${show(actual)}`];
  }
  if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) {
      return [`${where}: expected an object, got ${show(actual)}`];
    }
    return Object.keys(expected).flatMap((k) => diff(expected[k], actual[k], before, [...path, k]));
  }
  return deepEqual(expected, actual) ? [] : [`${where}: expected ${show(expected)}, got ${show(actual)}`];
}

function show(v) {
  const s = v === undefined ? 'undefined' : JSON.stringify(v);
  return s.length > 160 ? `${s.slice(0, 157)}...` : s;
}
