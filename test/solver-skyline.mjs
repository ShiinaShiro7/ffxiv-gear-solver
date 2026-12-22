import { pruneDominatedFastLayer } from '../src/solver/fast.ts';

function bruteForceKeys(states) {
  return states
    .filter((state, index) => !states.some((other, otherIndex) =>
      otherIndex !== index &&
      other.every((value, dimension) => value >= state[dimension]) &&
      other.some((value, dimension) => value > state[dimension])))
    .map(state => state.join(','))
    .sort();
}

let seed = 123456789;
function random(limit) {
  seed = seed * 1664525 + 1013904223 >>> 0;
  return seed % limit;
}

for (let test = 0; test < 100; test++) {
  const count = 20 + random(80);
  const states = [];
  const seen = new Set();
  while (states.length < count) {
    const state = Array.from({ length: 5 }, () => random(12));
    const key = state.join(',');
    if (!seen.has(key)) {
      seen.add(key);
      states.push(state);
    }
  }
  const layer = {
    count,
    data: new Int32Array(states.flat()),
    parent: new Int32Array(count),
    choice: new Int32Array(count),
  };
  const pruned = pruneDominatedFastLayer(layer);
  const actual = [];
  for (let index = 0; index < pruned.count; index++) {
    actual.push(Array.from(pruned.data.slice(index * 5, index * 5 + 5)).join(','));
  }
  actual.sort();
  const expected = bruteForceKeys(states);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`skyline mismatch in case ${test}`);
  }
}
console.log('solver skyline: ok');
