export const slugPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const evidencePattern = /^pi:([a-zA-Z0-9_-]{1,128})#([a-zA-Z0-9_-]{1,128})$/;
export const documentEvidencePattern = /^doc:([a-f0-9]{32})#L([1-9]\d*)(?:-L([1-9]\d*))?$/;
export const globalEvidencePattern = /^wiki:[a-f0-9]{32}$/;
const crossReference = /^[a-z0-9-]+#[a-f0-9]{20}$/;
export const claimPattern = /^[a-f0-9]{20}$/;
export const isSourceEvidence = (id: string) => evidencePattern.test(id) || documentEvidencePattern.test(id);

export type Status = "verified" | "unverified" | "superseded";
export type Claim = {
  id: string;
  conclusion: string;
  scope: string;
  status: Status;
  evidence: string[];
  observation?: string;
  replacedBy?: string;
  date?: string;
  kind?: "decision" | "observation" | "inference" | "document";
  conflicts?: string[];
};
export type Topic = {
  slug: string;
  title: string;
  tags: string[];
  claims: Claim[];
  description?: string;
  domain?: string;
  links?: string[];
};

export function renderTopic(topic: Topic): string {
  const frontmatter = topic.description ? [
    "---", `name: ${topic.slug}`, `description: ${JSON.stringify(topic.description)}`,
    `domain: ${JSON.stringify(topic.domain ?? "General")}`, "---", "",
  ] : [];
  const header = [...frontmatter, `# ${topic.title}`, "", `Tags: ${topic.tags.join(", ")}`];
  if (topic.links?.length) header.push(`Related: ${topic.links.map(link => `[[${link}]]`).join(", ")}`);
  const claims = topic.claims.map(claim => [
    "", `## ${claim.id}`, "", `- Conclusion: ${claim.conclusion}`, `- Scope: ${claim.scope}`,
    `- Status: ${claim.status}`, ...(claim.date ? [`- Date: ${claim.date}`] : []),
    ...(claim.kind ? [`- Provenance: ${claim.kind}`] : []),
    ...(claim.replacedBy ? [`- Replaced by: ${claim.replacedBy}`] : []),
    ...(claim.conflicts?.length ? [`- CONFLICT: ${claim.conflicts.join(", ")}`] : []),
    ...(claim.observation ? [`- Observation: ${claim.observation}`] : []),
    "- Evidence:", ...claim.evidence.map(id => `  - ${id}`),
  ].join("\n"));
  return header.join("\n") + "\n" + claims.join("\n") + "\n";
}

export function parseTopic(slug: string, markdown: string, global = false): Topic {
  let metadata: Pick<Topic, "description" | "domain"> = {};
  if (markdown.startsWith("---\n")) {
    const front = /^---\nname: ([a-z0-9-]+)\ndescription: (.+)\ndomain: (.+)\n---\n\n/.exec(markdown);
    if (!front || front[1] !== slug) throw new Error(`主题 ${slug} 的 frontmatter 无效。`);
    const description = JSON.parse(front[2]);
    const domain = JSON.parse(front[3]);
    if (typeof description !== "string" || !description || typeof domain !== "string" || !domain) {
      throw new Error(`主题 ${slug} 的描述或分类无效。`);
    }
    metadata = { description, domain };
    markdown = markdown.slice(front[0].length);
  }
  const [header, ...sections] = markdown.trimEnd().split(/\n## /);
  const top = /^# ([^\n]+)\n\nTags: ?([^\n]*)(?:\nRelated: (.+))?$/.exec(header.trimEnd());
  if (!top || sections.length === 0) throw new Error(`主题 ${slug} 格式无效。`);
  const links = top[3]?.split(", ").map(link => {
    const target = /^\[\[([a-z0-9-]+)\]\]$/.exec(link)?.[1];
    if (!target || !slugPattern.test(target)) throw new Error(`主题 ${slug} 包含无效链接。`);
    return target;
  });
  const claims: Claim[] = sections.map(section => {
    const fields = /^(\S+)\n\n- Conclusion: (.+)\n- Scope: (.+)\n- Status: (verified|unverified|superseded)(?:\n- Date: (\d{4}-\d{2}-\d{2}))?(?:\n- Provenance: (decision|observation|inference|document))?(?:\n- Replaced by: (\S+))?(?:\n- CONFLICT: (.+))?(?:\n- Observation: (.+))?\n- Evidence:\n([\s\S]+)$/.exec(section.trimEnd());
    if (!fields) throw new Error(`主题 ${slug} 的结论格式无效。`);
    const [, id, conclusion, scope, status, date, kind, replacedBy, conflictField, observation, refs] = fields;
    const evidence = refs.split("\n").map(line => line.replace(/^  - /, ""));
    const conflicts = conflictField?.split(", ");
    if (!claimPattern.test(id) || evidence.some(ref => !(global ? globalEvidencePattern.test(ref) : isSourceEvidence(ref))) ||
        conflicts?.some(target => !crossReference.test(target)) ||
        (status === "superseded" ? !(claimPattern.test(replacedBy ?? "") || crossReference.test(replacedBy ?? "")) : replacedBy !== undefined)) {
      throw new Error(`主题 ${slug} 的结论引用无效。`);
    }
    // Preserve the v0.2 property order and absence of new fields on old pages.
    return { id, conclusion, scope, status: status as Status, evidence, observation, replacedBy,
      ...(date ? { date } : {}), ...(kind ? { kind: kind as Claim["kind"] } : {}), ...(conflicts ? { conflicts } : {}) };
  });
  if (new Set(claims.map(({ id }) => id)).size !== claims.length ||
      claims.some(claim => claim.replacedBy && !claim.replacedBy.includes("#") && (claim.id === claim.replacedBy || !claims.some(({ id }) => id === claim.replacedBy)))) {
    throw new Error(`主题 ${slug} 包含重复或无效的结论 ID。`);
  }
  return { slug, title: top[1], tags: top[2] ? top[2].split(", ") : [], claims, ...metadata, ...(links ? { links } : {}) };
}

export function renderIndex(topics: Topic[], global = false): string {
  const groups = new Map<string, string[]>();
  for (const { slug, title, tags, description, domain } of topics) {
    const group = groups.get(domain ?? "") ?? [];
    const summary = [description, tags.join(", ")].filter(Boolean).join(" · ");
    group.push(`- [${title}](topics/${slug}.md)${summary ? ` — ${summary}` : ""}`);
    groups.set(domain ?? "", group);
  }
  return [global ? "# Global memory" : "# Project memory", "", ...[...groups].sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([domain, topics]) => [...(domain ? [`## ${domain}`, ""] : []), ...topics, ""])].join("\n");
}
