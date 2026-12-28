import { Modal } from "../ui/modal.js";
import { applyHoldingsImport, getFocusOptions, getFocusForSymbol } from "../../state.js";
import { readXlsxRows } from "../../utils/xlsx.js";
import { normalizeSymbol } from "../../utils/symbols.js";

// ── Helpers ───────────────────────────────────────────────────────────────────

function escHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function parseCSV(text) {
  const rows = [];
  const src = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  let row = [], field = "", inQuote = false, i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (inQuote) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i += 2; }
      else if (ch === '"')                   { inQuote = false; i++; }
      else                                   { field += ch; i++; }
    } else {
      if      (ch === '"')  { inQuote = true; i++; }
      else if (ch === ',')  { row.push(field.trim()); field = ""; i++; }
      else if (ch === '\n') {
        row.push(field.trim()); field = "";
        if (row.some(c => c !== "")) rows.push(row);
        row = []; i++;
      } else { field += ch; i++; }
    }
  }
  row.push(field.trim());
  if (row.some(c => c !== "")) rows.push(row);
  return rows;
}

function autoDetectColumns(headers) {
  const h = headers.map((x) => x.toLowerCase().trim());
  function findFirst(...patterns) {
    for (const p of patterns) {
      const idx = h.findIndex((col) => col === p || col.includes(p));
      if (idx !== -1) return idx;
    }
    return -1;
  }
  return {
    symbolCol:   findFirst("symbol", "ticker", "cusip", "security"),
    quantityCol: findFirst("quantity", "shares", "units", "qty"),
    valueCol:    findFirst("market value", "mkt val", "total value", "value", "amount"),
    // Optional hint columns — not user-mappable; used to resolve symbol-less cash rows and
    // to pre-fill Origin / Asset Class / Instrument for new holdings in step 3.
    // Annual dividend in $/share (Morgan Stanley: "Dividend Per Share ($)")
    dividendCol: findFirst("dividend per share", "div per share", "annual dividend"),
    nameCol:     findFirst("name", "description"),
    typeCol:     findFirst("product type", "security type", "asset type"),
    cusipCol:    findFirst("cusip"),
    priceCol:    findFirst("last ($)", "price", "last"),
  };
}

// Placeholder "symbols" some brokers use for rows with no ticker (Morgan Stanley puts "-"
// in the Symbol column of its Cash and Total rows).
const PLACEHOLDER_SYMBOL = /^(-+|—|n\/a)$/i;

// Symbol for a row, or "" if it has none. A symbol-less row whose name is "Cash…" (e.g.
// Morgan Stanley's "Cash" row) becomes the CASH holding.
function rowSymbol(row, symCol, nameCol) {
  let sym = (row[symCol] || "").trim();
  if (PLACEHOLDER_SYMBOL.test(sym)) sym = "";
  if (!sym && nameCol >= 0 && /^cash\b/i.test((row[nameCol] || "").trim())) sym = "CASH";
  return normalizeSymbol(sym); // HEI'A → HEI-A
}

const BOND_WORDS = /\b(BONDS?|BND|TREASURY|TREAS|GOVT|GOVERNMENT|MUNI|MUNICIPAL|FIXED INC(OME)?|INCOME|DURATION|AGGREGATE|AGG)\b/;
const INTL_WORDS = /\b(ADRS?|ADS|INTL|INTERNATIONAL|EMERGING|EAFE|EX[- ]US|DEVELOPED|GLOBAL)\b/;

