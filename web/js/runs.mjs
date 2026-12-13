const prefix = "vernier:run:v1:";

export function compareRuns(first, latest) {
  const a = first.auditSummary, b = latest.auditSummary;
  if (!a.ipcSource || a.ipcSource !== b.ipcSource || first.slaLimitUs !== latest.slaLimitUs)
    return "Different timing sources or limits. Review separately.";
  if (![first, latest].every(p => p.ipcStats.samples > 0 && Number.isFinite(p.ipcStats.p99Us)
      && !p.auditSummary.invalidSamples && !p.auditSummary.ipcTimeouts))
    return "Missing or incomplete measurements. Review separately.";
  const delta = latest.ipcStats.p99Us - first.ipcStats.p99Us;
  return "Latest vs first saved · p99 " + (delta > 0 ? "+" : "") + Number(delta.toFixed(3)) + " µs";
}

function add(parent, tag, text) {
  const el = document.createElement(tag);
  el.textContent = text;
  parent.append(el);
  return el;
}

export function attachRuns(readDownload) {
  const form = document.querySelector("#save-run");
  const project = form.querySelector("input");
  const save = form.querySelector("button");
  const status = document.querySelector("#run-status");
  const current = document.querySelector("#current-run");
  const list = document.querySelector("#run-history");
  const options = document.querySelector("#projects");
  let trace, busy = false, pending = 0, available = true, sequence = 0;
  let sample, originHash, origin, wasPrevious;
  const sourceFor = hash => hash === sample ? "Bundled sample" :
    hash === originHash && origin ? origin : "Recorder · origin unknown";
  function updateButton() {
    save.disabled = busy || !trace || pending > 0 || !available;
  }
  function show(hash, previous = false, source) {
    if (source) { originHash = hash; origin = source; }
    wasPrevious = previous;
    if (trace !== hash) status.textContent = "";
    trace = hash;
    current.textContent = hash ? "Trace " + hash.slice(0, 12) + "…" : "Complete a trace audit in Log before saving.";
    if (previous && hash) current.textContent = "No new result. Previous trace " + hash.slice(0, 12) + "…";
    if (hash) current.textContent += " · " + sourceFor(hash);
    if (pending) current.textContent = "Waiting for audit…";
    updateButton();
  }
  function render() {
    list.replaceChildren();
    options.replaceChildren();
    const groups = new Map();
    const skipped = new Map();
    try {
      for (const key of Object.keys(localStorage).filter(k => k.startsWith(prefix))) {
        try {
          const value = localStorage.getItem(key);
          const split = value.indexOf("\n");
          const meta = JSON.parse(split < 0 ? value : value.slice(0, split));
          const { name, saved, order = 0, source = "Recorder · origin unknown" } = meta;
          const raw = split < 0 ? meta.raw : value.slice(split + 1);
          const proof = JSON.parse(raw);
          const hash = proof.auditSummary.traceSha256;
          if (!Number.isSafeInteger(order) || typeof source !== "string" || typeof name !== "string" || !Number.isFinite(saved) || !proof.ipcStats ||
              !/^[a-f0-9]{64}$/.test(hash) || key !== prefix + JSON.stringify([name, hash])) throw Error();
          if (!groups.has(name)) groups.set(name, []);
          sequence = Math.max(sequence, order);
          groups.get(name).push({ key, saved, order, raw, proof, hash, source: hash === sample ? "Bundled sample" : source });
        } catch { skipped.set(key, localStorage.getItem(key)); }
      }
    } catch {
      available = false;
      updateButton();
      add(list, "p", "Browser storage unavailable. Download reports from Log.");
      return;
    }
    available = true;
    updateButton();
    if (skipped.size) {
      add(list, "p", skipped.size + " unreadable reports. Remove them to save these traces again.");
      add(list, "button", "Remove unreadable reports").onclick = () => {
        if (!confirm("Permanently remove " + skipped.size + " unreadable reports from this browser?")) return;
        try {
          for (const [key, value] of skipped) {
            if (localStorage.getItem(key) === value) localStorage.removeItem(key);
          }
          render();
          project.focus();
        } catch { status.textContent = "Could not remove reports. Check browser storage."; }
      };
    }
    if (!groups.size) add(list, "p", "Save two different traces under one project to compare timing.");
    for (const [name, rows] of groups) {
      add(options, "option", name).value = name;
      const group = add(list, "section", "");
      add(group, "h3", name);
      rows.sort((a,b) => b.order - a.order || b.saved - a.saved);
      const measured = rows.filter(row => row.source !== "Bundled sample");
      if (measured.length !== rows.length) add(group, "p", "Bundled samples are excluded from comparisons.");
      if (!sample) add(group, "p", "Comparison needs the sample identity.");
      else if (measured.length > 1) add(group, "p", compareRuns(measured.at(-1).proof, measured[0].proof));
      else add(group, "p", "Save two non-sample traces to compare p99.");
      for (const { key, saved, raw, proof, hash, source } of rows) {
        const item = add(group, "article", "");
        const id = hash.slice(0, 12);
        const a = proof.auditSummary;
        add(item, "h4", source + " · " + id + " · " + new Date(saved).toLocaleString());
        add(item, "p", proof.verdict + " · " + (a.ipcSource || "No timing source"));
        add(item, "p", proof.ipcStats.samples ? "p99 " + proof.ipcStats.p99Us + " µs · " +
          a.slaBreaches + " of " + proof.ipcStats.samples + " above " + proof.slaLimitUs + " µs" : "No matched IPC samples");
        const download = add(item, "button", "Download JSON");
        download.setAttribute("aria-label", "Download JSON for " + name + " " + id);
        download.onclick = () => {
          const link = document.createElement("a");
          link.href = URL.createObjectURL(new Blob([raw], { type: "application/json" }));
          link.download = "vernier-" + id + ".json";
          document.body.append(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        };
        const remove = add(item, "button", "Remove");
        remove.setAttribute("aria-label", "Remove " + name + " " + id);
        remove.onclick = () => {
          if (!confirm("Remove " + id + " from " + name + " in this browser?")) return;
          try {
            localStorage.removeItem(key);
            render();
            status.textContent = "Removed " + id + ".";
            project.focus();
          } catch { status.textContent = "Could not remove this report. Check browser storage."; }
        };
      }
    }
  }
  form.onsubmit = async event => {
    event.preventDefault();
    const name = project.value.trim(), hash = trace;
    if (!name) { status.textContent = "Enter a project name."; project.focus(); return; }
    if (!available || busy || pending || !hash) return;
    const key = prefix + JSON.stringify([name, hash]);
    busy = save.disabled = true;
    status.textContent = "Saving report…";
    let message = "Could not read this report. Review Log and retry.";
    try {
      const { response, blob } = await readDownload("/api/proof/export?format=json&trace=" + hash);
      if (!response.ok) throw Error();
      const raw = await blob.text();
      if (pending || trace !== hash || JSON.parse(raw).auditSummary.traceSha256 !== hash) throw Error();
      message = "Browser storage unavailable or full. Download the report from Log.";
      if (localStorage.getItem(key) !== null) {
        status.textContent = "Already saved in " + name + ".";
        return;
      }
      // Keep the original export bytes after a one-line metadata header.
      const header = JSON.stringify({ name, saved: Date.now(), order: ++sequence, source: sourceFor(hash) });
      localStorage.setItem(key, header + "\n" + raw);
      render();
      status.textContent = "Saved in " + name + ".";
    } catch { status.textContent = message; }
    finally { busy = false; updateButton(); }
  };
  window.addEventListener("storage", e => { if (!e.key || e.key.startsWith(prefix)) render(); });
  render();
  // Preview is read-only. Never select the sample in place of an existing audit.
  readDownload("/api/trace/sample").then(async ({ response, blob }) => {
    if (!response.ok) throw Error();
    sample = JSON.parse(await blob.text()).traceSha256;
    if (trace) show(trace, wasPrevious);
    render();
  }).catch(() => {
    status.textContent = "Sample identity unavailable. Reload before comparing recorder traces.";
  });
  return {
    show,
    pending() { pending++; show(null); },
    finish(hash) { pending--; show(hash, !trace); }
  };
}
