// node --test scripts/race-intake.test.mjs   (or: cd web && npm test)
//
// Covers the parts of the intake that must hold without spending an agent
// turn: the folder slug, the output contract, the draft's right to carry
// known unknowns, the existing-slug refusal, and the PDF renderer choice.
// The recorded agent output in fixtures/ is a synthetic race — nothing here
// touches the real races/ folder or the network.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateRaceJson } from "./race-config.mjs";
import {
  assertSlugAvailable,
  buildRaceJson,
  choosePdfRenderer,
  classifyLink,
  collectUnresolved,
  deriveSlug,
  discoverLinks,
  draftValidationErrors,
  kebab,
  pdfPageCount,
  quickCreateRace,
  releaseSlugClaim,
  renderManifestPdfs,
  renderPdfPages,
  detectPdfTools,
  runIntake,
  shortFromName,
  summarizeManifestGpx,
  validateAgentDraft,
} from "./race-intake.mjs";

/** A site that fails immediately: the discard port on loopback, nothing
    listening — a runIntake test that has to reach the network fails on a
    plane (same trick scripts/race-refresh.test.mjs uses). */
const DEAD_SITE = "http://127.0.0.1:9/cinder-cone-50k";

/** The canned agent reply, in the shape runClaudeJson returns. */
const cannedAgent = (body) => async () => ({
  text: JSON.stringify(body),
  wrapper: { numTurns: 3, costUsd: 0.1, durationMs: 4000 },
  retried: false,
});

/** Same, but holds for `delayMs` first — wide enough to force two concurrent
    runIntake calls to both be mid-flight (past fetch/render, waiting on
    "the agent") at once, so their post-agent slug checks land in the same
    window instead of one call finishing outright before the other starts. */
const slowCannedAgent = (body, delayMs) => async () => {
  await new Promise((r) => setTimeout(r, delayMs));
  return { text: JSON.stringify(body), wrapper: { numTurns: 3, costUsd: 0.1, durationMs: 4000 }, retried: false };
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, "fixtures", "race-intake-agent-output.json");

/** A fresh parse each time — every test mutates its own copy. */
async function loadDraft(over = {}) {
  return { ...JSON.parse(await fs.readFile(FIXTURE, "utf8")), ...over };
}

/** The manifest the fetch stage would have produced for that fixture. */
const MANIFEST = [
  { kind: "url", role: "page", ref: "https://example.org/cinder-cone-50k", file: "example-org-cinder-cone-50k.html", status: 200, fetched_at: "2026-09-18T00:00:00Z" },
  { kind: "pdf", role: "pdf", ref: "https://example.org/cinder-cone-50k/manual-2026.pdf", file: "manual-2026.pdf", status: 200, fetched_at: "2026-09-18T00:00:00Z" },
];

/* ------------------------------- slug ---------------------------------- */

test("deriveSlug is <kebab name>-<year>", () => {
  assert.equal(deriveSlug("San Juan Softie 100", 2027), "san-juan-softie-100-2027");
  assert.equal(deriveSlug("Cinder Cone 50K", "2027"), "cinder-cone-50k-2027");
  // punctuation and accents fold away; the slug must satisfy the schema's
  // lowercase-kebab rule or validateRaceJson rejects the whole draft
  assert.equal(deriveSlug("Ultra-Trail du Mont-Blanc®", 2027), "ultra-trail-du-mont-blanc-2027");
  assert.match(deriveSlug("The  Bear   100!!", 2026), /^[a-z0-9]+(-[a-z0-9]+)*$/);
});

test("deriveSlug does not repeat a year the name already carries", () => {
  assert.equal(deriveSlug("Softie 2027", 2027), "softie-2027");
  // a DIFFERENT year still gets appended — "Softie 2027" run as 2028 is a
  // different edition, not the same folder
  assert.equal(deriveSlug("Softie 2027", 2028), "softie-2027-2028");
});

test("deriveSlug refuses input it cannot make a folder name from", () => {
  assert.throws(() => deriveSlug("", 2027), /empty race name/);
  assert.throws(() => deriveSlug("!!!", 2027), /empty race name/);
  assert.throws(() => deriveSlug("Softie", "next year"), /4-digit year/);
});

test("kebab folds case, accents and punctuation", () => {
  assert.equal(kebab("Cañon del Río"), "canon-del-rio");
  assert.equal(kebab("  --Leading & trailing--  "), "leading-trailing");
});

/* --------------------------- link discovery ----------------------------- */

test("classifyLink recognises the source kinds the intake follows", () => {
  assert.equal(classifyLink("https://x.org/manual.pdf"), "pdf");
  assert.equal(classifyLink("https://x.org/route.gpx"), "gpx");
  assert.equal(classifyLink("https://www.gaiagps.com/datasummary/route/abc/"), "gpx");
  assert.equal(classifyLink("https://opensplittime.org/events/softie"), "results");
  assert.equal(classifyLink("https://www.maprogress.com/softie"), "tracking");
  assert.equal(classifyLink("https://x.org/aid-stations", "Aid Stations"), "page");
  // a link with nothing course-shaped about it is not worth a fetch slot
  assert.equal(classifyLink("https://x.org/shop"), null);
  assert.equal(classifyLink("mailto:rd@x.org"), null);
});

test("discoverLinks resolves relative hrefs and de-duplicates", () => {
  const html = `<a href="/course">Course</a><a href="/course#top">Course again</a>
                <a href="https://other.org/manual.pdf">Runner Manual</a>`;
  const links = discoverLinks(html, "https://x.org/info");
  assert.deepEqual(links.map((l) => l.url), ["https://x.org/course", "https://other.org/manual.pdf"]);
  assert.equal(links[1].text, "Runner Manual");
});

/* --------------------------- output contract ---------------------------- */

test("the recorded agent output satisfies the intake contract", async () => {
  const { ok, errors } = validateAgentDraft(await loadDraft());
  assert.deepEqual(errors, []);
  assert.ok(ok);
});

test("the contract rejects computed fields the agent must never invent", async () => {
  const withSun = validateAgentDraft(await loadDraft({ sun: { sunset: "20:12", sunrise: "06:18" } }));
  assert.match(withSun.errors.join(" "), /sun: computed/);

  const draft = await loadDraft();
  draft.aid_stations[1] = { ...draft.aid_stations[1], lat: 35.2, lon: -111.6 };
  assert.match(validateAgentDraft(draft).errors.join(" "), /lat\/lon are snapped/);

  const climbs = await loadDraft({ race_climbs: [{ id: "cone", label: "The Cone", approx_mi: [12, 18], gain_ft: 2200 }] });
  assert.match(validateAgentDraft(climbs).errors.join(" "), /climb metrics are computed/);
});

