// storage.js — persistence adapter.
// Everything above this file (app.js) talks only to the functions exported
// on window.Storage. Swapping JSON-file storage for a real DB later means
// rewriting this file only; the UI never changes.

const DB_NAME = 'loan-app';
const DB_STORE = 'handles';
const HANDLE_KEY = 'dataFileHandle';
const LOCAL_KEY = 'loan-app-data';

// Fixed order — mirrored in app.js's currency dropdowns and per-currency cards.
const CURRENCIES = ['USD', 'PKR', 'EUR', 'IDR'];

const emptyData = () => ({
  profiles: [],
  banks: [],
  transactions: [],
  bankTransactions: [],
  places: [],
  expenseCategories: [],
  expenses: [],
  incomes: [],
  incomeSources: [],
  swaps: [],
  assets: [],
  netWorthHistory: [],
  settings: { rates: { USD: 1, EUR: 1, IDR: 1 }, target: 0 },
});

function genId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

// Every UI write path coerces amount to a Number before it reaches cache, but
// data loaded from disk/localStorage/import comes from outside that path —
// a hand-edited or externally-produced file could carry a quoted amount
// (e.g. "500"), which would silently corrupt sums via string concatenation
// (0 + "500" === "0500") wherever getBalance/getBankBalance use `+`. This is
// also where currency/settings get normalized for the same reason: a file
// from before multi-currency support (or a hand-edited import) may have no
// `bank.currency` or `settings` at all.
function coerceAmounts(data) {
  for (const key of ['transactions', 'bankTransactions', 'expenses', 'incomes']) {
    for (const item of data[key] || []) {
      if (item && typeof item.amount !== 'number') item.amount = Number(item.amount) || 0;
    }
  }
  for (const item of data.assets || []) {
    if (item && typeof item.worth !== 'number') item.worth = Number(item.worth) || 0;
    if (item && typeof item.notes !== 'string') item.notes = item.notes ? String(item.notes) : '';
  }
  for (const s of data.swaps || []) {
    for (const f of ['sentAmount', 'appRate', 'receivedAmount', 'paidAmount', 'googleDirectRate', 'googlePaidRate']) {
      if (s && typeof s[f] !== 'number') s[f] = Number(s[f]) || 0;
    }
  }
  for (const bank of data.banks || []) {
    if (bank && !CURRENCIES.includes(bank.currency)) bank.currency = 'PKR';
  }
  if (!Array.isArray(data.netWorthHistory)) data.netWorthHistory = [];
  for (const entry of data.netWorthHistory) {
    if (entry && typeof entry.value !== 'number') entry.value = Number(entry.value) || 0;
  }
  // Merged rather than replaced outright: the caller's `{...emptyData(), ...parsed}`
  // spread is shallow, so a file that only customized one rate (or predates
  // `settings` entirely) would otherwise lose the other currency's default.
  const rates = data.settings?.rates || {};
  data.settings = {
    rates: { USD: Number(rates.USD) || 1, EUR: Number(rates.EUR) || 1, IDR: Number(rates.IDR) || 1 },
    target: Number(data.settings?.target) || 0,
  };
  return data;
}

// ---- tiny IndexedDB helper, just enough to remember the file handle ----
function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readonly');
    const req = tx.objectStore(DB_STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, value) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbDelete(key) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ---- backend state ----
const supportsFS = 'showOpenFilePicker' in window && window.isSecureContext !== false;
let fileHandle = null;
let mode = supportsFS ? 'fs' : 'local'; // 'fs' | 'local'
let cache = emptyData();

async function ensurePermission(handle) {
  const opts = { mode: 'readwrite' };
  if ((await handle.queryPermission(opts)) === 'granted') return true;
  if ((await handle.requestPermission(opts)) === 'granted') return true;
  return false;
}

async function readHandle(handle) {
  const file = await handle.getFile();
  const text = await file.text();
  if (!text.trim()) return emptyData();
  try {
    const parsed = JSON.parse(text);
    return coerceAmounts({ ...emptyData(), ...parsed });
  } catch (e) {
    throw new Error('data.json is not valid JSON — fix or replace it, then reload.');
  }
}

async function writeHandle(handle, data) {
  const writable = await handle.createWritable();
  await writable.write(JSON.stringify(data, null, 2));
  await writable.close();
}

