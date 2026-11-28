(() => {
  let progressTimer = null;
  let selectedFile = null;
  let destDir = null; // null = default ZIP-download mode
  let currentJobId = null;
  let lastPlaylistCsv = null;
  let lastPlaylistName = "playlist";

  const qualities = { csv: "0", direct: "0", playlist: "0" };

  // -- destination folder bar --
  const destPath = document.getElementById("destPath");
  const chooseDestBtn = document.getElementById("chooseDestBtn");
  const clearDestBtn = document.getElementById("clearDestBtn");

  function renderDest() {
    if (destDir) {
      destPath.textContent = destDir;
      clearDestBtn.classList.remove("hidden");
    } else {
      destPath.textContent = "Default — build a ZIP to download in the browser";
      clearDestBtn.classList.add("hidden");
    }
  }

  chooseDestBtn.addEventListener("click", async () => {
    if (!window.yuki) {
      logLine("Folder picking is only available in the desktop app.", "warn");
      return;
    }
    const chosen = await window.yuki.pickFolder();
    if (chosen) {
      destDir = chosen;
      renderDest();
    }
  });

  clearDestBtn.addEventListener("click", () => {
    destDir = null;
    renderDest();
  });

  // -- tabs --
  const tabs = document.getElementById("tabs");
  tabs.addEventListener("click", (e) => {
    const btn = e.target.closest(".tab-btn");
    if (!btn) return;
    tabs.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    const name = btn.dataset.tab;
    document.querySelectorAll(".tab-panel").forEach((p) => {
      p.classList.toggle("active", p.dataset.tabPanel === name);
    });
  });

  // -- shared quality segmented controls (one per tab) --
  document.querySelectorAll(".segmented[data-quality-group]").forEach((seg) => {
    const group = seg.dataset.qualityGroup;
    seg.addEventListener("click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      seg.querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      qualities[group] = btn.dataset.value;
    });
  });

  // -- CSV tab elements --
  const dropzone = document.getElementById("dropzone");
  const fileInput = document.getElementById("csvFile");
  const fileChosen = document.getElementById("fileChosen");
  const startBtn = document.getElementById("startBtn");

  // -- direct download tab --
  const directUrl = document.getElementById("directUrl");
  const directBtn = document.getElementById("directBtn");

  // -- playlist tab --
  const playlistUrl = document.getElementById("playlistUrl");
  const fetchPlaylistBtn = document.getElementById("fetchPlaylistBtn");
  const playlistPreview = document.getElementById("playlistPreview");
  const playlistSummary = document.getElementById("playlistSummary");
  const playlistNote = document.getElementById("playlistNote");
  const savePlaylistCsvBtn = document.getElementById("savePlaylistCsvBtn");
  const startPlaylistDownloadBtn = document.getElementById("startPlaylistDownloadBtn");

  // -- progress / result --
  const progressCard = document.getElementById("progressCard");
  const progressStage = document.getElementById("progressStage");
  const progressStats = document.getElementById("progressStats");
  const progressFill = document.getElementById("progressFill");
  const progressSub = document.getElementById("progressSub");
  const pauseBtn = document.getElementById("pauseBtn");
  const resumeBtn = document.getElementById("resumeBtn");

  const resultCard = document.getElementById("resultCard");
  const resultSummary = document.getElementById("resultSummary");
  const logBox = document.getElementById("logBox");

  // -- review panel --
  const reviewCard = document.getElementById("reviewCard");
  const reviewList = document.getElementById("reviewList");
  const reviewRemaining = document.getElementById("reviewRemaining");
  const finishReviewBtn = document.getElementById("finishReviewBtn");

  // -- credits modal --
  const creditsLink = document.getElementById("creditsLink");
  const creditsModal = document.getElementById("creditsModal");
  const closeCreditsBtn = document.getElementById("closeCreditsBtn");
  creditsLink.addEventListener("click", (e) => {
    e.preventDefault();
    creditsModal.classList.remove("hidden");
  });
  closeCreditsBtn.addEventListener("click", () => creditsModal.classList.add("hidden"));
  creditsModal.addEventListener("click", (e) => {
    if (e.target === creditsModal) creditsModal.classList.add("hidden");
  });

  function formatBytes(bytes) {
    if (!bytes) return "0 MB";
    if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(1) + " GB";
    return Math.round(bytes / 1024 ** 2) + " MB";
  }

  function logLine(msg, cls = "info") {
    const div = document.createElement("div");
    div.className = "log-line " + cls;
    div.textContent = msg;
    logBox.appendChild(div);
    logBox.scrollTop = logBox.scrollHeight;
  }

  function classifyFailure(text) {
    if (text.includes("possible wrong audio")) return "warn";
    if (text.includes("no YouTube match") || text.includes("no title/artist") || text.includes("no MP3 produced")) return "skip";
    return "warn";
  }

  function setAllStartButtonsDisabled(disabled) {
    startBtn.disabled = disabled || !selectedFile;
    directBtn.disabled = disabled;
    startPlaylistDownloadBtn.disabled = disabled;
  }

  // --- CSV file selection ---
  function chooseFile(file) {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".csv")) {
      logLine("Please choose a .csv file.", "warn");
      return;
    }
    selectedFile = file;
    fileChosen.textContent = `Selected: ${file.name}`;
    fileChosen.classList.remove("hidden");
    startBtn.disabled = false;
  }

  dropzone.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => chooseFile(fileInput.files[0]));

  ["dragenter", "dragover"].forEach((evt) =>
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropzone.classList.add("drag-over");
    })
  );
  ["dragleave", "drop"].forEach((evt) =>
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropzone.classList.remove("drag-over");
    })
  );
  dropzone.addEventListener("drop", (e) => {
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    chooseFile(file);
  });

  // --- progress UI ---
  function setProgress(done, total, stage) {
    progressStage.textContent = stage;
    if (!total) {
      progressFill.style.width = "0%";
      progressStats.textContent = "";
      return;
    }
    const pct = Math.round((done / total) * 100);
    progressFill.style.width = pct + "%";
    progressStats.textContent = `${done} / ${total} (${pct}%)`;
  }

  function stopPolling() {
    clearInterval(progressTimer);
    progressTimer = null;
    currentJobId = null;
    pauseBtn.classList.add("hidden");
    resumeBtn.classList.add("hidden");
  }

  pauseBtn.addEventListener("click", async () => {
    if (!currentJobId) return;
    await fetch(`/jobs/${encodeURIComponent(currentJobId)}/pause`, { method: "POST" });
    pauseBtn.classList.add("hidden");
    resumeBtn.classList.remove("hidden");
  });

  resumeBtn.addEventListener("click", async () => {
    if (!currentJobId) return;
    await fetch(`/jobs/${encodeURIComponent(currentJobId)}/resume`, { method: "POST" });
    resumeBtn.classList.add("hidden");
    pauseBtn.classList.remove("hidden");
  });

  async function pollJob(jobId) {
    let job;
    try {
      const res = await fetch("/progress?job=" + encodeURIComponent(jobId));
      if (!res.ok) {
        stopPolling();
        progressCard.classList.add("hidden");
        logLine("Lost track of the job on the server. Please try again.", "warn");
        setAllStartButtonsDisabled(false);
        return;
      }
      job = await res.json();
    } catch (e) {
      return; // transient blip, retry next tick
    }

    setProgress(job.done, job.total, job.paused ? "Paused" : "Downloading…");
    const verb = job.savedTo ? "saved" : "ready";
    progressSub.textContent = `${job.downloaded} track${job.downloaded === 1 ? "" : "s"} ${verb} so far`;

    if (job.status === "review") {
      clearInterval(progressTimer);
      progressTimer = null;
      pauseBtn.classList.add("hidden");
      resumeBtn.classList.add("hidden");
      progressCard.classList.add("hidden");
      enterReview(jobId);
      return;
    }

    if (job.status === "running") {
      if (!job.paused) {
        pauseBtn.classList.remove("hidden");
        resumeBtn.classList.add("hidden");
      }
      return;
    }

    stopPolling();
    progressCard.classList.add("hidden");
    setAllStartButtonsDisabled(false);

    if (job.status === "error") {
      resultCard.classList.remove("hidden");
      resultSummary.innerHTML = `<span class="stat"><span class="dot dot-warn"></span>${job.error || "Server error."}</span>`;
      job.failures.forEach((f) => logLine(f, classifyFailure(f)));
      return;
    }

    // status === "ready"
    resultCard.classList.remove("hidden");
    const flagged = job.failures.filter((f) => f.includes("possible wrong audio")).length;
    resultSummary.innerHTML = `
      <span class="stat"><span class="dot dot-ok"></span>${job.downloaded} of ${job.total} downloaded</span>
      ${job.savedTo
        ? `<span class="stat"><span class="dot dot-skip"></span>saved to ${job.savedTo}</span>`
        : `<span class="stat"><span class="dot dot-skip"></span>${formatBytes(job.zipBytes)}</span>`}
      ${flagged ? `<span class="stat"><span class="dot dot-warn"></span>${flagged} flagged for review</span>` : ""}
    `;
    job.failures.forEach((f) => logLine(f, classifyFailure(f)));

    if (job.savedTo) {
      logLine(`Saved straight to ${job.savedTo} — nothing more to do.`, "ok");
    } else {
      logLine("Saving ZIP — check your downloads.", "ok");
      window.location.href = "/download/" + encodeURIComponent(job.id);
    }
  }

  function beginTracking(jobId, stageLabel, subLabel) {
    logBox.innerHTML = "";
    resultCard.classList.add("hidden");
    reviewCard.classList.add("hidden");
    progressCard.classList.remove("hidden");
    setProgress(0, 0, stageLabel);
    progressSub.textContent = subLabel;
    setAllStartButtonsDisabled(true);
    currentJobId = jobId;
    progressTimer = setInterval(() => pollJob(jobId), 1000);
  }

  // --- Review panel: play back + approve/reject flagged tracks ---
  async function enterReview(jobId) {
    reviewList.innerHTML = "";
    finishReviewBtn.disabled = true;
    reviewCard.classList.remove("hidden");

    let body;
    try {
      const res = await fetch(`/jobs/${encodeURIComponent(jobId)}/review`);
      body = await res.json();
    } catch (e) {
      logLine("Could not load the review list. Try again.", "warn");
      return;
    }

    const items = body.items || [];
    reviewRemaining.textContent = `${items.length} track${items.length === 1 ? "" : "s"} need a decision`;
    finishReviewBtn.disabled = items.length > 0;

    items.forEach((item) => renderReviewItem(jobId, item));

    if (!items.length) {
      reviewRemaining.textContent = "Nothing to review";
    }
  }

  function renderReviewItem(jobId, item) {
    const div = document.createElement("div");
    div.className = "review-item";
    div.dataset.file = item.file;
    div.innerHTML = `
      <div class="review-item-head">
        <span class="review-item-title">${escapeHtml(item.title)}</span>
        <span class="review-item-meta">${escapeHtml(item.artist)}${item.album ? " — " + escapeHtml(item.album) : ""}</span>
      </div>
      <p class="review-item-reason">⚠ ${escapeHtml(item.reason)}</p>
      <div class="review-item-controls">
        <audio controls preload="none" src="${item.audioUrl}"></audio>
        <button class="review-approve-btn" type="button">Approve</button>
        <button class="review-reject-btn" type="button">Reject</button>
      </div>
    `;

    const resolve = async (approved) => {
      div.querySelectorAll("button").forEach((b) => (b.disabled = true));
      try {
        const res = await fetch(
          `/jobs/${encodeURIComponent(jobId)}/review/${encodeURIComponent(item.file)}/decide`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ approved }),
          }
        );
        const out = await res.json();
        if (!res.ok) throw new Error(out?.error || "Server error.");

        div.classList.add("resolved");
        setTimeout(() => div.remove(), 260);
        reviewRemaining.textContent = out.remaining
          ? `${out.remaining} track${out.remaining === 1 ? "" : "s"} need a decision`
          : "All reviewed — ready to finish";
        finishReviewBtn.disabled = out.remaining > 0;
      } catch (e) {
        logLine(`Could not record that decision: ${e.message}`, "warn");
        div.querySelectorAll("button").forEach((b) => (b.disabled = false));
      }
    };

    div.querySelector(".review-approve-btn").addEventListener("click", () => resolve(true));
    div.querySelector(".review-reject-btn").addEventListener("click", () => resolve(false));
    reviewList.appendChild(div);
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }

  finishReviewBtn.addEventListener("click", async () => {
    if (!currentJobId) return;
    finishReviewBtn.disabled = true;

    let body;
    try {
      const res = await fetch(`/jobs/${encodeURIComponent(currentJobId)}/finish-review`, { method: "POST" });
      body = await res.json();
      if (!res.ok) throw new Error(body?.error || "Server error.");
    } catch (e) {
      logLine(`Could not finish the job: ${e.message}`, "warn");
      finishReviewBtn.disabled = false;
      return;
    }

    reviewCard.classList.add("hidden");
    progressCard.classList.remove("hidden");
    setProgress(0, 0, "Finishing…");
    progressSub.textContent = "Wrapping up the approved tracks…";
    progressTimer = setInterval(() => pollJob(currentJobId), 1000);
  });

  // --- Tab 1: CSV upload ---
  async function startConversion() {
    if (!selectedFile) return;
    if (progressTimer) {
      logLine("A run is already in progress.", "warn");
      return;
    }

    const formData = new FormData();
    formData.append("csv", selectedFile);
    formData.append("quality", qualities.csv);
    if (destDir) formData.append("destDir", destDir);

    logBox.innerHTML = "";
    resultCard.classList.add("hidden");
    reviewCard.classList.add("hidden");
    progressCard.classList.remove("hidden");
    setProgress(0, 0, "Uploading…");
    progressSub.textContent = "Reading your CSV…";
    setAllStartButtonsDisabled(true);

    let response;
    try {
      response = await fetch("/upload", { method: "POST", body: formData });
    } catch (e) {
      progressCard.classList.add("hidden");
      setAllStartButtonsDisabled(false);
      logLine("Could not reach the local server. Try restarting the app.", "warn");
      resultCard.classList.remove("hidden");
      return;
    }

    let body = null;
    try {
      body = await response.json();
    } catch (e) {
      /* non-JSON */
    }

    if (!response.ok || !body?.jobId) {
      progressCard.classList.add("hidden");
      setAllStartButtonsDisabled(false);
      resultCard.classList.remove("hidden");
      logLine(body?.error || "Server error.", "warn");
      return;
    }

    currentJobId = body.jobId;
    progressTimer = setInterval(() => pollJob(body.jobId), 1000);
  }

  startBtn.addEventListener("click", startConversion);

  // --- Tab 2: direct downloader ---
  async function startDirectDownload() {
    const url = directUrl.value.trim();
    if (!url) {
      logLine("Paste a YouTube link first.", "warn");
      return;
    }
    if (progressTimer) {
      logLine("A run is already in progress.", "warn");
      return;
    }

    let response;
    try {
      response = await fetch("/direct-download", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, quality: qualities.direct, destDir: destDir || undefined }),
      });
    } catch (e) {
      logLine("Could not reach the local server.", "warn");
      return;
    }

    let body = null;
    try {
      body = await response.json();
    } catch (e) {}

    if (!response.ok || !body?.jobId) {
      resultCard.classList.remove("hidden");
      logLine(body?.error || "Server error.", "warn");
      return;
    }

    beginTracking(body.jobId, "Downloading…", "No verification — grabbing the link as-is…");
  }

  directBtn.addEventListener("click", startDirectDownload);

  // --- Tab 3: playlist link -> CSV ---
  async function fetchPlaylist() {
    const url = playlistUrl.value.trim();
    if (!url) {
      logLine("Paste a playlist link first.", "warn");
      return;
    }

    fetchPlaylistBtn.disabled = true;
    fetchPlaylistBtn.textContent = "Fetching…";
    playlistPreview.classList.add("hidden");

    let response, body;
    try {
      response = await fetch("/playlist-to-csv", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      body = await response.json();
    } catch (e) {
      logLine("Could not reach the local server.", "warn");
      fetchPlaylistBtn.disabled = false;
      fetchPlaylistBtn.textContent = "Fetch Track List";
      return;
    }

    fetchPlaylistBtn.disabled = false;
    fetchPlaylistBtn.textContent = "Fetch Track List";

    if (!response.ok || !body?.csv) {
      resultCard.classList.remove("hidden");
      logBox.innerHTML = "";
      logLine(body?.error || "Could not read that playlist.", "warn");
      return;
    }

    lastPlaylistCsv = body.csv;
    lastPlaylistName = (body.name || "playlist").replace(/[\\/:*?"<>|]/g, "_");
    const trackCount = body.csv.trim().split(/\r\n/).length - 1;
    playlistSummary.textContent = `${trackCount} track${trackCount === 1 ? "" : "s"} found in "${body.name || "playlist"}"`;
    if (body.note) {
      playlistNote.textContent = body.note;
      playlistNote.classList.remove("hidden");
    } else {
      playlistNote.classList.add("hidden");
    }
    playlistPreview.classList.remove("hidden");
  }

  fetchPlaylistBtn.addEventListener("click", fetchPlaylist);

  savePlaylistCsvBtn.addEventListener("click", async () => {
    if (!lastPlaylistCsv) return;
    if (window.yuki) {
      const saved = await window.yuki.saveCsv(`${lastPlaylistName}.csv`, lastPlaylistCsv);
      if (saved) logLine(`Saved CSV to ${saved}`, "ok");
      return;
    }
    // plain browser fallback
    const blob = new Blob([lastPlaylistCsv], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${lastPlaylistName}.csv`;
    a.click();
  });

  startPlaylistDownloadBtn.addEventListener("click", async () => {
    if (!lastPlaylistCsv) return;
    if (progressTimer) {
      logLine("A run is already in progress.", "warn");
      return;
    }

    const blob = new Blob([lastPlaylistCsv], { type: "text/csv" });
    const formData = new FormData();
    formData.append("csv", blob, `${lastPlaylistName}.csv`);
    formData.append("quality", qualities.playlist);
    if (destDir) formData.append("destDir", destDir);

    let response, body;
    try {
      response = await fetch("/upload", { method: "POST", body: formData });
      body = await response.json();
    } catch (e) {
      logLine("Could not reach the local server.", "warn");
      return;
    }

    if (!response.ok || !body?.jobId) {
      resultCard.classList.remove("hidden");
      logLine(body?.error || "Server error.", "warn");
      return;
    }

    beginTracking(body.jobId, "Downloading…", "Converting the playlist you just fetched…");
  });

  renderDest();
})();