// Best-guess Origin / Asset Class / Instrument for a new holding, from the broker's product
// type column plus the security name and CUSIP. Leaves a field blank when unsure so the
// user picks it in step 3. Foreign issuers have CUSIPs (CINS) starting with a letter.
function guessClassification(symbol, { type = "", name = "", cusip = "", price = null }) {
  const t = type.toLowerCase();
  const n = name.toUpperCase();
  const isMoneyMarketSym = /^[A-Z]{3}XX$/.test(symbol);
  if (symbol === "CASH" || /cash|money market|mmf|bdp|sweep/.test(t) ||
      (isMoneyMarketSym && (price === null || price === 1))) {
    return { origin: "domestic", assetType: "cash", instrumentType: isMoneyMarketSym ? "money-market" : "cash" };
  }
  const foreignIssuer = /\b(ADRS?|ADS)\b/.test(n) || /^[A-Z]/i.test(cusip);
  // Fund names are matched on words like INTL/EMERGING too; company names aren't, since
  // "INTL BUSINESS MACHINES" or "CARRIER GLOBAL" are US companies.
  const origin = (foreignIssuer || (!/stock|equit/.test(t) && INTL_WORDS.test(n))) ? "international" : "domestic";
  if (/stock|equit/.test(t)) return { origin, assetType: "equity", instrumentType: "stock" };
  if (/etf|exchange.traded|closed.end|cef/.test(t)) {
    return { origin, assetType: BOND_WORDS.test(n) ? "bonds" : "equity", instrumentType: "etf" };
  }
  if (/mutual|fund/.test(t)) {
    return { origin, assetType: BOND_WORDS.test(n) ? "bonds" : "", instrumentType: "fund" };
  }
  return { origin: "", assetType: "", instrumentType: "" };
}

// Some brokers (e.g. Schwab) put a title row above the column headers, so the header row is
// the first one naming a symbol column plus a separate quantity or value column. Falls back
// to the first row so an unrecognized layout can still be mapped by hand in step 2.
function findHeaderIndex(rows) {
  const idx = rows.findIndex((row) => {
    const { symbolCol, quantityCol, valueCol } = autoDetectColumns(row);
    if (symbolCol === -1) return false;
    return (quantityCol !== -1 && quantityCol !== symbolCol) ||
           (valueCol !== -1 && valueCol !== symbolCol);
  });
  return idx === -1 ? 0 : idx;
}

// Summary rows such as "Positions Total", which carry a value but aren't holdings.
const TOTAL_ROW = /^(\w+\s+)?(sub)?totals?:?$/i;

function parseNum(str) {
  if (!str || !str.trim()) return null;
  const s = str.trim().replace(/[$,\s]/g, "");
  const n = parseFloat(s);
  return isNaN(n) ? null : n;
}

function fmtDiv(n) {
  if (n === null || n === undefined) return "—";
  return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
}

function fmtQty(n) {
  if (n === null || n === undefined) return "—";
  return n.toLocaleString("en-US", { maximumFractionDigits: 6 });
}

const ORIGIN_OPTS = [
  { value: "",              label: "—" },
  { value: "domestic",     label: "Domestic" },
  { value: "international",label: "International" },
];

const ASSET_CLASS_OPTS = [
  { value: "",            label: "—" },
  { value: "equity",      label: "Equity" },
  { value: "bonds",       label: "Bonds" },
  { value: "real-estate", label: "Real Estate" },
  { value: "crypto",      label: "Crypto" },
  { value: "cash",        label: "Cash" },
];

const INSTRUMENT_OPTS = [
  { value: "",             label: "—" },
  { value: "etf",          label: "ETF" },
  { value: "fund",         label: "Fund" },
  { value: "stock",        label: "Stock" },
  { value: "cash",         label: "Cash" },
  { value: "money-market", label: "Money Market" },
];

function buildSelect(opts, initValue = "") {
  const sel = document.createElement("select");
  sel.className = "form-select";
  sel.style.fontSize = "0.85rem";
  opts.forEach(({ value, label }) => {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = label;
    if (value === initValue) opt.selected = true;
    sel.appendChild(opt);
  });
  return sel;
}

// ── Main export ───────────────────────────────────────────────────────────────