function readLocal() {
  const raw = localStorage.getItem(LOCAL_KEY);
  if (!raw) return emptyData();
  try {
    return coerceAmounts({ ...emptyData(), ...JSON.parse(raw) });
  } catch {
    return emptyData();
  }
}

function writeLocal(data) {
  localStorage.setItem(LOCAL_KEY, JSON.stringify(data));
}

// ---- public API ----

// Attempts silent restore (previously granted file handle, or localStorage).
// Permission for a remembered handle resets to 'prompt' after a browser
// restart and re-requesting it requires a user gesture, so this only ever
// checks the current status (queryPermission) — never requests here.
// Returns { connected: boolean, mode, needsReconnect?, fileName? }
async function init() {
  if (!supportsFS) {
    cache = readLocal();
    const linked = reconcileLoanLinkedBankTx();
    const snapped = snapshotNetWorth();
    if (linked || snapped) await persist();
    return { connected: true, mode: 'local' };
  }
  try {
    const handle = await idbGet(HANDLE_KEY);
    if (handle) {
      const granted = (await handle.queryPermission({ mode: 'readwrite' })) === 'granted';
      if (granted) {
        fileHandle = handle;
        cache = await readHandle(handle);
        mode = 'fs';
        const linked = reconcileLoanLinkedBankTx();
        const snapped = snapshotNetWorth();
        if (linked || snapped) await persist();
        return { connected: true, mode: 'fs' };
      }
      fileHandle = handle;
      return { connected: false, mode: 'fs', needsReconnect: true, fileName: handle.name };
    }
  } catch (e) {
    console.warn('Could not restore previous file handle', e);
  }
  return { connected: false, mode: 'fs' };
}

// Re-requests permission for the remembered handle. Must be called from a
// click handler (user gesture) — that's the one thing init() can't do.
async function reconnect() {
  if (!fileHandle) throw new Error('No remembered file to reconnect to.');
  if (!(await ensurePermission(fileHandle))) throw new Error('Permission denied.');
  cache = await readHandle(fileHandle);
  mode = 'fs';
  const linked = reconcileLoanLinkedBankTx();
  const snapped = snapshotNetWorth();
  if (linked || snapped) await persist();
  return cache;
}

function getFileName() {
  return fileHandle ? fileHandle.name : null;
}

async function openExisting() {
  const [handle] = await window.showOpenFilePicker({
    types: [{ description: 'Loan App data', accept: { 'application/json': ['.json'] } }],
  });
  if (!(await ensurePermission(handle))) throw new Error('Permission denied.');
  fileHandle = handle;
  cache = await readHandle(handle);
  await idbSet(HANDLE_KEY, handle);
  mode = 'fs';
  const linked = reconcileLoanLinkedBankTx();
  const snapped = snapshotNetWorth();
  if (linked || snapped) await persist();
  return cache;
}

async function createNew() {
  const handle = await window.showSaveFilePicker({
    suggestedName: 'loan-table.json',
    types: [{ description: 'Loan App data', accept: { 'application/json': ['.json'] } }],
  });
  if (!(await ensurePermission(handle))) throw new Error('Permission denied.');
  fileHandle = handle;
  cache = emptyData();
  await writeHandle(handle, cache);
  await idbSet(HANDLE_KEY, handle);
  mode = 'fs';
  return cache;
}

async function forget() {
  await idbDelete(HANDLE_KEY);
  fileHandle = null;
}

// -- Net worth history --
// One entry per calendar day (UTC, matching app.js's todayISO()), holding
// whichever value was current as of the last write that day — not an
// average, same "latest wins" rule the rest of the app uses for running
// balances. Called from persist() so history builds itself on every save
// with no separate recording step for callers to remember, and from the
// load paths below so opening the app on a new day (before any edit) still
// records that day's opening value.
function computeNetWorthPKR() {
  const balances = getAllBalances();
  const owedToMe = balances.filter((b) => b.balance > 0).reduce((s, b) => s + b.balance, 0);
  const iOwe = balances.filter((b) => b.balance < 0).reduce((s, b) => s + -b.balance, 0);
  return owedToMe + getTotalBankBalancePKR() + getTotalAssetsWorth() - iOwe;
}

function snapshotNetWorth() {
  const today = new Date().toISOString().slice(0, 10);
  const value = computeNetWorthPKR();
  const last = cache.netWorthHistory[cache.netWorthHistory.length - 1];
  if (last && last.date === today) {
    if (Math.abs(last.value - value) < 0.005) return false;
    last.value = value;
    return true;
  }
  cache.netWorthHistory.push({ date: today, value });
  return true;
}

