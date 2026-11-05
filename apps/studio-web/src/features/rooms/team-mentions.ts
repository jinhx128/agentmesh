export interface TeamMention { memberId: string; label: string; start: number; end: number }
type Member = { id: string; name: string; responsibility: string; enabled: boolean };
export function teamMentionQuery(body: string, cursor: number, selectionEnd = cursor) {
  if (cursor !== selectionEnd || cursor < 0 || cursor > body.length) return null;
  const start = body.lastIndexOf("@", cursor - 1);
  if (start < 0 || start > 0 && !/[\s([{，。！？：、]/u.test(body[start - 1])) return null;
  const query = body.slice(start + 1, cursor);
  if (query.length > 64 || /[\s@]/u.test(query)) return null;
  return { start, end: cursor, query };
}
export function teamMentionCandidates<T extends Member>(members: T[], query: string): T[] {
  const needle = query.toLocaleLowerCase();
  return members.filter(member => member.enabled && `${member.name} ${member.responsibility}`.toLocaleLowerCase().includes(needle));
}
export function validTeamMention(body: string, mention: TeamMention | null | undefined): mention is TeamMention {
  return !!mention && typeof mention.memberId === "string" && typeof mention.label === "string" && mention.label.startsWith("@")
    && Number.isInteger(mention.start) && Number.isInteger(mention.end) && mention.start >= 0 && mention.end > mention.start
    && body.slice(mention.start, mention.end) === mention.label
    && (mention.end === body.length || /[\s，。！？：、,.!?;:)]/u.test(body[mention.end]));
}
export function trackTeamMention(before: string, after: string, mention: TeamMention | null | undefined): TeamMention | null {
  if (!validTeamMention(before, mention)) return null;
  let prefix = 0, suffix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  while (suffix < before.length - prefix && suffix < after.length - prefix && before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix++;
  const removedEnd = before.length - suffix;
  const next = removedEnd <= mention.start ? { ...mention, start: mention.start + after.length - before.length, end: mention.end + after.length - before.length }
    : prefix >= mention.end ? mention : null;
  return validTeamMention(after, next) ? next : null;
}
/** One explicit responder per message. Selecting another replaces the earlier
 * routed mention; member identity never comes from matching a display name. */
export function insertTeamMention(body: string, range: { start: number; end: number }, member: Pick<Member, "id" | "name">, prior?: TeamMention | null) {
  let { start, end } = range;
  if (validTeamMention(body, prior) && (prior.end <= start || prior.start >= end)) {
    body = body.slice(0, prior.start) + body.slice(prior.end);
    if (prior.end <= start) { start -= prior.end - prior.start; end -= prior.end - prior.start; }
  } else if (validTeamMention(body, prior)) {
    start = Math.min(start, prior.start); end = Math.max(end, prior.end);
  }
  const label = "@" + member.name.replace(/\s+/gu, " ").trim(), mention = { memberId: member.id, label, start, end: start + label.length };
  const suffix = body.slice(end), separator = suffix.startsWith(" ") ? "" : " ";
  return { body: body.slice(0, start) + label + separator + suffix, mention, caret: mention.end + 1 };
}