export function showHoldingImportModal(account) {
  const el = document.createElement("div");
  el.className = "import-modal";

  let _csvRows = null;
  function goStep(fn) { el.innerHTML = ""; fn(); }

  // ── Step 1: File selection ──────────────────────────────────────────────────
  function step1() {
    el.innerHTML = `
      <h3>Import Holdings — Step 1 of 3</h3>
      <p class="dim" style="margin-bottom:1rem;font-size:0.9rem;">
        Select a CSV or Excel (.xlsx) file from your broker containing Symbol, Quantity, and Value columns.
        Existing holdings will be compared by symbol — quantities (and annual dividends per share,
        if the file has them) will be updated, holdings absent from the file will be flagged for
        removal, and new symbols will be added.
      </p>
      <div class="form-group">
        <label for="hi-file">CSV or Excel File</label>
        <input type="file" id="hi-file" accept=".csv,.txt,.xlsx" class="form-input" style="padding:0.4rem;">
        ${_csvRows ? `<span class="dim" style="font-size:0.8rem">File already loaded — select a new file or click Next to continue.</span>` : ""}
        <span class="field-error" id="hi-file-err"></span>
      </div>
      <div class="form-actions">
        <button class="btn btn-secondary" id="hi-cancel">Cancel</button>
        <button class="btn btn-primary" id="hi-next">Next →</button>
      </div>
    `;
    el.querySelector("#hi-cancel").addEventListener("click", () => Modal.close());
    el.querySelector("#hi-next").addEventListener("click", () => {
      const file = el.querySelector("#hi-file").files[0];
      if (!file) {
        if (_csvRows) { goStep(step2); return; }
        el.querySelector("#hi-file-err").textContent = "Please select a CSV or Excel file.";
        return;
      }
      const errEl = el.querySelector("#hi-file-err");
      const isXlsx = /\.xlsx$/i.test(file.name);
      const load = isXlsx
        ? file.arrayBuffer().then(readXlsxRows)
        : file.text().then(parseCSV);
      load.then((rows) => {
        if (rows.length < 2) {
          errEl.textContent = "File appears empty or has only a header row.";
          return;
        }
        _csvRows = rows;
        goStep(step2);
      }).catch((err) => {
        errEl.textContent = isXlsx
          ? `Could not read the Excel file: ${err.message || err}`
          : "Could not read the file.";
      });
    });
  }

  // ── Step 2: Column mapping ──────────────────────────────────────────────────
  function step2() {
    const headerIdx = findHeaderIndex(_csvRows);
    const headers = _csvRows[headerIdx];
    const rowsBelowHeader = _csvRows.slice(headerIdx + 1);
    const det = autoDetectColumns(headers);
    const existingSymbols = new Set(account.holdings.map((h) => normalizeSymbol(h.symbol)));

    // Drops totals and footer text (disclaimers, download dates). A row without any number
    // is only kept if it names a current holding, so it can't get flagged for removal.
    // Returns [{ row, symbol }].
    function holdingRows(symCol, qtyCol, valCol) {
      return rowsBelowHeader
        .map((row) => ({ row, symbol: rowSymbol(row, symCol, det.nameCol) }))
        .filter(({ row, symbol }) => {
          if (!symbol || TOTAL_ROW.test(symbol)) return false;
          if (existingSymbols.has(symbol)) return true;
          return (qtyCol >= 0 && parseNum(row[qtyCol]) !== null) ||
                 (valCol >= 0 && parseNum(row[valCol]) !== null);
        });
    }

    function buildColSel(id, selectedIdx, includeNone = false) {
      const none = includeNone
        ? `<option value="-1" ${selectedIdx === -1 ? "selected" : ""}>— None —</option>`
        : "";
      const opts = headers
        .map((h, i) => `<option value="${i}" ${i === selectedIdx ? "selected" : ""}>${escHtml(h || `Column ${i + 1}`)}</option>`)
        .join("");
      return `<select id="${id}" class="form-select">${none}${opts}</select>`;
    }

    el.innerHTML = `
      <h3>Import Holdings — Step 2 of 3</h3>
      <p class="dim" style="margin-bottom:1rem;font-size:0.9rem;">
        Confirm which columns contain the symbol, quantity, and market value.
        <strong id="hi-row-count"></strong> holding row(s) detected.
      </p>
      <div class="form-group">
        <label for="hi-sym-col">Symbol Column</label>
        ${buildColSel("hi-sym-col", det.symbolCol !== -1 ? det.symbolCol : 0)}
      </div>
      <div class="form-group">
        <label for="hi-qty-col">Quantity / Shares Column</label>
        ${buildColSel("hi-qty-col", det.quantityCol !== -1 ? det.quantityCol : 0, true)}
      </div>
      <div class="form-group">
        <label for="hi-val-col">Value Column
          <span style="font-weight:400;font-size:0.85em"> — used as quantity for Cash holdings when Quantity is absent</span>
        </label>
        ${buildColSel("hi-val-col", det.valueCol !== -1 ? det.valueCol : 0, true)}
      </div>
      <div class="form-group">
        <label for="hi-div-col">Dividend / Share Column
          <span style="font-weight:400;font-size:0.85em"> — optional; annual $ per share</span>
        </label>
        ${buildColSel("hi-div-col", det.dividendCol, true)}
      </div>
      <div class="import-preview">
        <div class="import-preview-label">Preview (first 3 rows)</div>
        <div id="hi-preview" class="import-preview-table-wrap"></div>
      </div>
      <span class="field-error" id="hi-map-err"></span>
      <div class="form-actions">
        <button class="btn btn-secondary" id="hi-back">← Back</button>
        <button class="btn btn-primary" id="hi-next">Next →</button>
      </div>
    `;

    function updatePreview() {
      const symCol = parseInt(el.querySelector("#hi-sym-col").value);
      const qtyCol = parseInt(el.querySelector("#hi-qty-col").value);
      const valCol = parseInt(el.querySelector("#hi-val-col").value);
      let html = `<table class="holdings-table"><thead><tr>
        <th>Symbol</th><th class="align-right">Quantity</th><th class="align-right">Value</th>
      </tr></thead><tbody>`;
      const rows = holdingRows(symCol, qtyCol, valCol);
      el.querySelector("#hi-row-count").textContent = rows.length;
      for (const { row, symbol } of rows.slice(0, 3)) {
        html += `<tr>
          <td>${escHtml(symbol || "—")}</td>
          <td class="align-right">${escHtml(qtyCol >= 0 ? (row[qtyCol] || "—") : "—")}</td>
          <td class="align-right">${escHtml(valCol >= 0 ? (row[valCol] || "—") : "—")}</td>
        </tr>`;
      }
      html += "</tbody></table>";
      el.querySelector("#hi-preview").innerHTML = html;
    }

    el.querySelectorAll("select").forEach((s) => s.addEventListener("change", updatePreview));
    updatePreview();

    el.querySelector("#hi-back").addEventListener("click", () => goStep(step1));
    el.querySelector("#hi-next").addEventListener("click", () => {
      const symCol = parseInt(el.querySelector("#hi-sym-col").value);
      const qtyCol = parseInt(el.querySelector("#hi-qty-col").value);
      const valCol = parseInt(el.querySelector("#hi-val-col").value);
      const divCol = parseInt(el.querySelector("#hi-div-col").value);

      if (isNaN(symCol) || symCol < 0) {
        el.querySelector("#hi-map-err").textContent = "Symbol column is required.";
        return;
      }

      const importRows = [];
      const cell = (row, col) => (col >= 0 ? (row[col] || "").trim() : "");
      for (const { row, symbol: rawSym } of holdingRows(symCol, qtyCol, valCol)) {
        const symbol = rawSym;
        importRows.push({
          symbol,
          rawQty: qtyCol >= 0 ? parseNum(row[qtyCol]) : null,
          rawVal: valCol >= 0 ? parseNum(row[valCol]) : null,
          rawDiv: divCol >= 0 ? parseNum(row[divCol]) : null,
          hint: guessClassification(symbol, {
            type:  cell(row, det.typeCol),
            name:  cell(row, det.nameCol),
            cusip: cell(row, det.cusipCol),
            price: det.priceCol >= 0 ? parseNum(row[det.priceCol]) : null,
          }),
        });
      }

      if (importRows.length === 0) {
        el.querySelector("#hi-map-err").textContent = "No valid symbol rows found. Check column assignments.";
        return;
      }

      goStep(() => step3(importRows));
    });
  }

  // ── Step 3: Review changes ──────────────────────────────────────────────────
  function step3(importRows) {
    const importBySymbol  = new Map(importRows.map((r) => [r.symbol, r]));
    const existingBySymbol = new Map(account.holdings.map((h) => [normalizeSymbol(h.symbol), h]));

    // Effective quantity: use rawQty if present; for cash fall back to rawVal
    function effectiveQty(rawQty, rawVal, assetType) {
      if (rawQty !== null) return rawQty;
      if (assetType === "cash" && rawVal !== null) return rawVal;
      return null;
    }

    // Section 1 — quantity and/or dividend changes for existing holdings
    const updates = [];
    // Section 2 — existing holdings absent from import file
    const deletes = [];
    // Section 3 — new symbols in import file
    const adds = [];

    importRows.forEach((row) => {
      const existing = existingBySymbol.get(row.symbol);
      if (existing) {
        const qty = effectiveQty(row.rawQty, row.rawVal, existing.assetType);
        const qtyChanged = qty !== null && Math.abs(qty - existing.shares) > 0.000001;
        // A missing dividend counts as 0, so "0" in the file doesn't flag a no-dividend holding
        const divChanged = row.rawDiv !== null &&
          Math.abs(row.rawDiv - (existing.dividendPerShare || 0)) > 0.000001;
        if (qtyChanged || divChanged) {
          updates.push({
            holding: existing,
            newQty: qtyChanged ? qty : null,
            newDiv: divChanged ? row.rawDiv : null,
            fromValue: row.rawQty === null,
            skip: false,
          });
        }
        // else: no change — silently omit
      } else {
        // Brand-new symbol
        const isCashLikely = row.rawQty === null && row.rawVal !== null;
        const hint = row.hint || {};
        adds.push({
          symbol:         row.symbol,
          rawQty:         row.rawQty,
          rawVal:         row.rawVal,
          rawDiv:         row.rawDiv,
          origin:         hint.origin || "",
          assetType:      isCashLikely ? "cash" : (hint.assetType || ""),
          instrumentType: isCashLikely ? (hint.instrumentType === "money-market" ? "money-market" : "cash")
                                       : (hint.instrumentType || ""),
          focus:          getFocusForSymbol(row.symbol),
          skip:           false,
        });
      }
    });

    account.holdings.forEach((h) => {
      if (!importBySymbol.has(normalizeSymbol(h.symbol))) {
        deletes.push({ holding: h, skip: false });
      }
    });

    const hasChanges = updates.length > 0 || deletes.length > 0 || adds.length > 0;

    // ── Header ────────────────────────────────────────────────────────────────
    const hdr = document.createElement("h3");
    hdr.textContent = "Import Holdings — Step 3 of 3";
    el.appendChild(hdr);

    const summary = document.createElement("p");
    summary.className = "dim";
    summary.style.cssText = "margin-bottom:0.75rem;font-size:0.9rem";
    summary.textContent =
      `${updates.length} update${updates.length !== 1 ? "s" : ""} · ` +
      `${deletes.length} removal${deletes.length !== 1 ? "s" : ""} · ` +
      `${adds.length} new holding${adds.length !== 1 ? "s" : ""}`;
    el.appendChild(summary);

    if (!hasChanges) {
      const msg = document.createElement("p");
      msg.style.cssText = "color:var(--color-text-dim);padding:0.5rem 0";
      msg.textContent = "No changes detected — the import file matches your current holdings.";
      el.appendChild(msg);
      const acts = document.createElement("div");
      acts.className = "form-actions";
      const backBtn = document.createElement("button");
      backBtn.className = "btn btn-secondary";
      backBtn.textContent = "← Back";
      backBtn.addEventListener("click", () => goStep(step2));
      acts.appendChild(backBtn);
      el.appendChild(acts);
      return;
    }

    // ── Review table ──────────────────────────────────────────────────────────
    const wrap = document.createElement("div");
    wrap.className = "import-review-wrap";
    el.appendChild(wrap);

    const table = document.createElement("table");
    table.className = "holdings-table import-review-table";
    table.innerHTML = `
      <thead>
        <tr>
          <th style="width:2rem;text-align:center">
            <input type="checkbox" id="hi-chk-all" checked title="Select / deselect all">
          </th>
          <th>Symbol</th>
          <th class="align-right">Shares / Qty</th>
          <th class="align-right">Div / Share</th>
          <th>Origin</th>
          <th>Asset Class</th>
          <th>Instrument</th>
          <th>Focus</th>
        </tr>
      </thead>
      <tbody id="hi-tbody"></tbody>
    `;
    wrap.appendChild(table);

    // Suggestions shared by the Focus inputs of all new-holding rows
    const focusList = document.createElement("datalist");
    focusList.id = "hi-focus-list";
    getFocusOptions().forEach((f) => {
      const opt = document.createElement("option");
      opt.value = f;
      focusList.appendChild(opt);
    });
    wrap.appendChild(focusList);

    const tbody = table.querySelector("#hi-tbody");

    // Collect all checkboxes for select-all wiring
    const allChks = [];

    function addSectionRow(label, cssClass, count) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 8;
      td.className = `hi-section-header ${cssClass}`;
      td.textContent = label + ` (${count})`;
      tr.appendChild(td);
      tbody.appendChild(tr);
    }

    // ── Section 1: Quantity changes ───────────────────────────────────────────
    if (updates.length > 0) {
      addSectionRow("Updates", "hi-section-update", updates.length);
      updates.forEach((u) => {
        const tr = document.createElement("tr");
        tbody.appendChild(tr);

        const chkTd = document.createElement("td");
        chkTd.style.textAlign = "center";
        const chk = document.createElement("input");
        chk.type = "checkbox"; chk.checked = true;
        chk.addEventListener("change", () => { u.skip = !chk.checked; tr.classList.toggle("import-row-skipped", u.skip); updateCount(); });
        chkTd.appendChild(chk); tr.appendChild(chkTd);
        allChks.push(chk);

        const symTd = document.createElement("td"); symTd.textContent = u.holding.symbol; tr.appendChild(symTd);

        const qtyTd = document.createElement("td"); qtyTd.className = "align-right";
        qtyTd.innerHTML = u.newQty === null
          ? `<span class="dim">${fmtQty(u.holding.shares)}</span>`
          : `<span class="dim">${fmtQty(u.holding.shares)}</span> → <strong>${fmtQty(u.newQty)}</strong>` +
            (u.fromValue ? ` <span class="dim" title="Quantity taken from Value column">(val)</span>` : "");
        tr.appendChild(qtyTd);

        const divTd = document.createElement("td"); divTd.className = "align-right";
        divTd.innerHTML = u.newDiv === null
          ? `<span class="dim">${fmtDiv(u.holding.dividendPerShare)}</span>`
          : `<span class="dim">${fmtDiv(u.holding.dividendPerShare)}</span> → <strong>${fmtDiv(u.newDiv)}</strong>`;
        tr.appendChild(divTd);

        const originTd = document.createElement("td"); originTd.className = "dim"; originTd.style.fontSize = "0.85rem";
        originTd.textContent = u.holding.origin || "—"; tr.appendChild(originTd);

        const typeTd = document.createElement("td"); typeTd.className = "dim"; typeTd.style.fontSize = "0.85rem";
        typeTd.textContent = u.holding.assetType || "—"; tr.appendChild(typeTd);

        const instrTd = document.createElement("td"); instrTd.className = "dim"; instrTd.style.fontSize = "0.85rem";
        instrTd.textContent = u.holding.instrumentType || "—"; tr.appendChild(instrTd);

        const focusTd = document.createElement("td"); focusTd.className = "dim"; focusTd.style.fontSize = "0.85rem";
        focusTd.textContent = u.holding.focus || "—"; tr.appendChild(focusTd);
      });
    }

    // ── Section 2: Deletions ──────────────────────────────────────────────────
    if (deletes.length > 0) {
      addSectionRow("Not in Import File — uncheck to keep", "hi-section-delete", deletes.length);
      deletes.forEach((d) => {
        const tr = document.createElement("tr");
        tr.classList.add("hi-delete-row");
        tbody.appendChild(tr);

        const chkTd = document.createElement("td"); chkTd.style.textAlign = "center";
        const chk = document.createElement("input");
        chk.type = "checkbox"; chk.checked = true;
        chk.addEventListener("change", () => { d.skip = !chk.checked; tr.classList.toggle("import-row-skipped", d.skip); updateCount(); });
        chkTd.appendChild(chk); tr.appendChild(chkTd);
        allChks.push(chk);

        const symTd = document.createElement("td"); symTd.textContent = d.holding.symbol; tr.appendChild(symTd);

        const qtyTd = document.createElement("td"); qtyTd.className = "align-right dim";
        qtyTd.textContent = fmtQty(d.holding.shares); tr.appendChild(qtyTd);

        const divTd = document.createElement("td"); divTd.className = "align-right dim";
        divTd.textContent = fmtDiv(d.holding.dividendPerShare); tr.appendChild(divTd);

        const originTd = document.createElement("td"); originTd.className = "dim"; originTd.style.fontSize = "0.85rem";
        originTd.textContent = d.holding.origin || "—"; tr.appendChild(originTd);

        const typeTd = document.createElement("td"); typeTd.className = "dim"; typeTd.style.fontSize = "0.85rem";
        typeTd.textContent = d.holding.assetType || "—"; tr.appendChild(typeTd);

        const instrTd = document.createElement("td"); instrTd.className = "dim"; instrTd.style.fontSize = "0.85rem";
        instrTd.textContent = d.holding.instrumentType || "—"; tr.appendChild(instrTd);

        const focusTd = document.createElement("td"); focusTd.className = "dim"; focusTd.style.fontSize = "0.85rem";
        focusTd.textContent = d.holding.focus || "—"; tr.appendChild(focusTd);
      });
    }

    // ── Section 3: New additions ──────────────────────────────────────────────
    if (adds.length > 0) {
      addSectionRow("New Holdings", "hi-section-add", adds.length);
      adds.forEach((a) => {
        const tr = document.createElement("tr");
        tbody.appendChild(tr);

        const chkTd = document.createElement("td"); chkTd.style.textAlign = "center";
        const chk = document.createElement("input");
        chk.type = "checkbox"; chk.checked = true;
        chk.addEventListener("change", () => { a.skip = !chk.checked; tr.classList.toggle("import-row-skipped", a.skip); updateCount(); });
        chkTd.appendChild(chk); tr.appendChild(chkTd);
        allChks.push(chk);

        const symTd = document.createElement("td"); symTd.textContent = a.symbol; tr.appendChild(symTd);

        // Qty cell — shows rawQty, rawVal, or "Missing" depending on data
        const qtyTd = document.createElement("td"); qtyTd.className = "align-right";
        if (a.rawQty !== null) {
          qtyTd.textContent = fmtQty(a.rawQty);
        } else if (a.rawVal !== null) {
          qtyTd.innerHTML = `${fmtQty(a.rawVal)} <span class="dim" title="No quantity column — value will be used as quantity for Cash">(val)</span>`;
        } else {
          qtyTd.innerHTML = `<span style="color:var(--color-warning)">Missing</span>`;
        }
        tr.appendChild(qtyTd);

        const divTd = document.createElement("td"); divTd.className = "align-right";
        divTd.textContent = fmtDiv(a.rawDiv); tr.appendChild(divTd);

        // Origin dropdown
        const originTd = document.createElement("td");
        const originSel = buildSelect(ORIGIN_OPTS, a.origin);
        originSel.addEventListener("change", () => { a.origin = originSel.value; });
        originTd.appendChild(originSel); tr.appendChild(originTd);

        // Asset class dropdown
        const typeTd = document.createElement("td");
        const assetSel = buildSelect(ASSET_CLASS_OPTS, a.assetType);
        typeTd.appendChild(assetSel); tr.appendChild(typeTd);

        // Instrument dropdown
        const instrTd = document.createElement("td");
        const instrSel = buildSelect(INSTRUMENT_OPTS, a.instrumentType);
        // If asset class is cash, allow Cash or Money Market; block ETF/Fund/Stock
        const CASH_INSTRUMENTS = new Set(["cash", "money-market"]);
        function syncInstrumentLock() {
          if (assetSel.value === "cash") {
            if (!CASH_INSTRUMENTS.has(instrSel.value)) {
              instrSel.value = "cash";
              a.instrumentType = "cash";
            }
            instrSel.disabled = false;
          } else {
            instrSel.disabled = false;
            if (CASH_INSTRUMENTS.has(instrSel.value)) { instrSel.value = ""; a.instrumentType = ""; }
          }
        }
        assetSel.addEventListener("change", () => {
          a.assetType = assetSel.value;
          syncInstrumentLock();
        });
        instrSel.addEventListener("change", () => { a.instrumentType = instrSel.value; });
        // Apply initial lock state for cash-detected rows
        syncInstrumentLock();
        instrTd.appendChild(instrSel); tr.appendChild(instrTd);

        // Focus — free text with suggestions
        const focusTd = document.createElement("td");
        const focusInput = document.createElement("input");
        focusInput.type = "text";
        focusInput.className = "form-input";
        focusInput.style.cssText = "font-size:0.85rem;min-width:8rem";
        focusInput.maxLength = 40;
        focusInput.autocomplete = "off";
        focusInput.setAttribute("list", "hi-focus-list");
        focusInput.setAttribute("aria-label", `Focus for ${a.symbol}`);
        focusInput.value = a.focus;
        focusInput.addEventListener("input", () => { a.focus = focusInput.value.trim(); });
        focusTd.appendChild(focusInput); tr.appendChild(focusTd);
      });
    }

    // ── Select-all checkbox ───────────────────────────────────────────────────
    table.querySelector("#hi-chk-all").addEventListener("change", (e) => {
      const checked = e.target.checked;
      allChks.forEach((chk, i) => {
        chk.checked = checked;
        // find corresponding data object
        const all = [...updates, ...deletes, ...adds];
        if (all[i]) all[i].skip = !checked;
        chk.closest("tr").classList.toggle("import-row-skipped", !checked);
      });
      updateCount();
    });

    // ── Error + action buttons ────────────────────────────────────────────────
    const errEl = document.createElement("span");
    errEl.className = "field-error";
    el.appendChild(errEl);

    const applyBtn = document.createElement("button");
    applyBtn.className = "btn btn-primary";

    function updateCount() {
      const n =
        updates.filter((u) => !u.skip).length +
        deletes.filter((d) => !d.skip).length +
        adds.filter((a) => !a.skip).length;
      applyBtn.textContent = `Apply ${n} Change${n !== 1 ? "s" : ""}`;
    }
    updateCount();

    applyBtn.addEventListener("click", () => {
      errEl.textContent = "";

      // Validate new adds: must have a resolvable quantity
      const badAdds = adds.filter((a) => {
        if (a.skip) return false;
        const qty = a.rawQty !== null ? a.rawQty
          : (a.assetType === "cash" && a.rawVal !== null ? a.rawVal : null);
        return qty === null;
      });
      if (badAdds.length > 0) {
        errEl.textContent =
          `${badAdds.length} new holding(s) have no quantity. ` +
          `Select "Cash" as Asset Type to use the Value column, or uncheck to skip.`;
        return;
      }

      applyHoldingsImport(account.id, {
        updates: updates
          .filter((u) => !u.skip)
          .map((u) => ({
            holdingId: u.holding.id,
            ...(u.newQty !== null ? { shares: u.newQty } : {}),
            ...(u.newDiv !== null ? { dividendPerShare: u.newDiv } : {}),
          })),
        deletes: deletes
          .filter((d) => !d.skip)
          .map((d) => ({ holdingId: d.holding.id })),
        adds: adds
          .filter((a) => !a.skip)
          .map((a) => ({
            symbol:         a.symbol,
            shares:         a.rawQty !== null ? a.rawQty : a.rawVal,
            origin:         a.origin         || null,
            assetType:      a.assetType      || null,
            instrumentType: a.instrumentType || null,
            dividendPerShare: a.rawDiv,
            focus:          a.focus          || null,
          })),
      });

      Modal.close();
    });

    const backBtn = document.createElement("button");
    backBtn.className = "btn btn-secondary";
    backBtn.textContent = "← Back";
    backBtn.addEventListener("click", () => goStep(step2));

    const acts = document.createElement("div");
    acts.className = "form-actions";
    acts.appendChild(backBtn);
    acts.appendChild(applyBtn);
    el.appendChild(acts);
  }

  goStep(step1);
  Modal.open(el, null, { extraWide: true });
}