function listNetWorthHistory() {
  return [...cache.netWorthHistory].sort((a, b) => a.date.localeCompare(b.date));
}

async function persist() {
  snapshotNetWorth();
  if (mode === 'fs' && fileHandle) {
    await writeHandle(fileHandle, cache);
  } else {
    writeLocal(cache);
  }
}

function getMode() {
  return mode;
}

// -- Profiles --
function listProfiles() {
  return [...cache.profiles].sort((a, b) => a.name.localeCompare(b.name));
}

async function addProfile({ name, contact, email }) {
  const profile = { id: genId(), name: name.trim(), contact: contact?.trim() || '', email: email?.trim() || '', createdAt: new Date().toISOString() };
  cache.profiles.push(profile);
  await persist();
  return profile;
}

async function updateProfile(id, fields) {
  const p = cache.profiles.find((p) => p.id === id);
  if (!p) throw new Error('Profile not found');
  Object.assign(p, fields);
  await persist();
  return p;
}

async function deleteProfile(id) {
  const inUse = cache.transactions.some((t) => t.profileId === id);
  if (inUse) throw new Error('Cannot delete a profile that has transactions. Delete their transactions first.');
  cache.profiles = cache.profiles.filter((p) => p.id !== id);
  await persist();
}

// -- Settings --
// App-wide preferences, not tied to any one record. `rates` maps each
// non-PKR bank currency to how many PKR one unit is worth — PKR itself is
// the fixed base (rate 1, implicit, never stored). Defaults come from
// emptyData()/coerceAmounts() for any file that predates this key.
function getSettings() {
  return cache.settings;
}

async function updateSettings({ rates, target }) {
  const current = cache.settings || {};
  cache.settings = {
    // Each form saves only its own fields, so keep whatever the caller left
    // out: the rates form must not wipe the target, and vice versa.
    rates: rates === undefined
      ? { ...current.rates }
      : {
          USD: Number(rates?.USD) || 1,
          EUR: Number(rates?.EUR) || 1,
          IDR: Number(rates?.IDR) || 1,
        },
    target: target === undefined ? (Number(current.target) || 0) : (Number(target) || 0),
  };
  await persist();
  return cache.settings;
}

function convertToPKR(amount, currency) {
  if (!currency || currency === 'PKR') return amount;
  return amount * (Number(cache.settings.rates[currency]) || 1);
}

// -- Banks --
function listBanks() {
  return [...cache.banks].sort((a, b) => a.name.localeCompare(b.name));
}

async function addBank({ name, currency }) {
  const bank = {
    id: genId(),
    name: name.trim(),
    currency: CURRENCIES.includes(currency) ? currency : 'PKR',
    createdAt: new Date().toISOString(),
  };
  cache.banks.push(bank);
  await persist();
  return bank;
}

async function updateBank(id, { name, currency }) {
  const b = cache.banks.find((b) => b.id === id);
  if (!b) throw new Error('Bank not found');
  b.name = name.trim();
  // Currency can be freely reassigned even if the bank already has ledger
  // history — no recalculation happens here; the owner corrects historical
  // balances themselves via deposit/withdrawal entries afterward.
  if (CURRENCIES.includes(currency)) b.currency = currency;
  await persist();
  return b;
}

async function deleteBank(id) {
  const inUse = cache.bankTransactions.some((bt) => bt.bankId === id);
  if (inUse) throw new Error('Cannot delete a bank with existing transactions. Remove them first.');
  cache.banks = cache.banks.filter((b) => b.id !== id);
  await persist();
}

// -- Assets --
// A flat, user-managed list of owned valuables (property, vehicles, gold,
// investments) with a directly-editable worth — unlike bank balances, there's
// no ledger behind it, so updating an asset just overwrites its worth.
function listAssets() {
  return [...cache.assets].sort((a, b) => a.name.localeCompare(b.name));
}

async function addAsset({ name, worth, notes }) {
  const asset = { id: genId(), name: name.trim(), worth: Number(worth) || 0, notes: notes.trim(), createdAt: new Date().toISOString() };
  cache.assets.push(asset);
  await persist();
  return asset;
}