test("the contract rejects a zero cutoff — that is an elapsed time, not a cutoff", async () => {
  const draft = await loadDraft();
  // the shape a transcribed start row takes when the chart's first column is
  // read as "hours elapsed": the schema would reject it much later and much
  // more vaguely, after the agent run is already paid for
  draft.aid_stations[0] = { ...draft.aid_stations[0], cutoff_h: 0 };
  const { ok, errors } = validateAgentDraft(draft);
  assert.equal(ok, false);
  assert.match(errors.join(" "), /cutoff_h 0 is an elapsed time/);
  // null is the right answer for a station with no posted cutoff
  draft.aid_stations[0].cutoff_h = null;
  assert.deepEqual(validateAgentDraft(draft).errors, []);
});

test("the contract rejects an answer with no aid stations or no name", async () => {
  assert.match(validateAgentDraft(await loadDraft({ aid_stations: [] })).errors.join(" "), /no spine/);
  assert.match(validateAgentDraft(await loadDraft({ name: "  " })).errors.join(" "), /name: non-empty/);
  assert.match(validateAgentDraft("not an object").errors.join(" "), /must be a JSON object/);
});

/* ------------------------ assembly into race.json ----------------------- */

test("buildRaceJson writes a draft with agent provenance on every field it took", async () => {
  const draft = await loadDraft();
  const race = buildRaceJson(draft, { slug: "cinder-cone-50k-2027", year: 2027, manifest: MANIFEST, at: "2026-09-18T12:00:00Z" });

  assert.equal(race.schema_version, 1);
  assert.equal(race.slug, "cinder-cone-50k-2027");
  assert.equal(race.status, "draft");
  assert.equal(race.edition_year, 2027);
  // the agent's own values are carried verbatim — the intake shapes, it does
  // not second-guess
  assert.equal(race.cutoff_h, 11);
  assert.equal(race.aid_stations.length, 4);
  assert.equal(race.date, null);

  for (const field of ["name", "short", "date", "timezone", "aid_stations", "coach_notes", "links"]) {
    assert.equal(race.provenance[field].by, "agent", `${field} must be attributed to the agent`);
    assert.equal(race.provenance[field].at, "2026-09-18T12:00:00Z");
  }
  // a field the agent could attribute to a document keeps that attribution
  assert.equal(race.provenance.aid_stations.source, "manual-2026.pdf p4 (image chart)");
  assert.equal(race.provenance.name.source, "race-intake");
  // computed fields are absent, not null: the course build owns them
  assert.equal("sun" in race, false);
  assert.deepEqual(race.sources.map((s) => s.kind), ["url", "pdf"]);
  assert.equal(race.review_notes.startsWith("The aid chart is an image"), true);
});

test("buildRaceJson seeds tracking.url from links.tracking, and nothing when the site links no tracker", async () => {
  // the fixture's links.tracking is "" — most races publish no live tracker
  const none = buildRaceJson(await loadDraft(), { slug: "cinder-cone-50k-2027", year: 2027, manifest: MANIFEST });
  assert.equal("tracking" in none, false, "an empty tracking link must not become an empty tracking object");

  const url = "https://www.opensplittime.org/events/2026-san-juan-softie-100/spread";
  const draft = await loadDraft();
  const tracked = buildRaceJson(
    { ...draft, links: { ...draft.links, tracking: `  ${url}  ` } },
    { slug: "cinder-cone-50k-2027", year: 2027, manifest: MANIFEST, at: "2026-09-18T12:00:00Z" },
  );
  // bib and name are the ATHLETE's and are months from being issued — the
  // review screen fills them, intake does not guess
  assert.deepEqual(tracked.tracking, { url, bib: null, name: null });
  assert.equal(tracked.provenance.tracking.by, "agent");
  assert.equal(tracked.provenance.tracking.at, "2026-09-18T12:00:00Z");
  // and the schema accepts what was written
  assert.equal(validateRaceJson(tracked).errors.filter((e) => e.startsWith("tracking")).length, 0);
});

/**
 * PR #24 review round 3, LOW finding: race-edit.mjs's PUT handler validates a
 * hand-typed tracking.url as an absolute http(s) URL before it ever reaches
 * disk (279-286) — the dev server fetches whatever this holds, server-side,
 * so a file:// or data: "tracker" would be read off the machine running it.
 * The agent-derived value here is untrusted the same way, and was landing on
 * race.json with no such check.
 */
test("buildRaceJson refuses a non-http(s) links.tracking — warned, not saved as the race's tracker", async () => {
  const draft = await loadDraft();
  for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "not a url at all"]) {
    const race = buildRaceJson(
      { ...draft, links: { ...draft.links, tracking: bad } },
      { slug: "cinder-cone-50k-2027", year: 2027, manifest: MANIFEST },
    );
    assert.equal("tracking" in race, false, `${bad}: must not become race.tracking`);
    assert.equal("tracking" in race.provenance, false, `${bad}: must not get a provenance entry either`);
    assert.ok(
      race.intake_warnings.some((w) => w.includes("links.tracking") && w.includes(bad)),
      `${bad}: expected an intake_warnings entry, got ${JSON.stringify(race.intake_warnings)}`,
    );
  }

  // a valid http(s) URL is unaffected by the new check
  const url = "https://www.opensplittime.org/events/2026-san-juan-softie-100/spread";
  const ok = buildRaceJson(
    { ...draft, links: { ...draft.links, tracking: url } },
    { slug: "cinder-cone-50k-2027", year: 2027, manifest: MANIFEST },
  );
  assert.deepEqual(ok.tracking, { url, bib: null, name: null });
  assert.deepEqual(ok.intake_warnings, []);
});

test("buildRaceJson keeps a source whose refetch failed, marked with an error, instead of dropping it", async () => {
  const draft = await loadDraft();
  const manifest = [
    ...MANIFEST,
    { kind: "pdf", ref: "https://example.org/aid-chart.pdf", file: null, status: 503, error: "503 Service Unavailable" },
  ];
  const race = buildRaceJson(draft, { slug: "cinder-cone-50k-2027", year: 2027, manifest });
  assert.equal(race.sources.length, 3, "the failed fetch is still a source record, not silently gone");
  const failed = race.sources.find((s) => s.ref === "https://example.org/aid-chart.pdf");
  assert.ok(failed, "the manifest entry is preserved");
  assert.equal(failed.file, null);
  assert.match(failed.error, /503/);
  // the two successful entries are unaffected
  assert.equal(race.sources.filter((s) => !("error" in s)).length, 2);
});

