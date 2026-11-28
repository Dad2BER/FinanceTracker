import { Modal } from "../ui/modal.js";
import { addTransactionsBatch, addPayee } from "../../state.js";
import { parseCSV, repairSplitAmounts } from "../../utils/csv.js";

// ── Utilities ─────────────────────────────────────────────────────────────────

function escHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function autoDetectColumns(headers) {
  const h = headers.map((x) => x.toLowerCase().trim());
  function findFirst(patterns, excludeIdx = []) {
    for (const p of patterns) {
      const idx = h.findIndex((col, i) => !excludeIdx.includes(i) && (col === p || col.includes(p)));
      if (idx !== -1) return idx;
    }
    return -1;
  }
  const dateCol = findFirst(["transaction date", "trans date", "trans. date", "date"]);
  const descCol = findFirst(["description", "memo", "details", "payee", "merchant", "narrative"]);
  // A single indicator column (e.g. "Credit or Debit") that labels the sign of a separate Amount
  // column. Detected first and excluded from the debit/credit split-column search below, since
  // its header text ("credit or debit") would otherwise false-match both of those patterns.
  const typeCol = findFirst(["credit or debit", "debit or credit", "transaction type", "trans type", "dr/cr", "cr/dr"]);
  const excl = typeCol !== -1 ? [typeCol] : [];
  const amountCol = findFirst(["amount", "transaction amount"], excl);
  const debitCol = findFirst(["debit", "withdrawal", "withdrawals", "charge", "charges"], excl);
  const creditCol = findFirst(["credit", "deposit", "deposits", "payment"], excl);
  return { dateCol, descCol, amountCol, debitCol, creditCol, typeCol };
}

function parseDate(str) {
  if (!str || !str.trim()) return null;
  const s = str.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const mdy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (mdy) return `${mdy[3]}-${mdy[1].padStart(2, "0")}-${mdy[2].padStart(2, "0")}`;
  const mdy2 = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
  if (mdy2) return `${mdy2[3]}-${mdy2[1].padStart(2, "0")}-${mdy2[2].padStart(2, "0")}`;
  return null;
}

function parseAmount(str) {
  if (!str || !str.trim()) return null;
  let s = str.trim().replace(/[$,\s]/g, "");
  const negative = s.startsWith("(") && s.endsWith(")");
  s = s.replace(/[()]/g, "");
  if (!s) return null;
  const num = parseFloat(s);
  return isNaN(num) ? null : negative ? -num : num;
}