async function updateAsset(id, { name, worth, notes }) {
  const a = cache.assets.find((a) => a.id === id);
  if (!a) throw new Error('Asset not found');
  a.name = name.trim();
  a.worth = Number(worth) || 0;
  a.notes = notes.trim();
  await persist();
  return a;
}

async function deleteAsset(id) {
  cache.assets = cache.assets.filter((a) => a.id !== id);
  await persist();
}

function getTotalAssetsWorth() {
  return cache.assets.reduce((sum, a) => sum + a.worth, 0);
}

// -- Bank ledger --
// Positive => money in. Negative => money out.
function bankDelta(type, amount) {
  if (type === 'deposit' || type === 'transfer_in' || type === 'loan_in' || type === 'income_in') return amount;
  if (type === 'withdrawal' || type === 'transfer_out' || type === 'loan_out' || type === 'expense_out') return -amount;
  return 0;
}

// Which way a loan transaction moves cash through the bank it's tagged with.
function bankTxTypeForLoan(loanType) {
  if (loanType === 'lent' || loanType === 'repayment_made') return 'loan_out';
  if (loanType === 'borrowed' || loanType === 'repayment_received') return 'loan_in';
  return null;
}

function removeLinkedBankTx(loanTxId) {
  cache.bankTransactions = cache.bankTransactions.filter((bt) => bt.linkedLoanTxId !== loanTxId);
}

function addLinkedBankTx(loanTx) {
  if (!loanTx.bankId) return;
  // Guarded here (not just in addTransaction) because reconcileLoanLinkedBankTx()
  // calls this directly on every load — a bank reassigned away from PKR after
  // a loan already referenced it must not keep re-backfilling that bank's ledger.
  const bank = cache.banks.find((b) => b.id === loanTx.bankId);
  if (!bank || bank.currency !== 'PKR') return;
  const type = bankTxTypeForLoan(loanTx.type);
  if (!type) return;
  cache.bankTransactions.push({
    id: genId(),
    bankId: loanTx.bankId,
    date: loanTx.date,
    type,
    amount: loanTx.amount,
    notes: loanTx.notes || '',
    linkedLoanTxId: loanTx.id,
    linkedTransferId: null,
    linkedExpenseId: null,
    linkedIncomeId: null,
    createdAt: new Date().toISOString(),
  });
}

function removeLinkedBankTxForExpense(expenseId) {
  cache.bankTransactions = cache.bankTransactions.filter((bt) => bt.linkedExpenseId !== expenseId);
}

function addLinkedBankTxForExpense(expense) {
  if (!expense.bankId) return;
  const bank = cache.banks.find((b) => b.id === expense.bankId);
  if (!bank || bank.currency !== 'PKR') return;
  cache.bankTransactions.push({
    id: genId(),
    bankId: expense.bankId,
    date: expense.date,
    type: 'expense_out',
    amount: expense.amount,
    notes: expense.notes || '',
    linkedLoanTxId: null,
    linkedTransferId: null,
    linkedExpenseId: expense.id,
    createdAt: new Date().toISOString(),
  });
}

function removeLinkedBankTxForIncome(incomeId) {
  cache.bankTransactions = cache.bankTransactions.filter((bt) => bt.linkedIncomeId !== incomeId);
}

function addLinkedBankTxForIncome(income) {
  if (!income.bankId) return;
  if (!cache.banks.some((b) => b.id === income.bankId)) return;
  cache.bankTransactions.push({
    id: genId(),
    bankId: income.bankId,
    date: income.date,
    type: 'income_in',
    amount: income.amount,
    notes: income.notes || '',
    linkedLoanTxId: null,
    linkedTransferId: null,
    linkedExpenseId: null,
    linkedIncomeId: income.id,
    createdAt: new Date().toISOString(),
  });
}

// Backfills bank-ledger entries for loan transactions that had a bankId set
// before this feature existed (or came from an import). Returns true if it
// added anything, so the caller knows whether to persist.
function reconcileLoanLinkedBankTx() {
  const linkedIds = new Set(cache.bankTransactions.filter((bt) => bt.linkedLoanTxId).map((bt) => bt.linkedLoanTxId));
  let changed = false;
  for (const tx of cache.transactions) {
    if (tx.bankId && !linkedIds.has(tx.id) && bankTxTypeForLoan(tx.type)) {
      addLinkedBankTx(tx);
      changed = true;
    }
  }
  return changed;
}

