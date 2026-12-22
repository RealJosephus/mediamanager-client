// @ts-check
import { atLeast } from '../presentation.mjs';

/** @type {import('../playlists.mjs').PlaylistRules} */
export function playlistRules(version) {
  // 10.10.2 switched from LinkedChild.Id to the media ID. Until 10.11
  // MoveItemAsync inserted *after* a prior item even for destination zero.
  if (!atLeast(version, '10.9')) return { entryIds: true };
  if (!atLeast(version, '10.10')) return { entryIds: true, settings: 'members' };
  if (!atLeast(version, '10.10.2')) return { entryIds: true, settings: 'document' };
  return { entryIds: false, settings: 'document', move: !atLeast(version, '10.11') ? move : undefined };
}

/** @type {import('../playlists.mjs').PlaylistMoves} */
function move(members, from, to) {
  const working = [...members], expected = [...members];
  const target = expected.splice(from, 1)[0];
  if (!target || to < 0 || to > expected.length) throw new Error('configuration-changed');
  expected.splice(to, 0, target);
  /** @type {ReturnType<import('../playlists.mjs').PlaylistMoves>} */
  const requests = [];
  // Simulate the server's FindIndex on both the media ID and its anchor
  // before sending anything. Never replace the entire list to reorder it.
  /** @param {number} source @param {number} requested */
  function plan(source, requested) {
    const item = working[source];
    const prior = working[requested > source ? requested : Math.max(0, requested - 1)];
    if (!item || !prior || working.indexOf(item) !== source) throw new Error('configuration-changed');
    const insertion = working.indexOf(prior) + 1;
    working.splice(source, 1);
    working.splice(requested === working.length ? requested : insertion, 0, item);
    requests.push({ item, requested, after: [...working] });
  }
  if (to === 0 || from === 0 && to === 1) {
    if (from > 1) plan(from, 1);
    // For two members the first can be moved to the end directly. With
    // longer lists the old first lands at index 2 and can then move to 1.
    plan(0, 1);
    if (members.length > 2) plan(2, 1);
  } else if (from > to || to === members.length - 1) plan(from, to);
  else if (to > from + 1) plan(from, to - 1);
  else plan(to, from);
  if (!expected.every((item, index) => working[index] === item)) throw new Error('configuration-changed');
  return requests;
}
