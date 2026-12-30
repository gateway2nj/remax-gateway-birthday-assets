/**
 * GitHub Actions publisher for scheduled Instagram birthday posts.
 *
 * Runs on GitHub's servers from the daily cron in
 * .github/workflows/publish-instagram.yml. It reads instagram/queue.json,
 * publishes posts that are due (within a six hour window), records the result
 * back into the queue, and removes the temporary public JPEG.
 *
 * Secrets used:
 *   META_ACCESS_TOKEN  Meta system-user token (system user owns the app)
 *   GITHUB_TOKEN       automatic Actions token with contents: write
 */
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const GRAPH = "https://graph.facebook.com/v27.0";
const QUEUE_FILE = "instagram/queue.json";
const WINDOW_MS = 6 * 60 * 60 * 1000;
const REPO = process.env.GITHUB_REPOSITORY;
const BRANCH = process.env.GITHUB_REF_NAME || "main";
const ONLY_POST = String(process.env.POST_ID || "").trim();
const CHECK_ONLY = String(process.env.CHECK_ONLY || "").toLowerCase() === "true" || process.env.CHECK_ONLY === "1";
const META = String(process.env.META_ACCESS_TOKEN || "").trim();

const log = (...args) => console.log(`[instagram-publisher]`, ...args);
function fail(message) { throw new Error(message); }

if (!META) fail("META_ACCESS_TOKEN secret is missing.");
if (!REPO || !REPO.includes("/")) fail("GITHUB_REPOSITORY is missing or invalid.");

const queue = JSON.parse(fs.readFileSync(QUEUE_FILE, "utf8"));
const posts = Array.isArray(queue.posts) ? queue.posts : [];
const now = Date.now();
const errors = [];
const changedIds = [];
const removedImages = [];
let pageTokenCache = null;

async function graph(pathAndQuery, { method = "GET", token, form } = {}) {
  const url = pathAndQuery.startsWith("http") ? pathAndQuery : `${GRAPH}/${pathAndQuery}`;
  const res = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
    },
    body: form ? new URLSearchParams(form) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { ok: res.ok, status: res.status, data };
}

async function pageToken() {
  if (pageTokenCache) return pageTokenCache;
  const r = await graph(`me/accounts?fields=id,name,access_token&limit=100`, { token: META });
  if (!r.ok) fail(`Could not load Page accounts (${r.status}): ${JSON.stringify(r.data).slice(0, 500)}`);
  const page = (r.data.data || []).find((p) => p.id === queue.pageId);
  if (!page?.access_token) fail("Page access token was not returned for the configured Page.");
  pageTokenCache = page.access_token;
  return pageTokenCache;
}

async function findRecentPublication(post, dueMs) {
  const token = await pageToken();
  const r = await graph(`${queue.instagramUserId}/media?fields=id,caption,timestamp,permalink&limit=25`, { token });
  if (!r.ok) return null;
  const since = dueMs / 1000 - 300;
  return (r.data.data || []).find((m) => {
    if (m.caption !== post.caption) return false;
    const ts = Date.parse(m.timestamp);
    return Number.isFinite(ts) && ts / 1000 >= since && ts <= now / 1000 + 300;
  }) || null;
}