test("buildRaceJson persists the run's warnings onto race.json — durable, not just SSE progress text", async () => {
  const draft = await loadDraft();
  const withWarnings = buildRaceJson(draft, {
    slug: "cinder-cone-50k-2027", year: 2027, manifest: MANIFEST,
    warnings: ["manual-2026.pdf: no PDF renderer on this machine — the PDF is passed as text only"],
  });
  assert.deepEqual(withWarnings.intake_warnings, ["manual-2026.pdf: no PDF renderer on this machine — the PDF is passed as text only"]);
  assert.equal(validateRaceJson(withWarnings).ok, false, "date is still null in the fixture, unrelated to this field");
  assert.deepEqual(validateRaceJson(withWarnings).errors.filter((e) => /intake_warnings/.test(e)), []);

  // No warnings at all: the key is still written, as an EMPTY array — unlike
  // review_notes and the other "only when there is something to say"
  // optional fields. An absent key here would be indistinguishable, to
  // race-merge.mjs's "absence is not removal" rule, from "this run didn't
  // check" — and a stale warning from an earlier bad run would then survive
  // a clean re-intake forever. An explicit [] IS this run's statement that
  // nothing is wrong, which mergeFile treats as an ordinary value to apply.
  const clean = buildRaceJson(draft, { slug: "cinder-cone-50k-2027", year: 2027, manifest: MANIFEST });
  assert.deepEqual(clean.intake_warnings, []);
});

test("a draft with a known unknown validates; the same hole unlisted does not", async () => {
  const draft = await loadDraft();
  const race = buildRaceJson(draft, { slug: "cinder-cone-50k-2027", year: 2027, manifest: MANIFEST });
  const unresolved = collectUnresolved(race, draft.unresolved);

  // date is null and the agent said so — the schema complains, the draft is
  // still writable, and the review dialog is where it gets filled
  assert.ok(unresolved.includes("date"));
  const listed = draftValidationErrors(race, unresolved);
  assert.deepEqual(listed.errors, []);
  assert.match(listed.excused.join(" "), /^date must be a YYYY-MM-DD/);

  // the same null with nothing declared is an unexplained hole, and aborts
  const silent = draftValidationErrors(race, unresolved.filter((u) => u !== "date"));
  assert.equal(silent.errors.length, 1);
  assert.match(silent.errors[0], /^date must be a YYYY-MM-DD/);
});

test("a malformed value is never excused, listed or not", async () => {
  const race = buildRaceJson(await loadDraft({ timezone: "Mountain Time" }), { slug: "cinder-cone-50k-2027", year: 2027, manifest: MANIFEST });
  const { errors } = draftValidationErrors(race, ["timezone"]);
  assert.match(errors.join(" "), /is not an IANA zone name/);
});

test("the course spine is never excusable, however loudly it is declared", async () => {
  const race = buildRaceJson(await loadDraft({ aid_stations: null }), { slug: "cinder-cone-50k-2027", year: 2027, manifest: MANIFEST });
  const { errors } = draftValidationErrors(race, ["aid_stations", "name"]);
  assert.match(errors.join(" "), /aid_stations: non-empty array required/);
});

test("collectUnresolved finds holes the agent forgot to declare", async () => {
  const draft = await loadDraft({ cutoff_h: null, unresolved: [] });
  draft.aid_stations[2] = { ...draft.aid_stations[2], menu: null };
  const race = buildRaceJson(draft, { slug: "cinder-cone-50k-2027", year: 2027, manifest: MANIFEST });
  const unresolved = collectUnresolved(race, draft.unresolved);
  assert.ok(unresolved.includes("cutoff_h"));
  assert.ok(unresolved.includes("date"));
  assert.ok(unresolved.includes("aid_stations[2].menu"));
  // a station with no cutoff is normal, not a hole
  assert.equal(unresolved.some((u) => /aid_stations\[0\]\.cutoff_h/.test(u)), false);
});

test("a fully-resolved draft passes the real schema validator untouched", async () => {
  const draft = await loadDraft({ date: "2027-09-25", unresolved: [] });
  const race = buildRaceJson(draft, { slug: "cinder-cone-50k-2027", year: 2027, manifest: MANIFEST });
  const { ok, errors } = validateRaceJson(race);
  assert.deepEqual(errors, []);
  assert.ok(ok);
});

/* --------------------------- existing slugs ----------------------------- */

test("an existing race folder is refused unless refresh is asked for", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "intake-slug-"));
  try {
    const dir = path.join(root, "races", "cinder-cone-50k-2027");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "race.json"), JSON.stringify({ slug: "cinder-cone-50k-2027" }));

    await assert.rejects(
      () => assertSlugAvailable(root, "cinder-cone-50k-2027"),
      /already exists — pass refresh: true/,
    );
    // refresh is the re-intake bead's door, and it is explicit
    await assertSlugAvailable(root, "cinder-cone-50k-2027", { refresh: true });
    // a folder with no race.json is not a race — the slug is free
    await fs.mkdir(path.join(root, "races", "half-built"), { recursive: true });
    await assertSlugAvailable(root, "half-built");
    await assertSlugAvailable(root, "never-seen-2027");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("assertSlugAvailable claims a new slug atomically, and releaseSlugClaim frees it for a retry", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "intake-slug-claim-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // First caller claims the slug — no race.json yet, so this is the "brand
  // new race" branch, not the existing-folder refusal above.
  await assertSlugAvailable(root, "never-claimed-2027");
  // A second, concurrent caller for the SAME not-yet-written slug must be
  // refused deterministically — this is the actual fix: a plain fs.access
  // existence check would have let both through.
  await assert.rejects(
    () => assertSlugAvailable(root, "never-claimed-2027"),
    /already exists — pass refresh: true/,
  );
  // Releasing the claim (what runIntake's `finally` does on any outcome)
  // frees the slug again for a genuine retry — the claim must not outlive
  // its run and block one forever.
  await releaseSlugClaim(root, "never-claimed-2027");
  await assertSlugAvailable(root, "never-claimed-2027");
});

/* ---------------------------- PDF rendering ----------------------------- */

test("choosePdfRenderer prefers a whole-document renderer for a multipage PDF", () => {
  const all = { sips: true, quartz: true, jxa: true, qlmanage: true };
  assert.equal(choosePdfRenderer({ pageCount: 13, tools: all }).id, "quartz");
  assert.equal(choosePdfRenderer({ pageCount: 13, tools: all }).scope, "all");

  // sips is present and first in the bead's order, but it can only render
  // page 1 — and the aid chart is on page 11. Whole-document wins.
  const noPyObjC = { sips: true, quartz: false, jxa: true, qlmanage: true };
  assert.equal(choosePdfRenderer({ pageCount: 13, tools: noPyObjC }).id, "quartz-jxa");
});

