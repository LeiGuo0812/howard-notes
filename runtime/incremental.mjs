// Only plain source edits are eligible. All changes affecting routing, embedded
// notes, global chrome, metadata, or the graph take the normal full path.
export function requireFull() {
  throw Object.assign(new Error("需要重新校验完整公开版本。"), { code: "FULL_PROJECTION" })
}
export function deltaCandidates(previous, catalog, settings, reusableDocuments, versions) {
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const sameRouting = ({ date, modified, dateOrigin, ...rest }) => rest
  const prior = previous.catalog?.articles
  if (
    !prior ||
    prior.length !== catalog.articles.length ||
    !equal(settings, previous.settings) ||
    !equal(prior.map(sameRouting), catalog.articles.map(sameRouting)) ||
    previous.documents.length !== prior.length ||
    settings.about.body.includes("![[")
  )
    requireFull()
  const old = new Map(previous.documents.map((d) => [d.id, d]))
  const reused = new Set(reusableDocuments)
  const unchanged = new Set()
  for (const [index, article] of catalog.articles.entries()) {
    const doc = old.get(article.id)
    if (
      !doc ||
      doc.file !== article.file ||
      !doc.inputKey ||
      !doc.renderKey ||
      doc.transclusions?.length !== 0 ||
      !Array.isArray(doc.links) ||
      !/^[a-f0-9]{64}$/.test(previous.pageHashes?.["notes/" + article.id] || "") ||
      !Object.entries(versions).every(([key, v]) => doc[key] === v)
    )
      requireFull()
    if (reused.has(article.id) && equal(article, prior[index])) unchanged.add(article.id)
  }
  return unchanged
}

export function indexPayload(projection) {
  return projection.reusedIds?.size
    ? { indexPatch: projection.contentIndex }
    : { contentIndex: projection.contentIndex }
}