// Lowercase and collapse runs of whitespace/punctuation to a single space so
// bank padding ("BILLPAY   CHASE"), NBSPs, or hyphens don't defeat matching.
// Returns up to two variants: [spaced] and, when different, [joined] — where
// apostrophes and ampersands are dropped instead of spaced, so "AT&T" ↔ "ATT*BILL"
// and "MCDONALD'S" ↔ "MCDONALDS" still match. Index 0 is the preferred variant.
function matchVariants(str) {
  const s = (str || "").toLowerCase();
  const spaced = s.replace(/[^a-z0-9]+/g, " ").trim();
  const joined = s.replace(/['’&]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  return spaced === joined ? [spaced] : [spaced, joined];
}

// Index of the first occurrence of needle in hay that begins at a word start,
// or -1. Stops short payees matching mid-word ("ATT" in "HYATT", "GAP" in "SINGAPORE").
function wordStartIndex(hay, needle) {
  let i = hay.indexOf(needle);
  while (i !== -1) {
    if (i === 0 || hay[i - 1] === " ") return i;
    i = hay.indexOf(needle, i + 1);
  }
  return -1;
}

// Picks the payee whose name appears EARLIEST in the description, then the
// longest. Banks put the merchant first and generic words later, so
// "ATT*BILL PAYMENT" resolves to AT&T rather than a generic "Payment" payee.
function findMatchingPayee(description, payees) {
  const descVars = matchVariants(description);
  let best = null;
  let bestPos = Infinity, bestLen = 0, bestRank = Infinity;
  for (const payee of payees) {
    const nameVars = matchVariants(payee.name);
    nameVars.forEach((name, ni) => {
      if (!name) return;
      descVars.forEach((desc, di) => {
        const pos = wordStartIndex(desc, name);
        if (pos === -1) return;
        const rank = ni + di; // 0 = matched without the &/' fallback
        if (
          pos < bestPos ||
          (pos === bestPos && name.length > bestLen) ||
          (pos === bestPos && name.length === bestLen && rank < bestRank)
        ) {
          best = payee;
          bestPos = pos;
          bestLen = name.length;
          bestRank = rank;
        }
      });
    });
  }
  return best;
}

// True when a payee name would be found in this bank description by the same
// matching future imports use. A name that fails this (usually a typo, e.g.
// "Beffy" for "SP BEEFY LUBBOCK TX") never auto-matches again and defeats
// duplicate detection, so the review step refuses to import it.
function payeeFitsDescription(name, description) {
  return !!name && findMatchingPayee(description, [{ name }]) !== null;
}

// ── Duplicate Detection ────────────────────────────────────────────────────────

function dupKey(date, amount) {
  return `${date}||${Math.round(amount * 100)}`;
}

// True when the bank description plausibly names the stored payee: either the
// description resolves to that same payee, or one text contains the other after
// normalising punctuation ("ATT*BILL PAYMENT" ↔ "AT&T", "LORI'S GIFTS" ↔ "Lori's Gifts").
function namesMatch(description, matchedPayee, storedName) {
  if (!storedName) return false;
  const stored = matchVariants(storedName);
  if (matchedPayee && matchVariants(matchedPayee.name)[0] === stored[0]) return true;
  return matchVariants(description).some((d) =>
    stored.some((s) => s && d && (d.includes(s) || s.includes(d)))
  );
}

// Flags import rows that are already in the account. Keyed on date + amount;
// each existing transaction can absorb only ONE import row, so three identical
// $39.99 charges on one day against one stored charge leave two to import.
// Pass 1 pairs rows whose names agree; pass 2 pairs any remaining same-date,
// same-amount rows — the stored payee name is often a rename the bank text
// never contains ("Beffy Lubbock" for "SP BEEFY LUBBOCK TX"). Flagged rows are
// only pre-unchecked, so a coincidental match can still be ticked back in.
function markDuplicates(rows, existingTransactions) {
  const pool = new Map();
  for (const tx of existingTransactions) {
    if (!tx.date || typeof tx.amount !== "number") continue;
    const key = dupKey(tx.date, tx.amount);
    if (!pool.has(key)) pool.set(key, []);
    pool.get(key).push(tx.payeeName || "");
  }
  for (const row of rows) { row.isDuplicate = false; row.duplicateOf = null; }

  for (const row of rows) {
    const list = pool.get(dupKey(row.date, row.amount));
    if (!list) continue;
    const i = list.findIndex((pn) => namesMatch(row.description, row.matchedPayee, pn));
    if (i === -1) continue;
    row.isDuplicate = true;
    row.duplicateOf = list.splice(i, 1)[0];
  }
  for (const row of rows) {
    if (row.isDuplicate) continue;
    const list = pool.get(dupKey(row.date, row.amount));
    if (!list || list.length === 0) continue;
    row.isDuplicate = true;
    row.duplicateOf = list.shift();
  }
  for (const row of rows) row.skip = row.isDuplicate;
}

const _fmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
function formatAmt(amount) {
  if (amount === null) return "—";
  const s = _fmt.format(Math.abs(amount));
  return amount < 0 ? `-${s}` : s;
}

// ── Main Export ───────────────────────────────────────────────────────────────

export function showImportModal(accountId, categories, payees, existingTransactions = []) {
  const el = document.createElement("div");
  el.className = "import-modal";

  // Persists across step nav so Back from step 2 can reuse the parsed CSV
  let _csvRows = null;

  function goStep(fn) {
    el.innerHTML = "";
    fn();
  }

  // ── Step 1: File Selection ────────────────────────────────────────────────
  function step1() {
    el.innerHTML = `
      <h3>Import Transactions — Step 1 of 3</h3>
      <p class="dim" style="margin-bottom:1rem;font-size:0.9rem;">
        Select a CSV file exported from your bank or credit card statement.
      </p>
      <div class="form-group">
        <label for="imp-file">CSV File</label>
        <input type="file" id="imp-file" accept=".csv,.txt" class="form-input" style="padding:0.4rem;">
        ${_csvRows ? `<span class="dim" style="font-size:0.8rem">A file is already loaded — select a new file to replace it, or click Next to continue.</span>` : ""}
        <span class="field-error" id="imp-file-err"></span>
      </div>
      <div class="form-actions">
        <button class="btn btn-secondary" id="imp-cancel">Cancel</button>
        <button class="btn btn-primary" id="imp-next">Next →</button>
      </div>
    `;

    el.querySelector("#imp-cancel").addEventListener("click", () => Modal.close());
    el.querySelector("#imp-next").addEventListener("click", () => {
      const fileInput = el.querySelector("#imp-file");
      const file = fileInput.files[0];

      if (!file) {
        if (_csvRows) {
          // Already have data from a previous load — proceed
          goStep(step2);
          return;
        }
        el.querySelector("#imp-file-err").textContent = "Please select a CSV file.";
        return;
      }

      const reader = new FileReader();
      reader.onload = (e) => {
        const rows = repairSplitAmounts(parseCSV(e.target.result));
        if (rows.length < 2) {
          el.querySelector("#imp-file-err").textContent = "File appears to be empty or has only a header row.";
          return;
        }
        _csvRows = rows;
        goStep(step2);
      };
      reader.onerror = () => {
        el.querySelector("#imp-file-err").textContent = "Could not read the file.";
      };
      reader.readAsText(file);
    });
  }

  // ── Step 2: Column Mapping ────────────────────────────────────────────────
  function step2() {
    const headers = _csvRows[0];
    const dataRows = _csvRows.slice(1).filter((r) => r.some((f) => f.trim()));
    const det = autoDetectColumns(headers);
    const hasSplit = det.debitCol !== -1 || det.creditCol !== -1;
    const hasType = det.typeCol !== -1 && det.amountCol !== -1;
    const defaultMode = hasSplit ? "split" : hasType ? "type" : "single";

    function buildSel(id, selectedIdx, includeNone = false) {
      const none = includeNone
        ? `<option value="-1" ${selectedIdx === -1 ? "selected" : ""}>— None —</option>`
        : "";
      const opts = headers
        .map((h, i) => `<option value="${i}" ${i === selectedIdx ? "selected" : ""}>${escHtml(h || `Column ${i + 1}`)}</option>`)
        .join("");
      return `<select id="${id}" class="form-select">${none}${opts}</select>`;
    }

    el.innerHTML = `
      <h3>Import Transactions — Step 2 of 3</h3>
      <p class="dim" style="margin-bottom:1rem;font-size:0.9rem;">
        Confirm which columns contain the transaction date, description, and amount.
        <strong>${dataRows.length}</strong> data row(s) detected.
      </p>
      <div class="form-group">
        <label for="imp-date-col">Date Column</label>
        ${buildSel("imp-date-col", det.dateCol !== -1 ? det.dateCol : 0)}
      </div>
      <div class="form-group">
        <label for="imp-desc-col">Description Column</label>
        ${buildSel("imp-desc-col", det.descCol !== -1 ? det.descCol : 0)}
      </div>
      <div class="form-group">
        <label>Amount Format</label>
        <div style="display:flex;gap:1.5rem;margin-top:0.3rem;flex-wrap:wrap;">
          <label style="display:flex;align-items:center;gap:0.4rem;font-weight:400;cursor:pointer;">
            <input type="radio" name="imp-amt-type" value="single" ${defaultMode === "single" ? "checked" : ""}> Single amount column
          </label>
          <label style="display:flex;align-items:center;gap:0.4rem;font-weight:400;cursor:pointer;">
            <input type="radio" name="imp-amt-type" value="type" ${defaultMode === "type" ? "checked" : ""}> Amount + Debit/Credit column
          </label>
          <label style="display:flex;align-items:center;gap:0.4rem;font-weight:400;cursor:pointer;">
            <input type="radio" name="imp-amt-type" value="split" ${defaultMode === "split" ? "checked" : ""}> Separate Debit / Credit columns
          </label>
        </div>
      </div>
      <div id="imp-single-wrap" class="form-group" ${defaultMode !== "single" ? 'style="display:none"' : ""}>
        <label for="imp-amount-col">Amount Column</label>
        ${buildSel("imp-amount-col", det.amountCol !== -1 ? det.amountCol : 0)}
      </div>
      <div id="imp-type-wrap" ${defaultMode !== "type" ? 'style="display:none"' : ""}>
        <div class="form-group">
          <label for="imp-type-amount-col">Amount Column</label>
          ${buildSel("imp-type-amount-col", det.amountCol !== -1 ? det.amountCol : 0)}
        </div>
        <div class="form-group">
          <label for="imp-type-col">Debit/Credit Column <span style="font-weight:400">(e.g. "Credit or Debit")</span></label>
          ${buildSel("imp-type-col", det.typeCol !== -1 ? det.typeCol : 0)}
        </div>
      </div>
      <div id="imp-split-wrap" ${defaultMode !== "split" ? 'style="display:none"' : ""}>
        <div class="form-group">
          <label for="imp-debit-col">Debit Column <span style="font-weight:400">(charges / purchases — stored as negative)</span></label>
          ${buildSel("imp-debit-col", det.debitCol !== -1 ? det.debitCol : 0, true)}
        </div>
        <div class="form-group">
          <label for="imp-credit-col">Credit Column <span style="font-weight:400">(payments / deposits — stored as positive)</span></label>
          ${buildSel("imp-credit-col", det.creditCol !== -1 ? det.creditCol : 0, true)}
        </div>
      </div>
      <div class="import-preview">
        <div class="import-preview-label">Preview (first 3 rows)</div>
        <div id="imp-preview" class="import-preview-table-wrap"></div>
      </div>
      <span class="field-error" id="imp-map-err"></span>
      <div class="form-actions">
        <button class="btn btn-secondary" id="imp-back">← Back</button>
        <button class="btn btn-primary" id="imp-next">Next →</button>
      </div>
    `;

    function getAmtCfg() {
      const type = el.querySelector("input[name='imp-amt-type']:checked").value;
      return {
        type,
        amtCol: type === "single" ? parseInt(el.querySelector("#imp-amount-col")?.value ?? "-1")
          : type === "type" ? parseInt(el.querySelector("#imp-type-amount-col")?.value ?? "-1")
          : -1,
        debitCol: type === "split" ? parseInt(el.querySelector("#imp-debit-col").value) : -1,
        creditCol: type === "split" ? parseInt(el.querySelector("#imp-credit-col").value) : -1,
        typeCol: type === "type" ? parseInt(el.querySelector("#imp-type-col")?.value ?? "-1") : -1,
      };
    }

    function rowAmount(row, cfg) {
      if (cfg.type === "single" && cfg.amtCol >= 0) {
        return parseAmount(row[cfg.amtCol]);
      } else if (cfg.type === "split") {
        const d = cfg.debitCol >= 0 ? parseAmount(row[cfg.debitCol]) : null;
        const c = cfg.creditCol >= 0 ? parseAmount(row[cfg.creditCol]) : null;
        // Debits (charges) → stored as negative; Credits (payments) → stored as positive
        if (d !== null && d !== 0) return -Math.abs(d);
        if (c !== null && c !== 0) return Math.abs(c);
        return null;
      } else if (cfg.type === "type" && cfg.amtCol >= 0) {
        const amt = parseAmount(row[cfg.amtCol]);
        if (amt === null) return null;
        const label = (row[cfg.typeCol] || "").toLowerCase();
        // Debit → negative (money out); Credit → positive (money in)
        if (/debit/.test(label)) return -Math.abs(amt);
        if (/credit/.test(label)) return Math.abs(amt);
        return null;
      }
      return null;
    }

    function updatePreview() {
      const dateCol = parseInt(el.querySelector("#imp-date-col").value);
      const descCol = parseInt(el.querySelector("#imp-desc-col").value);
      const cfg = getAmtCfg();
      let html = `<table class="holdings-table"><thead><tr>
        <th>Date</th><th>Description</th><th class="align-right">Amount</th>
      </tr></thead><tbody>`;
      for (const row of dataRows.slice(0, 3)) {
        const date = parseDate(row[dateCol] || "") || (row[dateCol] || "—");
        const desc = row[descCol] || "";
        const amt = rowAmount(row, cfg);
        const cls = amt !== null ? (amt >= 0 ? "amount-charge" : "amount-payment") : "";
        html += `<tr>
          <td>${escHtml(date)}</td>
          <td class="imp-desc-cell">${escHtml(desc)}</td>
          <td class="align-right"><span class="${cls}">${escHtml(formatAmt(amt))}</span></td>
        </tr>`;
      }
      html += "</tbody></table>";
      el.querySelector("#imp-preview").innerHTML = html;
    }

    el.querySelectorAll("input[name='imp-amt-type']").forEach((r) =>
      r.addEventListener("change", () => {
        const mode = el.querySelector("input[name='imp-amt-type']:checked").value;
        el.querySelector("#imp-single-wrap").style.display = mode === "single" ? "" : "none";
        el.querySelector("#imp-type-wrap").style.display = mode === "type" ? "" : "none";
        el.querySelector("#imp-split-wrap").style.display = mode === "split" ? "" : "none";
        updatePreview();
      })
    );
    el.querySelectorAll("select").forEach((s) => s.addEventListener("change", updatePreview));
    updatePreview();

    el.querySelector("#imp-back").addEventListener("click", () => goStep(step1));

    el.querySelector("#imp-next").addEventListener("click", () => {
      const dateCol = parseInt(el.querySelector("#imp-date-col").value);
      const descCol = parseInt(el.querySelector("#imp-desc-col").value);
      const cfg = getAmtCfg();

      const parsed = [];
      for (const row of dataRows) {
        const date = parseDate(row[dateCol] || "");
        const desc = (row[descCol] || "").trim();
        const amount = rowAmount(row, cfg);
        if (!date || amount === null) continue;

        // Detect "CASHOVER $ X.XX PURCHASES $ Y.YY" pattern → split into two transactions
        const splitMatch = desc.match(/CASHOVER\s*\$\s*([\d.,]+)\s*PURCHASES\s*\$\s*([\d.,]+)/i);
        if (splitMatch) {
          const firstWord    = desc.split(/\s+/)[0];
          const cashoverAmt  = -Math.abs(parseAmount(splitMatch[1]) ?? 0);
          const purchasesAmt = -Math.abs(parseAmount(splitMatch[2]) ?? 0);
          for (const [suffix, amt] of [["PURCHASES", purchasesAmt], ["CASHOVER", cashoverAmt]]) {
            const splitPayeeName = `${firstWord} ${suffix}`;
            const matched = findMatchingPayee(splitPayeeName, payees);
            parsed.push({
              date,
              description: splitPayeeName,
              amount: amt,
              matchedPayee: matched,
              payeeName: matched ? matched.name : splitPayeeName,
              subcategoryId: matched ? (matched.subcategoryId || null) : null,
              isNew: !matched,
            });
          }
          continue;
        }

        const matched = findMatchingPayee(desc, payees);
        parsed.push({
          date,
          description: desc,
          amount,
          matchedPayee: matched,
          payeeName: matched ? matched.name : "",
          subcategoryId: matched ? (matched.subcategoryId || null) : null,
          isNew: !matched,
        });
      }
      markDuplicates(parsed, existingTransactions);

      if (parsed.length === 0) {
        el.querySelector("#imp-map-err").textContent =
          "No valid rows found. Check column assignments above.";
        return;
      }

      goStep(() => step3(parsed));
    });
  }

  // ── Step 3: Review & Assign Payees ────────────────────────────────────────
  function step3(parsedRows) {
    const dupeCount = parsedRows.filter((r) => r.isDuplicate).length;
    const matchedCount = parsedRows.filter((r) => r.matchedPayee).length;
    const unmatchedCount = parsedRows.filter((r) => !r.matchedPayee && !r.isDuplicate).length;

    function getSubLabel(subId) {
      if (!subId) return "—";
      for (const cat of categories) {
        const sub = cat.subcategories.find((s) => s.id === subId);
        if (sub) return `${cat.name} / ${sub.name}`;
      }
      return "—";
    }

    function buildCatOpts(selId) {
      return categories
        .map((c) => `<option value="${escHtml(c.id)}" ${c.id === selId ? "selected" : ""}>${escHtml(c.name)}</option>`)
        .join("");
    }

    function buildSubOpts(catId, selId) {
      const cat = categories.find((c) => c.id === catId);
      if (!cat) return "";
      return cat.subcategories
        .map((s) => `<option value="${escHtml(s.id)}" ${s.id === selId ? "selected" : ""}>${escHtml(s.name)}</option>`)
        .join("");
    }

    function buildSubcatCell(known, subId) {
      if (known) {
        return `<span class="dim" style="font-size:0.8rem">${escHtml(getSubLabel(subId))}</span>`;
      }
      const catId = subId
        ? (categories.find((c) => c.subcategories.some((s) => s.id === subId))?.id ?? "")
        : "";
      return `
        <div style="display:flex;gap:0.3rem;align-items:center">
          <select class="form-select imp-cat-sel" style="font-size:0.8rem;">
            <option value="">— Cat —</option>
            ${buildCatOpts(catId)}
          </select>
          <select class="form-select imp-sub-sel" style="font-size:0.8rem;${!catId ? "display:none" : ""}">
            <option value="">— Sub —</option>
            ${catId ? buildSubOpts(catId, subId || "") : ""}
          </select>
        </div>`;
    }

    const dupeBadge = dupeCount > 0
      ? ` · <span style="color:var(--color-warning)">${dupeCount} duplicate${dupeCount > 1 ? "s" : ""} skipped</span>`
      : "";
    const statusBadge = unmatchedCount > 0
      ? `<span style="color:var(--color-warning)">${unmatchedCount} need payee assignment</span>`
      : `<span style="color:var(--color-success)">all payees matched ✓</span>`;

    const payeeDL = payees.map((p) => `<option value="${escHtml(p.name)}">`).join("");

    el.innerHTML = `
      <h3>Import Transactions — Step 3 of 3</h3>
      <p class="dim" style="margin-bottom:0.75rem;font-size:0.9rem;">
        ${parsedRows.length} transactions · ${matchedCount} payees matched${dupeBadge} · ${statusBadge}
      </p>
      <datalist id="imp-payee-dl">${payeeDL}</datalist>
      <div class="import-review-wrap">
        <table class="holdings-table import-review-table">
          <thead>
            <tr>
              <th style="width:2rem;text-align:center">
                <input type="checkbox" id="imp-chk-all" ${dupeCount === 0 ? "checked" : ""} title="Select / deselect all">
              </th>
              <th>Date</th>
              <th>Description</th>
              <th class="align-right">Amount</th>
              <th>Payee</th>
              <th>Category / Subcategory</th>
            </tr>
          </thead>
          <tbody id="imp-tbody"></tbody>
        </table>
      </div>
      <span class="field-error" id="imp-review-err"></span>
      <div class="form-actions">
        <button class="btn btn-secondary" id="imp-back">← Back</button>
        <button class="btn btn-primary" id="imp-import">
          Import <span id="imp-count">${parsedRows.filter((r) => !r.skip).length}</span> Transaction(s)
        </button>
      </div>
    `;

    function updateCount() {
      el.querySelector("#imp-count").textContent = parsedRows.filter((r) => !r.skip).length;
    }

    function wireSubcatSelects(tr, row) {
      const catSel = tr.querySelector(".imp-cat-sel");
      const subSel = tr.querySelector(".imp-sub-sel");
      if (!catSel || !subSel) return;
      catSel.addEventListener("change", () => {
        const catId = catSel.value;
        if (catId) {
          subSel.style.display = "";
          subSel.innerHTML = `<option value="">— Sub —</option>${buildSubOpts(catId, "")}`;
        } else {
          subSel.style.display = "none";
        }
        row.subcategoryId = null;
      });
      subSel.addEventListener("change", () => {
        row.subcategoryId = subSel.value || null;
      });
    }

    // Red border + tooltip on a payee name that the bank description doesn't contain
    function markMismatch(row, bad) {
      row.mismatch = bad;
      const input = row.inputEl;
      if (!input) return;
      if (bad) {
        input.style.borderColor = "var(--color-danger)";
        input.title = `"${row.payeeName}" doesn't appear in the bank description — check the spelling`;
      } else {
        input.title = "";
      }
    }

    const tbody = el.querySelector("#imp-tbody");

    parsedRows.forEach((row) => {
      const tr = document.createElement("tr");
      if (row.skip) tr.classList.add("import-row-skipped");
      const amtClass = row.amount >= 0 ? "amount-charge" : "amount-payment";
      const isKnown = !!row.matchedPayee;
      const borderColor = isKnown
        ? "border-color:var(--color-success)"
        : row.payeeName
        ? "border-color:var(--color-warning)"
        : "";
      const dupeBadgeHtml = row.isDuplicate
        ? `<span class="imp-dupe-badge" title="Already in this account as: ${escHtml(row.duplicateOf || "(no payee)")}">Duplicate</span>`
        : "";

      tr.innerHTML = `
        <td style="text-align:center">
          <input type="checkbox" class="imp-row-chk" ${row.skip ? "" : "checked"}>
        </td>
        <td class="dim" style="white-space:nowrap;font-size:0.85rem">${escHtml(row.date)}</td>
        <td class="imp-desc-cell" title="${escHtml(row.description)}">${escHtml(row.description)}${dupeBadgeHtml}</td>
        <td class="align-right">
          <span class="${amtClass}" style="font-size:0.85rem">${escHtml(formatAmt(row.amount))}</span>
        </td>
        <td>
          <input type="text" class="imp-payee-input form-input" list="imp-payee-dl"
            value="${escHtml(row.payeeName)}" placeholder="Payee name"
            style="min-width:130px;font-size:0.85rem;${borderColor}">
        </td>
        <td class="imp-subcat-cell">${buildSubcatCell(isKnown, row.subcategoryId)}</td>
      `;

      // Payee input → live known/unknown detection
      const payeeInput = tr.querySelector(".imp-payee-input");
      row.inputEl = payeeInput;
      payeeInput.addEventListener("input", () => {
        const name = payeeInput.value.trim();
        const match = payees.find((p) => p.name.toLowerCase() === name.toLowerCase());
        row.payeeName = name;
        const subcatCell = tr.querySelector(".imp-subcat-cell");
        if (name && !payeeFitsDescription(name, row.description)) {
          markMismatch(row, true);
        } else {
          markMismatch(row, false);
        }
        if (match) {
          if (!row.mismatch) payeeInput.style.borderColor = "var(--color-success)";
          row.subcategoryId = match.subcategoryId || null;
          row.isNew = false;
          subcatCell.innerHTML = buildSubcatCell(true, row.subcategoryId);
        } else {
          if (!row.mismatch) payeeInput.style.borderColor = name ? "var(--color-warning)" : "";
          row.isNew = !!name;
          row.subcategoryId = null;
          subcatCell.innerHTML = buildSubcatCell(false, null);
          wireSubcatSelects(tr, row);
        }
      });

      // Wire cat/sub selects for rows that start as unknown
      if (!isKnown) {
        wireSubcatSelects(tr, row);
      }

      // Row checkbox
      tr.querySelector(".imp-row-chk").addEventListener("change", (e) => {
        row.skip = !e.target.checked;
        tr.classList.toggle("import-row-skipped", row.skip);
        updateCount();
      });

      tbody.appendChild(tr);
    });

    // Set select-all to indeterminate when some (not all) rows are pre-skipped as dupes
    const allChkEl = el.querySelector("#imp-chk-all");
    if (dupeCount > 0 && dupeCount < parsedRows.length) {
      allChkEl.indeterminate = true;
    }

    // Select-all checkbox
    el.querySelector("#imp-chk-all").addEventListener("change", (e) => {
      const checked = e.target.checked;
      el.querySelectorAll(".imp-row-chk").forEach((chk, i) => {
        chk.checked = checked;
        parsedRows[i].skip = !checked;
        chk.closest("tr").classList.toggle("import-row-skipped", !checked);
      });
      updateCount();
    });

    el.querySelector("#imp-back").addEventListener("click", () => goStep(step2));

    el.querySelector("#imp-import").addEventListener("click", () => {
      const errEl = el.querySelector("#imp-review-err");
      errEl.textContent = "";

      const toImport = parsedRows.filter((r) => !r.skip);
      if (toImport.length === 0) {
        errEl.textContent = "No transactions selected.";
        return;
      }
      const missing = toImport.filter((r) => !r.payeeName.trim());
      if (missing.length > 0) {
        errEl.textContent = `${missing.length} selected row(s) have no payee name. Assign a payee or deselect them.`;
        return;
      }
      const mismatched = toImport.filter((r) => !payeeFitsDescription(r.payeeName.trim(), r.description));
      if (mismatched.length > 0) {
        mismatched.forEach((r) => markMismatch(r, true));
        errEl.textContent =
          `${mismatched.length} payee name(s) (outlined in red) don't appear in their bank description. ` +
          `Fix the spelling — e.g. "Beefy" for "SP BEEFY LUBBOCK TX" — or deselect the row.`;
        mismatched[0].inputEl?.scrollIntoView({ block: "center" });
        mismatched[0].inputEl?.focus();
        return;
      }

      // Register any new payees that have a subcategory assigned
      const knownNames = new Set(payees.map((p) => p.name.toLowerCase()));
      for (const row of toImport) {
        const key = row.payeeName.trim().toLowerCase();
        if (!knownNames.has(key) && row.subcategoryId) {
          addPayee(row.payeeName.trim(), row.subcategoryId);
          knownNames.add(key);
        }
      }

      // Batch-add all transactions in one state update
      addTransactionsBatch(
        accountId,
        toImport.map((row) => ({
          date: row.date,
          payeeName: row.payeeName.trim(),
          subcategoryId: row.subcategoryId || null,
          tag: "",
          amount: row.amount,
        }))
      );

      Modal.close();
    });
  }

  // ── Kick off ──────────────────────────────────────────────────────────────
  goStep(step1);
  Modal.open(el, null, { extraWide: true });
}
