import { safeText } from "../text.ts";
import { claimPattern, renderTopic, slugPattern } from "../topics.ts";
import type { Claim, Topic } from "../topics.ts";

export type OrganizerResult = {
  topics: Topic[];
  skill: string;
  moved: Record<string, string>;
  removedBrokenLinks: string[];
};

export function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} 须为对象。`);
  return value as Record<string, unknown>;
}

export function list(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} 须为数组。`);
  return value;
}

export function line(value: unknown, label: string, max = 500): string {
  if (typeof value !== "string") throw new Error(`${label} 须为文本。`);
  const cleaned = safeText(value).replace(/\s+/g, " ");
  if (!cleaned || cleaned.length > max) throw new Error(`${label} 的长度无效。`);
  return cleaned;
}

export function slug(value: unknown): string {
  const result = line(value, "slug", 64);
  if (!slugPattern.test(result)) throw new Error(`无效 slug：${result}`);
  return result;
}

function mergeClaims(into: Topic, from: Topic) {
  const claims = new Map(into.claims.map(claim => [claim.id, claim]));
  for (const claim of from.claims) {
    const other = claims.get(claim.id);
    if (!other) {
      claims.set(claim.id, claim);
      continue;
    }
    if (other.conclusion !== claim.conclusion || other.scope !== claim.scope || other.replacedBy !== claim.replacedBy) {
      throw new Error(`无法安全合并结论 ID ${claim.id}。`);
    }
    claims.set(claim.id, {
      ...other, status: other.status === "unverified" ? claim.status : other.status,
      evidence: [...new Set([...other.evidence, ...claim.evidence])],
      observation: [...new Set([other.observation, claim.observation].filter(Boolean))].join(" · ") || undefined,
      conflicts: [...new Set([...(other.conflicts ?? []), ...(claim.conflicts ?? [])])],
      date: [other.date, claim.date].filter(Boolean).sort().at(-1),
    });
  }
  into.claims = [...claims.values()];
  into.tags = [...new Set([...into.tags, ...from.tags])];
  into.links = [...new Set([...(into.links ?? []), ...(from.links ?? [])])];
}

function skillText(global: boolean, topics: Topic[]): string {
  const domains = [...new Set(topics.map(topic => topic.domain ?? "General"))].sort();
  return [
    "---", `name: ${global ? "global-memory" : "project-memory"}`,
    `description: ${JSON.stringify(global ? "Transferable findings for related technical questions." : "Project-specific decisions, observations, and documented findings.")}`,
    "---", "", "# Using this Wiki", "", "Start at _index.md. Follow the links to the relevant topic or use memory_search and memory_read.",
    ...(domains.length ? [`Domains: ${domains.join(", ")}.`] : []),
    "Read the Scope and Date fields before applying a claim. Recheck material facts against current evidence.",
    "A CONFLICT link points to a competing claim. Present both claims and their sources while the conflict is open.",
    "A superseded claim preserves history. Follow its replacement when the conditions still match.",
    `Cite ${global ? "the global Wiki evidence IDs" : "the recorded Pi entry or document line IDs"} when using a claim.`, "",
  ].join("\n");
}

