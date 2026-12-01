"use strict";

// merge requests mapeados a forma de PR: listado, detalle, merge, rebase, diffs, comentarios, revisiones, ramas, cherry-pick.
// Parte de la implementación del proveedor GitLab — ver src/gitlab.js para la interfaz pública.

const { api, apiAll, decodeId, encodeId, graphql, mapPipeline, mapUser, mdToSafeHtml, proj, settings } = require("./core");

function mapState(mrState) {
  if (mrState === "merged") return "MERGED";
  if (mrState === "closed" || mrState === "locked") return "CLOSED";
  return "OPEN";
}

// El renderer habilita el botón merge SOLO si mergeable==="MERGEABLE" y
// mergeStateStatus ∈ {CLEAN,UNSTABLE,HAS_HOOKS}. Traducimos detailed_merge_status
// (GitLab 15.6+) a esos tokens; si no está, caemos a merge_status.

function mapMergeStatus(mr) {
  const detailed = mr.detailed_merge_status;
  const byDetailed = {
    mergeable: ["MERGEABLE", "CLEAN"],
    conflict: ["CONFLICTING", "DIRTY"],
    broken_status: ["CONFLICTING", "DIRTY"],
    need_rebase: ["MERGEABLE", "BEHIND"],
    ci_must_pass: ["MERGEABLE", "BLOCKED"],
    ci_still_running: ["MERGEABLE", "BLOCKED"],
    not_approved: ["MERGEABLE", "BLOCKED"],
    blocked_status: ["MERGEABLE", "BLOCKED"],
    discussions_not_resolved: ["MERGEABLE", "BLOCKED"],
    draft_status: ["MERGEABLE", "BLOCKED"],
    external_status_checks: ["MERGEABLE", "BLOCKED"],
    requested_changes: ["MERGEABLE", "BLOCKED"],
    not_open: ["MERGEABLE", "BLOCKED"],
  };
  if (detailed && byDetailed[detailed]) {
    const [mergeable, mergeStateStatus] = byDetailed[detailed];
    return { mergeable, mergeStateStatus };
  }
  // Fallback: merge_status (can_be_merged / cannot_be_merged / checking / unchecked)
  if (mr.merge_status === "cannot_be_merged") return { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" };
  if (mr.merge_status === "can_be_merged") return { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" };
  return { mergeable: "UNKNOWN", mergeStateStatus: "UNSTABLE" };
}

// head_pipeline.status (GitLab) -> statusCheckRollup.state (GitHub).

function mapReviews(mr, approvals) {
  const approvedBy = approvals?.approved_by || [];
  const approvedLogins = new Set(approvedBy.map((a) => a.user?.username));
  const latestReviews = {
    nodes: approvedBy.map((a) => ({ author: mapUser(a.user), state: "APPROVED" })),
  };
  // Reviewers asignados que aún no han aprobado = revisión pendiente.
  const reviewRequests = {
    nodes: (mr.reviewers || [])
      .filter((u) => !approvedLogins.has(u.username))
      .map((u) => ({ requestedReviewer: { __typename: "User", login: u.username } })),
  };
  let reviewDecision = null;
  if (mr.detailed_merge_status === "requested_changes") reviewDecision = "CHANGES_REQUESTED";
  else if (approvals && approvals.approved === true) reviewDecision = "APPROVED";
  else if ((mr.reviewers || []).length || (approvals && approvals.approvals_required > 0)) reviewDecision = "REVIEW_REQUIRED";
  return { latestReviews, reviewRequests, reviewDecision };
}

function mapLabels(mr) {
  // GitLab da nombres de label; el color real exige otra llamada. Color neutro.
  const details = mr.labels_with_details || mr.label_details;
  if (Array.isArray(details) && details.length && typeof details[0] === "object") {
    return { nodes: details.slice(0, 6).map((l) => ({ name: l.name, color: (l.color || "#888888").replace(/^#/, "") })) };
  }
  return { nodes: (mr.labels || []).slice(0, 6).map((name) => ({ name, color: "888888" })) };
}

// Forma base MR -> PR. `approvals` opcional (enriquecimiento para facepile/decision).

function mapMr(mr, approvals) {
  const repoPath = mr.references?.full ? mr.references.full.split("!")[0] : null;
  const { mergeable, mergeStateStatus } = mapMergeStatus(mr);
  const { latestReviews, reviewRequests, reviewDecision } = mapReviews(mr, approvals);
  const changedFiles = Number.parseInt(mr.changes_count, 10) || 0;
  return {
    id: encodeId(repoPath || projectPathFromRefs(mr), mr.iid),
    number: mr.iid,
    title: mr.title,
    url: mr.web_url,
    isDraft: Boolean(mr.draft || mr.work_in_progress),
    state: mapState(mr.state),
    createdAt: mr.created_at,
    updatedAt: mr.updated_at,
    baseRefName: mr.target_branch,
    headRefName: mr.source_branch,
    isCrossRepository: mr.source_project_id !== mr.target_project_id,
    repository: { nameWithOwner: repoPath || projectPathFromRefs(mr) },
    headRepository: { nameWithOwner: repoPath || projectPathFromRefs(mr) },
    author: mapUser(mr.author),
    mergeable,
    mergeStateStatus,
    reviewDecision,
    additions: 0,
    deletions: 0,
    changedFiles,
    comments: { totalCount: mr.user_notes_count ?? 0 },
    labels: mapLabels(mr),
    reviewRequests,
    latestReviews,
    commits: { nodes: [{ commit: { statusCheckRollup: mapPipeline(mr.head_pipeline) } }] },
  };
}

function projectPathFromRefs(mr) {
  // Cuando no viene references.full intentamos sacar el path de web_url.
  try {
    const u = new URL(mr.web_url);
    return u.pathname.replace(/^\//, "").split("/-/")[0];
  } catch {
    return "";
  }
}

/* ---------- id codificado para mutaciones (renderer pasa pr.id) ---------- */

const GL_STATE = { OPEN: "opened", MERGED: "merged", CLOSED: "closed" };

async function listPRs(repoFullName, states) {
  const glState = GL_STATE[states[0]] || "opened";
  const mrs = await api(
    "GET",
    `/projects/${proj(repoFullName)}/merge_requests?state=${glState}&order_by=updated_at&per_page=50`,
  );
  // Enriquecemos solo las abiertas con approvals (facepile + decisión de review).
  if (glState === "opened" && mrs.length) {
    const approvals = await approvalsByIid(repoFullName, mrs.map((mr) => String(mr.iid))).catch(() => new Map());
    return mrs.map((mr) => mapMr(mr, approvals.get(String(mr.iid)) || null));
  }
  return mrs.map((mr) => mapMr(mr));
}

// Approvals de todas las MRs en UNA query GraphQL por proyecto. Antes era un GET /approvals por MR en cada
// poll: con 8 repos y ~95 MRs abiertas, ~100 peticiones/min solo para la lista (12k en 2 h).
// Devuelve la forma REST que consume mapReviews ({ approved, approved_by: [{ user }] }).
async function approvalsByIid(repoFullName, iids) {
  const data = await graphql(
    `query($path: ID!, $iids: [String!]) {
      project(fullPath: $path) { mergeRequests(iids: $iids, first: 100) { nodes { iid approved approvedBy { nodes { username avatarUrl } } } } }
    }`,
    { path: repoFullName, iids },
  );
  const { base } = settings();
  const absolute = (url) => (url?.startsWith("/") ? `${base}${url}` : url);
  return new Map((data.project?.mergeRequests?.nodes || []).map((n) => [n.iid, {
    approved: n.approved,
    approved_by: n.approvedBy.nodes.map((u) => ({ user: { username: u.username, avatar_url: absolute(u.avatarUrl) } })),
  }]));
}

async function searchPRs(repoFullNames, states) {
  const lists = await Promise.all(repoFullNames.map((r) => listPRs(r, states).catch(() => [])));
  return lists.flat().sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
}

// MR más reciente (cualquier estado) cuya rama origen es `branch`, o null. La usa el panel de sesiones.
async function mrForBranch(repoFullName, branch) {
  const [mr] = await api(
    "GET",
    `/projects/${proj(repoFullName)}/merge_requests?source_branch=${encodeURIComponent(branch)}&order_by=updated_at&per_page=1`,
  );
  return mr ? { iid: mr.iid, url: mr.web_url, state: mapState(mr.state) } : null;
}

// prDetail y prConversation se piden juntos (abrir el detalle y cada poll) y los dos necesitan la MR: la
// misma petición en vuelo se comparte en vez de pedirla dos veces. Solo 2 s, no es una caché.
const mrInFlight = new Map();
function mrOnce(repoFullName, number) {
  const key = `${repoFullName}!${number}`;
  if (!mrInFlight.has(key)) {
    mrInFlight.set(key, api("GET", `/projects/${proj(repoFullName)}/merge_requests/${number}`));
    setTimeout(() => mrInFlight.delete(key), 2000);
  }
  return mrInFlight.get(key);
}

async function prDetail(repoFullName, number) {
  const mr = await mrOnce(repoFullName, number);
  const approvals = await api(
    "GET",
    `/projects/${proj(repoFullName)}/merge_requests/${number}/approvals`,
  ).catch(() => null);
  const pr = mapMr(mr, approvals);
  pr.body = mr.description || "";
  pr.bodyHTML = await mdToSafeHtml(mr.description, repoFullName);
  return pr;
}

/** Merge SIEMPRE con merge commit (squash:false). Squash no existe en esta casa. */

async function mergePR(repoFullName, number, { deleteBranch, isCrossRepository }) {
  const removeSource = Boolean(deleteBranch) && !isCrossRepository;
  const result = await api("PUT", `/projects/${proj(repoFullName)}/merge_requests/${number}/merge`, {
    squash: false,
    should_remove_source_branch: removeSource,
  });
  return { merged: result.state === "merged", sha: result.merge_commit_sha, branchDeleted: removeSource };
}

/* ---------- histórico (grafo de commits) ---------- */

async function defaultBranch(repoFullName) {
  const project = await api("GET", `/projects/${proj(repoFullName)}`);
  return project.default_branch || "main";
}

async function branchHistories(repoFullName, branchSpecs) {
  const branches = [];
  const commitsByOid = new Map();
  for (const spec of branchSpecs) {
    const commits = await api(
      "GET",
      `/projects/${proj(repoFullName)}/repository/commits?ref_name=${encodeURIComponent(spec.name)}&per_page=${spec.depth}`,
    ).catch(() => []);
    if (!commits.length) continue;
    branches.push({ name: spec.name, headOid: commits[0].id });
    for (const c of commits) {
      if (commitsByOid.has(c.id)) continue;
      commitsByOid.set(c.id, {
        oid: c.id,
        abbreviatedOid: c.short_id,
        messageHeadline: c.title,
        committedDate: c.committed_date,
        author: { name: c.author_name, user: null },
        parents: { nodes: (c.parent_ids || []).map((oid) => ({ oid })) },
        associatedPullRequests: { nodes: [] },
      });
    }
  }
  return { branches, commits: [...commitsByOid.values()] };
}

/* ---------- diff + conversación ---------- */

function countDiff(diff) {
  let additions = 0;
  let deletions = 0;
  for (const line of (diff || "").split("\n")) {
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

async function prFiles(repoFullName, number) {
  const diffs = await apiAll(`/projects/${proj(repoFullName)}/merge_requests/${number}/diffs`);
  return diffs.map((d) => {
    const { additions, deletions } = countDiff(d.diff);
    return {
      filename: d.new_path,
      previousFilename: d.renamed_file ? d.old_path : null,
      status: d.new_file ? "added" : d.deleted_file ? "removed" : d.renamed_file ? "renamed" : "modified",
      additions,
      deletions,
      patch: d.diff || null,
    };
  });
}

async function prConversation(repoFullName, number) {
  const mr = await mrOnce(repoFullName, number);
  const [discussions, draftNotes] = await Promise.all([
    apiAll(`/projects/${proj(repoFullName)}/merge_requests/${number}/discussions`),
    // Borradores de review (draft notes, p. ej. los de la skill mr-review-gitlab): solo los ve el dueño
    // del token hasta publicarlos. Si la instancia no los soporta, sin ellos.
    apiAll(`/projects/${proj(repoFullName)}/merge_requests/${number}/draft_notes`).catch(() => []),
  ]);
  const comments = [];
  const reviewThreads = [];
  for (const d of discussions) {
    const notes = (d.notes || []).filter((n) => !n.system);
    if (!notes.length) continue;
    const positioned = notes[0].position;
    if (positioned) {
      const pos = notes[0].position;
      reviewThreads.push({
        // id propio (glthread:) para resolver/reabrir la discussion vía setThreadResolved.
        id: `glthread:${encodeURIComponent(repoFullName)}#${number}#${encodeURIComponent(d.id)}`,
        viewerCanResolve: true,
        viewerCanUnresolve: true,
        path: pos.new_path || pos.old_path,
        line: pos.new_line ?? pos.old_line,
        startLine: pos.line_range?.start?.new_line ?? null,
        isResolved: Boolean(notes[0].resolved),
        isOutdated: false,
        // databaseId = id de la DISCUSSION (lo que necesita el reply de GitLab).
        comments: {
          nodes: await Promise.all(notes.map(async (n) => ({
            databaseId: d.id,
            author: mapUser(n.author),
            bodyHTML: await mdToSafeHtml(n.body, repoFullName),
            createdAt: n.created_at,
          }))),
        },
      });
    } else {
      for (const n of notes) {
        comments.push({ author: mapUser(n.author), bodyHTML: await mdToSafeHtml(n.body, repoFullName), createdAt: n.created_at });
      }
    }
  }
  // isPendingDraft: el renderer los pinta aparte y sin responder/resolver. Sin fichero (position_type
  // "text", el resumen de la review) = comentario general.
  for (const dn of draftNotes) {
    // draftNoteId + body (markdown crudo) para editarlo desde el detalle.
    const comment = { databaseId: null, author: null, bodyHTML: await mdToSafeHtml(dn.note, repoFullName), createdAt: null, isPendingDraft: true, draftNoteId: dn.id, body: dn.note };
    const pos = dn.position;
    if (!pos?.new_path && !pos?.old_path) {
      comments.push(comment);
      continue;
    }
    reviewThreads.push({
      id: null,
      isPendingDraft: true,
      viewerCanResolve: false,
      viewerCanUnresolve: false,
      path: pos.new_path || pos.old_path,
      line: pos.new_line ?? pos.old_line,
      startLine: pos.line_range?.start?.new_line ?? null,
      isResolved: false,
      isOutdated: false,
      comments: { nodes: [comment] },
    });
  }
  return {
    headRefOid: mr.diff_refs?.head_sha || mr.sha,
    comments: { totalCount: comments.length, nodes: comments },
    reviewThreads: { nodes: reviewThreads },
    pendingDrafts: draftNotes.length,
  };
}

async function addIssueComment(repoFullName, number, body) {
  return api("POST", `/projects/${proj(repoFullName)}/merge_requests/${number}/notes`, { body });
}

/** Resuelve/reabre una discussion de la MR (equivalente GitLab del resolve thread de GitHub). */

async function setThreadResolved(threadId, resolved) {
  const m = /^glthread:([^#]+)#(\d+)#(.+)$/.exec(threadId || "");
  if (!m) throw new Error(`id de hilo GitLab no válido: ${threadId}`);
  return api("PUT", `/projects/${m[1]}/merge_requests/${m[2]}/discussions/${m[3]}`, { resolved });
}

/** Cambia el texto de un borrador de review (draft note). Sigue sin publicarse. */

async function updateDraftNote(repoFullName, number, draftNoteId, body) {
  const path = `/projects/${proj(repoFullName)}/merge_requests/${number}/draft_notes/${draftNoteId}`;
  // El PUT hace `update!(note:, position: params[:position])`: sin position, GitLab la BORRA y el
  // borrador se sale de su línea (pasa a comentario general). Se reenvía la que tiene, sin nulos.
  const { position } = await api("GET", path);
  const anchored = position?.new_path || position?.old_path;
  const keys = ["base_sha", "start_sha", "head_sha", "position_type", "new_path", "new_line", "old_path", "old_line", "line_range"];
  const kept = anchored ? Object.fromEntries(keys.filter((k) => position[k] != null).map((k) => [k, position[k]])) : undefined;
  return api("PUT", path, { note: body, position: kept });
}

/** Borra un borrador de review (draft note). GitLab no tiene papelera: no se puede deshacer. */

async function deleteDraftNote(repoFullName, number, draftNoteId) {
  return api("DELETE", `/projects/${proj(repoFullName)}/merge_requests/${number}/draft_notes/${draftNoteId}`);
}

/** Publica de golpe TODOS tus borradores de review de la MR (bulk_publish). Irreversible: el equipo los ve. */

async function publishDraftNotes(repoFullName, number) {
  return api("POST", `/projects/${proj(repoFullName)}/merge_requests/${number}/draft_notes/bulk_publish`);
}

async function diffRefs(repoFullName, number) {
  const mr = await api("GET", `/projects/${proj(repoFullName)}/merge_requests/${number}`);
  return mr.diff_refs || {};
}

function buildPosition(refs, { path, side, line }) {
  const position = {
    position_type: "text",
    base_sha: refs.base_sha,
    head_sha: refs.head_sha,
    start_sha: refs.start_sha,
    new_path: path,
    old_path: path,
  };
  if (side === "LEFT") position.old_line = line;
  else position.new_line = line;
  return position;
}

async function addInlineComment(repoFullName, number, { body, path, side, line }) {
  const refs = await diffRefs(repoFullName, number);
  return api("POST", `/projects/${proj(repoFullName)}/merge_requests/${number}/discussions`, {
    body,
    position: buildPosition(refs, { path, side, line }),
  });
}

async function replyToThread(repoFullName, number, discussionId, body) {
  return api("POST", `/projects/${proj(repoFullName)}/merge_requests/${number}/discussions/${discussionId}/notes`, {
    body,
  });
}

/**
 * Publica de golpe todos los borradores. GitLab no tiene "review batch" como
 * GitHub: emitimos las notas inline (discussions) + nota general + veredicto.
 * APPROVE -> /approve. COMMENT -> solo notas. REQUEST_CHANGES -> nota (caveat).
 */

async function submitReview(repoFullName, number, { event, body, comments }) {
  const base = `/projects/${proj(repoFullName)}/merge_requests/${number}`;
  if (comments?.length) {
    const refs = await diffRefs(repoFullName, number);
    for (const c of comments) {
      await api("POST", `${base}/discussions`, {
        body: c.body,
        position: buildPosition(refs, { path: c.path, side: c.side, line: c.line }),
      });
    }
  }
  if (body) await api("POST", `${base}/notes`, { body });
  if (event === "APPROVE") await api("POST", `${base}/approve`);
  if (event === "REQUEST_CHANGES" && !body) {
    await api("POST", `${base}/notes`, { body: "Se solicitan cambios." });
  }
  return { submitted: true };
}

/* ---------- acciones sobre el grafo ---------- */

async function createBranch(repoFullName, branchName, sha) {
  return api("POST", `/projects/${proj(repoFullName)}/repository/branches`, { branch: branchName, ref: sha });
}

/**
 * GitLab no tiene force-update de ref (a diferencia del PATCH atómico de GitHub).
 * Lo simulamos con borrar+recrear, que NO es atómico: si el POST falla tras el
 * DELETE, la rama queda borrada. Para minimizar el riesgo verificamos que el SHA
 * destino existe ANTES de borrar, y si la recreación falla informamos del SHA
 * para poder recrearla a mano.
 */

async function forceUpdateBranch(repoFullName, branchName, sha) {
  // Falla pronto (sin tocar la rama) si el SHA no existe.
  await api("GET", `/projects/${proj(repoFullName)}/repository/commits/${encodeURIComponent(sha)}`);
  await api("DELETE", `/projects/${proj(repoFullName)}/repository/branches/${encodeURIComponent(branchName)}`);
  try {
    return await api("POST", `/projects/${proj(repoFullName)}/repository/branches`, { branch: branchName, ref: sha });
  } catch (err) {
    throw new Error(`Rama "${branchName}" borrada pero no se pudo recrear en ${sha}: ${err.message}. Recréala a mano.`);
  }
}

/**
 * Cherry-pick del contenido de una MR (el merge commit) sobre otra rama.
 * GitLab acepta el SHA del merge commit y replica el rango completo de la MR,
 * igual que el botón "Cherry-pick" de la UI de la MR.
 * Con dryRun no escribe: sirve para anticipar conflictos antes de ofrecerlo.
 * No lanza: devuelve {branch, ok, error?} para poder reportar por-rama (no atómico entre N ramas).
 */

async function cherryPick(repoFullName, sha, branch, { dryRun = false } = {}) {
  const body = { branch };
  if (dryRun) body.dry_run = true;
  try {
    const res = await api("POST", `/projects/${proj(repoFullName)}/repository/commits/${encodeURIComponent(sha)}/cherry_pick`, body);
    return { branch, ok: true, sha: res && res.id };
  } catch (err) {
    return { branch, ok: false, error: String(err.message || err) };
  }
}

// Commits PROPIOS de la MR (los de la pestaña Commits/Changes), del más viejo al más nuevo.
// El cherry-pick replica estos, NO el merge commit: el merge commit arrastra la resolución
// del merge y commits ajenos a la rama destino → "commits fantasma". Estos son lo exclusivo de la MR.

async function mrCommits(repoFullName, number) {
  const commits = await apiAll(`/projects/${proj(repoFullName)}/merge_requests/${number}/commits`);
  return commits.map((c) => ({ sha: c.id, shortSha: c.short_id, title: c.title })).reverse();
}

/* ---------- releases (generar release branches rb/<version>) ---------- */

// Valores por defecto de la generación de release branches. Los PROYECTOS ya NO se hardcodean:
// el renderer los saca del grupo (groupProjects). Aquí solo van rama origen, prefijo y la config
// de Ouicare (AppDate del Web.config), que es específica y no derivable del listado de proyectos.

async function revertPullRequest(encodedId) {
  const { repo, iid } = decodeId(encodedId);
  const mr = await api("GET", `/projects/${proj(repo)}/merge_requests/${iid}`);
  const sha = mr.merge_commit_sha || mr.sha;
  const commit = await api("POST", `/projects/${proj(repo)}/repository/commits/${sha}/revert`, {
    branch: mr.target_branch,
  });
  return { number: null, url: commit.web_url };
}

/** Alterna entre borrador y listo vía prefijo "Draft: " en el título. */

async function setPrDraft(encodedId, toDraft) {
  const { repo, iid } = decodeId(encodedId);
  const mr = await api("GET", `/projects/${proj(repo)}/merge_requests/${iid}`);
  const stripped = mr.title.replace(/^(\[?draft\]?:?\s*|\[?wip\]?:?\s*)/i, "");
  const title = toDraft ? `Draft: ${stripped}` : stripped;
  const updated = await api("PUT", `/projects/${proj(repo)}/merge_requests/${iid}`, { title });
  return { number: iid, isDraft: Boolean(updated.draft || updated.work_in_progress) };
}

/** El renderer pasa repo+number; devolvemos el id codificado que usan las mutaciones. */

async function prNodeId(repoFullName, number) {
  return encodeId(repoFullName, number);
}

/* ---------- milestones (vista de tareas por persona) ---------- */

// Grupo del que leer milestones e issues. Si no hay uno explícito en config,
// se deriva del primer segmento del primer repo (group/sub/project -> group).

async function createMergeRequest(repoFullName, { sourceBranch, targetBranch, title, description, removeSourceBranch = false }) {
  const mr = await api("POST", `/projects/${proj(repoFullName)}/merge_requests`, {
    source_branch: sourceBranch,
    target_branch: targetBranch,
    title,
    description: description || "",
    squash: false,
    remove_source_branch: Boolean(removeSourceBranch),
  });
  return { number: mr.iid, projectPath: repoFullName, url: mr.web_url, title: mr.title };
}

// Crea una "Epic": en esta instancia las epics son issues del proyecto `${group}/epics`. Devuelve la
// misma forma mínima que createIssue (iid, projectPath, url, title).

module.exports = {
  GL_STATE,
  addInlineComment,
  addIssueComment,
  branchHistories,
  buildPosition,
  cherryPick,
  countDiff,
  createBranch,
  createMergeRequest,
  defaultBranch,
  deleteDraftNote,
  diffRefs,
  forceUpdateBranch,
  listPRs,
  mapLabels,
  mapMergeStatus,
  mapMr,
  mapReviews,
  mapState,
  mergePR,
  mrCommits,
  mrForBranch,
  prConversation,
  prDetail,
  prFiles,
  prNodeId,
  projectPathFromRefs,
  publishDraftNotes,
  replyToThread,
  revertPullRequest,
  searchPRs,
  setPrDraft,
  setThreadResolved,
  submitReview,
  updateDraftNote,
};