function listBankTransactions(bankId) {
  return cache.bankTransactions
    .filter((bt) => bt.bankId === bankId)
    .sort((a, b) => new Date(b.date) - new Date(a.date) || b.createdAt.localeCompare(a.createdAt));
}

function getBankBalance(bankId) {
  return cache.bankTransactions
    .filter((bt) => bt.bankId === bankId)
    .reduce((sum, bt) => sum + bankDelta(bt.type, bt.amount), 0);
}

function getAllBankBalances() {
  return cache.banks.map((b) => ({ bank: b, balance: getBankBalance(b.id) }));
}

// Per-currency subtotal across every bank — used for the Banks page's
// per-currency cards, and to isolate the PKR-only figure for the Dashboard.
function getBalancesByCurrency() {
  const totals = {};
  for (const { bank, balance } of getAllBankBalances()) {
    totals[bank.currency] = (totals[bank.currency] || 0) + balance;
  }
  return CURRENCIES.filter((c) => c in totals).map((currency) => ({ currency, total: totals[currency] }));
}

// Every bank's balance converted to PKR and summed — used for the Dashboard's
// "Bank balance" tile and "Net worth", where every currency should count.
function getTotalBankBalancePKR() {
  return getAllBankBalances().reduce((sum, { bank, balance }) => sum + convertToPKR(balance, bank.currency), 0);
}

async function addBankDeposit({ bankId, date, amount, notes }) {
  const entry = {
    id: genId(),
    bankId,
    date,
    type: 'deposit',
    amount: Number(amount),
    notes: notes?.trim() || '',
    linkedLoanTxId: null,
    linkedTransferId: null,
    linkedExpenseId: null,
    linkedIncomeId: null,
    createdAt: new Date().toISOString(),
  };
  cache.bankTransactions.push(entry);
  await persist();
  return entry;
}

async function addBankWithdrawal({ bankId, date, amount, notes }) {
  const entry = {
    id: genId(),
    bankId,
    date,
    type: 'withdrawal',
    amount: Number(amount),
    notes: notes?.trim() || '',
    linkedLoanTxId: null,
    linkedTransferId: null,
    linkedExpenseId: null,
    linkedIncomeId: null,
    createdAt: new Date().toISOString(),
  };
  cache.bankTransactions.push(entry);
  await persist();
  return entry;
}

async function transferFunds({ fromBankId, toBankId, date, amount, notes }) {
  if (fromBankId === toBankId) throw new Error('Choose two different banks to transfer between.');
  const fromBank = cache.banks.find((b) => b.id === fromBankId);
  const toBank = cache.banks.find((b) => b.id === toBankId);
  if (!fromBank || !toBank) throw new Error('Bank not found.');
  if (fromBank.currency !== toBank.currency) {
    throw new Error(`Cannot transfer between different currencies (${fromBank.currency} → ${toBank.currency}). Only same-currency banks can transfer to each other.`);
  }
  const linkedTransferId = genId();
  const trimmedNotes = notes?.trim() || '';
  const amt = Number(amount);
  cache.bankTransactions.push(
    { id: genId(), bankId: fromBankId, date, type: 'transfer_out', amount: amt, notes: trimmedNotes, linkedLoanTxId: null, linkedTransferId, linkedExpenseId: null,
    linkedIncomeId: null, createdAt: new Date().toISOString() },
    { id: genId(), bankId: toBankId, date, type: 'transfer_in', amount: amt, notes: trimmedNotes, linkedLoanTxId: null, linkedTransferId, linkedExpenseId: null,
    linkedIncomeId: null, createdAt: new Date().toISOString() }
  );
  await persist();
}

async function deleteBankTransaction(id) {
  const entry = cache.bankTransactions.find((bt) => bt.id === id);
  if (!entry) return;
  if (entry.linkedLoanTxId) throw new Error('This entry is linked to a loan — edit or delete it from the Loans tab.');
  if (entry.linkedExpenseId) throw new Error('This entry is linked to an expense — edit or delete it from the Expenses tab.');
  if (entry.linkedIncomeId) throw new Error('This entry is linked to an income — edit or delete it from the Income tab.');
  if (entry.linkedTransferId) {
    cache.bankTransactions = cache.bankTransactions.filter((bt) => bt.linkedTransferId !== entry.linkedTransferId);
  } else {
    cache.bankTransactions = cache.bankTransactions.filter((bt) => bt.id !== id);
  }
  await persist();
}

