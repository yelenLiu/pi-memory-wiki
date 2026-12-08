export const slugPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const evidencePattern = /^pi:([a-zA-Z0-9_-]{1,128})#([a-zA-Z0-9_-]{1,128})$/;
export const globalEvidencePattern = /^wiki:[a-f0-9]{32}$/;
const claimPattern = /^(?:[a-f0-9]{20})$/;

export type Status = "verified" | "unverified" | "superseded";
export type Claim = {
  id: string;
  conclusion: string;
  scope: string;
  status: Status;
  evidence: string[];
  observation?: string;
  replacedBy?: string;
};
export type Topic = { slug: string; title: string; tags: string[]; claims: Claim[] };

export function renderTopic(topic: Topic): string {
  const header = [`# ${topic.title}`, "", `Tags: ${topic.tags.join(", ")}`];
  const claims = topic.claims.map(claim => [
    "", `## ${claim.id}`, "", `- Conclusion: ${claim.conclusion}`, `- Scope: ${claim.scope}`,
    `- Status: ${claim.status}`, ...(claim.replacedBy ? [`- Replaced by: ${claim.replacedBy}`] : []),
    ...(claim.observation ? [`- Observation: ${claim.observation}`] : []),
    "- Evidence:", ...claim.evidence.map(id => `  - ${id}`),
  ].join("\n"));
  return header.join("\n") + "\n" + claims.join("\n") + "\n";
}

export function parseTopic(slug: string, markdown: string, global = false): Topic {
  const [header, ...sections] = markdown.trimEnd().split(/\n## /);
  const top = /^# ([^\n]+)\n\nTags: ([^\n]*)$/.exec(header.trimEnd());
  if (!top || sections.length === 0) throw new Error(`主题 ${slug} 格式无效。`);
  const claims: Claim[] = sections.map(section => {
    const fields = /^(\S+)\n\n- Conclusion: (.+)\n- Scope: (.+)\n- Status: (verified|unverified|superseded)(?:\n- Replaced by: (\S+))?(?:\n- Observation: (.+))?\n- Evidence:\n([\s\S]+)$/.exec(section.trimEnd());
    if (!fields) throw new Error(`主题 ${slug} 的结论格式无效。`);
    const [, id, conclusion, scope, status, replacedBy, observation, refs] = fields;
    const evidence = refs.split("\n").map(line => line.replace(/^  - /, ""));
    if (!claimPattern.test(id) || evidence.some(ref => !(global ? globalEvidencePattern : evidencePattern).test(ref)) ||
        (status === "superseded" ? !claimPattern.test(replacedBy ?? "") : replacedBy !== undefined)) {
      throw new Error(`主题 ${slug} 的结论引用无效。`);
    }
    return { id, conclusion, scope, status: status as Status, evidence, observation, replacedBy };
  });
  if (new Set(claims.map(({ id }) => id)).size !== claims.length ||
      claims.some(claim => claim.replacedBy && (claim.id === claim.replacedBy || !claims.some(({ id }) => id === claim.replacedBy)))) {
    throw new Error(`主题 ${slug} 包含重复或无效的结论 ID。`);
  }
  return { slug, title: top[1], tags: top[2] ? top[2].split(", ") : [], claims };
}

export function renderIndex(topics: Topic[], global = false): string {
  const index = topics.map(({ slug, title, tags }) =>
    `- [${title}](topics/${slug}.md)${tags.length ? ` — ${tags.join(", ")}` : ""}`);
  return [global ? "# Global memory" : "# Project memory", "", ...index, ""].join("\n");
}