export function organize(topics: Topic[], value: unknown, global = false): OrganizerResult {
  const plan = object(value, "Organizer 结果");
  const pages = new Map(topics.map(topic => [topic.slug, structuredClone(topic)]));
  const moved = new Map<string, string>();
  const relocatedClaims = new Map<string, string>();
  for (const page of pages.values()) {
    for (const claim of page.claims) {
      if (claim.replacedBy && !claim.replacedBy.includes("#")) claim.replacedBy = `${page.slug}#${claim.replacedBy}`;
    }
  }
  const removedBrokenLinks: string[] = [];
  const targetSlug = (name: string): string => {
    const visited = new Set<string>();
    while (moved.has(name)) {
      if (visited.has(name)) throw new Error("Organizer 产生循环重定向。");
      visited.add(name);
      name = moved.get(name)!;
    }
    return name;
  };
  const targetClaim = (reference: string, defaultSlug?: string): string => {
    const [name, id] = reference.includes("#") ? reference.split("#") : [defaultSlug, reference];
    if (!name || !id || !claimPattern.test(id)) throw new Error(`无效结论引用：${reference}`);
    const target = `${targetSlug(name)}#${id}`;
    return relocatedClaims.get(target) ?? target;
  };

  for (const entry of list(plan.moves ?? [], "moves")) {
    const move = object(entry, "move");
    const from = slug(move.from);
    const to = targetSlug(slug(move.to));
    const original = pages.get(from);
    if (!original || from === to || moved.has(from)) throw new Error(`无效页面移动：${from} → ${to}`);
    const existing = pages.get(to);
    if (existing) mergeClaims(existing, original);
    else pages.set(to, { ...original, slug: to });
    pages.delete(from);
    moved.set(from, to);
  }

  for (const entry of list(plan.splits ?? [], "splits")) {
    const split = object(entry, "split");
    const from = targetSlug(slug(split.from));
    const to = slug(split.to);
    const source = pages.get(from);
    const ids = new Set(list(split.claims, "split claims").map(id => line(id, "claim ID", 20)));
    if (!source || pages.has(to) || moved.has(to) || !ids.size || ids.size >= source.claims.length ||
        [...ids].some(id => !source.claims.some(claim => claim.id === id))) {
      throw new Error(`无效页面拆分：${from} → ${to}`);
    }
    const extracted = source.claims.filter(claim => ids.has(claim.id));
    const links = [...new Set([...(source.links ?? []), from])];
    source.claims = source.claims.filter(claim => !ids.has(claim.id));
    source.links = [...new Set([...(source.links ?? []), to])];
    pages.set(to, { ...source, slug: to, claims: extracted, links });
    for (const id of ids) {
      const current = `${from}#${id}`;
      const destination = `${to}#${id}`;
      for (const [original, prior] of relocatedClaims) if (prior === current) relocatedClaims.set(original, destination);
      relocatedClaims.set(current, destination);
    }
  }

  for (const page of pages.values()) {
    page.domain ??= "General";
    page.description ??= page.title;
  }
  for (const entry of list(plan.pages ?? [], "pages")) {
    const metadata = object(entry, "page metadata");
    const target = targetSlug(slug(metadata.slug));
    const page = pages.get(target);
    if (!page) throw new Error(`Organizer 修改了不存在的页面 ${target}。可用 slug：${[...pages.keys()].join(", ") || "(empty Wiki)"}。`);
    if (metadata.title !== undefined) page.title = line(metadata.title, "标题", 120).replace(/[\[\]<>]/g, "").trim();
    if (!page.title) throw new Error("页面标题为空。");
    if (metadata.description !== undefined) page.description = line(metadata.description, "描述", 400);
    if (metadata.domain !== undefined) page.domain = line(metadata.domain, "领域", 80);
    if (metadata.links !== undefined) page.links = [...new Set([...(page.links ?? []), ...list(metadata.links, "links").map(slug)])];
  }

  const claims = new Map<string, Claim>();
  for (const page of pages.values()) {
    const links: string[] = [];
    for (const link of page.links ?? []) {
      const target = targetSlug(link);
      if (pages.has(target) && target !== page.slug) links.push(target);
      if (!pages.has(target)) removedBrokenLinks.push(`${page.slug} → ${link}`);
    }
    page.links = [...new Set(links)].sort();
    for (const claim of page.claims) {
      // A local replacement referenced by an old page is carried along with that page's claims.
      if (claim.replacedBy) claim.replacedBy = targetClaim(claim.replacedBy, page.slug);
      if (claim.conflicts) claim.conflicts = [...new Set(claim.conflicts.map(ref => targetClaim(ref)))];
      claims.set(`${page.slug}#${claim.id}`, claim);
    }
  }
  for (const entry of list(plan.supersedes ?? [], "supersedes")) {
    const pair = object(entry, "supersedes pair");
    const oldId = targetClaim(line(pair.old, "旧结论引用"));
    const newId = targetClaim(line(pair.current, "现行结论引用"));
    const old = claims.get(oldId);
    const current = claims.get(newId);
    if (!old || !current || oldId === newId || current.status !== "verified" || old.status === "superseded" ||
        !current.evidence.some(ref => !old.evidence.includes(ref)) || (old.date && current.date && old.date > current.date)) {
      throw new Error(`结论替代缺少现行证据：${oldId} → ${newId}`);
    }
    line(pair.reason, "确认适用条件相同的依据");
    old.status = "superseded";
    old.replacedBy = newId;
    old.conflicts = old.conflicts?.filter(ref => ref !== newId);
    current.conflicts = current.conflicts?.filter(ref => ref !== oldId);
  }

  for (const entry of list(plan.conflicts ?? [], "conflicts")) {
    const pair = list(entry, "conflict pair");
    if (pair.length !== 2) throw new Error("冲突需要两个结论引用。");
    const [a, b] = pair.map(value => targetClaim(line(value, "冲突引用")));
    const first = claims.get(a);
    const second = claims.get(b);
    if (!first || !second || a === b || first.status === "superseded" || second.status === "superseded") {
      throw new Error(`无效的未解决冲突：${a} ↔ ${b}`);
    }
    first.conflicts = [...new Set([...(first.conflicts ?? []), b])];
    second.conflicts = [...new Set([...(second.conflicts ?? []), a])];
  }

  for (const [id, claim] of claims) {
    claim.conflicts = claim.conflicts?.filter(ref => ref !== id);
    for (const reference of claim.conflicts ?? []) {
      const other = claims.get(reference);
      if (!other) throw new Error(`冲突引用不存在：${reference}`);
      other.conflicts = [...new Set([...(other.conflicts ?? []), id])];
      const [from] = id.split("#");
      const [to] = reference.split("#");
      if (from !== to) pages.get(from)!.links = [...new Set([...(pages.get(from)!.links ?? []), to])].sort();
    }
    const visited = new Set([id]);
    let replacement = claim.replacedBy;
    while (replacement) {
      if (visited.has(replacement) || !claims.has(replacement)) throw new Error(`替代链无效：${id}`);
      visited.add(replacement);
      replacement = claims.get(replacement)!.replacedBy;
    }
  }
  for (const original of topics) {
    for (const fact of original.claims) {
      const retained = claims.get(targetClaim(`${original.slug}#${fact.id}`));
      if (!retained || retained.conclusion !== fact.conclusion || retained.scope !== fact.scope ||
          fact.evidence.some(ref => !retained.evidence.includes(ref))) {
        throw new Error(`Organizer 遗失原始事实或证据：${original.slug}#${fact.id}`);
      }
    }
  }
  const result = [...pages.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  for (const page of result) {
    if (Buffer.byteLength(renderTopic(page)) > 100_000) throw new Error(`主题超过 100 KB：${page.slug}`);
  }
  return { topics: result, skill: skillText(global, result), moved: Object.fromEntries([...moved].map(([from, to]) => [from, targetSlug(to)])), removedBrokenLinks };
}