// -- Places --
// A flat, user-managed list (e.g. "Place - Islamabad", "Place - Mardan").
// Deliberately not nested under expense categories (and vice versa) — two
// independent filters let you ask "all Mardan expenses" and "all Water
// bills across every place" equally easily, which a category/subcategory
// tree would make one of those two awkward.
function listPlaces() {
  return [...cache.places].sort((a, b) => a.name.localeCompare(b.name));
}

async function addPlace({ name }) {
  const place = { id: genId(), name: name.trim(), createdAt: new Date().toISOString() };
  cache.places.push(place);
  await persist();
  return place;
}

async function updatePlace(id, { name }) {
  const h = cache.places.find((h) => h.id === id);
  if (!h) throw new Error('Place not found');
  h.name = name.trim();
  await persist();
  return h;
}

async function deletePlace(id) {
  const inUse = cache.expenses.some((e) => e.placeId === id);
  if (inUse) throw new Error('Cannot delete a place with existing expenses. Remove them first.');
  cache.places = cache.places.filter((h) => h.id !== id);
  await persist();
}

// -- Expense categories --
function listExpenseCategories() {
  return [...cache.expenseCategories].sort((a, b) => a.name.localeCompare(b.name));
}

async function addExpenseCategory({ name }) {
  const category = { id: genId(), name: name.trim(), createdAt: new Date().toISOString() };
  cache.expenseCategories.push(category);
  await persist();
  return category;
}

async function updateExpenseCategory(id, { name }) {
  const c = cache.expenseCategories.find((c) => c.id === id);
  if (!c) throw new Error('Category not found');
  c.name = name.trim();
  await persist();
  return c;
}

async function deleteExpenseCategory(id) {
  const inUse = cache.expenses.some((e) => e.categoryId === id);
  if (inUse) throw new Error('Cannot delete a category with existing expenses. Remove them first.');
  cache.expenseCategories = cache.expenseCategories.filter((c) => c.id !== id);
  await persist();
}

// -- Expenses --
function listExpenses() {
  return [...cache.expenses].sort((a, b) => new Date(b.date) - new Date(a.date) || b.createdAt.localeCompare(a.createdAt));
}

// Expenses are only ever denominated in PKR, so a linked bank must be too.
function assertPKRBank(bankId, kind) {
  if (!bankId) return;
  const bank = cache.banks.find((b) => b.id === bankId);
  if (!bank) throw new Error('Bank not found.');
  if (bank.currency !== 'PKR') throw new Error(`${kind} can only be linked to a PKR bank account.`);
}

async function addExpense({ date, amount, placeId, categoryId, bankId, notes }) {
  assertPKRBank(bankId, 'Expenses');
  const expense = {
    id: genId(),
    date,
    amount: Number(amount),
    placeId: placeId || null,
    categoryId: categoryId || null,
    bankId: bankId || null,
    notes: notes?.trim() || '',
    createdAt: new Date().toISOString(),
  };
  cache.expenses.push(expense);
  addLinkedBankTxForExpense(expense);
  await persist();
  return expense;
}

async function updateExpense(id, { date, amount, placeId, categoryId, bankId, notes }) {
  assertPKRBank(bankId, 'Expenses');
  const expense = cache.expenses.find((e) => e.id === id);
  if (!expense) throw new Error('Expense not found');
  Object.assign(expense, {
    date,
    amount: Number(amount),
    placeId: placeId || null,
    categoryId: categoryId || null,
    bankId: bankId || null,
    notes: notes?.trim() || '',
  });
  removeLinkedBankTxForExpense(id);
  addLinkedBankTxForExpense(expense);
  await persist();
  return expense;
}

async function deleteExpense(id) {
  cache.expenses = cache.expenses.filter((e) => e.id !== id);
  removeLinkedBankTxForExpense(id);
  await persist();
}

// -- Income --
// Sources ("Salary", "Freelance", ...) are free text, but every new name typed
// into an income is remembered here so it shows up as a pick next time.
function listIncomeSources() {
  return [...cache.incomeSources].sort((a, b) => a.name.localeCompare(b.name));
}

function rememberIncomeSource(name) {
  if (cache.incomeSources.some((s) => s.name.toLowerCase() === name.toLowerCase())) return;
  cache.incomeSources.push({ id: genId(), name, createdAt: new Date().toISOString() });
}