test("choosePdfRenderer falls back to page 1 with a warning that says so", () => {
  const pageOneOnly = { sips: true, quartz: false, jxa: false, qlmanage: true };
  const r = choosePdfRenderer({ pageCount: 13, tools: pageOneOnly });
  assert.equal(r.id, "sips");
  assert.equal(r.scope, "first");
  assert.match(r.warning, /only render page 1 of 13/);

  const ql = choosePdfRenderer({ pageCount: 13, tools: { qlmanage: true } });
  assert.equal(ql.id, "qlmanage");
  assert.match(ql.warning, /image-only aid chart/);
});

test("choosePdfRenderer uses sips for a single page and gives up honestly with nothing", () => {
  assert.equal(choosePdfRenderer({ pageCount: 1, tools: { sips: true, quartz: true } }).id, "sips");
  const none = choosePdfRenderer({ pageCount: 9, tools: {} });
  assert.equal(none.id, null);
  assert.equal(none.scope, "none");
  assert.match(none.warning, /no PDF renderer/);
});

/** The smallest PDF that is still a real PDF: one page, one text line. */
function miniPdf(pages = 1) {
  const kids = Array.from({ length: pages }, (_, i) => `${3 + i * 2} 0 R`).join(" ");
  const objs = [`<</Type/Catalog/Pages 2 0 R>>`, `<</Type/Pages/Kids[${kids}]/Count ${pages}>>`];
  for (let i = 0; i < pages; i++) {
    const text = `BT /F1 18 Tf 15 50 Td (AID ${i + 1}) Tj ET`;
    objs.push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 120]/Contents ${4 + i * 2} 0 R/Resources<</Font<</F1 ${2 + pages * 2 + 1} 0 R>>>>>>`);
    objs.push(`<</Length ${text.length}>>stream\n${text}\nendstream`);
  }
  objs.push(`<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>`);
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

test("pdfPageCount reads the page count out of the PDF itself", () => {
  assert.equal(pdfPageCount(miniPdf(1)), 1);
  assert.equal(pdfPageCount(miniPdf(4)), 4);
  // not a PDF at all: never zero, so the caller still tries one page
  assert.equal(pdfPageCount(Buffer.from("not a pdf")), 1);
});

test("the chosen renderer actually produces page PNGs on this machine", async (t) => {
  const tools = await detectPdfTools();
  const renderer = choosePdfRenderer({ pageCount: 2, tools });
  if (!renderer.id) {
    t.skip("no PDF renderer on this machine (sips / PyObjC Quartz / osascript+Quartz / qlmanage all absent)");
    return;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "intake-render-"));
  try {
    const pdfPath = path.join(dir, "mini.pdf");
    await fs.writeFile(pdfPath, miniPdf(2));
    const out = await renderPdfPages(pdfPath, path.join(dir, "pages"), { renderer, tools });
    assert.equal(out.images.length > 0, true, `no images: ${out.warning ?? "no warning given"}`);
    // a whole-document renderer must give us BOTH pages — the page-1-only
    // fallbacks are the ones that warn
    if (renderer.scope === "all") assert.equal(out.images.length, 2);
    for (const img of out.images) assert.ok((await fs.stat(img)).size > 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("renderManifestPdfs persists a failing renderer's warning onto the manifest entry, not just the transient log", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "intake-render-fail-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sourcesDir = path.join(dir, "sources");
  await fs.mkdir(sourcesDir, { recursive: true });
  await fs.writeFile(path.join(sourcesDir, "manual-2026.pdf"), miniPdf(3));

  const manifest = [
    { kind: "pdf", ref: "https://example.org/manual-2026.pdf", file: "manual-2026.pdf", status: 200 },
  ];
  // tools: {} forces choosePdfRenderer to give up honestly — no sips, no
  // Quartz, no osascript, no qlmanage — deterministically, on any machine.
  const said = [];
  const { images, warnings, rendererUsed } = await renderManifestPdfs(manifest, {
    sourcesDir,
    tools: {},
    say: (m) => said.push(m),
  });

  assert.equal(images.length, 0);
  assert.equal(rendererUsed, null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /no PDF renderer on this machine/);
  // the durable half: the manifest entry itself, not just the returned
  // (equally transient) warnings array — this is what a reviewer opening
  // sources/manifest.json later actually sees.
  assert.equal(manifest[0].warning, warnings[0]);
  assert.equal(manifest[0].pages_rendered, 0);
  assert.equal(manifest[0].page_count, 3);
  assert.ok(said.some((m) => /⚠/.test(m)), "the failure is also surfaced as progress text");
});

test("renderManifestPdfs clears a prior warning on a manifest entry that DOES render", async (t) => {
  const tools = await detectPdfTools();
  const renderer = choosePdfRenderer({ pageCount: 1, tools });
  if (!renderer.id || renderer.scope !== "all") {
    return t.skip("needs a renderer with no page-1-only warning on this machine");
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "intake-render-ok-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sourcesDir = path.join(dir, "sources");
  await fs.mkdir(sourcesDir, { recursive: true });
  await fs.writeFile(path.join(sourcesDir, "manual.pdf"), miniPdf(1));

  const manifest = [{ kind: "pdf", ref: "https://example.org/manual.pdf", file: "manual.pdf", status: 200 }];
  const { warnings } = await renderManifestPdfs(manifest, { sourcesDir, tools });
  assert.deepEqual(warnings, []);
  assert.equal(manifest[0].warning, null);
  assert.equal(manifest[0].pages_rendered, 1);
});

test("summarizeManifestGpx persists a read/parse failure onto the manifest entry", async (t) => {
  // parseGpx (aid-match.mjs) is a lenient regex scan that never throws on bad
  // XML — the realistic failure this catches is the file not being where the
  // manifest says it is (a moved/renamed cache entry, a permissions error).
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "intake-gpx-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sourcesDir = path.join(dir, "sources");
  await fs.mkdir(sourcesDir, { recursive: true });
  // route.gpx is deliberately never written — the manifest names a file that
  // is not on disk.

  const manifest = [{ kind: "gpx", ref: "https://example.org/route.gpx", file: "route.gpx", status: 200 }];
  const { gpxSummary, warning } = await summarizeManifestGpx(manifest, { sourcesDir });

  assert.equal(gpxSummary, null);
  assert.match(warning, /GPX https:\/\/example\.org\/route\.gpx could not be parsed/);
  assert.equal(manifest[0].warning, warning, "the failure survives on the manifest entry, not just the return value");
});

test("summarizeManifestGpx leaves the manifest entry alone when nothing is wrong", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "intake-gpx-ok-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sourcesDir = path.join(dir, "sources");
  await fs.mkdir(sourcesDir, { recursive: true });
  const gpx = `<?xml version="1.0"?><gpx><trk><trkseg>` +
    `<trkpt lat="37.0" lon="-107.8"><ele>2600</ele></trkpt>` +
    `<trkpt lat="37.01" lon="-107.81"><ele>2650</ele></trkpt>` +
    `</trkseg></trk></gpx>`;
  await fs.writeFile(path.join(sourcesDir, "route.gpx"), gpx);

  const manifest = [{ kind: "gpx", ref: "https://example.org/route.gpx", file: "route.gpx", status: 200 }];
  const { warning } = await summarizeManifestGpx(manifest, { sourcesDir });
  assert.equal(warning, null);
  assert.equal("warning" in manifest[0], false);
});

test("summarizeManifestGpx is a no-op when the manifest has no GPX", async () => {
  const result = await summarizeManifestGpx([{ kind: "url", ref: "x", file: "x.html" }], { sourcesDir: "/nonexistent" });
  assert.deepEqual(result, { gpxSummary: null, warning: null });
});

/* ------------------------------ runIntake -------------------------------- */

test("renderPdfPages: quartz-jxa on a PDF it cannot open synthesizes a warning instead of reading as success", async (t) => {
  const tools = await detectPdfTools();
  if (!tools.jxa) return t.skip("osascript/Quartz JXA not available on this machine");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "intake-jxa-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const pdfPath = path.join(dir, "garbage.pdf");
  // Not a PDF at all — PDFKit's initWithURL gives back a doc whose `.js` is
  // false, and SPLIT_JXA's own guard (`if (!doc.js) return '0'`) exits 0
  // with zero pages split. pdfPageCount is heuristic and never returns 0,
  // so choosing quartz-jxa for it is exactly what a real corrupt/encrypted
  // upload would trigger.
  await fs.writeFile(pdfPath, "this is not a pdf at all, just bytes\n".repeat(20));

  const out = await renderPdfPages(pdfPath, path.join(dir, "pages"), {
    renderer: { id: "quartz-jxa", scope: "all", warning: null },
    tools,
    pageCount: 3,
  });
  assert.deepEqual(out.images, []);
  assert.match(out.warning ?? "", /produced 0 of its 3 page/);
});

test("renderPdfPages: quartz-jxa does not synthesize a warning when pageCount is not given", async (t) => {
  const tools = await detectPdfTools();
  if (!tools.jxa) return t.skip("osascript/Quartz JXA not available on this machine");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "intake-jxa-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const pdfPath = path.join(dir, "garbage.pdf");
  await fs.writeFile(pdfPath, "this is not a pdf at all, just bytes\n".repeat(20));

  // Same unopenable file, but the caller did not pass pageCount — without
  // something to compare 0 images against, the check must not fire blind.
  const out = await renderPdfPages(pdfPath, path.join(dir, "pages"), {
    renderer: { id: "quartz-jxa", scope: "all", warning: null },
    tools,
  });
  assert.deepEqual(out.images, []);
  assert.equal(out.warning, null);
});

test("runIntake writes race.unresolved onto the file — the field its own consumers assume is there", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "intake-run-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const draft = await loadDraft({ cutoff_h: null, unresolved: ["cutoff_h"] });

  const { race, unresolved } = await runIntake({
    root: tmp,
    siteUrl: DEAD_SITE,
    year: 2027,
    runAgent: cannedAgent(draft),
  });

  assert.ok(unresolved.includes("cutoff_h"));
  assert.ok(unresolved.includes("date"), "an unclaimed null is still found");
  // the actual bug: race.unresolved existing on the object AND surviving the
  // write to disk, not just the function's separate return value
  assert.deepEqual(race.unresolved, unresolved);
  const onDisk = JSON.parse(await fs.readFile(path.join(tmp, "races", race.slug, "race.json"), "utf8"));
  assert.deepEqual(onDisk.unresolved, unresolved);
});

test("runIntake: an uploaded GPX becomes the race's course.gpx, where stage 2 looks for it", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "intake-run-gpx-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const gpx = `<?xml version="1.0"?><gpx version="1.1" creator="t"><trk><trkseg>
<trkpt lat="35.1" lon="-106.6"><ele>1600</ele></trkpt><trkpt lat="35.11" lon="-106.61"><ele>1650</ele></trkpt>
</trkseg></trk></gpx>`;
  const upload = path.join(tmp, "picked", "my-course.gpx");
  await fs.mkdir(path.dirname(upload), { recursive: true });
  await fs.writeFile(upload, gpx);
  const draft = await loadDraft();

  const { race, dir } = await runIntake({
    root: tmp, siteUrl: DEAD_SITE, year: 2027, runAgent: cannedAgent(draft),
    uploads: [{ name: "my-course.gpx", path: upload }],
  });

  assert.equal(await fs.readFile(path.join(dir, "course.gpx"), "utf8"), gpx);
  assert.equal(await fs.readFile(upload, "utf8"), gpx, "the upload itself is left where it was");
  assert.equal(dir, path.join(tmp, "races", race.slug));
});

test("runIntake: a late slug collision (post-agent) is parked through the abort net, not deleted", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "intake-run-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  // The fixture's name derives to cinder-cone-50k-2027 (deriveSlug tests
  // above pin this) — pre-occupy that folder so the check AFTER the agent
  // call collides, the same way an unrelated earlier intake would.
  await fs.mkdir(path.join(tmp, "races", "cinder-cone-50k-2027"), { recursive: true });
  await fs.writeFile(path.join(tmp, "races", "cinder-cone-50k-2027", "race.json"), "{}");

  const draft = await loadDraft();
  const err = await runIntake({ root: tmp, siteUrl: DEAD_SITE, year: 2027, runAgent: cannedAgent(draft) })
    .then(() => null, (e) => e);
  assert.ok(err, "the collision must reject");
  assert.match(err.message, /already exists/);
  assert.match(err.message, /raw agent output saved to/);

  // the collision means moveSources into races/<slug>/ is refused (that
  // folder is somebody else's cache) — the raw output stays in staging,
  // which the abort net must NOT have deleted.
  const match = /raw agent output saved to (.+)\)$/.exec(err.message);
  assert.ok(match, "the error names where the raw output landed");
  assert.equal(await fs.readFile(match[1], "utf8").then(() => true, () => false), true, `${match[1]} must actually exist`);
});

test("runIntake: two concurrent runs deriving the same NEW slug — only one writes, the other is parked through the abort net", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "intake-run-concurrent-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const draft = await loadDraft(); // both runs derive the same slug: cinder-cone-50k-2027

  // Two independent runIntake calls, each with its own injected runner (the
  // shape a "New race…" submitted twice from two tabs would produce, or two
  // trivially-different URLs for the same event) — nothing here reaches a
  // real agent or the network (DEAD_SITE, per the file header).
  const results = await Promise.allSettled([
    runIntake({ root: tmp, siteUrl: DEAD_SITE, year: 2027, runAgent: slowCannedAgent(draft, 30) }),
    runIntake({ root: tmp, siteUrl: DEAD_SITE, year: 2027, runAgent: slowCannedAgent(draft, 30) }),
  ]);

  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1, `expected exactly one winner: ${JSON.stringify(results.map((r) => r.status))}`);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /already exists|slug collision/);

  // The folder holds exactly one race.json — not two writers interleaved —
  // and the exclusive claim used to serialize them did not outlive the run
  // that took it (it would otherwise block every future intake of this slug).
  const dir = path.join(tmp, "races", "cinder-cone-50k-2027");
  const onDisk = JSON.parse(await fs.readFile(path.join(dir, "race.json"), "utf8"));
  assert.equal(onDisk.slug, "cinder-cone-50k-2027");
  const claimExists = await fs.access(path.join(dir, ".intake-claim")).then(() => true, () => false);
  assert.equal(claimExists, false, "the claim must be released once its run is done");
});

test("runIntake: a write failure after validation still parks the raw output instead of deleting staging", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "intake-run-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  // races/ is a FILE, not a directory: slugExists (fs.access, catches
  // everything) reads this as "no such race", so assertSlugAvailable passes
  // and the run reaches moveSources — whose own `fs.mkdir(dir, {recursive})`
  // then fails on this exact same obstruction, well after validation.
  await fs.writeFile(path.join(tmp, "races"), "not a directory");

  const draft = await loadDraft();
  await assert.rejects(
    runIntake({ root: tmp, siteUrl: DEAD_SITE, year: 2027, runAgent: cannedAgent(draft) }),
    (e) => /raw agent output saved to/.test(e.message),
  );
});

test("runIntake on a friend's backend: every source refused and nothing uploaded — stops before the agent, so no paid run is used", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "intake-run-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  // A friend's backend (web/backend-env.ts isFriendBackend): its agent has no
  // WebFetch, and loopback is refused before connecting (safe-fetch.mjs).
  const saved = process.env.TRAIL_SECRETS_HOME;
  process.env.TRAIL_SECRETS_HOME = path.join(tmp, "secrets");
  t.after(() => { if (saved === undefined) delete process.env.TRAIL_SECRETS_HOME; else process.env.TRAIL_SECRETS_HOME = saved; });

  let agentRuns = 0;
  const steps = [];
  const draft = await loadDraft();
  await assert.rejects(
    runIntake({
      root: tmp,
      siteUrl: DEAD_SITE,
      extraUrls: ["http://169.254.169.254/latest/"],
      year: 2027,
      runAgent: async (...a) => { agentRuns++; return cannedAgent(draft)(...a); },
      onProgress: (e) => steps.push(`${e.step}:${e.status}`),
    }),
    (e) => {
      assert.match(e.message, /None of the race's pages could be fetched \(.*not a public address.*\)/);
      assert.match(e.message, /no run was used/);
      return true;
    },
  );
  assert.equal(agentRuns, 0, "the agent never ran");
  assert.ok(!steps.includes("agent:start"), steps.join(" "));

  // One upload is something to read: the run goes ahead.
  const upDir = path.join(tmp, ".trail", "uploads");
  await fs.mkdir(upDir, { recursive: true });
  await fs.writeFile(path.join(upDir, "manual.gpx"), '<?xml version="1.0"?><gpx version="1.1"></gpx>');
  await runIntake({
    root: tmp, siteUrl: DEAD_SITE, year: 2027,
    uploads: [{ name: "manual.gpx", path: path.join(upDir, "manual.gpx") }],
    runAgent: async (...a) => { agentRuns++; return cannedAgent(draft)(...a); },
  });
  assert.equal(agentRuns, 1);
});

/* ================= the quick form: a tune-up race (PRD-v2 §3) ================= */

/** The A race a tune-up hangs off. Minimal but valid — quickCreateRace reads
    its kind and its timezone, and nothing else. */
const PARENT = {
  schema_version: 1,
  slug: "san-juan-softie-100-2027",
  status: "active",
  name: "San Juan Softie 100",
  short: "SJS100",
  date: "2027-08-13",
  start_time: "06:00",
  timezone: "America/Denver",
  distance_mi: 104,
  gain_ft: 19000,
  cutoff_h: 38,
  aid_stations: [{ name: "Finish", total_mi: 104, cutoff_h: 38 }],
};

/** "now" for these tests: well before the 2027 dates below. */
const NOW = Date.parse("2027-01-15T12:00:00Z");

async function quickRoot(t, { parent = PARENT } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "race-quick-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  if (parent) {
    await fs.mkdir(path.join(root, "races", parent.slug), { recursive: true });
    await fs.writeFile(path.join(root, "races", parent.slug, "race.json"), JSON.stringify(parent, null, 2));
  }
  return root;
}

const quickArgs = (over = {}) => ({
  name: "Jemez Mountain 50K",
  date: "2027-05-22",
  distance_mi: 31,
  gain_ft: 5000,
  parent_slug: PARENT.slug,
  now: NOW,
  ...over,
});

test("shortFromName invents the short code the schema needs", () => {
  assert.equal(shortFromName("Jemez Mountain 50K"), "JM50K");
  assert.equal(shortFromName("San Juan Softie 100"), "SJS100");
  assert.equal(shortFromName("Deadman Peaks"), "DP");
  assert.equal(shortFromName("100"), "100");
  assert.equal(shortFromName(""), "RACE");
});

test("quickCreateRace writes a valid tune-up folder with the athlete's own provenance", async (t) => {
  const root = await quickRoot(t);
  const { slug, race, gpx } = await quickCreateRace({ root, ...quickArgs() });

  assert.equal(slug, "jemez-mountain-50k-2027");
  assert.equal(gpx, false);
  assert.equal(race.kind, "b");
  assert.equal(race.parent_slug, PARENT.slug);
  // ahead of its date, so it is a plan, not history — and never "active"
  assert.equal(race.status, "draft");
  assert.equal(race.short, "JM50K");
  assert.equal(race.timezone, "America/Denver", "inherited from the parent");
  assert.equal(race.cutoff_h, null);
  assert.equal("features" in race, false, "absent features gate the reduced planner off");
  // one finish line, so the projection has something to aim at
  assert.deepEqual(race.aid_stations, [
    { name: "Finish", total_mi: 31, cutoff_h: null, crew: false, drop_bag: false },
  ]);
  assert.deepEqual(race.unresolved, ["cutoff_h"]);

  // no agent anywhere near this folder: everything the athlete typed is
  // "user", and only the two DERIVED values are "computed" (so a later real
  // intake is free to replace them — "user" is what race-merge.mjs protects)
  const by = Object.fromEntries(Object.entries(race.provenance).map(([k, v]) => [k, v.by]));
  assert.deepEqual(by, {
    name: "user", date: "user", distance_mi: "user", gain_ft: "user", short: "user",
    kind: "user", parent_slug: "user", timezone: "computed", aid_stations: "computed",
  });

  const onDisk = JSON.parse(await fs.readFile(path.join(root, "races", slug, "race.json"), "utf8"));
  assert.deepEqual(onDisk, race);
  const claim = await fs.access(path.join(root, "races", slug, ".intake-claim")).then(() => true, () => false);
  assert.equal(claim, false, "the claim must be released once the folder is written");

  const races = [{ slug: PARENT.slug, race: PARENT, error: null }, { slug, race, error: null }];
  assert.deepEqual(validateRaceJson(race, { races }).errors, []);
});

test("quickCreateRace: an explicit timezone is the athlete's, and a past race is already history", async (t) => {
  const root = await quickRoot(t);
  const { race } = await quickCreateRace({
    root,
    ...quickArgs({ name: "Cinder Cone 25K", date: "2026-11-07", timezone: "America/Phoenix" }),
  });
  assert.equal(race.timezone, "America/Phoenix");
  assert.equal(race.provenance.timezone.by, "user");
  // its day is long over in its own zone
  assert.equal(race.status, "archived");
});

test("quickCreateRace: race day itself is not yet history", async (t) => {
  const root = await quickRoot(t);
  const raceDay = Date.parse("2027-05-22T18:00:00-06:00"); // mid-afternoon in Denver
  const { race } = await quickCreateRace({ root, ...quickArgs({ now: raceDay }) });
  assert.equal(race.status, "draft");
});

test("quickCreateRace refuses a slug that is taken, in its OWN words — not the refresh:true message", async (t) => {
  // Round 3, resilience finding 8: the quick form has no `refresh` field at
  // all, so assertSlugAvailable's shared "pass refresh: true to re-intake it"
  // wording sent the athlete looking for a control this dialog does not have.
  const root = await quickRoot(t);
  await quickCreateRace({ root, ...quickArgs() });
  await assert.rejects(
    quickCreateRace({ root, ...quickArgs() }),
    (e) => e.code === "conflict"
      && e.message === 'a tune-up named "Jemez Mountain 50K" already exists for 2027 — pick another name'
      && !/refresh/i.test(e.message),
  );
});

test("quickCreateRace: two tabs racing on the same brand-new name — one 201s, the loser gets the same friendly message", async (t) => {
  // The plain slugExists() check above is a TOCTOU: two requests deriving the
  // same slug can both pass it before either has written anything, so the
  // real guard is assertSlugAvailable's O_EXCL claim — and THAT path used to
  // hand back assertSlugAvailable's own generic wording instead of
  // quickCreateRace's.
  const root = await quickRoot(t);
  const args = quickArgs({ name: "Two Tab Tuneup" });
  const results = await Promise.allSettled([
    quickCreateRace({ root, ...args }),
    quickCreateRace({ root, ...args }),
  ]);
  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1, "exactly one folder should be created");
  assert.equal(rejected.length, 1);
  const e = rejected[0].reason;
  assert.equal(e.code, "conflict");
  assert.equal(e.message, 'a tune-up named "Two Tab Tuneup" already exists for 2027 — pick another name');
  assert.doesNotMatch(e.message, /refresh/i, "the quick form has no refresh flag to point the athlete at");
  assert.deepEqual(await fs.readdir(path.join(root, "races")), [PARENT.slug, "two-tab-tuneup-2027"]);
});

test("quickCreateRace: a filesystem problem during the slug claim is not relabelled a conflict", async (t) => {
  const root = await quickRoot(t);
  const racesDir = path.join(root, "races");
  // A fresh slug — assertSlugAvailable's slugExists() check passes, so it
  // falls through to its own fs.mkdir(dir)/fs.open(claim, "wx"), which is
  // exactly the step an EACCES (disk full's stand-in here: a read-only
  // parent) needs to hit to exercise the bug: without the fix, ANY error
  // from that step — not just the EEXIST race it exists to catch — used to
  // come back as "races/<slug>/race.json is being created by another
  // request", discarding the real cause.
  await fs.chmod(racesDir, 0o500);
  t.after(() => fs.chmod(racesDir, 0o755).catch(() => {}));
  try {
    await assert.rejects(
      quickCreateRace({ root, ...quickArgs({ name: "Fresh Unclaimed 50K" }) }),
      (e) => {
        assert.notEqual(e.code, "conflict", "a real fs error must not be relabelled a conflict");
        assert.match(e.message, /EACCES|permission denied/i, "the real cause must survive, not a plausible-sounding lie");
        return true;
      },
    );
  } finally {
    await fs.chmod(racesDir, 0o755);
  }
});

test("quickCreateRace refuses a parent that is missing, unreadable or itself a tune-up", async (t) => {
  const root = await quickRoot(t);
  await assert.rejects(
    quickCreateRace({ root, ...quickArgs({ parent_slug: "ghost-race-2027" }) }),
    (e) => e.code === "not_found" && /no race folder/.test(e.message),
  );

  const { slug } = await quickCreateRace({ root, ...quickArgs() });
  await assert.rejects(
    quickCreateRace({ root, ...quickArgs({ name: "Second 50K", parent_slug: slug }) }),
    (e) => e.code === "bad_request" && /itself a tune-up/.test(e.message),
  );

  await fs.writeFile(path.join(root, "races", PARENT.slug, "race.json"), "{ not json");
  await assert.rejects(
    quickCreateRace({ root, ...quickArgs({ name: "Third 50K" }) }),
    (e) => e.code === "bad_request" && /unreadable/.test(e.message),
  );
});

test("quickCreateRace refuses a name or date it cannot make a folder from", async (t) => {
  const root = await quickRoot(t);
  await assert.rejects(quickCreateRace({ root, ...quickArgs({ name: "  " }) }), (e) => e.code === "bad_request");
  await assert.rejects(quickCreateRace({ root, ...quickArgs({ date: "May 22" }) }), (e) => e.code === "bad_request");
  // a bad number is the schema's refusal, not a crash — and nothing is left
  // behind on disk when it is refused
  await assert.rejects(quickCreateRace({ root, ...quickArgs({ distance_mi: 0 }) }), (e) => e.code === "bad_request");
  const left = await fs.readdir(path.join(root, "races"));
  assert.deepEqual(left, [PARENT.slug]);
});

test("quickCreateRace refuses absurd distance, gain and dates — round 3, resilience finding 10", async (t) => {
  const root = await quickRoot(t);

  await assert.rejects(
    quickCreateRace({ root, ...quickArgs({ distance_mi: 999_999 }) }),
    (e) => e.code === "bad_request" && /500 mi ceiling/.test(e.message),
  );
  await assert.rejects(
    quickCreateRace({ root, ...quickArgs({ gain_ft: 9_999_999 }) }),
    (e) => e.code === "bad_request" && /100,000 ft ceiling/.test(e.message),
  );
  // exactly at the ceiling is fine — it is a ceiling, not a stricter bound
  const { race } = await quickCreateRace({ root, ...quickArgs({ name: "At The Ceiling", distance_mi: 500, gain_ft: 100_000 }) });
  assert.equal(race.distance_mi, 500);
  assert.equal(race.gain_ft, 100_000);

  // more than 3 years either side of the PARENT's date (2027-08-13)
  await assert.rejects(
    quickCreateRace({ root, ...quickArgs({ name: "Way Past Tuneup", date: "1990-01-01" }) }),
    (e) => e.code === "bad_request" && /more than 3 years/.test(e.message) && /san-juan-softie-100-2027's date/.test(e.message),
  );
  await assert.rejects(
    quickCreateRace({ root, ...quickArgs({ name: "Way Future Tuneup", date: "2999-12-31" }) }),
    (e) => e.code === "bad_request" && /more than 3 years/.test(e.message),
  );
  // just inside 3 years of the parent's 2027-08-13 is fine
  const { race: nearRace } = await quickCreateRace({ root, ...quickArgs({ name: "Just Inside", date: "2030-06-01" }) });
  assert.equal(nearRace.date, "2030-06-01");

  // a parent with no readable date falls back to "today" (`now`) as the anchor
  const parentless = await quickRoot(t, { parent: { ...PARENT, date: undefined } });
  await assert.rejects(
    quickCreateRace({ root: parentless, ...quickArgs({ date: "2040-01-01" }) }),
    (e) => e.code === "bad_request" && /more than 3 years/.test(e.message) && /today/.test(e.message),
  );

  // nothing left behind on disk by any refusal above
  assert.deepEqual(
    (await fs.readdir(path.join(root, "races"))).sort(),
    [PARENT.slug, "at-the-ceiling-2027", "just-inside-2030"].sort(),
  );
});

test("quickCreateRace copies an uploaded GPX into the folder as course.gpx", async (t) => {
  const root = await quickRoot(t);
  const upload = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "quick-upload-")), "jemez.gpx");
  await fs.writeFile(upload, "<gpx></gpx>");
  t.after(() => fs.rm(path.dirname(upload), { recursive: true, force: true }));

  const { slug, race, gpx } = await quickCreateRace({ root, ...quickArgs({ gpxPath: upload }) });
  assert.equal(gpx, true);
  assert.equal(await fs.readFile(path.join(root, "races", slug, "course.gpx"), "utf8"), "<gpx></gpx>");
  assert.deepEqual(race.sources.map((s) => ({ kind: s.kind, ref: s.ref })), [{ kind: "gpx", ref: "jemez.gpx" }]);
});

test("POST /api/races is registered before the race list it shares a prefix with", async () => {
  // Not an HTTP test — connect matches middleware by path PREFIX in
  // registration order, and raceSwitchApi's GET /api/races answers (or 405s)
  // every method it sees there. If raceCreateApi ever slid after it in the
  // plugins array the quick form would 405 with nothing else failing, so the
  // order itself is the assertion. The cross-site guard is checked the same
  // way: every state-changing endpoint in that file has one.
  const config = await fs.readFile(path.join(HERE, "..", "web", "vite.config.ts"), "utf8");
  const plugins = /plugins: \[(.+?)\]/s.exec(config);
  assert.ok(plugins, "could not find the plugins array");
  const order = plugins[1];
  assert.ok(order.includes("raceCreateApi()"), "raceCreateApi is not registered");
  assert.ok(
    order.indexOf("raceCreateApi()") < order.indexOf("raceSwitchApi()"),
    "raceCreateApi must come before raceSwitchApi",
  );
  const body = /function raceCreateApi\(\): Plugin \{(.+?)\n\}/s.exec(config);
  assert.ok(body, "could not find raceCreateApi");
  assert.ok(/crossSiteBlocked\(req, res\)/.test(body[1]), "the quick-create endpoint must refuse cross-site callers");
  assert.ok(/insideSafeRoot\(gpxPath\)/.test(body[1]), "the uploaded GPX path must be re-checked");
});

test("a friend's intake that hits an existing race says so without a file path", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "intake-friend-"));
  const before = process.env.TRAIL_SECRETS_HOME;
  t.after(async () => {
    if (before === undefined) delete process.env.TRAIL_SECRETS_HOME;
    else process.env.TRAIL_SECRETS_HOME = before;
    await fs.rm(tmp, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(tmp, "races", "cinder-cone-50k-2027"), { recursive: true });
  await fs.writeFile(path.join(tmp, "races", "cinder-cone-50k-2027", "race.json"), "{}");
  const run = () => runIntake({ root: tmp, siteUrl: DEAD_SITE, year: 2027, slugHint: "cinder-cone-50k-2027", runAgent: cannedAgent({}) })
    .then(() => null, (e) => e.message);

  delete process.env.TRAIL_SECRETS_HOME;
  assert.match(await run(), /^races\/cinder-cone-50k-2027\/race\.json already exists/, "the owner is told the file");
  process.env.TRAIL_SECRETS_HOME = path.join(tmp, "secrets"); // what makes a backend a friend's
  const said = await run();
  assert.match(said, /a race called "cinder-cone-50k-2027" already exists/);
  assert.doesNotMatch(said, /races\/|race\.json|refresh: true/);
});