async function createContainer(post) {
  const token = await pageToken();
  const imageUrl = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/${post.imagePath}`;
  const r = await graph(`${queue.instagramUserId}/media`, {
    method: "POST",
    token,
    form: { image_url: imageUrl, caption: post.caption },
  });
  if (!r.ok || !r.data?.id) fail(`Container creation failed (${r.status}): ${JSON.stringify(r.data).slice(0, 600)}`);
  return r.data.id;
}

async function waitForContainer(id) {
  const token = await pageToken();
  for (let i = 0; i < 30; i++) {
    const r = await graph(`${id}?fields=status_code,status`, { token });
    if (!r.ok) fail(`Container status check failed (${r.status}): ${JSON.stringify(r.data).slice(0, 500)}`);
    const code = String(r.data.status_code || "").toUpperCase();
    if (code === "FINISHED" || code === "PUBLISHED") return code;
    if (code === "ERROR" || code === "EXPIRED") fail(`Container is ${code}`);
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  fail("Container was not ready within 90 seconds.");
}

async function publishContainer(id) {
  const token = await pageToken();
  const r = await graph(`${queue.instagramUserId}/media_publish`, {
    method: "POST",
    token,
    form: { creation_id: id },
  });
  if (!r.ok || !r.data?.id) fail(`Publish failed (${r.status}): ${JSON.stringify(r.data).slice(0, 600)}`);
  return r.data.id;
}

async function publishPost(post, dueMs) {
  // Recover safely if a previous run published but was interrupted before it
  // could commit the status change back to the repository.
  const existing = await findRecentPublication(post, dueMs);
  if (existing) {
    post.status = "published";
    post.mediaId = existing.id;
    post.publishedAt = existing.timestamp;
    post.note = "Recovered existing recent Instagram post after an interrupted run.";
    log(`Recovered already-published post ${post.id}: ${existing.id}`);
    return;
  }
  const imagePath = post.imagePath;
  if (!imagePath || !fs.existsSync(imagePath)) fail(`Image not found in repo: ${imagePath}`);
  const container = await createContainer(post);
  log(`Created container ${container} for ${post.id}`);
  const status = await waitForContainer(container);
  log(`Container ${container} is ${status}`);
  const mediaId = await publishContainer(container);
  post.status = "published";
  post.mediaId = mediaId;
  post.publishedAt = new Date().toISOString();
  post.containerId = container;
  log(`Published ${post.id} to Instagram: ${mediaId}`);
}

function pruneImages() {
  for (const post of posts) {
    if (post.status !== "published" || post.imageRemoved) continue;
    if (!post.imagePath || !post.imagePath.startsWith("instagram/")) continue;
    const stillNeeded = posts.some((other) => other !== post && other.imagePath === post.imagePath && other.status !== "published");
    if (stillNeeded) continue;
    if (fs.existsSync(post.imagePath)) {
      fs.rmSync(post.imagePath);
      removedImages.push(post.imagePath);
    }
    post.imageRemoved = true;
  }
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function commitAndPush(processedIds) {
  fs.writeFileSync(QUEUE_FILE, JSON.stringify(queue, null, 2) + "\n", "utf8");
  git(["config", "user.name", "github-actions[bot]"]);
  git(["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"]);
  git(["add", "-A", "instagram"]);
  if (!git(["status", "--porcelain"]).trim()) return;
  git(["commit", "-m", `Update Instagram birthday queue (${processedIds.join(", ")})`]);
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      git(["push", "origin", `HEAD:${BRANCH}`]);
      return;
    } catch (err) {
      lastError = err;
      log(`git push attempt ${attempt} failed; rebasing and retrying`);
      try { git(["pull", "--rebase", "origin", BRANCH]); } catch (rebaseErr) { lastError = rebaseErr; break; }
    }
  }
  fail(`Could not push queue update: ${lastError?.stderr || lastError?.message || "unknown error"}`);
}

async function main() {
  log("Run started:", { repo: REPO, branch: BRANCH, queuePosts: posts.length, only: ONLY_POST || null, now: new Date(now).toISOString() });
  if (ONLY_POST && !posts.some((p) => p.id === ONLY_POST)) {
    log("Requested post ID is not in the queue; nothing to do.");
    return;
  }

  if (CHECK_ONLY) {
    const token = await pageToken();
    log("Meta system-user token accepted; a Page token was issued.");
    const ig = await graph(`${queue.instagramUserId}?fields=id,username`, { token });
    if (!ig.ok || !ig.data?.id) fail(`Instagram account check failed (${ig.status}): ${JSON.stringify(ig.data).slice(0, 400)}`);
    log("Instagram account reachable:", { id: ig.data.id, username: ig.data.username });
    for (const post of posts.filter((p) => p.status === "pending")) {
      const imageUrl = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/${post.imagePath}`;
      const res = await fetch(imageUrl);
      const type = res.headers.get("content-type") || "";
      if (!res.ok || !type.startsWith("image/")) fail(`Image check failed for ${post.id}: HTTP ${res.status} ${type}`);
      log("Public JPEG is reachable:", { post: post.id, url: imageUrl, type });
    }
    log("Check passed. Nothing was published and no queue changes were made.");
    return;
  }

  for (const post of posts) {
    if (post.status !== "pending") continue;
    if (ONLY_POST && post.id !== ONLY_POST) continue;
    const dueMs = Date.parse(post.publishAt);
    if (!Number.isFinite(dueMs)) {
      errors.push(`${post.id}: invalid publishAt value`);
      continue;
    }
    if (now < dueMs) {
      log(`${post.id} is not due yet: ${new Date(dueMs).toISOString()}`);
      continue;
    }
    if (now - dueMs > WINDOW_MS) {
      post.status = "held";
      post.heldAt = new Date().toISOString();
      post.note = "Missed the automatic publish window; needs manual review.";
      changedIds.push(post.id);
      errors.push(`${post.id}: missed the publish window and was held for manual review`);
      continue;
    }
    try {
      await publishPost(post, dueMs);
      changedIds.push(post.id);
    } catch (err) {
      errors.push(`${post.id}: ${err.message}`);
      log(`ERROR publishing ${post.id}: ${err.message}`);
    }
  }

  if (changedIds.length) {
    pruneImages();
    commitAndPush(changedIds);
    log("Queue updated and pushed.", { changedIds, removedImages });
  } else {
    log("No queue changes to commit.");
  }
  if (errors.length) fail(`Completed with errors:\n${errors.join("\n")}`);
  log("Run complete.");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(`[instagram-publisher] ERROR: ${err.message}`);
    process.exit(1);
  });