async function deleteIncomeSource(id) {
  // Past incomes keep their source text; this only drops it from the saved picks.
  cache.incomeSources = cache.incomeSources.filter((s) => s.id !== id);
  await persist();
}

function listIncomes() {
  return [...cache.incomes].sort((a, b) => new Date(b.date) - new Date(a.date) || b.createdAt.localeCompare(a.createdAt));
}

function incomeFields({ date, amount, source, bankId, notes }) {
  const name = (source || '').trim();
  if (!name) throw new Error('Source is required.');
  if (bankId && !cache.banks.some((b) => b.id === bankId)) throw new Error('Bank not found.');
  rememberIncomeSource(name);
  return { date, amount: Number(amount), source: name, bankId: bankId || null, notes: notes?.trim() || '' };
}

async function addIncome(fields) {
  const income = { id: genId(), ...incomeFields(fields), createdAt: new Date().toISOString() };
  cache.incomes.push(income);
  addLinkedBankTxForIncome(income);
  await persist();
  return income;
}

async function updateIncome(id, fields) {
  const income = cache.incomes.find((i) => i.id === id);
  if (!income) throw new Error('Income not found');
  Object.assign(income, incomeFields(fields));
  removeLinkedBankTxForIncome(id);
  addLinkedBankTxForIncome(income);
  await persist();
  return income;
}

async function deleteIncome(id) {
  cache.incomes = cache.incomes.filter((i) => i.id !== id);
  removeLinkedBankTxForIncome(id);
  await persist();
}

// -- Currency swaps --
// A standalone ledger for informal cross-border exchanges: a friend abroad
// sends you money in one currency (e.g. a EUR transfer that lands as IDR at
// their app's rate), and you repay them locally in another (PKR to their
// family here). Each record keeps what was sent, received and paid, plus the
// market ("Google") rates that day, so the UI can show the effective rate you
// actually got and how it compared to the market. Deliberately NOT linked to
// banks or net worth — it's a rate log, not part of your balances — so unlike
// loans/expenses/incomes it spins off no bank-ledger entries.
function listSwaps() {
  return [...cache.swaps].sort((a, b) => new Date(b.date) - new Date(a.date) || b.createdAt.localeCompare(a.createdAt));
}

// Distinct sender names seen so far, so the form can offer them as picks.
// Derived from the swaps themselves rather than a separate stored list (as
// income sources are) — there's no "manage senders" screen to keep in sync.
function listSwapSenders() {
  const seen = new Map();
  for (const s of cache.swaps) {
    const name = (s.sender || '').trim();
    if (name && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

// Currencies here are free-form (any 3-letter code the sender's app uses), not
// limited to CURRENCIES like bank accounts are — the whole point is handling
// whatever currency a friend happens to send from. Received/paid default to
// the common case (IDR received, PKR repaid) when left blank.
function swapFields({ date, sender, sentAmount, sentCurrency, appRate, receivedAmount, receivedCurrency, paidAmount, paidCurrency, googleDirectRate, googlePaidRate, notes }) {
  const name = (sender || '').trim();
  if (!name) throw new Error('Sender is required.');
  const cur = (c, fallback) => (c || '').trim().toUpperCase() || fallback;
  return {
    date,
    sender: name,
    sentAmount: Number(sentAmount) || 0,
    sentCurrency: cur(sentCurrency, ''),
    appRate: Number(appRate) || 0,
    receivedAmount: Number(receivedAmount) || 0,
    receivedCurrency: cur(receivedCurrency, 'IDR'),
    paidAmount: Number(paidAmount) || 0,
    paidCurrency: cur(paidCurrency, 'PKR'),
    googleDirectRate: Number(googleDirectRate) || 0,
    googlePaidRate: Number(googlePaidRate) || 0,
    notes: (notes || '').trim(),
  };
}

async function addSwap(fields) {
  const swap = { id: genId(), ...swapFields(fields), createdAt: new Date().toISOString() };
  cache.swaps.push(swap);
  await persist();
  return swap;
}

async function updateSwap(id, fields) {
  const swap = cache.swaps.find((s) => s.id === id);
  if (!swap) throw new Error('Swap not found');
  Object.assign(swap, swapFields(fields));
  await persist();
  return swap;
}

async function deleteSwap(id) {
  cache.swaps = cache.swaps.filter((s) => s.id !== id);
  await persist();
}

// -- Transactions --
function listTransactions() {
  return [...cache.transactions].sort((a, b) => new Date(b.date) - new Date(a.date) || b.createdAt.localeCompare(a.createdAt));
}

async function addTransaction({ date, amount, profileId, type, bankId, notes }) {
  assertPKRBank(bankId, 'Loans');
  const tx = {
    id: genId(),
    date,
    amount: Number(amount),
    profileId,
    type, // 'lent' | 'borrowed' | 'repayment_received' | 'repayment_made'
    bankId: bankId || null,
    notes: notes?.trim() || '',
    createdAt: new Date().toISOString(),
  };
  cache.transactions.push(tx);
  addLinkedBankTx(tx);
  await persist();
  return tx;
}

async function updateTransaction(id, { date, amount, profileId, type, bankId, notes }) {
  assertPKRBank(bankId, 'Loans');
  const tx = cache.transactions.find((t) => t.id === id);
  if (!tx) throw new Error('Transaction not found');
  Object.assign(tx, {
    date,
    amount: Number(amount),
    profileId,
    type,
    bankId: bankId || null,
    notes: notes?.trim() || '',
  });
  removeLinkedBankTx(id);
  addLinkedBankTx(tx);
  await persist();
  return tx;
}

async function deleteTransaction(id) {
  cache.transactions = cache.transactions.filter((t) => t.id !== id);
  removeLinkedBankTx(id);
  await persist();
}

// -- Balances --
// Positive => profile owes the user. Negative => user owes the profile.
function getBalance(profileId) {
  return cache.transactions
    .filter((t) => t.profileId === profileId)
    .reduce((sum, t) => {
      if (t.type === 'lent') return sum + t.amount;
      if (t.type === 'repayment_received') return sum - t.amount;
      if (t.type === 'borrowed') return sum - t.amount;
      if (t.type === 'repayment_made') return sum + t.amount;
      return sum;
    }, 0);
}

function getAllBalances() {
  return cache.profiles.map((p) => ({ profile: p, balance: getBalance(p.id) }));
}

function exportJSON() {
  return JSON.stringify(cache, null, 2);
}

function exportCSV() {
  const rows = [['Date', 'Profile', 'Type', 'Amount', 'Bank', 'Notes']];
  for (const t of listTransactions()) {
    const profile = cache.profiles.find((p) => p.id === t.profileId);
    const bank = cache.banks.find((b) => b.id === t.bankId);
    rows.push([
      t.date,
      profile ? profile.name : '',
      t.type,
      t.amount,
      bank ? bank.name : '',
      (t.notes || '').replace(/"/g, '""'),
    ]);
  }
  return rows.map((r) => r.map((cell) => `"${cell}"`).join(',')).join('\n');
}

async function importJSON(jsonText) {
  const parsed = JSON.parse(jsonText);
  cache = coerceAmounts({ ...emptyData(), ...parsed });
  reconcileLoanLinkedBankTx();
  await persist();
  return cache;
}

window.Storage = {
  supportsFS,
  init,
  openExisting,
  createNew,
  reconnect,
  forget,
  getMode,
  getFileName,
  CURRENCIES,
  getSettings,
  updateSettings,
  convertToPKR,
  listProfiles,
  addProfile,
  updateProfile,
  deleteProfile,
  listBanks,
  addBank,
  updateBank,
  deleteBank,
  listAssets,
  addAsset,
  updateAsset,
  deleteAsset,
  getTotalAssetsWorth,
  listBankTransactions,
  getBankBalance,
  getAllBankBalances,
  getBalancesByCurrency,
  getTotalBankBalancePKR,
  addBankDeposit,
  addBankWithdrawal,
  transferFunds,
  deleteBankTransaction,
  listPlaces,
  addPlace,
  updatePlace,
  deletePlace,
  listExpenseCategories,
  addExpenseCategory,
  updateExpenseCategory,
  deleteExpenseCategory,
  listExpenses,
  addExpense,
  updateExpense,
  deleteExpense,
  listIncomeSources,
  deleteIncomeSource,
  listIncomes,
  addIncome,
  updateIncome,
  deleteIncome,
  listSwaps,
  listSwapSenders,
  addSwap,
  updateSwap,
  deleteSwap,
  listTransactions,
  addTransaction,
  updateTransaction,
  deleteTransaction,
  getBalance,
  getAllBalances,
  listNetWorthHistory,
  exportJSON,
  exportCSV,
  importJSON,
};
